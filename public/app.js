import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, JAR_DEPOSIT_DAYS } from './config.js';
import { whatsLeft, addDays, fundProgress, lastPaymentDate } from './whatsleft.js';

const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true },
});

const $app = document.getElementById('app');
const $tabs = document.getElementById('tabs');
const $sheet = document.getElementById('sheet');
const $toast = document.getElementById('toast');

let session = null;
let me = null; // { user_id, display_name }
let members = {}; // user_id -> display_name

/* ---------- helpers ---------- */

const fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = (n) => fmt.format(Number(n) || 0);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const parseAmount = (v) => {
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? round2(n) : NaN;
};

function localDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d, 12);
}
function today() {
  const t = new Date();
  return new Date(t.getFullYear(), t.getMonth(), t.getDate(), 12);
}
const monthYear = (iso) => localDate(iso).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
const shortDate = (ts) => new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

// Jar-funding deposits after today, up to and including the target date.
function depositsUntil(targetIso) {
  const end = localDate(targetIso);
  const now = today();
  let count = 0;
  const d = new Date(now.getFullYear(), now.getMonth(), 1, 12);
  while (d <= end) {
    for (const day of JAR_DEPOSIT_DAYS) {
      const dep = new Date(d.getFullYear(), d.getMonth(), day, 12);
      if (dep > now && dep <= end) count++;
    }
    d.setMonth(d.getMonth() + 1);
  }
  return count;
}

function nextDepositDate() {
  const now = today();
  for (let i = 0; i < 3; i++) {
    for (const day of JAR_DEPOSIT_DAYS) {
      const dep = new Date(now.getFullYear(), now.getMonth() + i, day, 12);
      if (dep > now) return dep;
    }
  }
  return null;
}

function toast(msg) {
  $toast.textContent = msg;
  $toast.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => ($toast.hidden = true), 2800);
}

function fail(err) {
  console.error(err);
  toast(err?.message || 'Something went wrong');
}

/* ---------- server (bank) ---------- */

async function api(path, body) {
  const { data } = await sb.auth.getSession();
  const res = await fetch(`/api/plaid${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${data.session?.access_token || ''}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Server error (${res.status})`);
  return json;
}

function loadPlaidScript() {
  if (window.Plaid) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
    s.onload = resolve;
    s.onerror = () => reject(new Error("Couldn't load the bank connector"));
    document.head.appendChild(s);
  });
}

function plaidHandlers(mode) {
  return {
    onSuccess: async (public_token, metadata) => {
      try {
        toast(mode === 'update' ? 'Reconnected, syncing…' : mode === 'balance' ? 'Connected, getting the balance…' : 'Connected, pulling transactions…');
        if (mode === 'update') await api('/sync', {});
        else {
          const r = await api('/exchange', { public_token, mode, institution: metadata?.institution?.name });
          toast(r.matched?.length ? `Linked ${r.matched.join(' and ')}` : 'Connected, but no matching accounts');
        }
      } catch (e) { fail(e); }
      try { localStorage.removeItem('scoffers_link'); } catch {}
      location.hash = '#/admin';
      route();
    },
    onExit: (err) => { if (err) toast(err.display_message || err.error_message || 'Bank connection closed'); },
  };
}

async function openPlaid(mode = 'new', itemId = null) {
  try {
    await loadPlaidScript();
    const { link_token } = await api('/link-token', { mode, itemId });
    // Wells Fargo signs in on its own site and sends you back to /oauth; keep the token for that trip.
    try { localStorage.setItem('scoffers_link', JSON.stringify({ token: link_token, mode })); } catch {}
    window.Plaid.create({ token: link_token, ...plaidHandlers(mode) }).open();
  } catch (e) { fail(e); }
}

async function resumePlaidOAuth() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('scoffers_link') || 'null'); } catch {}
  const receivedRedirectUri = location.href;
  history.replaceState(null, '', '/#/admin');
  if (!saved?.token) return toast('Bank sign-in came back, but this browser lost track of it. Try Connect again.');
  try {
    await loadPlaidScript();
    window.Plaid.create({ token: saved.token, receivedRedirectUri, ...plaidHandlers(saved.mode) }).open();
  } catch (e) { fail(e); }
}

const ago = (ts) => {
  if (!ts) return 'never';
  const m = Math.round((Date.now() - new Date(ts)) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} hr ago` : shortDate(ts);
};

/* ---------- data ---------- */

async function loadJars() {
  const [{ data, error }, { data: wd, error: e2 }] = await Promise.all([
    sb.from('jar_balances').select('*').eq('archived', false).order('sort_order'),
    sb.from('allocations').select('jar_id, amount').eq('kind', 'withdrawal'),
  ]);
  if (error) throw error;
  if (e2) throw e2;
  const spent = {};
  for (const w of wd || []) spent[w.jar_id] = (spent[w.jar_id] || 0) - Number(w.amount);
  return data.map((j) => ({
    ...j,
    balance: Number(j.balance),
    per_deposit: Number(j.per_deposit),
    spent: round2(spent[j.id] || 0),
  }));
}
async function loadAccounts() {
  const { data, error } = await sb.from('accounts').select('*');
  if (error) throw error;
  return data;
}
async function loadHolds() {
  const { data, error } = await sb.from('account_holds').select('*').order('due_date', { ascending: true, nullsFirst: false });
  if (error) return []; // before the database update, there are none
  return data;
}
async function loadFunds() {
  const [accounts, holds] = await Promise.all([loadAccounts(), loadHolds()]);
  return accounts.filter((a) => a.kind === 'balance_only').map((a) => {
    const h = holds.filter((x) => x.account_id === a.id);
    return { account: a, holds: h, p: fundProgress({ balance: a.available_balance ?? a.current_balance, holds: h, goal: a.goal_amount, goalDate: a.goal_date, today: todayIso() }) };
  });
}
async function loadFundingRule() {
  const { data, error } = await sb.from('transfer_rules').select('*').eq('action', 'split_jars').eq('active', true).maybeSingle();
  if (error) throw error;
  return data;
}

/* ---------- what's left ---------- */

function todayIso() {
  const t = new Date();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}
const fmtDay = (iso, opts = { month: 'short', day: 'numeric' }) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', opts);

async function loadSpending() {
  const accounts = await loadAccounts();
  const checking = accounts.find((a) => a.kind === 'checking');
  if (!checking) return null;
  const since = addDays(todayIso(), -60);
  const [tx, pl, pm, cov] = await Promise.all([
    sb.from('transactions').select('id, amount, date, name, pending, kind, needs_review').eq('account_id', checking.id).gte('date', since).order('date', { ascending: false }),
    sb.from('planned_items').select('*').eq('archived', false).order('due_date'),
    sb.from('planned_matches').select('planned_item_id, occurrence_date, transaction_id, status'),
    sb.from('jar_coverage').select('withdrawal_transaction_id, charge_transaction_id, amount'),
  ]);
  for (const r of [tx, pl, pm, cov]) if (r.error) throw r.error;
  const txns = tx.data.map((t) => ({ ...t, amount: Number(t.amount) }));
  const hasBalance = checking.current_balance != null;
  const w = whatsLeft({
    today: todayIso(),
    balance: Number(checking.current_balance || 0),
    available: checking.available_balance,
    txns,
    planned: pl.data,
    matches: pm.data,
    coverage: cov.data,
  });
  return { checking, hasBalance, linked: !!checking.plaid_account_id, txns, planned: pl.data, matches: pm.data, coverage: cov.data, w };
}

function donutSvg(w) {
  const segs = [
    { key: 'spent', value: w.spent, color: 'var(--seg-spent)' },
    { key: 'pending', value: w.pending, color: 'var(--seg-pending)' },
    { key: 'planned', value: w.planned, color: 'var(--seg-planned)' },
    { key: 'jar', value: w.waiting, color: 'var(--seg-jar)' },
    { key: 'left', value: w.left, color: 'var(--seg-left)' },
  ];
  const total = segs.reduce((s, x) => s + x.value, 0);
  const R = 74, C = 2 * Math.PI * R, GAP = total > 0 ? 2 : 0;
  let offset = 0;
  const arcs = total > 0 ? segs.filter((s) => s.value > 0).map((s) => {
    const len = Math.max(0, (s.value / total) * C - GAP);
    const a = `<circle cx="90" cy="90" r="${R}" fill="none" stroke="${s.color}" stroke-width="20"
      stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 90 90)"/>`;
    offset += (s.value / total) * C;
    return a;
  }).join('') : '';
  const over = w.over > 0;
  return `
    <svg viewBox="0 0 180 180" class="donut" role="img" aria-label="What's left: ${money(w.whatsLeft)}">
      <circle cx="90" cy="90" r="${R}" fill="none" stroke="var(--bar-track)" stroke-width="20"/>
      ${arcs}
      <text x="90" y="86" text-anchor="middle" class="donut-num ${over ? 'is-over' : ''}">${over ? '−' : ''}${money(Math.abs(w.whatsLeft))}</text>
      <text x="90" y="108" text-anchor="middle" class="donut-label">${over ? 'over' : 'left to spend'}</text>
    </svg>`;
}

function whatsLeftCard(s) {
  const { w } = s;
  const p = w.period;
  const legend = [
    ['spent', 'Spent', w.spent],
    ['pending', 'Pending', w.pending],
    ['planned', 'Planned', w.planned],
    ...(w.waiting > 0 ? [['jar', 'Jar money', w.waiting]] : []),
    ['left', 'Left', w.left],
  ];
  return `
    <a class="card wl" href="#/spending">
      <div class="row"><h3 style="font-size:18px">What's Left</h3>
        <span class="muted small">${fmtDay(p.start)}–${fmtDay(p.end, { day: 'numeric' })} · ${p.daysLeft} day${p.daysLeft === 1 ? '' : 's'} left</span></div>
      <div class="wl-body">
        ${donutSvg(w)}
        <div class="legend">
          ${legend.map(([k, label, v]) => `<div class="lg"><i style="background:var(--seg-${k})"></i><span>${label}</span><b>${money(v)}</b></div>`).join('')}
        </div>
      </div>
      <p class="muted small" style="margin:8px 0 0">${w.whatsLeft > 0 ? `About ${money(w.perDay)} a day.` : 'Nothing left for this period.'}${w.nextCommitted ? ` ${money(w.nextCommitted)} already planned for next period.` : ''}${s.linked ? '' : ' (Balance typed in by hand until the bank is connected.)'}</p>
    </a>`;
}

/* ---------- jar status ---------- */

function jarStatus(j) {
  if (j.mode === 'stash') {
    return { left: j.is_catch_all ? 'Catch-all for anything unlabeled' : j.per_deposit > 0 ? `+${money(j.per_deposit)} each deposit` : 'Just stashing', pill: null };
  }
  if (j.mode === 'fill_spend') {
    return {
      left: j.per_deposit > 0 ? `+${money(j.per_deposit)} each deposit` : 'No regular allotment',
      pill: { cls: 'gold', text: `${money(j.balance)} ready` },
    };
  }
  // goal: progress counts what's in the jar plus what's already been spent from it
  const target = Number(j.target_amount);
  const saved = round2(j.balance + j.spent);
  const pct = target > 0 ? Math.min(100, Math.max(0, (saved / target) * 100)) : 0;
  const left = `${money(saved)} saved of ${money(target)} · by ${monthYear(j.target_date)}`;
  if (saved >= target) return { left, pct, pill: { cls: 'good', text: 'Funded 🎉' } };
  const n = depositsUntil(j.target_date);
  const short = target - saved;
  if (n === 0) return { left, pct, pill: { cls: 'warn', text: `${money(short)} short` } };
  const need = short / n;
  if (j.per_deposit + 0.005 >= need) return { left, pct, pill: { cls: 'good', text: 'On track' } };
  return { left, pct, pill: { cls: 'warn', text: `Needs ${money(need)}/deposit` } };
}

function jarCard(j) {
  const s = jarStatus(j);
  return `
    <a class="card jar" href="#/jar/${j.id}">
      <div class="top">
        <div class="emoji" aria-hidden="true">${esc(j.emoji || '🫙')}</div>
        <div class="name">${esc(j.name)}</div>
        <div class="bal">${money(j.balance)}</div>
      </div>
      ${s.pct !== undefined ? `<div class="bar" aria-hidden="true"><span style="width:${s.pct.toFixed(1)}%"></span></div>` : ''}
      <div class="status">
        <span class="muted">${esc(s.left)}</span>
        ${s.pill ? `<span class="pill ${s.pill.cls}">${esc(s.pill.text)}</span>` : ''}
      </div>
    </a>`;
}

/* ---------- views ---------- */

function renderLogin(message = '') {
  $tabs.hidden = true;
  $app.innerHTML = `
    <section class="login">
      <div class="brand">
        <img class="logo" src="/icons/logo-256.png" alt="" width="112" height="112">
        <h1>Scoffers</h1>
        <div class="muted display" style="font-weight:500;font-style:italic">the Saunders Coffers</div>
      </div>
      <form id="login" class="card">
        <div class="field"><label for="email">Email</label>
          <input id="email" type="email" autocomplete="username" required></div>
        <div class="field"><label for="pw">Password</label>
          <input id="pw" type="password" autocomplete="current-password" required></div>
        <button class="btn primary block" type="submit">Open the coffers</button>
        ${message ? `<div class="error">${esc(message)}</div>` : ''}
      </form>
    </section>`;
  document.getElementById('login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    const { error } = await sb.auth.signInWithPassword({
      email: document.getElementById('email').value.trim(),
      password: document.getElementById('pw').value,
    });
    if (error) renderLogin("That email and password didn't match.");
  });
}

// "In the jars" card + the check that jars match Joint Savings. Shown on the Jars page.
function jarsSummary(jars, accounts, rule, inboxCount) {
  const total = round2(jars.reduce((s, j) => s + j.balance, 0));
  const savings = accounts.find((a) => a.kind === 'savings');
  const linked = !!savings?.plaid_account_id;
  // Wells Fargo's "available" includes today's pending transfers, which the jars already count.
  const bankBal = savings ? (savings.available_balance ?? savings.current_balance) : null;
  const next = nextDepositDate();
  const fundAmt = rule ? Number(rule.amount) : null;
  let recon = '';
  if (bankBal == null) {
    recon = `<div class="banner info">Connect Wells Fargo in <a href="#/admin">Admin</a> (or type in the Joint Savings balance) so Scoffers can check the jars match the bank.</div>`;
  } else {
    const diff = round2(Number(bankBal) - total);
    if (Math.abs(diff) < 0.005) {
      recon = `<div class="banner ok">✓ Jars match Joint Savings to the penny.</div>`;
    } else if (diff > 0) {
      // The gap holds a jar funding (maybe on top of an older difference): split the funding the
      // normal way and leave the older difference exactly as it was, to sort out separately.
      const holdsFunding = fundAmt != null && diff - fundAmt > -0.005;
      const otherGap = holdsFunding ? round2(diff - fundAmt) : 0;
      recon = `<div class="banner warn">Joint Savings shows ${money(bankBal)}; the jars hold ${money(total)}. ${money(diff)} isn't in a jar yet.${holdsFunding && otherGap > 0.004 ? ` That looks like the ${money(fundAmt)} jar funding plus ${money(otherGap)} that was already off.` : ''}
        <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">
          ${holdsFunding ? `<button class="btn gold" id="split-gap">Split ${money(fundAmt)} across the jars${otherGap > 0.004 ? ` (leaves ${money(otherGap)} off)` : ''}</button>` : ''}
          <button class="btn ${holdsFunding ? '' : 'gold'}" id="sweep">Put it in Loose Change</button>
        </div></div>`;
    } else {
      const small = -diff <= 25;
      recon = `<div class="banner warn">The jars hold ${money(-diff)} more than Joint Savings shows (${money(bankBal)}). ${inboxCount ? `Check the <a href="#/inbox">Inbox</a>: a withdrawal probably still needs a jar.` : small ? 'Probably a small fee or rounding from the switch.' : 'A withdrawal probably still needs a jar.'}
        ${small ? `<div style="margin-top:8px"><button class="btn gold" id="trim">Take ${money(-diff)} from Loose Change to match</button></div>` : ''}</div>`;
    }
  }
  const html = `
    <section class="card hero">
      <div class="label">In the jars · Joint Savings …${esc(savings?.mask || '0810')}</div>
      <div class="big">${money(total)}</div>
      <div class="meta">${jars.length} jars${next ? ` · next ${rule ? money(rule.amount) + ' split' : 'funding'} ${next.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}` : ''}${linked ? ` · synced ${ago(savings.balance_updated_at)}` : ''}</div>
    </section>
    ${recon}`;
  const wire = () => {
  document.getElementById('sweep')?.addEventListener('click', async () => {
    const catchAll = jars.find((j) => j.is_catch_all);
    const diff = round2(Number(bankBal) - total);
    const { error } = await sb.from('allocations').insert({ jar_id: catchAll.id, amount: diff, kind: 'adjustment', note: 'Matched to Wells Fargo balance' });
    if (error) return fail(error);
    toast(`${money(diff)} added to ${catchAll.name}`);
    route();
  });
  document.getElementById('trim')?.addEventListener('click', async () => {
    const catchAll = jars.find((j) => j.is_catch_all);
    const diff = round2(Number(bankBal) - total);
    const { error } = await sb.from('allocations').insert({ jar_id: catchAll.id, amount: diff, kind: 'adjustment', note: 'Matched to Wells Fargo balance' });
    if (error) return fail(error);
    toast('Jars now match Joint Savings ✓');
    route();
  });
  document.getElementById('split-gap')?.addEventListener('click', async () => {
    // Same note the bank sync looks for, so when this deposit arrives from Wells Fargo it's linked, not split again.
    const { data, error } = await sb.rpc('jar_record_deposit', { p_amount: fundAmt, p_note: 'Jar funding (matched to bank)' });
    if (error) return fail(error);
    toast(data === 'split' ? `${money(fundAmt)} split across the jars` : `${money(fundAmt)} added to Loose Change`);
    route();
  });
  };
  return { html, wire };
}

async function renderHome() {
  const [jars, inboxCount, spending, funds] = await Promise.all([loadJars(), countInbox(), loadSpending(), loadFunds()]);
  const total = round2(jars.reduce((s, j) => s + j.balance, 0));
  const inboxBanner = inboxCount
    ? `<a class="banner info" href="#/inbox" style="display:block;text-decoration:none">📬 ${inboxCount} ${inboxCount === 1 ? 'thing needs' : 'things need'} a look. Tap to sort.</a>`
    : '';
  let checkingHero = '';
  if (spending?.hasBalance) {
    const c = spending.checking, w = spending.w;
    checkingHero = `
      <a class="card hero" href="#/spending" style="display:block;text-decoration:none">
        <div class="label">Checking · ${esc(c.name)} …${esc(c.mask)}</div>
        <div class="big">${money(c.available_balance ?? c.current_balance)}</div>
        <div class="meta">What's Left ${w.over > 0 ? `−${money(w.over)}` : money(w.whatsLeft)} · ${w.period.daysLeft} day${w.period.daysLeft === 1 ? '' : 's'} left${spending.linked ? ` · synced ${ago(c.balance_updated_at)}` : ''}</div>
      </a>`;
  }
  $app.innerHTML = `
    <header class="masthead">
      <h1>Scoffers</h1>
      <div class="sub">the Saunders Coffers · hi, ${esc(me.display_name)}</div>
    </header>
    ${checkingHero}
    ${spending?.linked ? `<button class="btn link" id="home-sync" style="margin:-4px 0 8px">↻ Refresh from ${funds.length ? 'the banks' : 'Wells Fargo'}</button>` : ''}
    ${inboxBanner}
    ${spending?.hasBalance ? whatsLeftCard(spending) : `
    <section class="card">
      <div class="row"><h3 style="font-size:18px">What's Left</h3><span class="pill plain">Needs the bank</span></div>
      <p class="muted small" style="margin:6px 0 0">Your variable-spend number for the pay period shows up here once Wells Fargo is connected in <a href="#/admin">Admin</a>.</p>
    </section>`}
    ${funds.map(fundCard).join('')}
    <div class="row" style="margin:18px 0 10px"><h2 style="font-size:20px">Jars <span class="muted" style="font-family:Inter,sans-serif;font-size:15px;font-weight:500">${money(total)}</span></h2><a href="#/jars" class="muted small">See all</a></div>
    ${jars.slice(0, 4).map(jarCard).join('')}
  `;
  document.getElementById('home-sync')?.addEventListener('click', (e) => refreshFromBank(e.target));
  autoSync(spending?.checking);
}

// The server can fall asleep when nobody's using the app, so its every-4-hours sync may not run.
// Opening Scoffers checks the banks if the last update is over an hour old.
let autoSyncing = false, autoSyncTried = 0;
async function autoSync(checking) {
  if (autoSyncing || !checking?.plaid_account_id || Date.now() - autoSyncTried < 10 * 60 * 1000) return;
  const last = checking.balance_updated_at ? new Date(checking.balance_updated_at) : null;
  if (last && Date.now() - last < 60 * 60 * 1000) return;
  autoSyncing = true;
  autoSyncTried = Date.now();
  try {
    const { results } = await api('/sync', {});
    const stuck = results.filter((r) => r.error);
    if (stuck.length) toast(`${stuck.map((r) => r.institution || 'A bank').join(' and ')} needs you to sign in again. Admin → Banks.`);
    if ((location.hash || '#/home').startsWith('#/home')) route();
  } catch (e) {
    console.warn('auto sync', e.message);
  } finally {
    autoSyncing = false;
  }
}

async function refreshFromBank(btn) {
  btn.disabled = true;
  btn.textContent = 'Checking the bank…';
  try {
    const { results } = await api('/sync', {});
    const errs = results.filter((r) => r.error);
    if (errs.length && errs.length === results.length) throw new Error(errs[0].error);
    const added = results.reduce((s, r) => s + (r.added || 0), 0);
    if (errs.length) toast(`${errs.map((r) => r.institution || 'A bank').join(', ')} needs attention. See Admin.`);
    else toast(added ? `${added} new transaction${added === 1 ? '' : 's'}` : 'Balance updated. New transactions can take a few minutes.');
  } catch (err) { fail(err); }
  route();
  // Plaid finishes checking the bank a minute or two later; look again.
  setTimeout(() => { if ((location.hash || '#/home').startsWith('#/home')) route(); }, 90000);
}

async function renderSpending() {
  const s = await loadSpending();
  if (!s?.hasBalance) {
    $app.innerHTML = `<div class="page-title"><h1>Spending</h1></div>
      <div class="card"><p class="muted" style="margin:0">Connect Wells Fargo in <a href="#/admin">Admin</a> to see what's left for the pay period.</p></div>`;
    return;
  }
  const { w } = s;
  const p = w.period;
  const jarName = Object.fromEntries((await loadJars()).map((j) => [j.id, j.name]));
  const plannedRow = (x, next = false) => {
    const status = x.paid ? '<span class="pill good">Paid ✓</span>' : x.pendingPay ? '<span class="pill gold">Pending</span>' : x.overdue ? '<span class="pill warn">Overdue</span>' : next ? '<span class="pill plain">Next period</span>' : '<span class="pill gold">Held</span>';
    return `
      <button class="item planned-row" data-item="${x.item.id}" data-date="${x.date}" data-paid="${x.paid}">
        <div style="min-width:0;text-align:left">
          <div style="font-weight:600">${esc(x.item.name)} ${x.item.recurrence !== 'one_time' ? `<span class="muted" title="${x.item.recurrence === 'per_period' ? 'Each period' : 'Repeats monthly'}">↻</span>` : ''}</div>
          <div class="muted small">${fmtDay(x.date, { weekday: 'short', month: 'short', day: 'numeric' })}${x.item.recurrence === 'monthly' && x.item.end_date ? ` · through ${fmtDay(x.item.end_date, { month: 'short', year: 'numeric' })}` : ''}${x.item.recurrence === 'per_period' && x.item.end_date ? ` · each period through ${fmtDay(x.item.end_date, { month: 'short', day: 'numeric' })}` : ''}${x.item.jar_id && jarName[x.item.jar_id] ? ` · to ${esc(jarName[x.item.jar_id])}` : ''}</div>
        </div>
        <div style="text-align:right"><div class="amt-out">${money(x.amount)}</div>${status}</div>
      </button>`;
  };
  const inPeriod = s.txns.filter((t) => t.pending || (t.date >= p.start && t.date <= p.end));
  const covered = new Set(s.coverage.map((c) => c.charge_transaction_id));
  const tag = (t) => t.pending ? '<span class="pill gold">Pending</span>'
    : covered.has(t.id) ? '<span class="pill good">Jar paid</span>'
    : t.kind === 'variable_deposit' ? '<span class="pill plain">Pay-period deposit</span>'
    : t.kind === 'jar_withdrawal' ? '<span class="pill plain">From a jar</span>'
    : t.kind === 'sweep' ? '<span class="pill plain">To savings</span>' : '';

  $app.innerHTML = `
    <div class="page-title"><h1>Spending</h1><span class="muted small">${fmtDay(p.start)}–${fmtDay(p.end, { day: 'numeric' })}</span></div>
    ${whatsLeftCard(s)}
    ${w.waiting > 0 ? `<a class="banner info" href="#/inbox" style="display:block;text-decoration:none">${money(w.waiting)} came over from a jar and is being held until you say what it paid for. Tap to link it.</a>` : ''}

    <div class="row" style="margin:18px 0 8px"><h2 style="font-size:20px">Planned</h2>
      <button class="btn" id="add-planned">＋ Planned item</button></div>
    <section class="card history">
      ${w.plannedList.length ? w.plannedList.map((x) => plannedRow(x)).join('') : '<p class="muted small" style="margin:0">Nothing planned this period. Add the toll bill, a camp payment, anything you know is coming.</p>'}
    </section>
    ${w.nextList.length ? `
      <h3 style="font-size:16px;margin:14px 0 8px" class="muted">Next period · ${money(w.nextCommitted)} planned</h3>
      <section class="card history">${w.nextList.map((x) => plannedRow(x, true)).join('')}</section>` : ''}

    <h2 style="font-size:20px;margin:18px 0 8px">This period</h2>
    <section class="card history">
      ${inPeriod.length ? inPeriod.map((t) => `
        <div class="item">
          <div style="min-width:0">
            <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.name)}</div>
            <div class="muted small">${fmtDay(t.date)} ${tag(t)}</div>
          </div>
          <div class="${t.amount >= 0 ? 'amt-in' : 'amt-out'}">${t.amount >= 0 ? '+' : '−'}${money(Math.abs(t.amount))}</div>
        </div>`).join('') : '<p class="muted small" style="margin:0">No transactions yet this period.</p>'}
    </section>
  `;

  document.getElementById('add-planned').onclick = () => plannedSheet();
  $app.querySelectorAll('.planned-row').forEach((b) => b.addEventListener('click', () => {
    const item = s.planned.find((i) => i.id === b.dataset.item);
    plannedActions(item, b.dataset.date, b.dataset.paid === 'true');
  }));
}

async function plannedSheet() {
  const today = todayIso();
  const jars = await loadJars();
  $sheet.innerHTML = `
    <form class="inner">
      <h2>Planned item</h2>
      <p class="muted small" style="margin:-6px 0 12px">Money you know is coming out of checking. It's held from What's Left in the period it's due.</p>
      <div class="field"><label for="p-name">What</label><input id="p-name" required placeholder="Toll bill" autocomplete="off"></div>
      <div class="grid2 field">
        <div><label for="p-amt">Amount</label><input id="p-amt" inputmode="decimal" required placeholder="$0.00"></div>
        <div><label for="p-date">Due</label><input id="p-date" type="date" required value="${today}"></div>
      </div>
      <div class="grid2 field">
        <div><label for="p-repeat">Repeats</label>
          <select id="p-repeat">
            <option value="one_time">Doesn't repeat</option>
            <option value="monthly">Monthly</option>
            <option value="per_period">Each period</option>
          </select></div>
        <div id="p-repeat-box" hidden><label for="p-count">How many times?</label><input id="p-count" inputmode="numeric" value="3"></div>
      </div>
      <p class="muted small" id="p-repeat-note" style="margin:-6px 0 12px" hidden></p>
      <div class="field"><label for="p-jar">Moving it to a jar? (optional)</label>
        <select id="p-jar"><option value="">No, it's spending</option>${jars.filter((j) => !j.is_catch_all).map((j) => `<option value="${j.id}">${esc(j.emoji || '')} ${esc(j.name)}</option>`).join('')}</select>
        <p class="muted small" style="margin:4px 0 0">When it arrives in Joint Savings, it goes straight into this jar instead of Loose Change.</p></div>
      <div class="field"><label for="p-hint">Shows on the bank as (optional)</label><input id="p-hint" placeholder="e.g. NTTA" autocomplete="off">
        <p class="muted small" style="margin:4px 0 0">With this, Scoffers checks it off when a close amount posts. Without it, only an exact amount matches.</p></div>
      <div class="error" id="p-err" hidden></div>
      <div class="btns"><button class="btn" type="button" id="s-cancel">Cancel</button><button class="btn primary" type="submit">Add</button></div>
    </form>`;
  $sheet.showModal();
  const $ = (id) => $sheet.querySelector(id);
  const showRepeat = () => {
    const r = $('#p-repeat').value;
    $('#p-repeat-box').hidden = r === 'one_time';
    const note = $('#p-repeat-note');
    note.hidden = r === 'one_time';
    note.textContent = r === 'per_period' ? 'First on the due date, then at the start of each pay period (the 1st and 15th).' : 'Same day each month.';
  };
  $('#p-repeat').onchange = showRepeat;
  $('#s-cancel').onclick = () => $sheet.close();
  $sheet.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const err = $('#p-err');
    const amount = parseAmount($('#p-amt').value);
    const due = $('#p-date').value;
    const recurrence = $('#p-repeat').value;
    const count = parseInt($('#p-count').value, 10);
    if (!(amount > 0)) { err.textContent = 'Enter an amount above $0.'; err.hidden = false; return; }
    if (recurrence !== 'one_time' && !(count >= 1 && count <= 120)) { err.textContent = 'Enter how many times (1–120).'; err.hidden = false; return; }
    const checking = (await loadAccounts()).find((a) => a.kind === 'checking');
    const end_date = recurrence === 'one_time' ? null : lastPaymentDate(recurrence, due, count);
    const { error } = await sb.from('planned_items').insert({
      account_id: checking.id, name: $('#p-name').value.trim(), amount, due_date: due,
      recurrence, end_date, merchant_hint: $('#p-hint').value.trim() || null, jar_id: $('#p-jar').value || null,
    });
    if (error) { err.textContent = error.message; err.hidden = false; return; }
    $sheet.close();
    toast('Planned ✓');
    route();
  };
  setTimeout(() => $('#p-name').focus(), 50);
}

function plannedActions(item, date, paid) {
  $sheet.innerHTML = `
    <div class="inner">
      <h2>${esc(item.name)}</h2>
      <p class="muted small" style="margin:-6px 0 14px">${money(item.amount)} due ${fmtDay(date, { weekday: 'long', month: 'long', day: 'numeric' })}${item.recurrence === 'monthly' ? ' · repeats monthly' : item.recurrence === 'per_period' ? ' · each period' : ''}</p>
      <div class="stack">
        ${paid ? `<button class="btn block" data-a="unpay">Mark as not paid</button>` : `
          <button class="btn primary block" data-a="paid">Mark paid</button>
          <button class="btn block" data-a="skip">Skip this one</button>`}
        <button class="btn block" data-a="delete">Delete${item.recurrence !== 'one_time' ? ' all payments' : ''}</button>
        <button class="btn link block" data-a="close">Close</button>
      </div>
    </div>`;
  $sheet.showModal();
  $sheet.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', async () => {
    const a = b.dataset.a;
    let error = null;
    if (a === 'paid' || a === 'skip') ({ error } = await sb.from('planned_matches').insert({ planned_item_id: item.id, occurrence_date: date, status: a === 'paid' ? 'paid' : 'skipped' }));
    if (a === 'unpay') ({ error } = await sb.from('planned_matches').delete().eq('planned_item_id', item.id).eq('occurrence_date', date));
    if (a === 'delete') {
      if (!confirm(`Delete ${item.name}?`)) return;
      ({ error } = await sb.from('planned_items').update({ archived: true }).eq('id', item.id));
    }
    $sheet.close();
    if (error) return fail(error);
    if (a !== 'close') route();
  }));
}

async function countInbox() {
  const { count, error } = await sb.from('transactions').select('id', { count: 'exact', head: true }).eq('needs_review', true);
  if (error) throw error;
  return count || 0;
}

async function renderInbox() {
  const [jars, { data: txns, error }, accounts] = await Promise.all([
    loadJars(),
    sb.from('transactions').select('id, amount, date, name, kind, account_id, pending').eq('needs_review', true).order('date', { ascending: false }),
    loadAccounts(),
  ]);
  if (error) throw error;
  const kindOf = Object.fromEntries(accounts.map((a) => [a.id, a.kind]));
  const catchAll = jars.find((j) => j.is_catch_all);

  // For jar money that landed in checking: recent charges it might have paid for.
  const needsCover = txns.some((t) => kindOf[t.account_id] === 'checking' && t.kind === 'jar_withdrawal' && Number(t.amount) > 0);
  let charges = [], coverage = [];
  if (needsCover) {
    const checking = accounts.find((a) => a.kind === 'checking');
    const [ch, cv] = await Promise.all([
      sb.from('transactions').select('id, amount, date, name, pending').eq('account_id', checking.id).eq('kind', 'regular')
        .lt('amount', 0).gte('date', addDays(todayIso(), -30)).order('date', { ascending: false }),
      sb.from('jar_coverage').select('withdrawal_transaction_id, charge_transaction_id, amount'),
    ]);
    if (ch.error) throw ch.error;
    if (cv.error) throw cv.error;
    coverage = cv.data;
    const usedOnCharge = {};
    for (const c of coverage) usedOnCharge[c.charge_transaction_id] = (usedOnCharge[c.charge_transaction_id] || 0) + Number(c.amount);
    charges = ch.data.map((c) => ({ ...c, open: round2(-Number(c.amount) - (usedOnCharge[c.id] || 0)) })).filter((c) => c.open > 0.004);
  }
  const remainingOf = (t) => round2(Number(t.amount) - coverage.filter((c) => c.withdrawal_transaction_id === t.id).reduce((s, c) => s + Number(c.amount), 0));
  const coverCard = (t) => `
    <form class="card inbox-item" data-id="${t.id}" data-mode="cover" data-remaining="${remainingOf(t)}">
      <div class="row">
        <div style="min-width:0"><div style="font-weight:600">${esc(t.name)}</div>
          <div class="muted small">${shortDate(t.date + 'T12:00:00')} · Checking${t.pending ? ' · pending' : ''}</div></div>
        <div class="amt-in" style="font-size:18px">+${money(t.amount)}</div>
      </div>
      <p class="muted small" style="margin:10px 0 8px">Jar money arrived. Tick what it paid for so those charges don't come out of What's Left.${remainingOf(t) < Number(t.amount) ? ` ${money(remainingOf(t))} still unlinked.` : ''}</p>
      <div class="checks">
        ${charges.length ? charges.map((c) => `<label class="check"><input type="checkbox" name="charge" value="${c.id}" data-open="${c.open}">
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.name)} <span class="muted small">${shortDate(c.date + 'T12:00:00')}${c.pending ? ' · pending' : ''}</span></span>
          <b>${money(c.open)}</b></label>`).join('') : '<p class="muted small">No recent charges to link yet.</p>'}
      </div>
      <div class="grid2" style="margin-top:10px">
        <button class="btn primary" type="submit" ${charges.length ? '' : 'disabled'}>Link</button>
        <button class="btn" type="button" data-release>Just spending money</button>
      </div>
    </form>`;
  const opts = (sel) => jars.map((j) => `<option value="${j.id}" ${j.id === sel ? 'selected' : ''}>${esc(j.emoji || '')} ${esc(j.name)} (${money(j.balance)})</option>`).join('');

  const card = (t) => {
    const out = Number(t.amount) < 0;
    const isSavings = kindOf[t.account_id] === 'savings';
    let question, button, sel;
    if (isSavings && out) { question = 'Left Joint Savings. Which jar paid for it?'; button = 'Take from jar'; sel = null; }
    else if (isSavings) { question = `Landed in ${catchAll.name}. Want it in a jar?`; button = 'Label it'; sel = catchAll.id; }
    else { question = 'Needs a look.'; button = null; }
    return `
      <form class="card inbox-item" data-id="${t.id}" data-mode="${isSavings && out ? 'withdrawal' : isSavings ? 'deposit' : 'other'}">
        <div class="row">
          <div style="min-width:0"><div style="font-weight:600;overflow:hidden;text-overflow:ellipsis">${esc(t.name)}</div>
            <div class="muted small">${shortDate(t.date + 'T12:00:00')} · ${isSavings ? 'Joint Savings' : 'Checking'}${t.pending ? ' · <span class="pill gold">Pending</span>' : ''}</div></div>
          <div class="${out ? 'amt-out' : 'amt-in'}" style="font-size:18px">${out ? '−' : '+'}${money(Math.abs(t.amount))}</div>
        </div>
        <p class="muted small" style="margin:10px 0 8px">${question}</p>
        ${button ? `<div class="field"><select name="jar">${out ? '<option value="" disabled selected>Pick a jar…</option>' : ''}${opts(sel)}</select></div>` : ''}
        <div class="grid2">
          ${button ? `<button class="btn primary" type="submit">${button}</button>` : ''}
          <button class="btn" type="button" data-dismiss>${button ? 'Not a jar thing' : 'Got it'}</button>
        </div>
      </form>`;
  };

  $app.innerHTML = `
    <div class="page-title"><h1>Inbox</h1><span class="muted">${txns.length || ''}</span></div>
    ${txns.length ? txns.map((t) => (kindOf[t.account_id] === 'checking' && t.kind === 'jar_withdrawal' && Number(t.amount) > 0 ? coverCard(t) : card(t))).join('') : `<div class="card" style="text-align:center"><div style="font-size:40px">🧘‍♀️</div><p class="muted">All sorted. Nothing needs a jar right now.</p></div>`}
  `;

  $app.querySelectorAll('form.inbox-item[data-mode=cover]').forEach((f) => {
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      let remaining = Number(f.dataset.remaining);
      const rows = [];
      for (const cb of f.querySelectorAll('[name=charge]:checked')) {
        if (remaining <= 0.004) break;
        const amt = round2(Math.min(Number(cb.dataset.open), remaining));
        rows.push({ withdrawal_transaction_id: f.dataset.id, charge_transaction_id: cb.value, amount: amt });
        remaining = round2(remaining - amt);
      }
      if (!rows.length) return toast('Tick at least one charge');
      const { error } = await sb.from('jar_coverage').insert(rows);
      if (error) return fail(error);
      if (remaining <= 0.004) await sb.rpc('inbox_dismiss', { p_txn: f.dataset.id });
      toast(remaining > 0.004 ? `Linked. ${money(remaining)} still waiting.` : 'Linked ✓');
      route();
    });
    f.querySelector('[data-release]').addEventListener('click', async () => {
      // Not tied to specific charges: it simply becomes spending money.
      const { error } = await sb.from('transactions').update({ kind: 'other_transfer', needs_review: false }).eq('id', f.dataset.id);
      if (error) return fail(error);
      route();
    });
  });

  $app.querySelectorAll('form.inbox-item:not([data-mode=cover])').forEach((f) => {
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const jar = f.querySelector('[name=jar]')?.value;
      if (!jar) return toast('Pick a jar first');
      const fn = f.dataset.mode === 'withdrawal' ? 'inbox_assign_withdrawal' : 'inbox_label_deposit';
      const { error } = await sb.rpc(fn, { p_txn: f.dataset.id, p_jar: jar });
      if (error) return fail(error);
      toast('Sorted ✓');
      route();
    });
    f.querySelector('[data-dismiss]').addEventListener('click', async () => {
      if (f.dataset.mode === 'withdrawal' && !confirm('Skip assigning a jar? The jars will stop matching the bank by this amount.')) return;
      const { error } = await sb.rpc('inbox_dismiss', { p_txn: f.dataset.id });
      if (error) return fail(error);
      route();
    });
  });
}

async function renderJars() {
  const [jars, accounts, rule, inboxCount] = await Promise.all([loadJars(), loadAccounts(), loadFundingRule(), countInbox()]);
  const summary = jarsSummary(jars, accounts, rule, inboxCount);
  $app.innerHTML = `
    <div class="page-title"><h1>Jars</h1><button class="btn" id="reorder">↕ Reorder</button></div>
    ${summary.html}
    ${jars.map((j, i) => (i === 4 ? '<p class="muted small" style="margin:14px 0 8px">Not on Home</p>' : '') + jarCard(j)).join('')}
  `;
  summary.wire();
  document.getElementById('reorder').onclick = () => renderReorder(jars);
}

// Move jars up and down; the top 4 are the ones on Home.
function renderReorder(jars) {
  const order = [...jars];
  const draw = () => {
    $app.innerHTML = `
      <div class="page-title"><h1>Reorder jars</h1></div>
      <p class="muted small" style="margin:-6px 0 12px">The top 4 show on Home.</p>
      <section class="card reorder">
        ${order.map((j, i) => `
          ${i === 4 ? '<div class="reorder-cut">Below here: Jars page only</div>' : ''}
          <div class="reorder-row">
            <span class="emoji" aria-hidden="true">${esc(j.emoji || '🫙')}</span>
            <span class="name"><span class="txt">${esc(j.name)}</span>${i < 4 ? '<span class="pill good">Home</span>' : ''}</span>
            <button class="btn" data-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(j.name)} up">↑</button>
            <button class="btn" data-down="${i}" ${i === order.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(j.name)} down">↓</button>
          </div>`).join('')}
      </section>
      <div class="grid2">
        <button class="btn" id="r-cancel">Cancel</button>
        <button class="btn primary" id="r-save">Save order</button>
      </div>`;
    const swap = (a, b) => { [order[a], order[b]] = [order[b], order[a]]; draw(); };
    $app.querySelectorAll('[data-up]').forEach((b) => (b.onclick = () => swap(+b.dataset.up, +b.dataset.up - 1)));
    $app.querySelectorAll('[data-down]').forEach((b) => (b.onclick = () => swap(+b.dataset.down, +b.dataset.down + 1)));
    document.getElementById('r-cancel').onclick = () => route();
    document.getElementById('r-save').onclick = async (e) => {
      e.target.disabled = true;
      const changed = order.map((j, i) => ({ j, i })).filter(({ j, i }) => j.sort_order !== i);
      const results = await Promise.all(changed.map(({ j, i }) => sb.from('jars').update({ sort_order: i }).eq('id', j.id)));
      const err = results.find((r) => r.error);
      if (err) return fail(err.error);
      toast('Order saved');
      route();
    };
  };
  draw();
}

async function renderJar(id) {
  const jars = await loadJars();
  const j = jars.find((x) => x.id === id);
  if (!j) {
    $app.innerHTML = `<a class="back" href="#/jars">‹ Jars</a><div class="card">That jar isn't here anymore.</div>`;
    return;
  }
  const { data: history, error } = await sb
    .from('allocations')
    .select('id, amount, kind, note, created_at, created_by')
    .eq('jar_id', id)
    .order('created_at', { ascending: false })
    .limit(60);
  if (error) throw error;

  const s = jarStatus(j);
  const catchAll = jars.find((x) => x.is_catch_all);
  const kindLabel = { opening: 'Starting balance', auto_split: 'Jar funding', manual: 'Added', withdrawal: 'Withdrawn', move: 'Moved', adjustment: 'Matched to bank' };

  $app.innerHTML = `
    <a class="back" href="#/jars">‹ Jars</a>
    <section class="card">
      <div class="row"><h1 style="font-size:24px">${esc(j.emoji || '🫙')} ${esc(j.name)}</h1></div>
      <div class="detail-bal">${money(j.balance)}</div>
      ${s.pct !== undefined ? `<div class="bar" aria-hidden="true"><span style="width:${s.pct.toFixed(1)}%"></span></div>` : ''}
      <div class="status jar" style="margin-top:10px;display:flex;justify-content:space-between;gap:8px;font-size:14px">
        <span class="muted">${esc(s.left)}</span>
        ${s.pill ? `<span class="pill ${s.pill.cls}">${esc(s.pill.text)}</span>` : ''}
      </div>
      ${j.cap_amount != null ? (() => {
        const cap = Number(j.cap_amount);
        const to = jars.find((x) => x.id === j.overflow_jar_id) || catchAll;
        const full = j.balance + 0.005 >= cap;
        return `<div class="muted small" style="margin-top:6px">${full
          ? `Full at its ${money(cap)} cap · each deposit's ${money(j.per_deposit)} goes to ${esc(to.name)}`
          : `Capped at ${money(cap)} · ${money(round2(cap - j.balance))} of room, then extra goes to ${esc(to.name)}`}</div>`;
      })() : ''}
      <div class="actions">
        ${j.is_catch_all ? '' : `<button class="btn" data-act="add">＋ Add</button>`}
        <button class="btn" data-act="withdraw">− Withdraw</button>
        <button class="btn" data-act="move">⇄ Move</button>
      </div>
    </section>
    <section class="card history">
      <h3 style="font-size:18px;margin-bottom:6px">History</h3>
      ${history.length ? history.map((h) => `
        <div class="item">
          <div>
            <div>${esc(h.note || kindLabel[h.kind] || h.kind)}</div>
            <div class="muted small">${shortDate(h.created_at)}${h.created_by && members[h.created_by] ? ` · ${esc(members[h.created_by])}` : ''}</div>
          </div>
          <div class="${Number(h.amount) >= 0 ? 'amt-in' : 'amt-out'}">${Number(h.amount) >= 0 ? '+' : '−'}${money(Math.abs(h.amount))}</div>
        </div>`).join('') : '<p class="muted small">Nothing yet.</p>'}
    </section>
  `;

  $app.querySelectorAll('[data-act]').forEach((b) =>
    b.addEventListener('click', () => {
      const act = b.dataset.act;
      if (act === 'add') moneySheet({
        title: `Add to ${j.name}`,
        hint: `Comes out of ${catchAll.name} (${money(catchAll.balance)} there now).`,
        submit: 'Add',
        run: (amt, note) => sb.rpc('jar_move', { p_from: catchAll.id, p_to: j.id, p_amount: amt, p_note: note || `From ${catchAll.name}` }),
        done: (amt) => `${money(amt)} added to ${j.name}`,
      });
      if (act === 'withdraw') moneySheet({
        title: `Withdraw from ${j.name}`,
        hint: 'For money leaving Joint Savings, like a transfer to checking.',
        notePlaceholder: 'What was it for?',
        submit: 'Withdraw',
        run: (amt, note) => sb.rpc('jar_withdraw', { p_jar: j.id, p_amount: amt, p_note: note || null }),
        done: (amt) => `${money(amt)} withdrawn from ${j.name}`,
      });
      if (act === 'move') moneySheet({
        title: `Move from ${j.name}`,
        targets: jars.filter((x) => x.id !== j.id),
        submit: 'Move',
        run: (amt, note, to) => sb.rpc('jar_move', { p_from: j.id, p_to: to, p_amount: amt, p_note: note || null }),
        done: (amt, to) => `${money(amt)} moved to ${jars.find((x) => x.id === to)?.name}`,
      });
    })
  );
}

function moneySheet({ title, hint, targets, submit, notePlaceholder, run, done }) {
  $sheet.innerHTML = `
    <form class="inner" method="dialog">
      <h2>${esc(title)}</h2>
      ${hint ? `<p class="muted small" style="margin:-6px 0 12px">${esc(hint)}</p>` : ''}
      <div class="field"><label for="s-amt">Amount</label>
        <input id="s-amt" inputmode="decimal" placeholder="$0.00" required autocomplete="off"></div>
      ${targets ? `<div class="field"><label for="s-to">To</label>
        <select id="s-to">${targets.map((t) => `<option value="${t.id}">${esc(t.emoji || '')} ${esc(t.name)}</option>`).join('')}</select></div>` : ''}
      <div class="field"><label for="s-note">Note (optional)</label>
        <input id="s-note" placeholder="${esc(notePlaceholder || '')}" autocomplete="off"></div>
      <div class="error" id="s-err" hidden></div>
      <div class="btns">
        <button class="btn" type="button" id="s-cancel">Cancel</button>
        <button class="btn primary" type="submit">${esc(submit)}</button>
      </div>
    </form>`;
  $sheet.showModal();
  const form = $sheet.querySelector('form');
  $sheet.querySelector('#s-cancel').onclick = () => $sheet.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const amt = parseAmount($sheet.querySelector('#s-amt').value);
    const note = $sheet.querySelector('#s-note').value.trim();
    const to = targets ? $sheet.querySelector('#s-to').value : null;
    const err = $sheet.querySelector('#s-err');
    if (!(amt > 0)) { err.textContent = 'Enter an amount above $0.'; err.hidden = false; return; }
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    const { error } = await run(amt, note, to);
    if (error) { err.textContent = error.message; err.hidden = false; btn.disabled = false; return; }
    $sheet.close();
    toast(done(amt, to));
    route();
  };
  setTimeout(() => $sheet.querySelector('#s-amt').focus(), 50);
}

async function renderAdmin() {
  const [jars, accounts, rule] = await Promise.all([loadJars(), loadAccounts(), loadFundingRule()]);
  const savings = accounts.find((a) => a.kind === 'savings');
  const allotTotal = round2(jars.reduce((s, j) => s + j.per_deposit, 0));
  const ruleAmt = rule ? Number(rule.amount) : null;
  const allotOk = ruleAmt == null || Math.abs(allotTotal - ruleAmt) < 0.005;

  $app.innerHTML = `
    <div class="page-title"><h1>Admin</h1></div>

    <h2 style="font-size:20px;margin:0 0 10px">Jars & allotments</h2>
    <div class="banner ${allotOk ? 'ok' : 'warn'}">
      Allotments total ${money(allotTotal)}${ruleAmt != null ? ` of the ${money(ruleAmt)} deposit` : ''}.
      ${allotOk ? '✓ Every dollar has a jar.' : allotTotal < ruleAmt ? `${money(ruleAmt - allotTotal)} left to assign; until then each deposit lands in Loose Change.` : `${money(allotTotal - ruleAmt)} over; until fixed each deposit lands in Loose Change.`}
    </div>
    ${jars.map((j) => jarEditor(j, jars)).join('')}
    <button class="btn block" id="add-jar" style="margin-bottom:24px">＋ New jar</button>

    <h2 style="font-size:20px;margin:0 0 10px">Banks</h2>
    <section class="card" id="bank"><p class="muted small" style="margin:0">Checking the bank connection…</p></section>

    ${savings?.plaid_account_id ? '' : `
    <form class="card" id="bal-form">
      <p class="muted small" style="margin:0 0 10px">Until the bank feed is connected, enter the Joint Savings balance so Scoffers can check the jars add up.</p>
      <div class="field"><label for="bal">Joint Savings …${esc(savings?.mask || '')}</label>
        <input id="bal" inputmode="decimal" value="${savings?.current_balance ?? ''}" placeholder="$0.00"></div>
      <button class="btn primary block" type="submit">Save balance</button>
      ${savings?.balance_updated_at ? `<p class="muted small" style="margin:8px 0 0">Last updated ${shortDate(savings.balance_updated_at)}</p>` : ''}
    </form>`}

    <h2 style="font-size:20px;margin:20px 0 10px">Record a jar deposit by hand</h2>
    <form class="card" id="dep-form">
      <p class="muted small" style="margin:0 0 10px">The bank feed will do this on the 5th and 15th. Until then: ${money(ruleAmt ?? 0)} splits across the jars; any other amount goes to Loose Change.</p>
      <div class="field"><label for="dep">Amount</label><input id="dep" inputmode="decimal" value="${ruleAmt ?? ''}"></div>
      <button class="btn gold block" type="submit">Record deposit</button>
    </form>

    <section class="card" style="margin-top:20px">
      <div class="row"><span>Signed in as <strong>${esc(me.display_name)}</strong></span>
      <button class="btn" id="signout">Sign out</button></div>
    </section>
  `;

  $app.querySelectorAll('form.jar-edit').forEach(wireJarEditor);
  document.getElementById('add-jar').onclick = () => newJarSheet(jars.length);

  renderBankSection();

  const balForm = document.getElementById('bal-form');
  if (balForm) balForm.onsubmit = async (e) => {
    e.preventDefault();
    const v = parseAmount(document.getElementById('bal').value);
    if (!Number.isFinite(v)) return toast('Enter the balance as a number');
    const { error } = await sb.from('accounts').update({ current_balance: v, balance_updated_at: new Date().toISOString() }).eq('id', savings.id);
    if (error) return fail(error);
    toast('Balance saved');
    route();
  };

  document.getElementById('dep-form').onsubmit = async (e) => {
    e.preventDefault();
    const v = parseAmount(document.getElementById('dep').value);
    if (!(v > 0)) return toast('Enter an amount above $0');
    if (!confirm(`Record a ${money(v)} deposit into the jars?`)) return;
    const { data, error } = await sb.rpc('jar_record_deposit', { p_amount: v, p_note: null });
    if (error) return fail(error);
    toast(data === 'split' ? `${money(v)} split across the jars` : `${money(v)} added to Loose Change`);
    route();
  };

  document.getElementById('signout').onclick = () => sb.auth.signOut();
}

async function renderBankSection() {
  const el = document.getElementById('bank');
  if (!el) return;
  let status;
  try {
    status = await api('/status');
  } catch (e) {
    el.innerHTML = `<p class="small" style="margin:0">${esc(e.message)}</p>`;
    return;
  }
  const isPhoneApp = window.matchMedia('(display-mode: standalone)').matches;
  const tip = isPhoneApp ? `<div class="banner info" style="margin-bottom:10px">Tip: connect from a computer browser. Bank sign-ins can get lost inside home-screen apps.</div>` : '';
  if (!status.items.length) {
    el.innerHTML = `
      <p class="muted small" style="margin:0 0 10px">Read-only connection through Plaid. Scoffers can see balances and transactions; it can't move money.</p>
      ${tip}
      <button class="btn primary block" id="connect">Connect Wells Fargo</button>`;
    el.querySelector('#connect').onclick = () => openPlaid('new');
    return;
  }
  const first = status.items[0];
  // Accounts from before banks were tracked separately belong to the first (Wells Fargo) connection.
  const accountsFor = (item) => status.accounts.filter((a) => a.item_id === item.id || (!a.item_id && item.id === first.id && a.kind !== 'balance_only'));
  const acctRow = (a) => `
      <div class="row" style="padding:6px 0">
        <span>${a.linked ? '✓' : '○'} ${esc(a.name)} …${esc(a.mask)}${a.kind === 'balance_only' ? ' <span class="pill plain">balance only</span>' : ''}</span>
        <span class="muted">${!a.linked ? 'not linked' : (a.available_balance ?? a.current_balance) != null ? money(a.available_balance ?? a.current_balance) : 'no balance yet'}</span>
      </div>`;
  const itemBlock = (item) => {
    const name = item.institution || 'Bank';
    const needsLogin = item.status === 'login_required';
    const errored = item.status && item.status.startsWith('error');
    return `
      <div class="bank-item">
        <div class="row"><strong>${esc(name)}</strong><span class="muted small">synced ${ago(item.updated_at)}</span></div>
        ${needsLogin ? `<div class="banner warn" style="margin:8px 0">${esc(name)} needs you to sign in again.</div>` : ''}
        ${errored ? `<div class="banner warn" style="margin:8px 0">Last sync hit a problem: ${esc(item.status.replace(/^error: /, ''))}</div>` : ''}
        ${accountsFor(item).map(acctRow).join('')}
        <button class="btn ${needsLogin ? 'gold' : 'link'} reconnect" data-item="${item.id}">${needsLogin ? 'Sign in again' : `Reconnect ${esc(name)}`}</button>
      </div>`;
  };
  el.innerHTML = `
    ${status.items.map(itemBlock).join('')}
    <p class="muted small" style="margin:6px 0 10px">New transactions also arrive on their own.</p>
    <button class="btn primary block" id="sync">Sync now</button>
    ${tip}
    <button class="btn block" id="add-balance" style="margin-top:8px">+ Add a savings account at another bank</button>
    <p class="muted small" style="margin:6px 0 0">Balance only, for things like a high-yield savings account. It never touches the jars or What's Left. Uses 1 of the 10 free bank connections.</p>`;
  el.querySelector('#sync').onclick = (e) => refreshFromBank(e.target);
  el.querySelectorAll('.reconnect').forEach((b) => (b.onclick = () => openPlaid('update', b.dataset.item)));
  el.querySelector('#add-balance').onclick = () => openPlaid('balance');
}

/* ---------- savings at other banks (emergency fund) ---------- */

const fundTitle = (a) => a.goal_name || 'Emergency Fund';
const fundBank = (a) => `${a.institution ? `${a.institution} ` : ''}…${a.mask}`;

function fundCard({ account: a, holds, p }) {
  const pill = p.overdue
    ? { cls: 'warn', text: `Check ${p.overdue} withdrawal${p.overdue === 1 ? '' : 's'}` }
    : p.reached ? { cls: 'good', text: 'Goal reached 🎉' }
    : p.upcoming > 0 ? { cls: 'gold', text: `−${money(p.upcoming)} coming out` }
    : p.goal == null ? { cls: 'plain', text: 'Set a goal' } : null;
  return `
    <a class="card jar" href="#/fund/${a.id}">
      <div class="top">
        <div class="emoji" aria-hidden="true">🛟</div>
        <div class="name">${esc(fundTitle(a))}</div>
        <div class="bal">${money(p.actual)}</div>
      </div>
      ${p.pct != null ? `<div class="bar" aria-hidden="true"><span style="width:${p.pct.toFixed(1)}%"></span></div>` : ''}
      <div class="status">
        <span class="muted">${p.goal != null ? (p.reached ? `of ${money(p.goal)}` : `${money(p.toGo)} to go of ${money(p.goal)}`) : fundBank(a)}</span>
        ${pill ? `<span class="pill ${pill.cls}">${esc(pill.text)}</span>` : ''}
      </div>
      ${p.upcoming > 0 ? `<div class="muted small" style="margin-top:6px">${esc(fundBank(a))} shows ${money(p.balance)}</div>` : ''}
    </a>`;
}

async function renderFund(id) {
  const funds = await loadFunds();
  const f = funds.find((x) => x.account.id === id);
  if (!f) {
    $app.innerHTML = `<a class="back" href="#/home">‹ Home</a><div class="card">That account isn't connected anymore.</div>`;
    return;
  }
  const { account: a, holds, p } = f;
  const t = todayIso();
  const holdRow = (h) => {
    const overdue = h.due_date && h.due_date < t;
    return `
      <button class="item hold-row" data-id="${h.id}">
        <div style="min-width:0;text-align:left">
          <div>${esc(h.name)} ${overdue ? '<span class="pill warn">Past due</span>' : ''}</div>
          <div class="muted small">${h.due_date ? `Coming out ${fmtDay(h.due_date)}` : 'Date not set'}</div>
        </div>
        <span class="amt-out">−${money(h.amount)}</span>
      </button>`;
  };
  $app.innerHTML = `
    <a class="back" href="#/home">‹ Home</a>
    <section class="card hero">
      <div class="label">🛟 ${esc(fundTitle(a))} · ${esc(fundBank(a))}</div>
      <div class="big">${money(p.actual)}</div>
      <div class="meta">${p.goal != null ? (p.reached ? `Goal of ${money(p.goal)} reached 🎉` : `${money(p.toGo)} to go of ${money(p.goal)}${a.goal_date ? ` by ${fmtDay(a.goal_date, { month: 'short', year: 'numeric' })}` : ''}`) : 'No goal set yet'}${a.balance_updated_at ? ` · synced ${ago(a.balance_updated_at)}` : ''}</div>
      ${p.pct != null ? `<div class="bar" aria-hidden="true" style="background:rgba(255,255,255,.18)"><span style="width:${p.pct.toFixed(1)}%;background:var(--gold)"></span></div>` : ''}
    </section>
    <section class="card">
      <div class="row" style="padding:4px 0"><span>${esc(a.institution || 'Bank')} balance</span><b>${money(p.balance)}</b></div>
      <div class="row" style="padding:4px 0"><span>Upcoming withdrawals</span><b>${p.upcoming > 0 ? '−' : ''}${money(p.upcoming)}</b></div>
      <div class="row" style="padding:8px 0 4px;border-top:1px solid var(--line);margin-top:4px"><strong>Counts toward the goal</strong><strong>${money(p.actual)}</strong></div>
      ${p.perMonth ? `<p class="muted small" style="margin:8px 0 0">About ${money(p.perMonth)} a month to hit it on time.</p>` : ''}
    </section>
    ${p.overdue ? `<div class="banner warn">A withdrawal's date has passed. Once it's out of ${esc(a.institution || 'the account')}, tap it and remove it so it isn't counted twice.</div>` : ''}
    <div class="row" style="margin:18px 0 10px"><h2 style="font-size:20px">Coming out</h2><button class="btn" id="add-hold">+ Add</button></div>
    <section class="card history">
      ${holds.length ? holds.map(holdRow).join('') : `<p class="muted" style="margin:0">Nothing planned. Add a withdrawal you know is coming so the goal shows where you'll really be.</p>`}
    </section>
    <form class="card" id="goal-form">
      <h3 style="font-size:18px;margin-bottom:12px">Goal</h3>
      <div class="field"><label>Name</label><input name="goal_name" value="${esc(fundTitle(a))}"></div>
      <div class="grid2 field">
        <div><label>Goal amount</label><input name="goal_amount" inputmode="decimal" value="${a.goal_amount ?? ''}" placeholder="20000"></div>
        <div><label>By (optional)</label><input name="goal_date" type="date" value="${a.goal_date ?? ''}"></div>
      </div>
      <button class="btn primary block" type="submit">Save goal</button>
    </form>`;
  document.getElementById('add-hold').onclick = () => holdSheet(a);
  document.querySelectorAll('.hold-row').forEach((b) => (b.onclick = () => holdSheet(a, holds.find((h) => h.id === b.dataset.id))));
  document.getElementById('goal-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const amt = String(fd.get('goal_amount') || '').replace(/[$,\s]/g, '');
    if (amt && !(Number(amt) > 0)) return toast('Goal amount should be a number');
    const { error } = await sb.from('accounts').update({
      goal_name: String(fd.get('goal_name') || '').trim() || null,
      goal_amount: amt ? round2(amt) : null,
      goal_date: fd.get('goal_date') || null,
    }).eq('id', a.id);
    if (error) return fail(error);
    toast('Goal saved');
    route();
  };
}

function holdSheet(a, h = null) {
  $sheet.innerHTML = `
    <form class="inner">
      <h2>${h ? 'Upcoming withdrawal' : 'Add upcoming withdrawal'}</h2>
      <div class="field"><label>What's it for</label><input name="name" required value="${esc(h?.name || '')}" placeholder="New roof deposit"></div>
      <div class="grid2 field">
        <div><label>Amount</label><input name="amount" inputmode="decimal" required value="${h ? h.amount : ''}"></div>
        <div><label>Coming out on</label><input name="due_date" type="date" value="${h?.due_date || ''}"></div>
      </div>
      ${h ? `<p class="muted small" style="margin:0 0 10px">Once this money has left ${esc(a.institution || 'the account')}, remove it here so it isn't counted twice.</p>` : ''}
      <div class="btns">
        ${h ? `<button class="btn" type="button" id="h-remove">It's out, remove</button>` : `<button class="btn" type="button" id="h-cancel">Cancel</button>`}
        <button class="btn primary" type="submit">Save</button>
      </div>
    </form>`;
  $sheet.showModal();
  const form = $sheet.querySelector('form');
  form.querySelector('#h-cancel')?.addEventListener('click', () => $sheet.close());
  form.querySelector('#h-remove')?.addEventListener('click', async () => {
    const { error } = await sb.from('account_holds').delete().eq('id', h.id);
    if (error) return fail(error);
    $sheet.close();
    toast('Removed');
    route();
  });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const amount = Number(String(fd.get('amount')).replace(/[$,\s]/g, ''));
    if (!(amount > 0)) return toast('Amount should be more than $0');
    const row = { name: String(fd.get('name')).trim(), amount: round2(amount), due_date: fd.get('due_date') || null };
    const { error } = h
      ? await sb.from('account_holds').update(row).eq('id', h.id)
      : await sb.from('account_holds').insert({ ...row, account_id: a.id });
    if (error) return fail(error);
    $sheet.close();
    toast(h ? 'Saved' : `${money(row.amount)} set aside`);
    route();
  };
}

function jarEditor(j, jars = []) {
  const modeOpts = [
    ['goal', 'Goal (amount + date)'],
    ['fill_spend', 'Fill & spend'],
    ['stash', 'Stash'],
  ];
  return `
    <details class="card">
      <summary class="row">
        <span>${esc(j.emoji || '🫙')} <strong>${esc(j.name)}</strong></span>
        <span class="muted small">${money(j.per_deposit)}/deposit</span>
      </summary>
      <form class="jar-edit" data-id="${j.id}" data-balance="${j.balance}" data-catch="${j.is_catch_all}">
        <div class="grid-emoji field">
          <div><label>Emoji</label><input name="emoji" value="${esc(j.emoji || '')}" maxlength="4"></div>
          <div><label>Name</label><input name="name" value="${esc(j.name)}" required></div>
        </div>
        <div class="grid2 field">
          <div><label>Mode</label>
            <select name="mode" ${j.is_catch_all ? 'disabled' : ''}>
              ${modeOpts.map(([v, l]) => `<option value="${v}" ${j.mode === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select></div>
          <div><label>Per deposit</label><input name="per_deposit" inputmode="decimal" value="${j.per_deposit}"></div>
        </div>
        <div class="grid2 field goal-only" ${j.mode === 'goal' ? '' : 'hidden'}>
          <div><label>Goal amount</label><input name="target_amount" inputmode="decimal" value="${j.target_amount ?? ''}"></div>
          <div><label>Goal date</label><input name="target_date" type="date" value="${j.target_date ?? ''}"></div>
        </div>
        ${j.is_catch_all ? '' : `
        <div class="grid2 field">
          <div><label>Cap at</label><input name="cap_amount" inputmode="decimal" placeholder="No cap" value="${j.cap_amount ?? ''}"></div>
          <div><label>Extra goes to</label>
            <select name="overflow_jar_id">
              ${jars.filter((o) => o.id !== j.id).map((o) => `<option value="${o.id}" ${(j.overflow_jar_id ? o.id === j.overflow_jar_id : o.is_catch_all) ? 'selected' : ''}>${esc(o.emoji || '')} ${esc(o.name)}</option>`).join('')}
            </select></div>
        </div>
        <p class="muted small" style="margin:-4px 0 10px">At each jar funding, this jar fills up to its cap and the rest of its allotment goes to the jar you pick. Leave the cap blank for no cap.</p>`}
        <div class="grid2">
          <button class="btn primary" type="submit">Save</button>
          ${j.is_catch_all ? '' : `<button class="btn" type="button" data-archive>Retire jar</button>`}
        </div>
      </form>
    </details>`;
}

function readJarForm(form) {
  const f = new FormData(form);
  const mode = form.querySelector('[name=mode]').value;
  const row = {
    name: String(f.get('name') || '').trim(),
    emoji: String(f.get('emoji') || '').trim() || null,
    per_deposit: parseAmount(f.get('per_deposit') || 0),
  };
  if (!form.querySelector('[name=mode]').disabled) row.mode = mode;
  if (form.querySelector('[name=cap_amount]')) {
    const capRaw = String(f.get('cap_amount') || '').trim();
    row.cap_amount = capRaw ? parseAmount(capRaw) : null;
    row.overflow_jar_id = row.cap_amount ? f.get('overflow_jar_id') || null : null;
    if (capRaw && !(row.cap_amount > 0)) return { error: 'Cap must be more than $0, or blank for no cap.' };
  }
  if (mode === 'goal') {
    row.target_amount = parseAmount(f.get('target_amount'));
    row.target_date = f.get('target_date') || null;
  } else {
    row.target_amount = null;
    row.target_date = null;
  }
  if (!row.name) return { error: 'Give the jar a name.' };
  if (!(row.per_deposit >= 0)) return { error: 'Per deposit must be $0 or more.' };
  if (mode === 'goal' && (!(row.target_amount > 0) || !row.target_date)) return { error: 'Goal jars need a goal amount and date.' };
  return { row };
}

function wireJarEditor(form) {
  const modeSel = form.querySelector('[name=mode]');
  modeSel.addEventListener('change', () => (form.querySelector('.goal-only').hidden = modeSel.value !== 'goal'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const { row, error } = readJarForm(form);
    if (error) return toast(error);
    const { error: err } = await sb.from('jars').update(row).eq('id', form.dataset.id);
    if (err) return fail(err);
    toast('Jar saved');
    route();
  });
  form.querySelector('[data-archive]')?.addEventListener('click', async () => {
    if (Math.abs(Number(form.dataset.balance)) >= 0.005) {
      return toast('Move this jar’s money out first, then retire it.');
    }
    if (!confirm('Retire this jar? Its history stays.')) return;
    const { error } = await sb.from('jars').update({ archived: true, per_deposit: 0 }).eq('id', form.dataset.id);
    if (error) return fail(error);
    toast('Jar retired');
    route();
  });
}

function newJarSheet(count) {
  $sheet.innerHTML = `
    <form class="inner jar-edit" data-catch="false">
      <h2>New jar</h2>
      <div class="grid-emoji field">
        <div><label>Emoji</label><input name="emoji" value="🫙" maxlength="4"></div>
        <div><label>Name</label><input name="name" required></div>
      </div>
      <div class="grid2 field">
        <div><label>Mode</label>
          <select name="mode">
            <option value="fill_spend">Fill & spend</option>
            <option value="goal">Goal (amount + date)</option>
            <option value="stash">Stash</option>
          </select></div>
        <div><label>Per deposit</label><input name="per_deposit" inputmode="decimal" value="0"></div>
      </div>
      <div class="grid2 field goal-only" hidden>
        <div><label>Goal amount</label><input name="target_amount" inputmode="decimal"></div>
        <div><label>Goal date</label><input name="target_date" type="date"></div>
      </div>
      <div class="btns">
        <button class="btn" type="button" id="s-cancel">Cancel</button>
        <button class="btn primary" type="submit">Create jar</button>
      </div>
    </form>`;
  $sheet.showModal();
  const form = $sheet.querySelector('form');
  const modeSel = form.querySelector('[name=mode]');
  modeSel.onchange = () => (form.querySelector('.goal-only').hidden = modeSel.value !== 'goal');
  form.querySelector('#s-cancel').onclick = () => $sheet.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const { row, error } = readJarForm(form);
    if (error) return toast(error);
    const { error: err } = await sb.from('jars').insert({ ...row, sort_order: count + 1 });
    if (err) return fail(err);
    $sheet.close();
    toast(`${row.name} created`);
    route();
  };
}

/* ---------- routing ---------- */

async function route() {
  if (!session) return renderLogin();
  if (!me) {
    const { data, error } = await sb.from('members').select('user_id, display_name');
    if (error) return fail(error);
    members = Object.fromEntries((data || []).map((m) => [m.user_id, m.display_name]));
    me = (data || []).find((m) => m.user_id === session.user.id);
    if (!me) {
      await sb.auth.signOut();
      return renderLogin("This login isn't set up for Scoffers.");
    }
  }
  $tabs.hidden = false;
  if (location.pathname === '/oauth') resumePlaidOAuth();
  countInbox().then((n) => {
    const badge = $tabs.querySelector('[data-badge]');
    badge.textContent = n > 9 ? '9+' : String(n);
    badge.hidden = !n;
  }).catch(() => {});
  const [, page, id] = (location.hash || '#/home').split('/');
  const tab = page === 'jar' ? 'jars' : page === 'fund' ? 'home' : page || 'home';
  $tabs.querySelectorAll('a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  try {
    if (page === 'jars') await renderJars();
    else if (page === 'jar' && id) await renderJar(id);
    else if (page === 'fund' && id) await renderFund(id);
    else if (page === 'admin') await renderAdmin();
    else if (page === 'inbox') await renderInbox();
    else if (page === 'spending') await renderSpending();
    else await renderHome();
    window.scrollTo(0, 0);
  } catch (err) {
    fail(err);
    $app.innerHTML = `<div class="card">Couldn't load that. <button class="btn" onclick="location.reload()">Try again</button></div>`;
  }
}

window.addEventListener('hashchange', route);

let booted = false;
sb.auth.onAuthStateChange((_event, s) => {
  const changed = (s?.user?.id || null) !== (session?.user?.id || null);
  session = s;
  if (!booted || changed) {
    booted = true;
    me = null;
    // Defer so Supabase finishes its own auth bookkeeping first.
    setTimeout(route, 0);
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
