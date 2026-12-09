/**
 * Payments the newest bill did not count. The owner paid the whole past due the day before the bill printed;
 * the bill still carried it, and since every rule took a payment dated before a bill as already on it, Owed
 * now, each bill's Owed now and what to pay this month did not move. The bill says what it counted (its
 * printed payments received, else what the bill before asked less what it carried in); the rest of its
 * cycle's payments are paid since it. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountView, runningBalanceOwed, owedByBillWithMarks, computePaidMap, computeResolvedByFutureCheckpoint, asOfNewestBill } from '../../../frontend/src/lib/paidState';
import { notOnBill } from '../../src/lib/notOnBill';

// A water account billed on a running balance, nothing paid since September: each bill carries the one before.
const bill = (id: string, d: string, amountDue: number, pastDueCarried: number, amountPaid: number | null = 0) =>
  ({ id, statementDate: `${d}T00:00:00.000Z`, dueDate: `${d}T00:00:00.000Z`, amountDue, pastDueCarried, amountPaid, balance: amountDue + pastDueCarried });
const BILLS = [bill('dec', '2026-12-09', 310, 960), bill('nov', '2026-11-09', 340, 620), bill('oct', '2026-10-08', 320, 300), bill('sep', '2026-09-09', 300, 0, 280)];
const pay = (id: string, d: string, amount: number, statementId: string | null) => ({ id, paymentDate: `${d}T00:00:00.000Z`, amount, statementId, status: 'PAID' });
// The past due paid the day before the December bill printed, split across the three bills in it.
const PAID = [pay('a', '2026-12-08', 340, 'nov'), pay('b', '2026-12-08', 320, 'oct'), pay('c', '2026-12-08', 300, 'sep')];
const owedOf = (statements: any[], payments: any[]) => Object.fromEntries(runningBalanceOwed(statements, payments)!);

test('the past due paid the day before the bill printed comes off it: Owed now is the bill alone', () => {
  const v = accountView(BILLS, PAID);
  assert.deepEqual([v.owed, v.pastDue], [310, 0]);
  assert.deepEqual(owedOf(BILLS, PAID), { dec: 310, nov: 0, oct: 0, sep: 0 });
  assert.deepEqual(Object.fromEntries(owedByBillWithMarks(BILLS, PAID)!), { dec: 310, nov: 0, oct: 0, sep: 0 });
  const paid = computePaidMap(BILLS, PAID, computeResolvedByFutureCheckpoint(BILLS));
  assert.deepEqual([paid.get('dec'), paid.get('nov'), paid.get('oct'), paid.get('sep')], [false, true, true, true]);
  // Before: Owed now stayed at the bill's whole $1,270.00.
  assert.equal(accountView(BILLS, []).owed, 1270);
});

test('a property card that loads only the newest bill reads the same', () => {
  const newest = [BILLS[0]];
  // The bill each payment was filed against travels with it (the card does not load the older bills).
  const pays = PAID.map(p => ({ ...p, statement: { id: p.statementId, statementDate: BILLS.find(b => b.id === p.statementId)!.statementDate } }));
  assert.equal(accountView(newest, pays).owed, 310);
  // Nothing paid: the older arrears it carries are still owed, not dropped with the bills it did not load.
  assert.equal(accountView(newest, []).owed, 1270);
  // Money filed against no bill, after the bills it settles: taken off once.
  const loose = [pay('x', '2026-12-10', 960, null)];
  assert.equal(accountView(BILLS, loose).owed, 310);
});

test('a payment the bill did count is counted once', () => {
  // The bill printed the $960.00 as received and carried nothing in.
  const counted = [bill('dec', '2026-12-09', 310, 0, 960), ...BILLS.slice(1)];
  assert.equal(accountView(counted, PAID).owed, 310);
  assert.equal(owedOf(counted, PAID).dec, 310);
  // No payments-received figure: the bill before's $960.00 less the nothing carried in says it was counted.
  const noFigure = [bill('dec', '2026-12-09', 310, 0, null), ...BILLS.slice(1)];
  assert.equal(owedOf(noFigure, PAID).dec, 310);
  // …and carrying it all in, with no figure, says it was not.
  const carriedAll = [bill('dec', '2026-12-09', 310, 960, null), ...BILLS.slice(1)];
  assert.equal(accountView(carriedAll, PAID).owed, 310);
});

test('only the part the bill did not count moves, newest first', () => {
  // November's $340.00 reached the provider before the bill printed; the $620.00 paid after it did not.
  const pays = [pay('a', '2026-11-20', 340, 'nov'), pay('b', '2026-12-08', 620, null)];
  const statements = [bill('dec', '2026-12-09', 310, 620, 340), ...BILLS.slice(1)];
  assert.equal(accountView(statements, pays).owed, 310);
  const moved = asOfNewestBill(statements, pays);
  assert.deepEqual(moved.filter((p: any) => p.notOnBill).map((p: any) => [p.id, p.amount]), [['b', 620]]);
  // A part of one payment: $100.00 of the $340.00 was not on the bill.
  const part = asOfNewestBill([bill('dec', '2026-12-09', 310, 620, 240), ...BILLS.slice(1)], [pay('a', '2026-12-01', 340, 'nov')]);
  assert.deepEqual(part.map((p: any) => [p.amount, !!p.notOnBill]), [[240, false], [100, true]]);
});

test('nothing moves when the bill says neither what it received nor what it carried; the rule is idempotent', () => {
  const unknown = [{ ...bill('dec', '2026-12-09', 310, 0, null), pastDueCarried: null }, ...BILLS.slice(1)];
  assert.equal(asOfNewestBill(unknown, PAID), PAID);
  const once = asOfNewestBill(BILLS, PAID);
  assert.notEqual(once, PAID);
  assert.equal(asOfNewestBill(BILLS, once), once);
  assert.equal(asOfNewestBill(BILLS, PAID), once, 'memoized');
});

test('the server counts the same money for what to pay this month', () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const latest = { statementDate: d('2026-12-09'), amountDue: 310, pastDueCarried: 960, amountPaid: 0 };
  const prior = { id: 'nov', statementDate: d('2026-11-09'), amountDue: 340, pastDueCarried: 620, amountPaid: 0 };
  const pays = PAID.map(p => ({ ...p, paymentDate: new Date(p.paymentDate) }));
  assert.equal(notOnBill(latest, prior, pays), 960);
  assert.equal(notOnBill({ ...latest, pastDueCarried: 0, amountPaid: 960 }, prior, pays), 0);
  assert.equal(notOnBill({ ...latest, amountPaid: null }, prior, pays), 960, 'from what the bill before asked and this one carried');
  assert.equal(notOnBill({ ...latest, amountPaid: null, pastDueCarried: null }, prior, pays), 0, 'nothing to go on');
  assert.equal(notOnBill(latest, prior, pays.map(p => ({ ...p, status: 'FAILED' }))), 0);
});
