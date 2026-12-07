/**
 * A transfer applied to the wrong tenant: Undo removes what it logged (their back rent owed again), forgets the
 * sender's name learned for them (or their next payment would go there again) and puts it back in the list to apply
 * to the right one. A rent payment logged on the wrong tenant moves to the right one, the sender's name with it.
 * Made-up tenants, addresses and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const json = { 'content-type': 'application/json' };
const post = (path: string, body: unknown = {}) => fetch(`${api.url}/api${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) });

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_MULTI' } });
  const lease = async (unit: string, name: string, arrears: number) => {
    const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: unit } });
    const t = await db.tenant.create({ data: { userId: me.id, fullName: name } as any });
    return (await db.lease.create({ data: { unitId: u.id, rentAmount: 1500, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', startDate: new Date('2025-01-01'), arrearsBalance: arrears, rentDueDay: 1, leaseTenants: { create: { tenantId: t.id } } } as any })).id;
  };
  ids.a = await lease('A', 'Jordan Sample', 300);
  ids.b = await lease('B', 'Casey Example', 0);
  ids.tx = (await db.incomingTransaction.create({ data: { userId: me.id, plaidTransactionId: 'email:undo-1', amount: 1500, date: new Date('2026-12-05T00:00:00Z'), name: 'PAT SENDER', source: 'email', channel: 'ZELLE', memo: 'December', confirmation: 'C123', status: 'SUGGESTED', matchedLeaseId: ids.a } })).id;
});
after(async () => { if (!skip) await api.stop(); });

test('undo: what it logged goes, the tenant owes what they did, the sender is forgotten, and it can go to the right tenant', { skip }, async () => {
  const { db } = api;
  assert.equal((await post(`/transactions/${ids.tx}/apply`, { forMonth: '2026-12' })).status, 200);
  assert.equal(await db.rentPayment.count({ where: { leaseId: ids.a } }), 1);
  assert.equal(await db.leasePaymentAlias.count({ where: { leaseId: ids.a, name: 'PAT SENDER' } }), 1, 'the sender was learned for the tenant');

  const r = await post(`/transactions/${ids.tx}/undo`);
  assert.equal(r.status, 200, await r.clone().text());
  const body = await r.json() as any;
  assert.equal(body.status, 'UNMATCHED');
  assert.equal(body.removed, 1);
  assert.equal(await db.rentPayment.count({ where: { leaseId: ids.a } }), 0);
  assert.equal(Number((await db.lease.findUnique({ where: { id: ids.a } }))!.arrearsBalance), 300, 'their back rent is as it was');
  assert.equal(await db.leasePaymentAlias.count({ where: { leaseId: ids.a } }), 0, 'the sender is forgotten');

  // The right tenant.
  assert.equal((await fetch(`${api.url}/api/transactions/${ids.tx}`, { method: 'PATCH', headers: json, body: JSON.stringify({ leaseId: ids.b }) })).status, 200);
  assert.equal((await post(`/transactions/${ids.tx}/apply`, { forMonth: '2026-12' })).status, 200);
  assert.equal(await db.rentPayment.count({ where: { leaseId: ids.b } }), 1);
  assert.equal((await db.incomingTransaction.findUnique({ where: { id: ids.tx } }))!.status, 'APPLIED');
});

test('applied before what it logged was kept: its own payment goes, one logged by hand is kept', { skip }, async () => {
  const { db } = api;
  const pay = (notes: string) => db.rentPayment.create({ data: { leaseId: ids.a, periodDate: new Date('2026-11-01T00:00:00Z'), amount: 200, paidDate: new Date('2026-11-20T00:00:00Z'), method: 'ZELLE', status: 'RECEIVED', notes } as any });
  const tx = (ref: string, rentPaymentId: string) => db.incomingTransaction.create({ data: { userId: ids.user, plaidTransactionId: ref, amount: 200, date: new Date('2026-11-20T00:00:00Z'), name: 'OTHER SENDER', source: 'email', channel: 'ZELLE', status: 'APPLIED', matchedLeaseId: ids.a, rentPaymentId } });
  const auto = await pay('Logged from Zelle email · confirmation X1');
  const t1 = await tx('email:old-1', auto.id);
  assert.equal(((await (await post(`/transactions/${t1.id}/undo`)).json()) as any).removed, 1);
  assert.equal(await db.rentPayment.count({ where: { id: auto.id } }), 0);

  const byHand = await pay('Paid at the door');
  const t2 = await tx('email:old-2', byHand.id);
  const r = await (await post(`/transactions/${t2.id}/undo`)).json() as any;
  assert.deepEqual([r.removed, r.kept, r.status], [0, 1, 'UNMATCHED']);
  assert.equal(await db.rentPayment.count({ where: { id: byHand.id } }), 1, 'a payment the owner logged is not deleted');
  await db.rentPayment.delete({ where: { id: byHand.id } });
});

test('a rent payment moved to another tenant takes the transfer and the sender name with it', { skip }, async () => {
  const { db } = api;
  const tx = await db.incomingTransaction.create({ data: { userId: ids.user, plaidTransactionId: 'email:move-1', amount: 1500, date: new Date('2026-12-06T00:00:00Z'), name: 'SAM PAYER', source: 'email', channel: 'ZELLE', status: 'SUGGESTED', matchedLeaseId: ids.a } });
  assert.equal((await post(`/transactions/${tx.id}/apply`, { forMonth: '2026-12' })).status, 200);
  const payment = (await db.incomingTransaction.findUnique({ where: { id: tx.id } }))!.rentPaymentId!;
  const r = await fetch(`${api.url}/api/rent-payments/${payment}`, { method: 'PATCH', headers: json, body: JSON.stringify({ leaseId: ids.b }) });
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal((await db.rentPayment.findUnique({ where: { id: payment } }))!.leaseId, ids.b);
  assert.equal((await db.incomingTransaction.findUnique({ where: { id: tx.id } }))!.matchedLeaseId, ids.b);
  assert.equal(await db.leasePaymentAlias.count({ where: { leaseId: ids.a, name: 'SAM PAYER' } }), 0);
  assert.equal(await db.leasePaymentAlias.count({ where: { leaseId: ids.b, name: 'SAM PAYER' } }), 1);
});
