/**
 * The paid rule (frontend lib/paidState.ts, shared by the account page and the Bills grid), made-up
 * figures: a bill page saved from a portal that lists bills one by one shows that bill's balance
 * alone, so a newer page whose balance is its own charge does not prove the older bills paid.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeResolvedByFutureCheckpoint, computePaidMap } from '../../../frontend/src/lib/paidState';

const bill = (id: string, d: string, raw: Record<string, unknown>) => ({ id, statementDate: d, dueDate: d, amountDue: 3.5, balance: 3.5, pastDueCarried: null, rawDataJson: raw });
const status = (statements: any[], payments: any[] = []) =>
  Object.fromEntries(computePaidMap(statements, payments, computeResolvedByFutureCheckpoint(statements)));

test("a saved bill page does not mark the bills before it paid", () => {
  const pages = ['2026-11-25', '2026-10-25', '2026-09-25'].map((d, i) => bill(['dec', 'nov', 'oct'][i], d, { pageSaved: true, pdfToCome: false }));
  const paid = status(pages, [{ id: 'p', statementId: 'oct', amount: 3.5, paymentDate: '2026-10-10', status: 'PAID' }]);
  assert.deepEqual(paid, { oct: true, nov: false, dec: false });
});

test('a statement whose balance is its own charge still settles the bills before it', () => {
  const statements = ['2026-11-25', '2026-10-25', '2026-09-25'].map((d, i) => bill(['dec', 'nov', 'oct'][i], d, { source: 'pdf_import' }));
  assert.deepEqual(status(statements), { oct: true, nov: true, dec: false });
});

test('the Bills grid passes the flag on its own', () => {
  const rows = [{ ...bill('dec', '2026-11-25', {}), rawDataJson: undefined, pageSaved: true }, { ...bill('nov', '2026-10-25', {}), rawDataJson: undefined, pageSaved: true }];
  assert.deepEqual(status(rows), { nov: false, dec: false });
});

test("Owed now counts an older bill still open that the newest page does not carry", async () => {
  const { olderOpenBills, accountView } = await import('../../../frontend/src/lib/paidState');
  const pages = ['2026-11-25', '2026-10-25', '2026-09-25'].map((d, i) => bill(['dec', 'nov', 'oct'][i], d, { pageSaved: true, pdfToCome: false }));
  const pays = [{ id: 'p', statementId: 'oct', amount: 3.5, paymentDate: '2026-10-10', status: 'PAID' }];
  const paidMap = computePaidMap(pages, pays, computeResolvedByFutureCheckpoint(pages));
  assert.deepEqual(olderOpenBills(pages, pays, paidMap), { total: 3.5, count: 1 });
  assert.equal(accountView(pages, pays).owed, 7);
  // A newest bill that carries the older one's balance already holds it: not counted twice.
  const carried = [{ ...bill('dec', '2026-11-25', {}), pastDueCarried: 3.5, balance: 7 }, bill('nov', '2026-10-25', {})];
  assert.equal(olderOpenBills(carried, [], computePaidMap(carried, [], computeResolvedByFutureCheckpoint(carried))).total, 0);
  assert.equal(accountView(carried, []).owed, 7);
});

test("a payment logged toward a bill that printed it is counted once: a part payment leaves the rest owed", async () => {
  const { accountView } = await import('../../../frontend/src/lib/paidState');
  // A policy statement: premium $1,200.00, "Payments received $700.00", dated before the payment was made.
  const policy = [{ id: 'jul', statementDate: '2026-07-01', dueDate: '2026-07-15', amountDue: 1200, pastDueCarried: null, amountPaid: 700, balance: 500 }];
  const ach = [{ id: 'p', statementId: 'jul', amount: 700, paymentDate: '2026-09-15', status: 'PAID' }];
  assert.deepEqual(status(policy, ach), { jul: false });
  assert.equal(accountView(policy, ach).owed, 500);
  // Printed and not logged anywhere, it still counts toward the bill.
  assert.deepEqual(status(policy, [{ id: 'q', statementId: 'jul', amount: 500, paymentDate: '2026-09-15', status: 'PAID' }]), { jul: true });
  // A part payment filed against the newest bill comes off Owed now.
  const plain = [{ id: 'aug', statementDate: '2026-08-01', dueDate: '2026-08-20', amountDue: 300, pastDueCarried: null }];
  assert.equal(accountView(plain, [{ id: 'r', statementId: 'aug', amount: 120, paymentDate: '2026-08-10', status: 'PAID' }]).owed, 180);
});

test('Mark paid on a bill whose carried-in bill was marked paid first records only its own part', async () => {
  const { leftToMarkPaid, runningBalanceOwed } = await import('../../../frontend/src/lib/paidState');
  // August asked $400.00; October carried it in with its own $380.00 ($780.00 printed).
  const aug = { id: 'aug', statementDate: '2026-07-29', dueDate: '2026-08-13', amountDue: 400, pastDueCarried: null };
  const oct = { id: 'oct', statementDate: '2026-09-30', dueDate: '2026-10-15', amountDue: 380, pastDueCarried: 400 };
  const statements = [oct, aug];
  // August marked paid today.
  const marked = [{ id: 'p1', statementId: 'aug', amount: 400, paymentDate: '2026-11-30', status: 'PAID' }];
  assert.equal(leftToMarkPaid(oct, marked, statements), 380, 'not $780 again');
  // Marked the other way round, October first, August is already covered.
  const octFirst = [{ id: 'p2', statementId: 'oct', amount: 780, paymentDate: '2026-11-30', status: 'PAID' }];
  assert.equal(runningBalanceOwed(statements, octFirst)?.get('aug'), 0);
  // A part payment already filed against the bill comes off too.
  assert.equal(leftToMarkPaid(oct, [...marked, { id: 'p3', statementId: 'oct', amount: 100, paymentDate: '2026-10-10', status: 'PAID' }], statements), 280);
});

test('a bill shows what it printed: a late fee charged after it is its own line', async () => {
  const { printedTotalOf, addedFeeOf, openBalanceOf } = await import('../../../frontend/src/lib/paidState');
  // Printed $400.00; a $20.00 penalty went on after it (found in the next bill's balance).
  const s = { id: 'a', statementDate: '2026-07-29', amountDue: 420, pastDueCarried: null, carriedFee: '20.00' };
  assert.deepEqual([printedTotalOf(s), addedFeeOf(s), openBalanceOf(s)], [400, 20, 420]);
  // A late fee logged with the payment that paid it is not on the bill either.
  const b = { id: 'b', statementDate: '2026-07-29', amountDue: 420, pastDueCarried: null };
  const paid = [{ id: 'p', statementId: 'b', amount: 420, lateFeeAdded: 20, paymentDate: '2026-09-20', status: 'PAID' }];
  assert.deepEqual([printedTotalOf(b, paid), addedFeeOf(b, paid)], [400, 20]);
});
