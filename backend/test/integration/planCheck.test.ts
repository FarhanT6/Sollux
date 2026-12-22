/**
 * A payment arrangement the provider cancelled: an installment missed and a shut-off notice after it make the account
 * ask (planCheck on the account, an alert and a to-do, once); "It's still on" is not asked again for the same signs;
 * marking it cancelled closes the question; a notice that says it was cancelled marks it on its own. Made-up company
 * and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const json = { 'content-type': 'application/json' };

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const make = async (name: string) => {
    const a = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: name, providerSlug: 'gmail-fallback', category: 'ELECTRIC' } as any });
    await db.paymentPlan.create({ data: { utilityAccountId: a.id, totalAmount: 600, remainingBalance: 450, monthlyAmount: 150, startDate: daysAgo(95), status: 'ACTIVE' } as any });
    const bill = (n: number, amountDue: number, paymentPlanAmount: number) =>
      db.statement.create({ data: { utilityAccountId: a.id, statementDate: daysAgo(n), dueDate: daysAgo(n - 19), amountDue, pastDueCarried: 0, paymentPlanAmount } as any });
    const b1 = await bill(72, 201.15, 150);
    await bill(42, 176.9, 150);
    await db.payment.create({ data: { utilityAccountId: a.id, statementId: b1.id, amount: 201.15, paymentDate: daysAgo(56), paymentMethod: 'ONLINE', status: 'PAID' } as any });
    return a.id;
  };
  ids.power = await make('Sample Power Co');
  ids.gas = await make('Placeholder Gas');
});
after(async () => { if (!skip) await api.stop(); });

const get = async (id: string) => (await fetch(`${api.url}/api/utilities/${id}`)).json() as Promise<any>;
const notice = (accountId: string, n: number, summary: string, kind = 'DISCONNECTION') => api.db.serviceNotice.create({
  data: { userId: ids.user, utilityAccountId: accountId, kind, provider: 'x', noticeDate: daysAgo(n), cutoffDate: daysAgo(-6), amountDemanded: 776.9, summary, status: 'OPEN' } as any,
});

test('a missed installment and a shut-off notice: the account asks, with an alert and one to-do', { skip }, async () => {
  const quiet = await get(ids.power);
  assert.equal(quiet.planCheck, null, 'a missed installment alone is not asked about');
  await notice(ids.power, 8, 'Past due balance of $776.90 must be paid to avoid disconnection.');
  const a = await get(ids.power);
  assert.equal(a.planCheck?.likely, true);
  assert.equal(a.planCheck?.sure, false);
  assert.equal(a.planCheck?.dismissed, false);
  assert.equal(a.paymentPlan?.status ?? (await api.db.paymentPlan.findUnique({ where: { utilityAccountId: ids.power } }))?.status, 'ACTIVE');
  await get(ids.power);
  const todos = await api.db.propertyTask.findMany({ where: { utilityAccountId: ids.power, sourceRef: { startsWith: 'plan-cancel:' } } });
  assert.equal(todos.length, 1);
  assert.ok(todos[0].title.includes('Check whether Sample Power Co cancelled'), todos[0].title);
  assert.equal(await api.db.aIInsight.count({ where: { dedupeKey: { startsWith: 'plan-cancel:' }, utilityAccountId: ids.power } }), 1);
});

test('"It\'s still on" is not asked again for the same signs; marking it cancelled closes the question', { skip }, async () => {
  const r = await fetch(`${api.url}/api/utilities/${ids.power}/payment-plan/still-on`, { method: 'POST', headers: json, body: '{}' });
  assert.equal(r.status, 200);
  assert.equal((await get(ids.power)).planCheck?.dismissed, true);
  const todo = await api.db.propertyTask.findFirst({ where: { utilityAccountId: ids.power, sourceRef: { startsWith: 'plan-cancel:' } } });
  assert.equal(todo?.status, 'DISMISSED');
  // Then it was cancelled after all.
  const c = await fetch(`${api.url}/api/utilities/${ids.power}/payment-plan`, { method: 'PATCH', headers: json, body: JSON.stringify({ cancel: { by: 'PROVIDER', on: daysAgo(20).toISOString().slice(0, 10), reason: 'missed an installment' } }) });
  assert.equal(c.status, 200);
  const after = await get(ids.power);
  assert.equal(after.planCheck, null);
  assert.equal((await api.db.paymentPlan.findUnique({ where: { utilityAccountId: ids.power } }))?.status, 'CANCELLED');
  const todo2 = await api.db.propertyTask.findFirst({ where: { utilityAccountId: ids.power, sourceRef: { startsWith: 'plan-cancel:' } } });
  assert.equal(todo2?.status, 'DISMISSED', 'the question the owner answered stays answered');
  // What to pay this month asks for all of it: the bill, and the $450.00 the plan still deferred (no bill since carries it).
  const { getPaymentPriorities } = await import('../../src/services/paymentPriority');
  const pr = (await getPaymentPriorities(ids.user)).find(x => x.accountId === ids.power)!;
  assert.equal(pr.paymentPlan, null);
  assert.ok(pr.balanceToCurrent >= 450 + 176.9 - 0.01, String(pr.balanceToCurrent));
  assert.ok(pr.pastDue >= 450, String(pr.pastDue));
});

test('a notice that says the arrangement was cancelled marks it cancelled on its own', { skip }, async () => {
  await notice(ids.gas, 5, 'Your payment arrangement has been cancelled. The full past due balance is now due.', 'PAST_DUE');
  const a = await get(ids.gas);
  const plan = await api.db.paymentPlan.findUnique({ where: { utilityAccountId: ids.gas } });
  assert.equal(plan?.status, 'CANCELLED');
  assert.equal(plan?.cancelledBy, 'PROVIDER');
  assert.ok(plan?.cancelReason?.includes('arrangement has been cancelled'), plan?.cancelReason ?? '');
  assert.equal(a.planCheck, null);
  const todo = await api.db.propertyTask.findFirst({ where: { utilityAccountId: ids.gas, sourceRef: { startsWith: 'plan-cancel:' } } });
  assert.ok(todo?.title.includes('Placeholder Gas cancelled the payment arrangement'), todo?.title ?? '');
});

test('a plan whose amount is not a whole number of installments: the leftover on the last, and installments made counted by the schedule', { skip }, async () => {
  const a = await api.db.utilityAccount.create({ data: { propertyId: (await api.db.property.findFirst({ where: { userId: ids.user } }))!.id, providerName: 'Example Electric', providerSlug: 'gmail-fallback', category: 'ELECTRIC' } as any });
  const body = { totalAmount: 7325.40, downPayment: 1500, monthlyAmount: 485, startDate: '2026-12-01', remainderOn: 'LAST', installmentsMade: 11 };
  const r = await fetch(`${api.url}/api/utilities/${a.id}/payment-plan`, { method: 'POST', headers: json, body: JSON.stringify(body) });
  assert.equal(r.status, 200, await r.clone().text());
  const plan = await r.json() as any;
  assert.equal(plan.remainderOn, 'LAST');
  assert.equal(Number(plan.remainingBalance), 490.40, 'the 12th, with the $5.40, is what is left');
  const bad = await fetch(`${api.url}/api/utilities/${a.id}/payment-plan`, { method: 'POST', headers: json, body: JSON.stringify({ ...body, remainderOn: 'SOMETIMES' }) });
  assert.equal(bad.status >= 400, true);
});
