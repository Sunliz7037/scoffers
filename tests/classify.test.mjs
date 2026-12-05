import { classify, planSplit, nearScheduledDay } from '../lib/classify.js';
import assert from 'node:assert/strict';
const fundingRule = { amount: 1380, days_of_month: [5, 15], tolerance_days: 3 };
const variableRule = { amount: 3033, days_of_month: [1, 15], tolerance_days: 3 };
const ctx = { fundingRule, variableRule, savingsMask: '0810', checkingMask: '9486', counterpart: () => false };
const c = (amount, date, name, accountKind, extra = {}) => classify({ amount, date, name, accountKind }, { ...ctx, ...extra });

// near-day handling incl. month wrap (1st on a weekend -> Dec 30)
assert.equal(nearScheduledDay('2026-11-05', [5, 15]), true);
assert.equal(nearScheduledDay('2026-11-17', [5, 15]), true);
assert.equal(nearScheduledDay('2026-11-10', [5, 15]), false);
assert.equal(nearScheduledDay('2026-12-30', [1, 15]), true);

assert.equal(c(1380, '2026-11-05', 'ONLINE TRANSFER FROM PRIMARY XXXX7649', 'savings').action, 'split');
assert.equal(c(1380, '2026-11-10', 'ONLINE TRANSFER', 'savings').needsReview, true);       // right amount, wrong day
assert.equal(c(1379, '2026-11-05', 'ONLINE TRANSFER', 'savings').needsReview, true);       // wrong amount
assert.equal(c(212.4, '2026-11-14', 'TRANSFER FROM XXXXXX9486', 'savings').kind, 'sweep');  // leftover sweep
assert.equal(c(212.4, '2026-11-14', 'TRANSFER IN', 'savings', { counterpart: () => true }).action, 'catch_all');
assert.equal(c(0.42, '2026-11-30', 'INTEREST PAYMENT', 'savings').needsReview, true);
const w = c(-300, '2026-11-20', 'TRANSFER TO XXXXXX9486', 'savings');
assert.equal(w.kind, 'jar_withdrawal'); assert.equal(w.needsReview, true);
assert.equal(c(3033, '2026-11-01', 'ONLINE TRANSFER', 'checking').kind, 'variable_deposit');
{ const j = c(300, '2026-11-20', 'TRANSFER FROM XXXXXX0810', 'checking'); assert.equal(j.kind, 'jar_withdrawal'); assert.equal(j.needsReview, true); }
assert.equal(c(-212.4, '2026-11-14', 'TRANSFER TO XXXXXX0810', 'checking').kind, 'sweep');
assert.equal(c(-84.12, '2026-11-14', 'HEB #123', 'checking').kind, 'regular');

const jars = [
  { id: 'lc', per_deposit: 0, is_catch_all: true }, { id: 'it', per_deposit: 400 }, { id: 'md', per_deposit: 350 },
  { id: 'kp', per_deposit: 320 }, { id: 'hb', per_deposit: 182.5 }, { id: 'hm', per_deposit: 102.5 }, { id: 'hoa', per_deposit: 25 },
];
const ok = planSplit(1380, jars);
assert.equal(ok.ok, true); assert.equal(ok.lines.length, 6);
assert.equal(ok.lines.reduce((s, l) => s + l.amount, 0), 1380);
// Deposit bigger than the allotments: every jar still gets its normal amount, the extra goes to Loose Change.
const extra = planSplit(1400, jars);
assert.equal(extra.ok, true); assert.equal(extra.lines.length, 7);
assert.deepEqual(extra.lines.at(-1), { jar_id: 'lc', amount: 20 });
assert.equal(extra.lines.reduce((s, l) => s + l.amount, 0), 1400);
// Deposit smaller than the allotments: nothing guessed.
const bad = planSplit(1300, jars);
assert.equal(bad.ok, false); assert.deepEqual(bad.lines, [{ jar_id: 'lc', amount: 1300 }]);
// Caps: Kids and Pet Care stops at $1,000, extra goes to Home Maintenance.
const capped = (kpBal, hbBal = 300) => planSplit(1380, jars.map((j) =>
  j.id === 'kp' ? { ...j, name: 'Kids and Pet Care', balance: kpBal, cap_amount: 1000, overflow_jar_id: 'hm' }
  : j.id === 'hb' ? { ...j, name: 'Health and Beauty', balance: hbBal, cap_amount: 1000, overflow_jar_id: 'hm' } : j));
const sum = (plan, id) => plan.lines.filter((l) => l.jar_id === id).reduce((s, l) => s + l.amount, 0);
{ const p = capped(510); assert.equal(sum(p, 'kp'), 320); assert.equal(sum(p, 'hm'), 102.5); }            // room to spare
{ const p = capped(830); assert.equal(sum(p, 'kp'), 170); assert.equal(sum(p, 'hm'), 252.5); }            // fills to $1,000
{ const p = capped(1000); assert.equal(sum(p, 'kp'), 0); assert.equal(sum(p, 'hm'), 422.5); }             // already full
{ const p = capped(1200); assert.equal(sum(p, 'kp'), 0); assert.equal(sum(p, 'hm'), 422.5); }             // over by hand: stays, nothing added
{ const p = capped(830, 950); assert.equal(sum(p, 'hb'), 50); assert.equal(sum(p, 'hm'), 385); }         // both overflow
for (const b of [510, 830, 1000, 1200]) assert.equal(Math.round(capped(b).lines.reduce((s, l) => s + l.amount, 0) * 100) / 100, 1380);
// Overflow with no overflow jar set goes to Loose Change.
{ const p = planSplit(1380, jars.map((j) => (j.id === 'kp' ? { ...j, name: 'K', balance: 1000, cap_amount: 1000 } : j))); assert.equal(sum(p, 'lc'), 320); }
console.log('all classification tests passed');
