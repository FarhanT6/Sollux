/**
 * A tenant added where their payment turned up (Read a bank deposit → + New tenant): the properties and units offered
 * with who lives in each, a new unit by its label, people and a month-to-month lease made in one step with no back rent
 * made up for an earlier move-in, a unit that has a tenant refused, a person on no lease reused, another owner's property
 * refused. Made-up names, places and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const json = { 'content-type': 'application/json' };
const post = (path: string, body: unknown) => fetch(`${api.url}/api${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) });

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const park = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Brawley', state: 'CA', zip: '92227', type: 'RESIDENTIAL_MULTI' } });
  ids.park = park.id;
  const s1 = await db.unit.create({ data: { propertyId: park.id, unitLabel: 'Space 1' } });
  ids.s2 = (await db.unit.create({ data: { propertyId: park.id, unitLabel: 'Space 2' } })).id;
  const t = await db.tenant.create({ data: { userId: me.id, fullName: 'Jordan Rivera' } });
  await db.lease.create({ data: { unitId: s1.id, rentAmount: 550, status: 'ACTIVE', startDate: new Date('2025-01-01T00:00:00Z'), leaseTenants: { create: [{ tenantId: t.id, isPrimary: true }] } } as any });
  ids.s1 = s1.id;
  // Someone who lived here before and is on no lease now.
  ids.former = (await db.tenant.create({ data: { userId: me.id, fullName: 'Casey Moreno' } })).id;
  const other = await db.user.create({ data: { clerkUserId: 'user_other_quick', email: 'other-quick@example.com', fullName: 'Other Owner' } as any });
  ids.otherProperty = (await db.property.create({ data: { userId: other.id, address: '9 Other St', city: 'X', state: 'CA', zip: '90000', type: 'RENTAL' } })).id;
});
after(async () => { if (!skip) await api.stop(); });

test('the units offered say who lives in each', { skip }, async () => {
  const places = await (await fetch(`${api.url}/api/leases/quick/places`)).json() as any[];
  assert.equal(places.length, 1);
  const units = places[0].units;
  assert.deepEqual(units.map((u: any) => [u.label, u.occupiedBy]), [['Space 1', 'Jordan Rivera'], ['Space 2', null]]);
});

test('a new space by its label: tenants and a month-to-month lease, no back rent made up', { skip }, async () => {
  const r = await post('/leases/quick', { propertyId: ids.park, unitLabel: 'Space 7', names: ['Sam Okafor', 'Riley Okafor'], rentAmount: 550, startDate: '2024-03-01' });
  assert.equal(r.status, 201);
  const l = await r.json() as any;
  assert.equal(l.unit.unitLabel, 'Space 7');
  assert.deepEqual(l.leaseTenants.map((x: any) => x.tenant.fullName), ['Sam Okafor', 'Riley Okafor']);
  const lease = await api.db.lease.findUniqueOrThrow({ where: { id: l.id } });
  assert.equal(lease.status, 'ACTIVE');
  assert.equal(lease.leaseType, 'MONTH_TO_MONTH');
  assert.equal(Number(lease.arrearsBalance), 0);
  const now = new Date();
  assert.equal(lease.arrearsCaughtUpThrough?.toISOString().slice(0, 7), new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7));
});

test('a unit with a tenant is refused; one with none is used; a former tenant is the same person', { skip }, async () => {
  const taken = await post('/leases/quick', { propertyId: ids.park, unitId: ids.s1, names: ['Avery Park'], rentAmount: 550 });
  assert.equal(taken.status, 400);
  assert.match((await taken.json() as any).error, /Space 1 already has a tenant \(Jordan Rivera\)/);
  const byLabel = await post('/leases/quick', { propertyId: ids.park, unitLabel: 'space 1', names: ['Avery Park'], rentAmount: 550 });
  assert.equal(byLabel.status, 400);
  const r = await post('/leases/quick', { propertyId: ids.park, unitId: ids.s2, names: ['casey moreno'], rentAmount: 600, rentDueDay: 5 });
  assert.equal(r.status, 201);
  const l = await r.json() as any;
  assert.equal(l.leaseTenants[0].tenant.id, ids.former);
  assert.equal(l.rentDueDay, 5);
  assert.equal(await api.db.tenant.count({ where: { userId: ids.user, fullName: { equals: 'Casey Moreno', mode: 'insensitive' } } }), 1);
});

test('another owner\'s property is refused', { skip }, async () => {
  const r = await post('/leases/quick', { propertyId: ids.otherProperty, unitLabel: 'A', names: ['Quinn Ellis'], rentAmount: 500 });
  assert.equal(r.status, 400);
  assert.equal(await api.db.unit.count({ where: { propertyId: ids.otherProperty } }), 0);
});

test('a lease\'s people corrected from a check: renamed, someone added, another lease\'s person refused', { skip }, async () => {
  const lease = await api.db.lease.findFirstOrThrow({ where: { unitId: ids.s1 }, include: { leaseTenants: true } });
  const tenantId = lease.leaseTenants[0].tenantId;
  const r = await post(`/leases/${lease.id}/tenant-names`, { rename: [{ tenantId, fullName: '  Jordan  T Rivera ' }], add: ['Dana Rivera'] });
  assert.equal(r.status, 200);
  const l = await r.json() as any;
  assert.deepEqual(l.leaseTenants.map((x: any) => x.tenant.fullName).sort(), ['Dana Rivera', 'Jordan T Rivera']);
  // Matched by the whole name now.
  const { matchLease } = await import('../../src/services/transactionMatchService');
  const m = await matchLease('Jordan T Rivera', ids.user);
  assert.deepEqual([m?.leaseId, m?.exact, m?.weak], [lease.id, true, undefined]);
  // Someone not on this lease cannot be renamed through it; an empty name is refused.
  const other = await api.db.tenant.create({ data: { userId: ids.user, fullName: 'Not On It' } });
  assert.equal((await post(`/leases/${lease.id}/tenant-names`, { rename: [{ tenantId: other.id, fullName: 'X' }] })).status, 400);
  assert.equal((await post(`/leases/${lease.id}/tenant-names`, { rename: [{ tenantId, fullName: '   ' }] })).status, 400);
});
