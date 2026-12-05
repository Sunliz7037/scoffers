// Decides what a bank transaction means for Scoffers. Pure functions, no I/O,
// so they can be tested without a bank connection.
//
// Amount convention here: positive = money IN, negative = money OUT.
// (Plaid uses the opposite sign; the sync flips it before calling us.)

const DAY = 24 * 60 * 60 * 1000;

function toUTC(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

// Is `iso` within `tol` days of one of `days` (days of month) in the
// previous, same, or next month? Handles weekend/holiday shifts.
export function nearScheduledDay(iso, days, tol = 3) {
  if (!days?.length) return false;
  const t = toUTC(iso);
  const [y, m] = iso.split('-').map(Number);
  for (const off of [-1, 0, 1]) {
    for (const day of days) {
      const c = Date.UTC(y, m - 1 + off, day);
      if (Math.abs(t - c) <= tol * DAY) return true;
    }
  }
  return false;
}

const sameMoney = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const mentions = (text, mask) => !!mask && String(text || '').includes(mask);

/**
 * @param txn  { amount, date, name, accountKind: 'savings'|'checking' }
 * @param ctx  { fundingRule, variableRule, savingsMask, checkingMask,
 *               counterpart(amount, date) -> boolean  // a mirror transfer exists on the other account }
 * @returns { kind, action, needsReview, note }
 *   action: 'split' | 'catch_all' | 'none'
 */
export function classify(txn, ctx) {
  const { amount, date, name, accountKind } = txn;
  const fund = ctx.fundingRule;
  const vari = ctx.variableRule;

  if (accountKind === 'savings') {
    if (amount > 0) {
      if (fund && sameMoney(amount, fund.amount) && nearScheduledDay(date, fund.days_of_month, fund.tolerance_days ?? 3)) {
        return { kind: 'jar_funding', action: 'split', needsReview: false, note: 'Jar funding' };
      }
      if (mentions(name, ctx.checkingMask) || ctx.counterpart?.(amount, date)) {
        return { kind: 'sweep', action: 'catch_all', needsReview: false, note: 'Leftover from checking' };
      }
      return { kind: 'other_transfer', action: 'catch_all', needsReview: true, note: name };
    }
    // Money leaving savings: someone needs to say which jar paid.
    return { kind: 'jar_withdrawal', action: 'none', needsReview: true, note: name };
  }

  // checking
  if (amount > 0) {
    if (vari && sameMoney(amount, vari.amount) && nearScheduledDay(date, vari.days_of_month, vari.tolerance_days ?? 3)) {
      return { kind: 'variable_deposit', action: 'none', needsReview: false, note: 'Pay-period deposit' };
    }
    if (mentions(name, ctx.savingsMask) || ctx.counterpart?.(amount, date)) {
      // Jar money arriving: the Inbox asks which charges it paid for, so they don't count against What's Left.
      return { kind: 'jar_withdrawal', action: 'none', needsReview: true, note: 'From Joint Savings' };
    }
    return { kind: 'other_transfer', action: 'none', needsReview: false, note: name };
  }
  if (mentions(name, ctx.savingsMask) || ctx.counterpart?.(amount, date)) {
    return { kind: 'sweep', action: 'none', needsReview: false, note: 'To Joint Savings' };
  }
  return { kind: 'regular', action: 'none', needsReview: false, note: name };
}

const cents = (n) => Math.round(n * 100) / 100;

/**
 * Each jar's normal allotment, except a jar with a cap only fills up to it (by its balance
 * before this deposit); the rest of its allotment goes to its overflow jar, or the catch-all.
 */
function capLines(active, catchAll) {
  const lines = [];
  for (const j of active) {
    const per = Number(j.per_deposit);
    if (!(per > 0)) continue;
    const cap = j.cap_amount == null ? null : Number(j.cap_amount);
    const give = cap == null ? per : cents(Math.min(per, Math.max(0, cap - Number(j.balance || 0))));
    if (give > 0) lines.push({ jar_id: j.id, amount: give });
    const extra = cents(per - give);
    if (extra > 0) {
      const to = active.find((o) => o.id === j.overflow_jar_id) || catchAll;
      lines.push({ jar_id: to.id, amount: extra, note: `Jar funding · over ${j.name}'s cap` });
    }
  }
  return lines;
}

/**
 * How a jar-funding deposit splits. Every jar gets its normal allotment. If the
 * allotments add up to less than the deposit, the extra lands in the catch-all.
 * If they add up to more, nothing is guessed: it all goes to the catch-all for review.
 */
export function planSplit(amount, jars) {
  const active = jars.filter((j) => !j.archived);
  const total = active.reduce((s, j) => s + Number(j.per_deposit), 0);
  const catchAll = active.find((j) => j.is_catch_all);
  const lines = capLines(active, catchAll);
  if (sameMoney(total, amount)) return { ok: true, lines };
  if (total < amount && catchAll) {
    const extra = Math.round((amount - total) * 100) / 100;
    return { ok: true, lines: [...lines, { jar_id: catchAll.id, amount: extra }] };
  }
  return { ok: false, lines: [{ jar_id: catchAll.id, amount }], reason: `Allotments total $${total.toFixed(2)}, deposit was $${Number(amount).toFixed(2)}` };
}
