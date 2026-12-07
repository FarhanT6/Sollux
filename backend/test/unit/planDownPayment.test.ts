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
