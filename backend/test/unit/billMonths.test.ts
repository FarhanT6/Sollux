/**
 * Bills named by the month they were billed (made-up dates): a bill out Dec 14 and due Jan 4 is December's; two bills
 * in one month are told apart by the month before (empty: the earlier is its) or after (the later is its); with both
 * taken they stay and the month is reported; a bill sent twice for one period is never moved.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assignBillMonths, billMonthName, billedMonth } from '../../src/lib/billMonths';

const bill = (id: string, statementDate: string, extra: Record<string, string | boolean> = {}) => ({ id, statementDate, ...extra });
const months = (r: ReturnType<typeof assignBillMonths>) => Object.fromEntries(r.month);

test('named by the month billed, not the month due', () => {
  assert.equal(billedMonth(bill('a', '2026-12-14', { dueDate: '2027-01-04' })), '2026-12');
  const r = assignBillMonths([bill('nov', '2026-11-14'), bill('dec', '2026-12-14', { dueDate: '2027-01-04' })]);
  assert.deepEqual(months(r), { nov: '2026-11', dec: '2026-12' });
  assert.equal(billMonthName('2026-12'), 'Dec 2026');
});

test('two in one month: the later is next month\'s when the month before has its bill', () => {
  const r = assignBillMonths([bill('nov', '2026-11-03'), bill('d4', '2026-12-04'), bill('d29', '2026-12-29')]);
  assert.deepEqual(months(r), { nov: '2026-11', d4: '2026-12', d29: '2027-01' });
  assert.deepEqual(r.moved.get('d29'), { from: '2026-12', to: '2027-01' });
  assert.deepEqual(r.doubled, []);
});

test('two in one month and no bill the month before: the earlier is that month\'s', () => {
  const r = assignBillMonths([bill('oct', '2026-10-02'), bill('d4', '2026-12-04'), bill('d29', '2026-12-29'), bill('jan', '2027-01-28')]);
  assert.deepEqual(months(r), { oct: '2026-10', d4: '2026-11', d29: '2026-12', jan: '2027-01' });
});

test('both sides taken (a cycle shorter than a month): both stay, the month is reported, the later is the 2nd', () => {
  const r = assignBillMonths([bill('feb', '2026-02-01'), bill('m1', '2026-03-01'), bill('m30', '2026-03-30'), bill('apr', '2026-04-28')]);
  assert.deepEqual(months(r), { feb: '2026-02', m1: '2026-03', m30: '2026-03', apr: '2026-04' });
  assert.deepEqual(r.doubled, ['2026-03']);
  assert.equal(r.nth.get('m30'), 2);
  assert.equal(billMonthName('2026-03', r.nth.get('m30')), 'Mar 2026 (2nd)');
});

test('one bill sent twice for the same period is not moved; a down payment is never counted', () => {
  const same = assignBillMonths([
    bill('nov', '2026-11-05', { billingPeriodEnd: '2026-10-31' }),
    bill('a', '2026-12-05', { billingPeriodEnd: '2026-11-30' }), bill('a2', '2026-12-12', { billingPeriodEnd: '2026-11-30' }),
  ]);
  assert.deepEqual(months(same), { nov: '2026-11', a: '2026-12', a2: '2026-12' });
  const down = assignBillMonths([bill('nov', '2026-11-05'), bill('dp', '2026-12-02', { isDownPayment: true }), bill('dec', '2026-12-05')]);
  assert.deepEqual(months(down), { nov: '2026-11', dp: '2026-12', dec: '2026-12' });
  assert.deepEqual(down.doubled, []);
});
