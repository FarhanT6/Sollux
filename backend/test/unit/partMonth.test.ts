/**
 * The part month at move-in: in the move-in month (the default), or the month after it with the move-in month
 * charged in full (`proratedNextMonth`). Made-up lease and amounts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monthRentDue, partMonthOf } from '../../src/lib/rentDue';
import { rentForMonth } from '../../src/lib/pastDueLedger';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const lease = { rentAmount: 1400, startDate: d('2026-03-09'), firstMonthRent: 1100 };

test('the part month in the move-in month (the default)', () => {
  assert.equal(monthRentDue(lease, d('2026-03-01')), 1100);
  assert.equal(monthRentDue(lease, d('2026-04-01')), 1400);
  assert.equal(partMonthOf(lease), '2026-03');
});

test('the move-in month in full, the part month the month after', () => {
  const next = { ...lease, proratedNextMonth: true };
  assert.equal(monthRentDue(next, d('2026-02-01')), 0);
  assert.equal(monthRentDue(next, d('2026-03-01')), 1400);
  assert.equal(monthRentDue(next, d('2026-04-01')), 1100);
  assert.equal(monthRentDue(next, d('2026-05-01')), 1400);
  assert.equal(partMonthOf(next), '2026-04');
  // The payment history's month figure follows it, rent changes or not.
  assert.equal(rentForMonth(next, [{ effectiveDate: d('2026-03-09'), previousAmount: null, newAmount: 1400 }], '2026-04', '2026-04-01'), 1100);
});

test('no figure set: the part month by days, whichever month takes it', () => {
  const byDays = { rentAmount: 1400, startDate: d('2026-03-09'), proratedNextMonth: true };
  assert.equal(monthRentDue(byDays, d('2026-03-01')), 1400);
  assert.equal(monthRentDue(byDays, d('2026-04-01')), 1038.71); // 23 of March's 31 days
  assert.equal(partMonthOf({ rentAmount: 1400, startDate: d('2026-03-01'), proratedNextMonth: true }), null);
});
