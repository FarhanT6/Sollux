/**
 * A payment arrangement made before its down payment is paid (SDG&E: $612.40 plan, $120.00 down due Jan 9, then
 * installments on the bills): the down payment stays on the plan and is what the account asks for; the payment of it
 * takes it off, and deleting that payment makes it due again. A plan with no due date is entered with it paid, as
 * before. Made-up property, account and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
let userId = '', accountId = '', statementId = '';

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  userId = (await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any })).id;
  const p = await db.property.create({ data: { userId, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  accountId = (await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Power', providerSlug: 'gmail-fallback', category: 'ELECTRIC', accountNumber: '123456-654321' } as any })).id;
  // The latest bill: $25.30 of its own, $650.00 carried in.
  statementId = (await db.statement.create({ data: { utilityAccountId: accountId, statementDate: new Date('2026-11-27T00:00:00Z'), dueDate: new Date('2026-12-17T00:00:00Z'), amountDue: 25.3, pastDueCarried: 650, balance: 675.3 } as any })).id;
});
after(async () => { if (!skip) await api.stop(); });

const json = { 'content-type': 'application/json' };
const savePlan = (body: Record<string, unknown>) => fetch(`${api.url}/api/utilities/${accountId}/payment-plan`, { method: 'POST', headers: json, body: JSON.stringify({ totalAmount: 612.4, monthlyAmount: 41.12, downPayment: 120, startDate: '2026-12-06', ...body }) }).then(async r => { assert.equal(r.status, 200, await r.clone().text()); return r.json() as Promise<any>; });
const planNow = () => api.db.paymentPlan.findUnique({ where: { utilityAccountId: accountId } });

test('due and not paid: it stays on the plan, and the account asks for it rather than an installment', { skip }, async () => {
  const plan = await savePlan({ downPaymentDue: '2027-01-09' });
  assert.equal(Number(plan.remainingBalance), 612.4);
  assert.equal(plan.downPaymentDue.slice(0, 10), '2027-01-09');
  assert.equal(plan.downPaymentPaidAt, null);
  const { getPaymentPriorities } = await import('../../src/services/paymentPriority');
  const mine = (await getPaymentPriorities(userId)).find(a => a.accountId === accountId)!;
  assert.deepEqual(mine.paymentPlan!.downPaymentDue, { amount: 120, due: '2027-01-09' });
  // This bill's $25.30, the $37.60 carried that is not on the plan, and the $120.00 down payment.
  assert.equal(Number(mine.payThisMonth.toFixed(2)), 182.9);
});

test('the payment of it takes it off the plan; deleting that payment makes it due again', { skip }, async () => {
  const r = await fetch(`${api.url}/api/payments`, { method: 'POST', headers: json, body: JSON.stringify({ utilityAccountId: accountId, statementId, amount: 120, paymentDate: '2027-01-08', status: 'PAID' }) });
  assert.equal(r.status, 201, await r.clone().text());
  const pay = await r.json() as { id: string };
  let plan = await planNow();
  assert.equal(Number(plan!.remainingBalance), 492.4);
  assert.equal(plan!.downPaymentPaidAt?.toISOString().slice(0, 10), '2027-01-08');
  assert.equal(plan!.downPaymentPaymentId, pay.id);
  assert.equal(Number((await api.db.payment.findUnique({ where: { id: pay.id } }))!.planApplied), 120);

  assert.equal((await fetch(`${api.url}/api/payments/${pay.id}`, { method: 'DELETE' })).status < 300, true);
  plan = await planNow();
  assert.equal(Number(plan!.remainingBalance), 612.4);
  assert.equal(plan!.downPaymentPaidAt, null);
  assert.equal(plan!.downPaymentPaymentId, null);
});

test('ticked paid, or entered with no due date: off the plan from the start, as before', { skip }, async () => {
  let plan = await savePlan({ downPaymentDue: '2027-01-09', downPaymentPaid: true });
  assert.equal(Number(plan.remainingBalance), 492.4);
  assert.ok(plan.downPaymentPaidAt);
  plan = await savePlan({});
  assert.equal(Number(plan.remainingBalance), 492.4);
  assert.equal(plan.downPaymentDue, null);
});

test('marked paid by hand (paid outside a payment logged here): off the plan', { skip }, async () => {
  await savePlan({ downPaymentDue: '2027-01-09' });
  const r = await fetch(`${api.url}/api/utilities/${accountId}/payment-plan`, { method: 'PATCH', headers: json, body: JSON.stringify({ downPaymentPaid: true }) });
  assert.equal(r.status, 200, await r.clone().text());
  const plan = await r.json() as any;
  assert.equal(Number(plan.remainingBalance), 492.4);
  assert.ok(plan.downPaymentPaidAt);
  // Asked again: nothing more comes off.
  const again = await (await fetch(`${api.url}/api/utilities/${accountId}/payment-plan`, { method: 'PATCH', headers: json, body: JSON.stringify({ downPaymentPaid: true }) })).json() as any;
  assert.equal(Number(again.remainingBalance), 492.4);
});

test('marked paid by hand, then logged: linked to it (in Payments, not taken off twice); no installment asked before the first bill', { skip }, async () => {
  // State from the test before: the down payment marked paid by hand, $492.40 left on the plan.
  let plan = await planNow();
  assert.equal(Number(plan!.remainingBalance), 492.4);
  assert.equal(plan!.downPaymentPaymentId, null);
  const r = await fetch(`${api.url}/api/payments`, { method: 'POST', headers: json, body: JSON.stringify({ utilityAccountId: accountId, amount: 120, paymentDate: '2027-01-08', status: 'PAID' }) });
  assert.equal(r.status, 201, await r.clone().text());
  const pay = await r.json() as { id: string };
  plan = await planNow();
  assert.equal(Number(plan!.remainingBalance), 492.4, 'not taken off the plan a second time');
  assert.equal(plan!.downPaymentPaymentId, pay.id);
  // The plan was made after the newest bill: no installment yet. This bill's $25.30 + the $37.60 not on the plan.
  const { getPaymentPriorities } = await import('../../src/services/paymentPriority');
  const mine = (await getPaymentPriorities(userId)).find(a => a.accountId === accountId)!;
  assert.equal(Number(mine.payThisMonth.toFixed(2)), 62.9);
  // Deleted: the down payment is due again.
  await fetch(`${api.url}/api/payments/${pay.id}`, { method: 'DELETE' });
  plan = await planNow();
  assert.deepEqual([Number(plan!.remainingBalance), plan!.downPaymentPaidAt, plan!.downPaymentPaymentId], [612.4, null, null]);
});

test('a shut-off notice the arrangement answers: open while the down payment is due (saying so), closed once it is paid, open again if that payment goes', { skip }, async () => {
  const { db } = api;
  const notice = await db.serviceNotice.create({ data: { userId, utilityAccountId: accountId, kind: 'DISCONNECTION', noticeDate: new Date('2026-12-01T00:00:00Z'), cutoffDate: new Date(Date.now() + 2 * 86_400_000), amountDemanded: 600, status: 'OPEN' } as any });
  await savePlan({ downPaymentDue: '2027-01-09' });
  const list = await (await fetch(`${api.url}/api/service-notices`)).json() as any[];
  const n = list.find(x => x.id === notice.id);
  assert.deepEqual(n.arrangement.downPayment, { amount: 120, due: '2027-01-09' });

  const r = await fetch(`${api.url}/api/payments`, { method: 'POST', headers: json, body: JSON.stringify({ utilityAccountId: accountId, amount: 120, paymentDate: '2027-01-08', status: 'PAID', towardPlan: true }) });
  const pay = await r.json() as { id: string };
  let after = await db.serviceNotice.findUnique({ where: { id: notice.id } });
  assert.equal(after!.status, 'RESOLVED');
  assert.match(after!.resolvedReason!, /^Covered by the payment arrangement made Dec 6, its \$120\.00 down payment paid Jan 8/);

  await fetch(`${api.url}/api/payments/${pay.id}`, { method: 'DELETE' });
  after = await db.serviceNotice.findUnique({ where: { id: notice.id } });
  assert.equal(after!.status, 'OPEN');
});

test('marked paid by hand, then logged as the arrangement’s down payment (the bill list’s choice): linked the same way', { skip }, async () => {
  await savePlan({ downPaymentDue: '2027-01-09', downPaymentPaid: true });
  let plan = await planNow();
  assert.equal(Number(plan!.remainingBalance), 492.4);
  const r = await fetch(`${api.url}/api/payments`, { method: 'POST', headers: json, body: JSON.stringify({ utilityAccountId: accountId, amount: 120, paymentDate: '2027-01-08', status: 'PAID', towardPlan: true }) });
  assert.equal(r.status, 201, await r.clone().text());
  const pay = await r.json() as { id: string };
  plan = await planNow();
  assert.deepEqual([Number(plan!.remainingBalance), plan!.downPaymentPaymentId], [492.4, pay.id]);
  await fetch(`${api.url}/api/payments/${pay.id}`, { method: 'DELETE' });
});
