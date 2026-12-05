// Banks via Plaid: Wells Fargo (jars + checking, full transaction tracking) and
// balance-only accounts at other banks (e.g. Citizens high-yield savings).
// Everything here runs on the server. The Plaid access token never reaches a phone.
import express from 'express';
import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';
import { createClient } from '@supabase/supabase-js';
import { encrypt, decrypt } from './crypto.js';
import { classify, planSplit } from './classify.js';
import { matchPlanned, occurrences } from '../public/whatsleft.js';

const REQUIRED = ['PLAID_CLIENT_ID', 'PLAID_SECRET', 'SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'TOKEN_ENCRYPTION_KEY', 'APP_URL'];
const missing = () => REQUIRED.filter((k) => !process.env[k]);

let plaid, db;
function clients() {
  if (!plaid) {
    plaid = new PlaidApi(new Configuration({
      basePath: PlaidEnvironments[process.env.PLAID_ENV || 'production'],
      baseOptions: { headers: { 'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID, 'PLAID-SECRET': process.env.PLAID_SECRET } },
    }));
    db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  return { plaid, db };
}

const appUrl = () => process.env.APP_URL.replace(/\/$/, '');
const plaidError = (e) => e?.response?.data?.error_message || e?.response?.data?.error_code || e.message;

// Date string (YYYY-MM-DD) in Central time.
function centralDate(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d);
}
function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export const HAND_SPLIT_NOTE = 'Jar funding (matched to bank)';
// Joint Savings items that were already pending before Scoffers handled pending items were never
// split or sent to the Inbox, and were sorted out by hand in the app. When they post, leave them be.
const PENDING_HANDLING_FROM = '2026-12-10T06:00:00Z';

// The pending copy of a transaction that just posted. Plaid usually names it; when it doesn't,
// look for a dropped pending item on the same account for the same amount within five days.
async function pendingTwin(db, t, account, amount, savedId, removedPending, claimed) {
  if (t.pending_transaction_id) {
    const { data } = await db.from('transactions').select('id, needs_review, kind, created_at').eq('plaid_transaction_id', t.pending_transaction_id).maybeSingle();
    if (data && data.id !== savedId && !claimed.has(data.id)) return data;
  }
  const near = (d) => Math.abs(Date.parse(d) - Date.parse(t.date)) <= 5 * 864e5;
  return removedPending.find((r) => !claimed.has(r.id) && r.id !== savedId && r.account_id === account.id
    && Math.abs(Number(r.amount) - amount) < 0.005 && near(r.date)) || null;
}

// A planned item that sends its money to a jar, for this amount, due near this date.
function plannedJarFor(planned, jars, amount, date, used) {
  for (const item of planned || []) {
    if (!item.jar_id || Math.abs(Number(item.amount) - amount) > 0.005) continue;
    const jar = jars.find((j) => j.id === item.jar_id);
    if (!jar) continue;
    for (const d of occurrences(item, addDays(date, -10), addDays(date, 7))) {
      const key = `${item.id}|${d}`;
      if (!used.includes(key)) return { key, jar_id: jar.id, note: item.name };
    }
  }
  return null;
}

/* ---------- auth: only Liz and Adam ---------- */

async function requireMember(req, res, next) {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!token) return res.status(401).json({ error: 'Sign in first' });
    const { db } = clients();
    const { data, error } = await db.auth.getUser(token);
    if (error || !data?.user) return res.status(401).json({ error: 'Sign in again' });
    const { data: m } = await db.from('members').select('display_name').eq('user_id', data.user.id).maybeSingle();
    if (!m) return res.status(403).json({ error: 'Not a Scoffers member' });
    req.member = { id: data.user.id, name: m.display_name };
    next();
  } catch (e) {
    next(e);
  }
}

/* ---------- sync ---------- */

const syncing = new Map(); // item_id -> promise, so a webhook and a button press don't collide

export function syncItem(itemRow, opts = {}) {
  if (syncing.has(itemRow.item_id)) return syncing.get(itemRow.item_id);
  const p = doSync(itemRow, opts).finally(() => syncing.delete(itemRow.item_id));
  syncing.set(itemRow.item_id, p);
  return p;
}

async function doSync(itemRow, opts = {}) {
  const { plaid, db } = clients();
  const accessToken = decrypt(itemRow.access_token_encrypted);

  const [{ data: accounts }, { data: rules }, { data: jars }, { data: planned }, { data: plannedMatches }] = await Promise.all([
    db.from('accounts').select('*'),
    db.from('transfer_rules').select('*').eq('active', true),
    db.from('jar_balances').select('*').eq('archived', false), // balances are needed for jar caps
    db.from('planned_items').select('*').eq('archived', false),
    db.from('planned_matches').select('planned_item_id, occurrence_date'),
  ]);
  const matchesSoFar = [...(plannedMatches || [])];
  const routedSoFar = [];
  const byPlaidId = Object.fromEntries(accounts.filter((a) => a.plaid_account_id).map((a) => [a.plaid_account_id, a]));
  const savings = accounts.find((a) => a.kind === 'savings');
  const checking = accounts.find((a) => a.kind === 'checking');
  const ctxBase = {
    fundingRule: rules.find((r) => r.action === 'split_jars'),
    variableRule: rules.find((r) => r.action === 'start_period'),
    savingsMask: savings?.mask,
    checkingMask: checking?.mask,
  };
  const catchAll = jars.find((j) => j.is_catch_all);
  // Savings jar logic starts the day after Scoffers took over from Simplifi (Simplifi's
  // balances already include that day). Checking starts on the connection day itself.
  const connectedOn = centralDate(new Date(itemRow.created_at));
  const trackingStart = { savings: addDays(connectedOn, 1), checking: connectedOn };

  // Pull every change since the last cursor.
  let cursor = itemRow.cursor || undefined;
  const added = [], modified = [], removed = [];
  for (let page = 0; page < 50; page++) {
    const { data } = await plaid.transactionsSync({ access_token: accessToken, cursor, count: 500 });
    added.push(...data.added);
    modified.push(...data.modified);
    removed.push(...data.removed);
    cursor = data.next_cursor;
    if (!data.has_more) break;
  }

  // Removed rows (usually a pending item that just posted under a new id) are deleted at the
  // end, after anything linked to the pending version has moved to the posted one.
  const removedIds = removed.map((r) => r.transaction_id).filter(Boolean);
  // Pending rows that are going away. When one posts, its jar entries and Inbox decisions move to
  // the posted copy; any left over at the end belonged to a pending item the bank dropped.
  const removedPending = [];
  for (let i = 0; i < removedIds.length; i += 200) {
    const { data } = await db.from('transactions').select('id, plaid_transaction_id, account_id, amount, date, needs_review, kind, created_at')
      .in('plaid_transaction_id', removedIds.slice(i, i + 200)).eq('pending', true);
    removedPending.push(...(data || []));
  }
  const claimed = new Set();

  // Only the Wells Fargo jar savings and checking are tracked transaction by transaction.
  // Balance-only accounts (other banks) just get their balance updated below.
  const tracked = (a) => a && (a.kind === 'savings' || a.kind === 'checking');
  // Balance-only banks (Citizens) are never checked live: a live check makes Plaid log in to the
  // bank in the background, which banks that require a security code on every login reject, and
  // the connection then flips to "sign in again". Plaid's regular daily balance is plenty for them.
  const itemAccounts = accounts.filter((a) => a.plaid_item_id === itemRow.id);
  const balanceOnlyItem = itemAccounts.length > 0 && itemAccounts.every((a) => a.kind === 'balance_only');
  const incoming = [...added, ...modified].filter((t) => tracked(byPlaidId[t.account_id]));
  const ids = incoming.map((t) => t.transaction_id);
  const existing = {};
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await db.from('transactions').select('id, plaid_transaction_id, pending, created_at').in('plaid_transaction_id', ids.slice(i, i + 200));
    for (const row of data || []) existing[row.plaid_transaction_id] = row;
  }

  // A transfer between our two accounts shows up on both sides; find the mirror.
  const batch = incoming.map((t) => ({ account: byPlaidId[t.account_id], amount: -t.amount, date: t.date }));
  const mirrorIn = (account) => async (amount, date) => {
    const other = account.kind === 'savings' ? checking : savings;
    if (!other) return false;
    const inBatch = batch.some((b) => b.account.id === other.id && Math.abs(b.amount + amount) < 0.005 && Math.abs(Date.parse(b.date) - Date.parse(date)) <= 2 * 864e5);
    if (inBatch) return true;
    const { data } = await db.from('transactions').select('id').eq('account_id', other.id).eq('amount', -amount)
      .gte('date', addDays(date, -2)).lte('date', addDays(date, 2)).limit(1);
    return !!data?.length;
  };

  let processed = 0;
  for (const t of incoming) {
    const account = byPlaidId[t.account_id];
    const amount = Math.round(-t.amount * 100) / 100; // Plaid: positive = out. Ours: positive = in.
    const name = t.merchant_name ? `${t.merchant_name}` : t.name;
    const counterpartFound = await mirrorIn(account)(amount, t.date);
    const c = classify({ amount, date: t.date, name: t.name, accountKind: account.kind }, { ...ctxBase, counterpart: () => counterpartFound });

    const prior = existing[t.transaction_id];
    const isPosted = !t.pending;
    const inScope = t.date >= trackingStart[account.kind];
    // Joint Savings is handled the moment a transaction shows up, pending or not: jar funding splits
    // right away and withdrawals reach the Inbox, so the jars can be reconciled the same day.
    // Checking charges still wait to post.
    const handleWhilePending = account.kind === 'savings';
    const shouldProcess = inScope && (isPosted ? (!prior || prior.pending) : (handleWhilePending && !prior));

    const row = {
      account_id: account.id,
      plaid_transaction_id: t.transaction_id,
      pending_transaction_id: t.pending_transaction_id || null,
      amount,
      date: t.date,
      name,
      merchant: t.merchant_name || null,
      pending: !!t.pending,
      kind: c.kind,
      source: 'plaid',
      created_by: null,
    };
    // Jar money arriving in checking can be linked while it's still pending.
    const reviewWhilePending = t.pending && inScope && account.kind === 'checking' && c.kind === 'jar_withdrawal';
    if (shouldProcess) row.needs_review = c.needsReview;
    else if (!prior) row.needs_review = reviewWhilePending;

    const { data: saved, error } = await db.from('transactions').upsert(row, { onConflict: 'plaid_transaction_id' }).select('id').single();
    if (error) throw error;

    // A pending item just posted: carry its jar entries, links (jar coverage, planned match) and
    // Inbox state over, so nothing is split or asked about twice.
    let handledByHand = false;
    if (!t.pending) {
      const old = await pendingTwin(db, t, account, amount, saved.id, removedPending, claimed);
      const beforeHandling = (row) => Date.parse(row.created_at) < Date.parse(PENDING_HANDLING_FROM);
      if (account.kind === 'savings') {
        // Posted under the same id as its pending copy.
        if (prior?.pending) handledByHand = beforeHandling(prior);
        else if (old) handledByHand = beforeHandling(old);
        else {
          // Bank didn't say which pending item this was: look for an older pending one like it.
          const { data: older } = await db.from('transactions').select('id').eq('account_id', account.id).eq('amount', amount)
            .eq('pending', true).lt('created_at', PENDING_HANDLING_FROM).neq('id', saved.id)
            .gte('date', addDays(t.date, -5)).lte('date', addDays(t.date, 5)).limit(1);
          handledByHand = !!older?.length;
        }
      }
      if (old) {
        claimed.add(old.id);
        await db.from('allocations').update({ transaction_id: saved.id }).eq('transaction_id', old.id);
        await db.from('jar_coverage').update({ charge_transaction_id: saved.id }).eq('charge_transaction_id', old.id);
        await db.from('jar_coverage').update({ withdrawal_transaction_id: saved.id }).eq('withdrawal_transaction_id', old.id);
        await db.from('planned_matches').update({ transaction_id: saved.id }).eq('transaction_id', old.id);
        // Keep whatever was decided on the pending version (linked, released, or still open).
        if (account.kind === 'savings' || old.kind === 'jar_withdrawal' || old.kind === 'other_transfer') {
          await db.from('transactions').update({ needs_review: old.needs_review, kind: old.kind }).eq('id', saved.id);
        }
      }
    }

    if (!shouldProcess) continue;
    if (handledByHand) {
      await db.from('transactions').update({ needs_review: false }).eq('id', saved.id);
      continue;
    }

    // A posted checking charge may be a planned item (the toll bill) arriving.
    if (account.kind === 'checking' && amount < 0 && planned?.length) {
      const hit = matchPlanned({ amount, date: t.date, name: `${t.merchant_name || ''} ${t.name}`, pending: false }, planned, matchesSoFar);
      if (hit) {
        const { error: mErr } = await db.from('planned_matches').insert({ ...hit, transaction_id: saved.id, status: 'paid' });
        if (!mErr) matchesSoFar.push(hit);
      }
    }

    // Never allocate the same transaction twice.
    const { data: already } = await db.from('allocations').select('id').eq('transaction_id', saved.id).limit(1);
    if (already?.length) continue;

    if (c.action === 'split') {
      // Already split by hand from the Jars page ("Split $1,380 across the jars")? Link that split
      // to this deposit instead of splitting it a second time.
      const { data: handSplit } = await db.from('allocations').select('id').is('transaction_id', null)
        .eq('kind', 'auto_split').like('note', `${HAND_SPLIT_NOTE}%`).gte('created_at', new Date(Date.parse(t.date) - 7 * 864e5).toISOString());
      if (handSplit?.length) {
        await db.from('allocations').update({ transaction_id: saved.id }).in('id', handSplit.map((h) => h.id));
        processed++;
        continue;
      }
      const plan = planSplit(amount, jars);
      const lines = plan.lines.map((l) => ({ ...l, kind: plan.ok ? 'auto_split' : 'manual', note: l.note || (plan.ok ? 'Jar funding' : 'Deposit (allotments didn’t match)'), transaction_id: saved.id }));
      // Keep balances current for any later split in this same sync (caps depend on them).
      for (const l of lines) { const j = jars.find((x) => x.id === l.jar_id); if (j) j.balance = Number(j.balance || 0) + l.amount; }
      await db.from('allocations').insert(lines);
      if (!plan.ok) await db.from('transactions').update({ needs_review: true }).eq('id', saved.id);
      processed++;
    } else if (c.action === 'catch_all' && catchAll) {
      // Money moved over from checking for a planned item that names a jar (the carpet → Home
      // Maintenance) goes into that jar instead of Loose Change.
      const forJar = c.kind === 'sweep' ? plannedJarFor(planned, jars, amount, t.date, routedSoFar) : null;
      if (forJar) {
        routedSoFar.push(forJar.key);
        await db.from('allocations').insert({ jar_id: forJar.jar_id, amount, kind: 'manual', note: forJar.note, transaction_id: saved.id });
        processed++;
        continue;
      }
      await db.from('allocations').insert({ jar_id: catchAll.id, amount, kind: 'manual', note: c.note, transaction_id: saved.id });
      processed++;
    }
  }

  // A pending item the bank dropped without posting never happened: take its jar entries back out.
  const dropped = removedPending.filter((r) => !claimed.has(r.id)).map((r) => r.id);
  if (dropped.length) await db.from('allocations').delete().in('transaction_id', dropped);
  if (removedIds.length) await db.from('transactions').delete().in('plaid_transaction_id', removedIds);

  // Balances: a live check with Wells Fargo when asked (Sync now), otherwise Plaid's latest copy.
  let acc;
  if (opts.live && !balanceOnlyItem) {
    try { ({ data: acc } = await plaid.accountsBalanceGet({ access_token: accessToken })); }
    catch (e) { console.warn('live balance unavailable, using cached:', plaidError(e)); }
  }
  if (!acc) ({ data: acc } = await plaid.accountsGet({ access_token: accessToken }));
  for (const a of acc.accounts) {
    const ours = byPlaidId[a.account_id];
    if (!ours) continue;
    await db.from('accounts').update({
      current_balance: a.balances.current,
      available_balance: a.balances.available ?? a.balances.current,
      balance_updated_at: new Date().toISOString(),
    }).eq('id', ours.id);
  }

  await db.from('plaid_items').update({ cursor, status: 'ok', updated_at: new Date().toISOString() }).eq('id', itemRow.id);
  return { added: added.length, modified: modified.length, removed: removed.length, processed };
}

export async function syncAll(opts = {}) {
  const { plaid, db } = clients();
  const [{ data: items }, { data: accts }] = await Promise.all([
    db.from('plaid_items').select('*'),
    db.from('accounts').select('plaid_item_id, kind'),
  ]);
  const balanceOnly = (item) => {
    const mine = (accts || []).filter((a) => a.plaid_item_id === item.id);
    return mine.length > 0 && mine.every((a) => a.kind === 'balance_only');
  };
  const results = [];
  for (const item of items || []) {
    try {
      if (opts.live && !balanceOnly(item)) {
        // Ask Plaid to check Wells Fargo now. New transactions arrive by webhook a minute or two later.
        try { await plaid.transactionsRefresh({ access_token: decrypt(item.access_token_encrypted) }); }
        catch (e) { console.warn('transactions refresh unavailable:', plaidError(e)); }
      }
      results.push({ institution: item.institution, ...(await syncItem(item, opts)) });
    } catch (e) {
      const msg = plaidError(e);
      const code = e?.response?.data?.error_code;
      await db.from('plaid_items').update({ status: code === 'ITEM_LOGIN_REQUIRED' ? 'login_required' : `error: ${msg}`.slice(0, 200), updated_at: new Date().toISOString() }).eq('id', item.id);
      results.push({ institution: item.institution, error: msg, code });
    }
  }
  return results;
}

/* ---------- routes ---------- */

export function bankRouter() {
  const r = express.Router();
  r.use(express.json({ limit: '100kb' }));

  r.use((req, res, next) => {
    const m = missing();
    if (m.length) return res.status(503).json({ error: `Bank connection isn't configured yet. Missing: ${m.join(', ')}` });
    next();
  });

  // Plaid calls this when there is news. No login (it's Plaid calling), but all it
  // can do is trigger a sync of data we already have permission to read.
  r.post('/webhook', async (req, res) => {
    res.json({ ok: true });
    try {
      const { webhook_type, webhook_code, item_id } = req.body || {};
      const { db } = clients();
      const { data: item } = await db.from('plaid_items').select('*').eq('item_id', item_id).maybeSingle();
      if (!item) return;
      if (webhook_type === 'TRANSACTIONS' && ['SYNC_UPDATES_AVAILABLE', 'DEFAULT_UPDATE', 'INITIAL_UPDATE', 'HISTORICAL_UPDATE'].includes(webhook_code)) {
        await syncItem(item);
      } else if (webhook_type === 'ITEM' && ['ERROR', 'PENDING_EXPIRATION', 'PENDING_DISCONNECT'].includes(webhook_code)) {
        await db.from('plaid_items').update({ status: 'login_required', updated_at: new Date().toISOString() }).eq('id', item.id);
      } else if (webhook_type === 'ITEM' && webhook_code === 'LOGIN_REPAIRED') {
        await db.from('plaid_items').update({ status: 'ok', updated_at: new Date().toISOString() }).eq('id', item.id);
      }
    } catch (e) {
      console.error('webhook', plaidError(e));
    }
  });

  r.use(requireMember);

  r.get('/status', async (req, res, next) => {
    try {
      const { db } = clients();
      const [{ data: items }, { data: accounts }] = await Promise.all([
        db.from('plaid_items').select('id, institution, status, updated_at, created_at').order('created_at'),
        db.from('accounts').select('*'),
      ]);
      res.json({
        items: items || [],
        accounts: (accounts || []).map((a) => ({
          name: a.name, mask: a.mask, kind: a.kind, institution: a.institution || null,
          item_id: a.plaid_item_id || null,
          current_balance: a.current_balance, available_balance: a.available_balance, balance_updated_at: a.balance_updated_at,
          linked: !!a.plaid_account_id,
        })),
      });
    } catch (e) { next(e); }
  });

  r.post('/link-token', async (req, res) => {
    try {
      const { plaid, db } = clients();
      const base = {
        user: { client_user_id: 'scoffers-household' },
        client_name: 'Scoffers',
        country_codes: ['US'],
        language: 'en',
        redirect_uri: `${appUrl()}/oauth`,
        webhook: `${appUrl()}/api/plaid/webhook`,
      };
      let request;
      const mode = req.body?.mode;
      if (mode === 'update') {
        // Reconnect one specific bank (with only one connection, that one).
        let q = db.from('plaid_items').select('*').order('created_at').limit(1);
        if (req.body?.itemId) q = db.from('plaid_items').select('*').eq('id', req.body.itemId).limit(1);
        const { data: item } = await q.maybeSingle();
        if (!item) return res.status(400).json({ error: 'Nothing to reconnect yet' });
        request = { ...base, access_token: decrypt(item.access_token_encrypted) };
      } else if (mode === 'balance') {
        // Another bank's savings account, for its balance only. The picker shows savings accounts only.
        request = {
          ...base,
          products: ['transactions'],
          transactions: { days_requested: 30 },
          account_filters: { depository: { account_subtypes: ['savings', 'money market', 'cd'] } },
        };
      } else {
        request = { ...base, products: ['transactions'], transactions: { days_requested: 90 } };
      }
      const { data } = await plaid.linkTokenCreate(request);
      res.json({ link_token: data.link_token });
    } catch (e) {
      res.status(502).json({ error: plaidError(e) });
    }
  });

  r.post('/exchange', async (req, res) => {
    try {
      const { plaid, db } = clients();
      const publicToken = req.body?.public_token;
      if (!publicToken) return res.status(400).json({ error: 'Missing public token' });
      const { data: ex } = await plaid.itemPublicTokenExchange({ public_token: publicToken });
      const balanceOnly = req.body?.mode === 'balance';
      const institution = req.body?.institution || (balanceOnly ? 'Other bank' : 'Wells Fargo');

      const { data: item, error } = await db.from('plaid_items').upsert({
        item_id: ex.item_id,
        access_token_encrypted: encrypt(ex.access_token),
        institution,
        status: 'ok',
        updated_at: new Date().toISOString(),
      }, { onConflict: 'item_id' }).select('*').single();
      if (error) throw error;

      const { data: acc } = await plaid.accountsGet({ access_token: ex.access_token });
      const { data: ours } = await db.from('accounts').select('*');
      const matched = [], ignored = [];
      for (const a of acc.accounts) {
        if (balanceOnly) {
          // Reuse the row if this account was connected before; otherwise add it.
          const mine = ours.find((o) => o.kind === 'balance_only' && (o.plaid_account_id === a.account_id || (o.mask === a.mask && o.institution === institution)));
          const fields = {
            plaid_account_id: a.account_id, plaid_item_id: item.id, institution,
            current_balance: a.balances.current, available_balance: a.balances.available ?? a.balances.current,
            balance_updated_at: new Date().toISOString(),
          };
          if (mine) await db.from('accounts').update(fields).eq('id', mine.id);
          else {
            const { error: insErr } = await db.from('accounts').insert({ ...fields, name: a.official_name || a.name || 'Savings', mask: a.mask || '', kind: 'balance_only' });
            if (insErr) throw insErr;
          }
          matched.push(`${institution} …${a.mask}`);
          continue;
        }
        // Wells Fargo: match Plaid's accounts to our jar savings and checking by the last four digits.
        const mine = ours.find((o) => (o.kind === 'savings' || o.kind === 'checking') && o.mask === a.mask);
        if (mine) {
          await db.from('accounts').update({ plaid_account_id: a.account_id, plaid_item_id: item.id, institution }).eq('id', mine.id);
          matched.push(`${mine.name} …${a.mask}`);
        } else {
          ignored.push(`${a.name} …${a.mask}`);
        }
      }

      let sync = null;
      try { sync = await syncItem(item); } catch (e) { sync = { error: plaidError(e) }; }
      res.json({ matched, ignored, sync });
    } catch (e) {
      res.status(502).json({ error: plaidError(e) });
    }
  });

  r.post('/sync', async (req, res) => {
    try {
      res.json({ results: await syncAll({ live: true }) });
    } catch (e) {
      res.status(502).json({ error: plaidError(e) });
    }
  });

  r.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server' });
  });

  return r;
}
