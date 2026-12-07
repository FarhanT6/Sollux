/**
 * Back rent follows the payments: deleting or changing a payment whose month was already rolled into back rent moves
 * the balance by what the roll counted of it, so the past due after the payments from it on moves and the ones before
 * stay; a past due set by hand on a payment moves that payment and the ones after; the part month charged the month
 * after move-in re-rolls the month already in back rent. Made-up tenants, addresses and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const json = { 'content-type': 'application/json' };
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const call = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: json, ...(body ? { body: JSON.stringify(body) } : {}) });
const balance = async (leaseId: string) => Number((await api.db.lease.findUnique({ where: { id: leaseId } }))!.arrearsBalance);
const history = async (leaseId: string) => (await (await call('GET', `/leases/${leaseId}/past-due-history`)).json()) as { now: number; byPayment: Record<string, number | null>; adjustments: { id: string; setTo: number }[] };

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_MULTI' } });
  const lease = async (unit: string, data: Record<string, unknown>) => {
    const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: unit } });
    const t = await db.tenant.create({ data: { userId: me.id, fullName: `Tenant ${unit}` } as any });
    return (await db.lease.create({ data: { unitId: u.id, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', rentDueDay: 1, lateFeeGraceDays: 0, arrearsCaughtUpThrough: d('2026-11-01'), leaseTenants: { create: { tenantId: t.id } }, ...data } as any })).id;
  };
  const pay = (leaseId: string, period: string, amount: number, paid: string) => db.rentPayment.create({ data: {
    leaseId, periodDate: d(`${period}-01`), amount, paidDate: d(paid), createdAt: new Date(`${paid}T18:00:00.000Z`), method: 'ZELLE', status: 'RECEIVED',
  } as any }).then(r => r.id);
  // October paid by $500 logged twice (the bank's pending and posted copies), November short $400, December part paid.
  ids.k = await lease('K', { rentAmount: 1000, startDate: d('2025-01-01'), arrearsBalance: 400 });
  ids.o1 = await pay(ids.k, '2026-10', 500, '2026-10-09');
  ids.o2 = await pay(ids.k, '2026-10', 500, '2026-10-09');
  ids.n1 = await pay(ids.k, '2026-11', 600, '2026-11-12');
  ids.d1 = await pay(ids.k, '2026-12', 500, '2026-12-03');
  // Moved in October, the full month then; November is the part month ($1,100) but was rolled in at $1,400.
  ids.a = await lease('A', { rentAmount: 1400, startDate: d('2026-10-01'), arrearsBalance: 300 });
  await pay(ids.a, '2026-10', 600, '2026-10-05');
  await pay(ids.a, '2026-10', 800, '2026-10-22');
  await pay(ids.a, '2026-11', 1100, '2026-11-06');
});
after(async () => { if (!skip) await api.stop(); });

test('deleting a duplicate of a month already in back rent: owed again, the rows from it on move and the ones before stay', { skip }, async () => {
  const was = await history(ids.k);
  assert.equal(was.byPayment[ids.o1], 500);
  assert.equal(was.byPayment[ids.n1], 400);
  assert.equal((await call('DELETE', `/rent-payments/${ids.o2}`)).status, 204);
  assert.equal(await balance(ids.k), 900, 'October’s $500 is owed again');
  const now = await history(ids.k);
  assert.equal(now.byPayment[ids.o1], 500, 'the row before it stays');
  assert.equal(now.byPayment[ids.n1], 900);
  assert.equal(now.byPayment[ids.d1], (was.byPayment[ids.d1] ?? 0) + 500);
});

test('editing such a payment: a note alone moves nothing; a smaller amount owes the difference', { skip }, async () => {
  assert.equal((await call('PATCH', `/rent-payments/${ids.o1}`, { notes: 'Zelle' })).status, 200);
  assert.equal(await balance(ids.k), 900);
  assert.equal((await call('PATCH', `/rent-payments/${ids.o1}`, { amount: 400 })).status, 200);
  assert.equal(await balance(ids.k), 1000);
  assert.equal((await call('PATCH', `/rent-payments/${ids.o1}`, { amount: 500 })).status, 200);
  assert.equal(await balance(ids.k), 900);
});

test('a past due set by hand on a payment: it and the ones after read from it, the ones before stay; undone, as it was', { skip }, async () => {
  const was = await history(ids.k);
  const preview = await (await call('POST', `/leases/${ids.k}/past-due-after`, { paymentId: ids.n1, amount: 700 })).json() as any;
  assert.deepEqual([preview.current, preview.delta, preview.saved], [900, -200, false]);
  assert.equal(await balance(ids.k), 900, 'a preview saves nothing');
  assert.equal((await call('POST', `/leases/${ids.k}/past-due-after`, { paymentId: ids.n1, amount: 700, save: true })).status, 200);
  assert.equal(await balance(ids.k), 700);
  const now = await history(ids.k);
  assert.equal(now.byPayment[ids.n1], 700);
  assert.equal(now.byPayment[ids.d1], was.byPayment[ids.d1]! - 200);
  assert.equal(now.byPayment[ids.o1], was.byPayment[ids.o1], 'the row before stays');
  assert.equal(now.adjustments.length, 1);
  assert.equal((await call('DELETE', `/leases/${ids.k}/past-due-after/${now.adjustments[0].id}`)).status, 204);
  assert.equal(await balance(ids.k), 900);
  assert.deepEqual((await history(ids.k)).byPayment, was.byPayment);
});

test('the part month charged the month after move-in: November re-rolled at $1,100, and back again', { skip }, async () => {
  const r = await call('PATCH', `/leases/${ids.a}`, { proratedNextMonth: true, firstMonthRent: 1100 });
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal(Number(((await r.json()) as any).arrearsBalance), 0);
  assert.equal(await balance(ids.a), 0);
  assert.equal((await call('PATCH', `/leases/${ids.a}`, { proratedNextMonth: false })).status, 200);
  assert.equal(await balance(ids.a), 300, 'October is the part month again, November the full $1,400');
});
