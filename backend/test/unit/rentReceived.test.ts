/** What a month's rent money was for (lib/rentReceived.ts): the month's rent, its fees, what was past due. Made-up figures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rentReceived, sumReceived, type ReceivedPayment } from '../../src/lib/rentReceived';

const pay = (amount: number, paid: string, extra: Partial<ReceivedPayment> & { for?: string } = {}): ReceivedPayment => {
  const { for: month, ...rest } = extra;
  return { amount, appliedToArrears: 0, periodDate: `${month ?? paid.slice(0, 7)}-01`, paidDate: paid, status: 'RECEIVED', ...rest };
};
const dec = (expected: number, payments: ReceivedPayment[], extra: { lateFee?: number; other?: number } = {}) => rentReceived({ month: '2026-12', expected, payments, ...extra });

test('rent for the month and money toward past due are told apart, and add up to what was collected', () => {
  const r = dec(1000, [pay(1000, '2026-12-03'), pay(500, '2026-12-20', { appliedToArrears: 500 })]);
  assert.deepEqual([r.rent, r.pastDue, r.total], [1000, 500, 1500]);
  // One payment that did both; the month is short by what went to back rent.
  const both = dec(1000, [pay(900, '2026-12-03', { appliedToArrears: 300 })]);
  assert.deepEqual([both.rent, both.pastDue, both.total], [600, 300, 900]);
});

test('a payment made this month for an earlier month is past due; for a later one it is ahead and not counted', () => {
  const r = dec(1000, [pay(1000, '2026-12-01'), pay(400, '2026-12-10', { for: '2026-10' }), pay(1000, '2026-12-30', { for: '2027-01' })]);
  assert.deepEqual([r.rent, r.pastDue, r.total, r.ahead], [1000, 400, 1400, 1000]);
});

test('rent paid before the month began is the month’s rent; what an earlier payment did for back rent is that month’s', () => {
  const r = dec(1000, [pay(1200, '2026-11-29', { for: '2026-12', appliedToArrears: 200 })]);
  assert.deepEqual([r.rent, r.early, r.pastDue, r.total], [1000, 1000, 0, 1000]);
  const nov = rentReceived({ month: '2026-11', expected: 1000, payments: [pay(1200, '2026-11-29', { for: '2026-12', appliedToArrears: 200 })] });
  assert.deepEqual([nov.rent, nov.pastDue, nov.ahead, nov.total], [0, 200, 1000, 200]);
});

test('late fees and other charges are not the month’s rent, nor is what is paid over it', () => {
  // A $50 pet fee is charged at what was paid for it, so it comes first; the late fee after the rent.
  assert.deepEqual(['rent', 'fees', 'over', 'total'].map(k => (dec(1000, [pay(1000, '2026-12-03'), pay(50, '2026-12-03')], { other: 50 }) as any)[k]), [1000, 50, 0, 1050]);
  assert.deepEqual(['rent', 'fees'].map(k => (dec(1000, [pay(950, '2026-12-03'), pay(50, '2026-12-03')], { other: 50 }) as any)[k]), [950, 50], 'the rent is still $50 short');
  assert.deepEqual(['rent', 'fees', 'over'].map(k => (dec(1000, [pay(1100, '2026-12-08')], { lateFee: 75 }) as any)[k]), [1000, 75, 25]);
  assert.deepEqual(['rent', 'fees'].map(k => (dec(1000, [pay(980, '2026-12-08')], { lateFee: 75 }) as any)[k]), [980, 0]);
});

test('pending money is not collected; a credit counts and is named; a month marked paid to date is not past due money', () => {
  const r = dec(1000, [pay(700, '2026-12-05', { status: 'PENDING' }), pay(300, '2026-12-05', { method: 'CREDIT' }), pay(900, '2026-12-05', { for: '2026-09', applyTo: 'HISTORY' })]);
  assert.deepEqual([r.rent, r.pending, r.credits, r.pastDue, r.total], [300, 700, 300, 0, 300]);
  // One on its way for a later month is that month's.
  assert.equal(dec(1000, [pay(700, '2026-12-30', { status: 'PENDING', for: '2027-01' })]).pending, 0);
});

test('totals add up across tenants', () => {
  const t = sumReceived([dec(1000, [pay(1000.1, '2026-12-03')]), dec(1000, [pay(900.2, '2026-12-03', { appliedToArrears: 100.1 })])]);
  assert.deepEqual([t.rent, t.over, t.pastDue, t.total], [1800.1, 0.1, 100.1, 1900.3]);
  assert.equal(Math.round((t.rent + t.fees + t.over + t.pastDue) * 100), Math.round(t.total * 100));
});
