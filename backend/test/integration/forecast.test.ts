/**
 * The forecast through the API (made-up tenants and figures): this month and next, tenant by tenant, from what each
 * has paid; the owner's own figure for one month and for every month, and clearing it; the overview carries the same
 * figures; costs expected with how; the report card; and another owner's lease refused.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
// The home time zone's month, as the API reads it.
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
const cur = today.slice(0, 7);
const month = (by: number) => { const [y, m] = cur.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + by, 1)); };
const key = (by: number) => month(by).toISOString().slice(0, 7);

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
  const other = await db.user.create({ data: { clerkUserId: 'user_other', email: 'other@example.com', fullName: 'Sam Rivera' } });
  const property = (userId: string, address: string) => db.property.create({ data: { userId, address, city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_MULTI' } });
  const p = await property(me.id, '1200 Elm Grove Ln'), q = await property(other.id, '9 Birch Ct');
  const lease = async (propertyId: string, name: string, data: Record<string, unknown> = {}) => {
    const t = await db.tenant.create({ data: { userId: propertyId === p.id ? me.id : other.id, fullName: name } });
    const u = await db.unit.create({ data: { propertyId, unitLabel: name[0] } });
    return (await db.lease.create({ data: { unitId: u.id, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', rentAmount: 1000, rentDueDay: 1, startDate: month(-20), arrearsCaughtUpThrough: month(-1), leaseTenants: { create: { tenantId: t.id, isPrimary: true } }, ...data } as any })).id;
  };
  const pay = (leaseId: string, by: number, amount: number, day = 1) => db.rentPayment.create({ data: { leaseId, periodDate: month(by), paidDate: new Date(month(by).getTime() + (day - 1) * 86_400_000), amount, method: 'ZELLE', status: 'RECEIVED' } as any });
  ids.full = await lease(p.id, 'Ana Full');
  ids.part = await lease(p.id, 'Ben Part', { arrearsBalance: 4000 });
  ids.none = await lease(p.id, 'Cal None', { arrearsBalance: 3000 });
  ids.theirs = await lease(q.id, 'Dee Else');
  // This month's rent for the first two is in on the 1st.
  for (let k = -12; k <= 0; k++) { await pay(ids.full, k, 1000); await pay(ids.part, k, 600); }
  for (let k = -12; k <= -4; k++) await pay(ids.none, k, 1000);
  const water = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Water', providerSlug: 'gmail-fallback', category: 'WATER', accountNumber: '****4321' } });
  // Metered bills, 10% higher than a year before.
  for (let k = -24; k <= -1; k++) await db.statement.create({ data: { utilityAccountId: water.id, statementDate: month(k), dueDate: new Date(month(k).getTime() + 19 * 86_400_000), amountDue: (k >= -12 ? 1.1 : 1) * (100 + ((k + 24) % 12) * 10), rawDataJson: { source: 'email' } } });
  ids.property = p.id;
});
after(async () => { if (!skip) await api.stop(); });

const forecast = (q = '') => fetch(`${api.url}/api/finance/forecast?from=${cur}&count=2${q}`).then(r => r.json() as Promise<any>);
const put = (leaseId: string, body: unknown) => fetch(`${api.url}/api/finance/forecast/rent/${leaseId}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const row = (f: any, leaseId: string) => f.tenants.find((t: any) => t.leaseId === leaseId);

test('each tenant at what they are likely to pay, with why; the costs with how; the report card', { skip }, async () => {
  const f = await forecast('&report=1');
  assert.deepEqual(f.months, [cur, key(1)]);
  assert.equal(f.tenants.length, 3, 'another owner\'s tenant is not here');
  const next = (l: string) => row(f, l).months[key(1)];
  assert.deepEqual([next(ids.full).likely, next(ids.part).rent, next(ids.none).likely], [1000, 600, 0]);
  assert.deepEqual([next(ids.full).status, next(ids.part).status, next(ids.none).basis], ['FULL', 'PART', 'STOPPED']);
  assert.equal(row(f, ids.full).months[cur].status, 'IN');
  assert.deepEqual(row(f, ids.part).record.map((r: any) => r.state), Array(6).fill('part'));
  // Water: the same month last year, 10% up.
  const water = f.costs.find((c: any) => c.label === 'Sample Water');
  assert.match(water.months[key(1)].how, /10% above/);
  // The report: the forecast's misses are smaller than the rent roll's.
  const months = f.report.properties[ids.property];
  assert.equal(months.length, 6);
  const miss = (k: 'forecast' | 'roll') => months.reduce((s: number, m: any) => s + Math.abs(m.rent[k] - m.rent.actual), 0);
  assert.ok(miss('forecast') < miss('roll') / 2, `${miss('forecast')} vs ${miss('roll')}`);
});

test('the overview has the same figures', { skip }, async () => {
  const f = await forecast(), next = key(1), year = Number(next.slice(0, 4));
  const o = await fetch(`${api.url}/api/finance/overview?year=${year}`).then(r => r.json() as Promise<any>);
  const m = o.properties.find((p: any) => p.id === ids.property).months[next];
  assert.equal(m.rent.expected, 3000);
  assert.equal(m.rent.likely, f.tenants.reduce((s: number, t: any) => s + t.months[next].likely, 0));
  assert.equal(m.types.UTILITIES.outlook, f.costs.find((c: any) => c.label === 'Sample Water').months[next].expected);
});

test('a year gone by has its whole rent roll', { skip }, async () => {
  // Moved in 20 months ago: every month since is on last year's (or the year before's) rent roll.
  const moved = key(-20), year = Number(moved.slice(0, 4));
  const o = await fetch(`${api.url}/api/finance/overview?year=${year}`).then(r => r.json() as Promise<any>);
  const p = o.properties.find((x: any) => x.id === ids.property);
  for (const m of o.months) if (m !== moved) assert.equal(p.months[m].rent.expected, m < moved ? 0 : 3000, m);
  assert.equal(p.months[moved].rent.likely, null);
});

test('the owner\'s own figure: every month, one month over it, then cleared', { skip }, async () => {
  assert.equal((await put(ids.part, { month: null, amount: 850, note: 'agreed until spring' })).status, 200);
  assert.equal((await put(ids.part, { month: key(1), amount: 200 })).status, 200);
  assert.equal((await put(ids.part, { month: key(1), amount: 250 })).status, 200);
  let r = row(await forecast(), ids.part);
  assert.deepEqual([r.months[key(1)].likely, r.months[key(1)].basis, r.figures.length], [250, 'OWNER', 2]);
  await put(ids.part, { month: key(1), amount: null });
  r = row(await forecast(), ids.part);
  assert.equal(r.months[key(1)].likely, 850);
  assert.match(r.months[key(1)].why, /every month: agreed until spring/);
  await put(ids.part, { month: null, amount: null });
  assert.equal(row(await forecast(), ids.part).months[key(1)].basis, 'RECORD');
});

test('bad input and another owner\'s lease are refused', { skip }, async () => {
  assert.equal((await put(ids.theirs, { month: null, amount: 5 })).status, 404);
  assert.equal((await put(ids.part, { month: '2026-13', amount: 5 })).status, 400);
  assert.equal((await put(ids.part, { month: null, amount: -5 })).status, 400);
  assert.equal((await fetch(`${api.url}/api/finance/forecast?from=nope`)).status, 400);
});
