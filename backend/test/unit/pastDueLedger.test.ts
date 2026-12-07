/**
 * The past due right after each payment, walked back from today's balance. Made-up lease and amounts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pastDueAfterPayments, rentForMonth, type LedgerLease, type LedgerPayment } from '../../src/lib/pastDueLedger';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const pay = (id: string, paid: string, amount: number, period: string, extra: Partial<LedgerPayment> = {}): LedgerPayment =>
  ({ id, amount, appliedToArrears: 0, periodDate: d(`${period}-01`), paidDate: d(paid), status: 'RECEIVED', ...extra });

test('rent due the 15th: a payment before the due day owes less than one after it', () => {
  const lease: LedgerLease = { rentAmount: 2000, startDate: d('2025-01-01'), rentDueDay: 15, lateFeeGraceDays: 0, arrearsBalance: 9000, arrearsCaughtUpThrough: d('2026-11-01') };
  const r = pastDueAfterPayments({
    lease, today: '2026-12-05', charges: [], changes: [],
    payments: [
      pay('a', '2026-11-13', 500, '2026-11', { appliedToArrears: 500 }),
      pay('b', '2026-11-16', 300, '2026-11', { appliedToArrears: 300 }),
      pay('c', '2026-11-24', 600, '2026-11', { appliedToArrears: 600 }),
    ],
  });
  assert.equal(r.now, 9000); // December's rent is not due until the 15th
  assert.equal(r.byPayment.get('c'), 9000);
  assert.equal(r.byPayment.get('b'), 9600);
  assert.equal(r.byPayment.get('a'), 7900); // before November's $2,000 came due on the 15th
});

test('this month due and partly paid counts in today’s figure; a pending payment gets none', () => {
  const lease: LedgerLease = { rentAmount: 1500, startDate: d('2025-01-01'), rentDueDay: 1, lateFeeGraceDays: 3, arrearsBalance: 0, arrearsCaughtUpThrough: d('2026-11-01') };
  const r = pastDueAfterPayments({
    lease, today: '2026-12-05', charges: [], changes: [],
    payments: [
      pay('nov', '2026-11-30', 1500, '2026-11'),
      pay('dec', '2026-12-02', 1000, '2026-12'),
      pay('pending', '2026-12-04', 500, '2026-12', { status: 'PENDING' }),
    ],
  });
  assert.equal(r.now, 500);
  assert.equal(r.byPayment.get('dec'), 500);
  assert.equal(r.byPayment.get('nov'), 0);
  assert.equal(r.byPayment.get('pending'), null);
});

test('a late fee counts the day after the grace days', () => {
  const lease: LedgerLease = { rentAmount: 1000, startDate: d('2025-01-01'), rentDueDay: 1, lateFeeGraceDays: 3, arrearsBalance: 0, arrearsCaughtUpThrough: d('2026-11-01') };
  const r = pastDueAfterPayments({
    lease, today: '2026-12-20', changes: [], charges: [{ amount: 50, periodDate: d('2026-12-01') }],
    payments: [pay('early', '2026-12-03', 400, '2026-12'), pay('late', '2026-12-10', 400, '2026-12')],
  });
  assert.equal(r.now, 250); // 1,000 + 50 − 800
  assert.equal(r.byPayment.get('late'), 250);
  assert.equal(r.byPayment.get('early'), 600); // before the fee on the 5th
});

test('a month before a rent change asks the old rent', () => {
  const lease = { rentAmount: 1500, startDate: d('2025-01-01') };
  const changes = [{ effectiveDate: d('2026-07-01'), previousAmount: 1400, newAmount: 1500 }];
  assert.equal(rentForMonth(lease, changes, '2026-06', '2026-06-01'), 1400);
  assert.equal(rentForMonth(lease, changes, '2026-07', '2026-07-01'), 1500);
});

test('a past due set by hand on a payment: that payment and the ones after read from it, the ones before stay', () => {
  const lease: LedgerLease = { rentAmount: 1000, startDate: d('2025-01-01'), rentDueDay: 1, lateFeeGraceDays: 0, arrearsBalance: 500, arrearsCaughtUpThrough: d('2026-11-01') };
  const payments = [
    pay('a', '2026-10-05', 600, '2026-10', { createdAt: d('2026-10-05') }),
    pay('b', '2026-10-21', 400, '2026-10', { createdAt: d('2026-10-21') }),
    pay('c', '2026-11-10', 900, '2026-11', { createdAt: d('2026-11-10') }),
  ];
  const before = pastDueAfterPayments({ lease, today: '2026-11-20', charges: [], changes: [], payments });
  // The owner says that after b the tenant owed $300 more than Sollux had: the balance moved by +300.
  const after = pastDueAfterPayments({
    lease: { ...lease, arrearsBalance: 800 }, today: '2026-11-20', charges: [], changes: [], payments,
    adjustments: [{ id: 'x', amount: 300, onDate: d('2026-10-21'), afterCreatedAt: d('2026-10-21') }],
  });
  assert.equal(after.byPayment.get('b'), before.byPayment.get('b')! + 300);
  assert.equal(after.byPayment.get('c'), before.byPayment.get('c')! + 300);
  assert.equal(after.byPayment.get('a'), before.byPayment.get('a'));
  assert.equal(after.now, before.now + 300);
});

test('something else paid for with the rent (a pet fee) is charged and paid the same day: the past due is as it was', () => {
  const lease: LedgerLease = { rentAmount: 1000, startDate: d('2025-01-01'), rentDueDay: 1, lateFeeGraceDays: 3, arrearsBalance: 0, arrearsCaughtUpThrough: d('2026-11-01') };
  const base = { lease, today: '2026-12-20', changes: [] };
  const without = pastDueAfterPayments({ ...base, charges: [], payments: [pay('rent', '2026-12-02', 600, '2026-12')] });
  const withFee = pastDueAfterPayments({
    ...base,
    charges: [{ amount: 40, periodDate: d('2026-12-01'), kind: 'PET', chargedOn: d('2026-12-02') }],
    payments: [pay('rent', '2026-12-02', 600, '2026-12'), pay('pet', '2026-12-02', 40, '2026-12')],
  });
  assert.equal(withFee.now, without.now);
  assert.equal(withFee.byPayment.get('pet'), without.byPayment.get('rent'));
});
