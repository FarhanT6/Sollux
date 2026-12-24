import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrearsAsOf } from '../../src/lib/arrearsAsOf';

const lease = { rentAmount: 3700, startDate: new Date('2025-01-01T00:00:00Z') };
const pay = (paid: string, period: string, amount: number, toArrears = amount) =>
  ({ id: paid + amount, amount, appliedToArrears: toArrears, periodDate: new Date(`${period}-01T00:00:00Z`), paidDate: new Date(`${paid}T00:00:00Z`), status: 'RECEIVED' });

test('a notice figure carried forward: payments since come off, an ended month goes on', () => {
  const payments = [
    pay('2026-09-14', '2026-09', 600),            // before the notice: already in its figure
    pay('2026-10-05', '2026-10', 500), pay('2026-10-05', '2026-10', 600), pay('2026-10-10', '2026-10', 500),
    pay('2026-10-17', '2026-10', 1000), pay('2026-10-28', '2026-10', 1000), pay('2026-10-31', '2026-10', 600),
  ];
  const r = arrearsAsOf({ lease, amount: 22550, through: '2026-09', asOf: '2026-10-05', today: '2026-11-02', payments, charges: [] });
  // 22,550 − 4,200 paid since + October's 3,700 (all of October's money went to the balance).
  assert.equal(r.balance, 22050);
  assert.equal(r.lastRolled, '2026-10');
});

test('a payment credited to an ended month reduces what that month adds', () => {
  const r = arrearsAsOf({ lease, amount: 1000, through: '2026-09', asOf: '2026-10-01', today: '2026-11-02', payments: [pay('2026-10-03', '2026-10', 3700, 0)], charges: [] });
  assert.equal(r.balance, 1000);
});

test('back rent from what he owes in all today: this month still owed is counted on its own', async () => {
  const { arrearsFromTotal, thisMonthOwed } = await import('../../src/lib/arrearsAsOf');
  const lease2 = { rentAmount: 1500, startDate: new Date('2025-01-01T00:00:00Z'), rentDueDay: 1 };
  const fee = [{ amount: 50, periodDate: new Date('2026-12-01T00:00:00Z') }];
  // Two payments this month, both put toward back rent: the month's rent and its late fee are still owed.
  const payments = [pay('2026-11-20', '2026-12', 1200, 1200), pay('2026-12-20', '2026-12', 1200, 1200)];
  const r = arrearsFromTotal({ lease: lease2, amount: 1800, today: '2026-12-23', payments, charges: fee });
  assert.equal(r.thisMonth, 1550);
  assert.equal(r.balance, 250, '1,800 in all less December’s 1,550');
  assert.equal(r.lastRolled, '2026-11');
  // Paid for the month itself: nothing of it is owed, and all of the figure is back rent.
  assert.equal(arrearsFromTotal({ lease: lease2, amount: 900, today: '2026-12-23', payments: [pay('2026-12-02', '2026-12', 1550, 0)], charges: fee }).balance, 900);
  // Before the due day the month is owed by no one yet.
  assert.equal(thisMonthOwed({ lease: { ...lease2, rentDueDay: 15 }, today: '2026-12-10', payments: [], charges: [] }).owed, 0);
});

test('a balance from June dated the day after June: the payments since come off; dated months later they do not', () => {
  const lease2 = { rentAmount: 1500, startDate: new Date('2025-01-01T00:00:00Z') };
  const payments = [pay('2026-07-10', '2026-07', 1000, 0), pay('2026-09-10', '2026-09', 2500, 1000), pay('2026-11-20', '2026-12', 1200, 1200)];
  const right = arrearsAsOf({ lease: lease2, amount: 3000, through: '2026-06', asOf: '2026-07-01', today: '2026-12-23', payments, charges: [] });
  // 3,000 + Jul 500 + Aug 1,500 + Oct 1,500 + Nov 1,500 − 1,000 and 1,200 toward the balance.
  assert.equal(right.balance, 5800);
  const stale = arrearsAsOf({ lease: lease2, amount: 3000, through: '2026-06', asOf: '2026-12-23', today: '2026-12-23', payments, charges: [] });
  assert.equal(stale.balance, 8000, 'dated today, the payments toward the balance before it are taken as already in the figure');
});
