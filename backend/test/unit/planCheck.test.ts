/** Has the provider cancelled the payment arrangement? Made-up bills, payments and notices. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCancelCheck, PLAN_ENDED, type PlanBill, type PlanNotice } from '../../src/lib/planCheck';

const plan = { startDate: '2026-09-20', monthlyAmount: 150 };
const bill = (id: string, date: string, dueDate: string, installment: number | null, fromEmail = false): PlanBill => ({ id, date, dueDate, installment, fromEmail });
const bills = [bill('oct', '2026-10-10', '2026-10-29', 150), bill('nov', '2026-11-10', '2026-11-29', 150), bill('dec', '2026-12-10', '2026-12-31', null, true)];
const disconnect: PlanNotice = { id: 'n1', date: '2026-12-02', kind: 'DISCONNECTION', summary: 'Past due balance of $1,200.00 must be paid by Dec 16, 2026' };
const TODAY = '2026-12-22';

test('an installment missed and a shut-off notice after it: likely cancelled, dated when the installment was missed', () => {
  const r = planCancelCheck(plan, bills, [disconnect], [{ date: '2026-10-27', amount: 150 }, { date: '2026-12-15', amount: 300 }], TODAY);
  assert.ok(r);
  assert.equal(r.sure, false);
  assert.equal(r.likely, true);
  assert.equal(r.on, '2026-11-29');
  assert.equal(r.signs.length, 2, r.signs.join(' / '));
  assert.ok(r.signs[0].includes('$150.00 installment on the Nov 10 bill was due Nov 29'));
  assert.ok(r.signs[1].includes('disconnection notice came Dec 2'));
});

test('a notice that says the arrangement was cancelled: sure, on its date', () => {
  const said: PlanNotice = { id: 'n2', date: '2026-12-05', kind: 'PAST_DUE', summary: 'Your payment arrangement has been cancelled due to a missed installment.' };
  const r = planCancelCheck(plan, bills, [said], [{ date: '2026-10-27', amount: 150 }, { date: '2026-11-25', amount: 150 }], TODAY);
  assert.equal(r?.sure, true);
  assert.equal(r?.on, '2026-12-05');
  assert.ok(r?.signs[0].includes('says the arrangement was cancelled'));
  assert.ok(PLAN_ENDED.test('Broken arrangement: the full balance is now due'));
  assert.ok(PLAN_ENDED.test('Your Pay Agreement Plan has been terminated'));
  assert.ok(!PLAN_ENDED.test('Your payment arrangement installment of $150.00 is included in this bill'));
});

test('installments paid and a notice about the past due not on the plan: not asked', () => {
  const r = planCancelCheck(plan, bills, [disconnect], [{ date: '2026-10-27', amount: 150 }, { date: '2026-11-30', amount: 150 }], TODAY);
  assert.equal(r, null);
});

test('the newest bill read from its statement charges no installment, and one was missed: likely without a notice', () => {
  const read = [bill('oct', '2026-10-10', '2026-10-29', 150), bill('nov', '2026-11-10', '2026-11-29', 150), bill('dec', '2026-12-10', '2026-12-31', 0)];
  const r = planCancelCheck(plan, read, [], [{ date: '2026-10-27', amount: 150 }], TODAY);
  assert.equal(r?.likely, true);
  assert.ok(r?.signs.some(s => s.includes('Dec 10 bill charges no arrangement installment')));
  // An email bill (no breakdown) is never "dropped".
  assert.equal(planCancelCheck(plan, bills, [], [{ date: '2026-10-27', amount: 150 }], TODAY), null);
});

test('an installment not yet due, or paid within the grace days, is not missed', () => {
  const r = planCancelCheck(plan, bills, [disconnect], [{ date: '2026-10-27', amount: 150 }, { date: '2026-12-01', amount: 150 }], TODAY);
  assert.equal(r, null);
  assert.equal(planCancelCheck(plan, bills, [disconnect], [{ date: '2026-10-27', amount: 150 }], '2026-11-30'), null);
});

test('the key changes with new signs, so a "still on" is asked again only when something new shows', () => {
  const a = planCancelCheck(plan, bills, [disconnect], [{ date: '2026-10-27', amount: 150 }], TODAY)!;
  const b = planCancelCheck(plan, bills, [disconnect, { id: 'n3', date: '2026-12-18', kind: 'DISCONNECTION', summary: 'Final notice' }], [{ date: '2026-10-27', amount: 150 }], TODAY)!;
  assert.equal(a.key, b.key);
  const c = planCancelCheck(plan, [...bills.slice(0, 2), bill('dec', '2026-12-10', '2026-12-31', 0)], [disconnect], [{ date: '2026-10-27', amount: 150 }], TODAY)!;
  assert.notEqual(a.key, c.key);
});

test('a cancelled plan whose installments were on the bills: what it deferred is owed until a bill after the cancellation carries it', async () => {
  const { cancelledDeferred } = await import('../../src/lib/planCheck');
  const p = { status: 'CANCELLED', remainingBalance: 450, startDate: '2026-09-20', cancelledAt: '2026-11-29' };
  const onBills = [{ statementDate: '2026-10-10', paymentPlanAmount: 150 }, { statementDate: '2026-11-10', paymentPlanAmount: 150 }];
  assert.equal(cancelledDeferred(p, onBills), 450);
  assert.equal(cancelledDeferred(p, [...onBills, { statementDate: '2026-12-10', paymentPlanAmount: null }]), 0, 'the next bill carries it');
  assert.equal(cancelledDeferred(p, [...onBills, { statementDate: '2026-12-10', paymentPlanAmount: 150 }]), 450, 'a bill still under the plan carries none of it');
  assert.equal(cancelledDeferred(p, [{ statementDate: '2026-10-10', paymentPlanAmount: null }]), 0, 'an agreement on the side of a past due that already holds it');
  assert.equal(cancelledDeferred({ ...p, status: 'ACTIVE' }, onBills), 0);
});
