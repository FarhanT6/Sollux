/**
 * Things paid off with a bill: where each stands today (each month after the day it was entered is one more
 * payment), the account's summary, and the carrier's equipment page read into items. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { financedNow, financedSummary, cleanFinanced, monthsBetween } from '../../src/lib/financed';

const phone = { monthly: 40, paymentsMade: 12, paymentsTotal: 24, remaining: 480, totalAmount: 960, asOf: '2026-12-05', paidOffAt: null };

test('as entered, then one more payment each month after', () => {
  assert.deepEqual(financedNow(phone, '2026-12-11'), { made: 12, left: 12, remaining: 480, done: false, payoffMonth: '2027-12' });
  assert.deepEqual(financedNow(phone, '2027-03-05'), { made: 15, left: 9, remaining: 360, done: false, payoffMonth: '2027-12' });
  assert.equal(financedNow(phone, '2027-03-04').made, 14, 'the day before the month is up');
  const end = financedNow(phone, '2028-02-01');
  assert.equal(end.done, true);
  assert.equal(end.remaining, 0);
  assert.equal(end.made, 24);
  // Paid off early.
  assert.deepEqual(financedNow({ ...phone, paidOffAt: '2027-01-20' }, '2027-02-01'), { made: 24, left: 0, remaining: 0, done: true, payoffMonth: '2027-01' });
  // No balance given: the payments left at the monthly.
  assert.equal(financedNow({ ...phone, remaining: null }, '2026-12-11').remaining, 480);
  assert.equal(monthsBetween('2026-01-31', '2026-03-01'), 1);
});

test("the account's summary leaves out what is paid off", () => {
  const items = [phone, { ...phone, paymentsMade: 23, remaining: 41.2 }, { ...phone, paidOffAt: '2026-10-01' }];
  assert.deepEqual(financedSummary(items, '2026-12-11'), { count: 2, monthly: 80, remaining: 521.2, lastPayoff: '2027-12' });
});

test("the carrier's equipment table read into items: 12 of 24, the line's last 4 only", () => {
  const items = cleanFinanced({ items: [
    { line: '(555) 010-4471', monthly: '$40.00', paymentsMade: 12, paymentsTotal: 24, remaining: '$480.00', totalAmount: '$959.99' },
    { label: 'Tablet', line: '555-010-9902', monthly: 15, paymentsRemaining: 6, paymentsTotal: 24, remaining: null },
    { line: '5550101234', monthly: 0, paymentsMade: 3, paymentsTotal: 24 },
    { line: '5550101234', monthly: 20, paymentsMade: 30, paymentsTotal: 24 },
  ] });
  assert.deepEqual(items, [
    { label: 'Line ending 4471', lineLast4: '4471', monthly: 40, paymentsMade: 12, paymentsTotal: 24, remaining: 480, totalAmount: 959.99 },
    { label: 'Tablet', lineLast4: '9902', monthly: 15, paymentsMade: 18, paymentsTotal: 24, remaining: null, totalAmount: null },
  ]);
});
