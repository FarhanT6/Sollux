/** Where it went: what came in, the regular costs, the one-time costs, and what is left of a sum that came in. Made-up figures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeFlow, billGroup, expenseGroup, walletSpendGroup, isPaymentEcho, type FlowIn, type FlowOut } from '../../src/lib/moneyFlow';

const inn = (amount: number, group: string, regular = true): FlowIn => ({ date: '2026-12-05', amount, what: group, group, regular, ref: `${group}:${amount}` });
const out = (amount: number, group: string, kind: 'regular' | 'oneTime'): FlowOut => ({ date: '2026-12-10', amount, what: group, group, kind, for: null, ref: `${group}:${amount}` });

test('rent against the regular costs, and the one-time costs out of what is left and the extra money', () => {
  const s = summarizeFlow(
    [inn(9000, 'Rent'), inn(300, 'Paid-back utilities'), inn(50_000, 'Other income', false)],
    [out(6200, 'Mortgages & loans', 'regular'), out(1400, 'Utilities', 'regular'), out(2500, 'Repairs & handyman', 'oneTime'), out(8000, 'Projects', 'oneTime'), out(1800, 'Property tax', 'oneTime')],
    { amount: 50_000, what: 'Check from the sale', date: '2026-12-01' },
  );
  assert.deepEqual([s.in.total, s.in.regular, s.in.extra], [59_300, 9300, 50_000]);
  assert.deepEqual([s.regular.total, s.oneTime.total, s.regularLeft, s.left], [7600, 12_300, 1700, 39_400]);
  assert.deepEqual(s.oneTime.groups.map(g => g.group), ['Property tax', 'Repairs & handyman', 'Projects']);
  // Rent covered the regular costs: the sum lost only the one-time costs.
  assert.deepEqual(s.fromSum, { amount: 50_000, what: 'Check from the sale', date: '2026-12-01', oneTime: 12_300, shortfall: 0, left: 37_700 });
});

test('rent short of the regular costs: the shortfall comes out of the sum too', () => {
  const s = summarizeFlow([inn(4000, 'Rent'), inn(20_000, 'Other income', false)], [out(5000, 'Mortgages & loans', 'regular'), out(3000, 'Improvements & demolition', 'oneTime')], { amount: 20_000, what: 'Check', date: '2026-12-01' });
  assert.equal(s.regularLeft, -1000);
  assert.deepEqual([s.fromSum!.shortfall, s.fromSum!.left], [1000, 16_000]);
});

test('what each record is: property tax once a year, every other bill regular; expenses by kind', () => {
  assert.deepEqual(billGroup('TAXES'), { group: 'Property tax', kind: 'oneTime' });
  assert.deepEqual(billGroup('ELECTRIC'), { group: 'Utilities', kind: 'regular' });
  assert.deepEqual(billGroup('INSURANCE'), { group: 'Insurance', kind: 'regular' });
  assert.deepEqual(expenseGroup('CAPITAL_IMPROVEMENT', false), { group: 'Improvements & demolition', kind: 'oneTime' });
  assert.deepEqual(expenseGroup('SUPPLIES', false), { group: 'Materials & supplies', kind: 'oneTime' });
  assert.deepEqual(expenseGroup('PROPERTY_MANAGEMENT', false), { group: 'Property management', kind: 'regular' });
  assert.deepEqual(expenseGroup('OTHER', true), { group: 'Personal', kind: 'oneTime' });
  assert.deepEqual(walletSpendGroup('PERSONAL'), { group: 'Personal', kind: 'oneTime' });
  assert.deepEqual(walletSpendGroup(null), { group: 'Other', kind: 'oneTime' });
});

test('a wallet entry the loans or bills panel wrote beside its payment is that payment', () => {
  const pays = [{ amount: 1250, date: '2026-12-03' }];
  assert.equal(isPaymentEcho('Loan payment — Sample Bank', 1250, '2026-12-03', pays), true);
  assert.equal(isPaymentEcho('Bill — Sample Power', 1250, '2026-12-05', pays), true);
  assert.equal(isPaymentEcho('Loan payment — Sample Bank', 900, '2026-12-03', pays), false);
  assert.equal(isPaymentEcho('Cash for the plumber', 1250, '2026-12-03', pays), false);
});
