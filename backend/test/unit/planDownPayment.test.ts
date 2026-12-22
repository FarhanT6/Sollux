/**
 * A payment arrangement's down payment still due (SDG&E's "Down Payment · Due: <date>" on a plan made before it is
 * paid): what is still to pay, and which payment pays it. Made-up amounts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downPaymentDue, paysDownPayment } from '../../src/lib/planDownPayment';

test('a down payment with a due date and not paid is still due; paid, or with no due date, it is not', () => {
  assert.deepEqual(downPaymentDue({ downPayment: '120.00', downPaymentDue: new Date('2027-01-09T00:00:00Z') }), { amount: 120, due: '2027-01-09' });
  assert.deepEqual(downPaymentDue({ downPayment: 120, downPaymentDue: '2027-01-09T00:00:00.000Z', downPaymentPaidAt: null }), { amount: 120, due: '2027-01-09' });
  assert.equal(downPaymentDue({ downPayment: 120, downPaymentDue: '2027-01-09', downPaymentPaidAt: '2027-01-07' }), null);
  // Entered before due dates were kept: paid when the plan was made.
  assert.equal(downPaymentDue({ downPayment: 120, downPaymentDue: null }), null);
  assert.equal(downPaymentDue({ downPayment: null, downPaymentDue: '2027-01-09' }), null);
  assert.equal(downPaymentDue(null), null);
});

test('the payment that pays it: its amount within a dollar, or at least it toward the arrangement', () => {
  assert.ok(paysDownPayment(120, { amount: 120 }));
  assert.ok(paysDownPayment(120, { amount: 120.6 }));
  assert.ok(!paysDownPayment(120, { amount: 41.12 }));
  // The bill and the down payment in one payment: what is beyond the bill.
  assert.ok(paysDownPayment(120, { amount: 145.3, towardPlan: 120 }));
  assert.ok(!paysDownPayment(120, { amount: 66.42, towardPlan: 41.12 }));
});

// Where the leftover goes: $7,325.40 with $1,500.00 down at $485.00 a month is 12 × $485.00 and $5.40 over.
test('the leftover on the last, the first, a numbered installment, or its own', async () => {
  const { planInstallments, planProgress } = await import('../../src/lib/planDownPayment');
  const base = { totalAmount: 7325.40, downPayment: 1500, monthlyAmount: 485 };
  const last = planInstallments({ ...base, remainderOn: 'LAST' });
  assert.equal(last.length, 12);
  assert.equal(last[11], 490.40);
  assert.equal(last[0], 485);
  assert.equal(planInstallments({ ...base, remainderOn: 'FIRST' })[0], 490.40);
  assert.equal(planInstallments({ ...base, remainderOn: '5' })[4], 490.40);
  const own = planInstallments({ ...base, remainderOn: null });
  assert.equal(own.length, 13, 'unset: an installment of its own, as before');
  assert.equal(own[12], 5.40);
  assert.equal(planInstallments({ totalAmount: 1200, monthlyAmount: 100, remainderOn: 'LAST' }).length, 12, 'a whole number: nothing over');
  // Where it stands: nothing paid yet (the down payment paid), 12 left, the next $485.00.
  assert.deepEqual(planProgress({ ...base, remainderOn: 'LAST', remainingBalance: 5825.40 }), { count: 12, left: 12, next: 485 });
  // Eleven paid: the last one asks for the whole $490.40, not $485.00 and a 13th month.
  assert.deepEqual(planProgress({ ...base, remainderOn: 'LAST', remainingBalance: 490.40 }), { count: 12, left: 1, next: 490.40 });
  // The down payment still owed sits on the plan but is not an installment.
  assert.deepEqual(planProgress({ ...base, remainderOn: 'LAST', downPaymentDue: '2026-12-28', remainingBalance: 7325.40 }), { count: 12, left: 12, next: 485 });
  // Part of an installment paid: what is left of it.
  assert.deepEqual(planProgress({ ...base, remainderOn: 'LAST', remainingBalance: 5825.40 - 300 }), { count: 12, left: 12, next: 185 });
  assert.deepEqual(planProgress({ ...base, remainderOn: 'LAST', remainingBalance: 0 }), { count: 12, left: 0, next: null });
});
