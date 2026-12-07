/**
 * A payment arrangement ended before it was paid off — the provider cancelled it for missed installments, or the
 * owner stopped it: kept as history, no longer deferring anything (the account asks for its whole past due again),
 * not switched back on by an older bill read again, and reinstated when it is back in force. Made-up amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
let userId = '', accountId = '';
const json = { 'content-type': 'application/json' };
const patch = (body: unknown) => fetch(`${api.url}/api/utilities/${accountId}/payment-plan`, { method: 'PATCH', headers: json, body: JSON.stringify(body) });

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  userId = (await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any })).id;
  const p = await db.property.create({ data: { userId, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  accountId = (await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Power', providerSlug: 'gmail-fallback', category: 'ELECTRIC' } as any })).id;
  await db.statement.create({ data: { utilityAccountId: accountId, statementDate: new Date('2026-10-28T00:00:00Z'), dueDate: new Date('2026-11-16T00:00:00Z'), amountDue: 100, pastDueCarried: 900, balance: 1000 } as any });
  await db.paymentPlan.create({ data: { utilityAccountId: accountId, totalAmount: 1000, remainingBalance: 800, monthlyAmount: 50, startDate: new Date('2026-06-01T00:00:00Z'), status: 'ACTIVE' } });
});
after(async () => { if (!skip) await api.stop(); });

const mine = async () => {
  const { getPaymentPriorities } = await import('../../src/services/paymentPriority');
  return (await getPaymentPriorities(userId)).find(a => a.accountId === accountId)!;
};

test('active: $800 of the past due is deferred, and the month asks for the bill, the rest of the past due and one installment', { skip }, async () => {
  const a = await mine();
  assert.equal(a.onPlan, 800);
  assert.equal(Number(a.payThisMonth.toFixed(2)), 100 + 100 + 50);
});

test('cancelled by the provider: kept as history, and the whole past due is asked for again', { skip }, async () => {
  const r = await patch({ cancel: { by: 'PROVIDER', on: '2026-11-20', reason: 'missed two installments' } });
  assert.equal(r.status, 200, await r.clone().text());
  const plan = await r.json() as any;
  assert.deepEqual([plan.status, plan.cancelledBy, plan.cancelledAt.slice(0, 10), plan.cancelReason], ['CANCELLED', 'PROVIDER', '2026-11-20', 'missed two installments']);
  const a = await mine();
  assert.equal(a.paymentPlan, null);
  assert.equal(a.onPlan, 0);
  assert.equal(a.pastDue, 900);
});

test('a bill from before the cancellation, read again, does not switch it back on', { skip }, async () => {
  const { syncPaymentPlanFromBill } = await import('../../src/services/pdfImportService');
  await syncPaymentPlanFromBill(accountId, { statementDate: '2026-10-28', paymentPlan: { remaining: 800, installment: 50, original: 1000 } } as any);
  assert.equal((await api.db.paymentPlan.findUnique({ where: { utilityAccountId: accountId } }))!.status, 'CANCELLED');
});

test('reinstated: active again, deferring as before', { skip }, async () => {
  const plan = await (await patch({ reinstate: true })).json() as any;
  assert.deepEqual([plan.status, plan.cancelledAt, plan.cancelledBy], ['ACTIVE', null, null]);
  assert.equal((await mine()).onPlan, 800);
});
