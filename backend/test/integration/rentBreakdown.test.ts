/**
 * Tenants & rent → This month: the month's rent paid, what was paid toward past due, and the two together
 * (GET /api/budget/monthly, lib/rentReceived.ts). Still owed is what the tenants owe, not expected less everything
 * collected — which read lower by all that was paid toward past due.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';
import { homeToday } from '../../src/lib/rentDueState';

let api: TestApi;
const ids: Record<string, string> = {};
const month = homeToday().slice(0, 7);
const back = (n: number) => { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 7); };
const at = (d: string) => new Date(`${d}T00:00:00.000Z`);
const post = async (body: Record<string, unknown>) => {
  const r = await fetch(`${api.url}/api/rent-payments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'CASH', ...body }) });
  assert.equal(r.status, 201, await r.clone().text());
};
const monthly = async (m = month) => (await fetch(`${api.url}/api/budget/monthly?year=${m.slice(0, 4)}&month=${Number(m.slice(5))}`)).json() as any;

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Vista', state: 'CA', zip: '92081', type: 'RESIDENTIAL_MULTI' } as any });
  const lease = async (key: string, name: string, extra: object = {}) => {
    const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: key } });
    const t = await db.tenant.create({ data: { userId: me.id, fullName: name } });
    ids[key] = (await db.lease.create({ data: { unitId: u.id, rentAmount: 1000, status: 'ACTIVE', startDate: at('2024-01-01'), arrearsCaughtUpThrough: at(`${back(1)}-01`), leaseTenants: { create: [{ tenantId: t.id, isPrimary: true }] }, ...extra } as any })).id;
  };
  await lease('A', 'Jordan Rivera');
  await lease('B', 'Tomas Vela', { arrearsBalance: 900 });
  await lease('C', 'Priya Nair', { arrearsBalance: 2000 });
  await lease('D', 'Sam Okafor');
  await lease('Left', 'Dana Whitlock', { status: 'ENDED', endDate: at(`${back(2)}-28`), arrearsBalance: 800 });
  const other = await db.user.create({ data: { clerkUserId: 'user_other_rent', email: 'other-rent@example.com', fullName: 'Other Owner' } as any });
  const op = await db.property.create({ data: { userId: other.id, address: '9 Other St', city: 'Vista', state: 'CA', zip: '92081', type: 'RESIDENTIAL_SINGLE' } as any });
  const ou = await db.unit.create({ data: { propertyId: op.id, unitLabel: 'House' } });
  const ol = await db.lease.create({ data: { unitId: ou.id, rentAmount: 5000, status: 'ACTIVE', startDate: at('2024-01-01') } as any });
  await db.rentPayment.create({ data: { leaseId: ol.id, periodDate: at(`${month}-01`), paidDate: at(`${month}-01`), amount: 5000, method: 'CASH', status: 'RECEIVED' } as any });
});
after(async () => { if (!skip) await api.stop(); });

test('the month’s rent, past due and the total; still owed is what the tenants owe', { skip }, async () => {
  const first = `${month}-01`, period = `${month}-01T00:00:00.000Z`;
  // A paid the month a few days early. B paid the month and $500 of what they owed. C paid $600, all of it toward past due.
  await post({ leaseId: ids.A, periodDate: period, amount: 1000, paidDate: `${back(1)}-27` });
  await post({ leaseId: ids.B, periodDate: period, amount: 1500, paidDate: first });
  await post({ leaseId: ids.C, periodDate: period, amount: 600, paidDate: first, applyTo: 'ARREARS' });
  // D's is still on its way. Dana, who moved out, paid $200 of their last month.
  await post({ leaseId: ids.D, periodDate: period, amount: 1000, paidDate: first, status: 'PENDING' });
  await post({ leaseId: ids.Left, periodDate: `${back(2)}-01T00:00:00.000Z`, amount: 200, paidDate: first, applyTo: 'ARREARS' });

  const { rent } = await monthly();
  const row = (k: string) => rent.rows.find((x: any) => x.leaseId === ids[k]);
  const parts = (r: any) => [r.received.rent, r.received.pastDue, r.received.total];
  assert.deepEqual([parts(row('A')), parts(row('B')), parts(row('C')), parts(row('D'))], [[1000, 0, 1000], [1000, 500, 1500], [0, 600, 600], [0, 0, 0]]);
  assert.deepEqual([row('A').received.early, row('D').received.pending], [1000, 1000]);
  assert.deepEqual(['A', 'B', 'C', 'D'].map(k => [row(k).remaining, row(k).status]), [[0, 'paid'], [0, 'paid'], [1000, 'unpaid'], [1000, 'unpaid']]);
  assert.deepEqual(rent.offRoll.map((x: any) => [x.tenant, x.left, parts(x), x.arrearsBalance]), [['Dana Whitlock', true, [0, 200, 200], 600]]);
  assert.deepEqual([rent.expected, rent.received.rent, rent.received.pastDue, rent.collected, rent.received.pending], [4000, 2000, 1300, 3300, 1000]);
  assert.equal(rent.outstanding, 2000, 'what the two who have not paid owe, not expected less everything collected');
});

test('the month before: the same money is not counted there, but the rent paid ahead in it is named', { skip }, async () => {
  const { rent } = await monthly(back(1));
  assert.deepEqual([rent.received.rent, rent.received.pastDue, rent.received.total, rent.received.ahead], [0, 0, 0, 1000]);
});

test('a late payment for last month is past due money this month, and last month’s rent', { skip }, async () => {
  await post({ leaseId: ids.C, periodDate: `${back(1)}-01T00:00:00.000Z`, amount: 300, paidDate: `${month}-01`, applyTo: 'CURRENT' });
  const c = (await monthly()).rent.rows.find((x: any) => x.leaseId === ids.C);
  assert.deepEqual([c.received.rent, c.received.pastDue, c.received.total, c.remaining], [0, 900, 900, 1000]);
  const last = (await monthly(back(1))).rent.rows.find((x: any) => x.leaseId === ids.C);
  assert.deepEqual([last.received.rent, last.received.pastDue], [300, 0]);
});
