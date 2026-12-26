/**
 * An eviction followed from the tenant (made-up tenant and figures): started from the lease with the 3-day notice as
 * its first step, on Legal and the rent row; steps done with the court and case, a trial set ahead, the judgment; the
 * lockout marks the tenant evicted and ends the lease (the timeline says so), and clearing it puts the lease back;
 * papers kept by step; another ending (moved out) and reopening; another owner refused.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';
import { homeToday } from '../../src/lib/rentDueState';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const json = { 'content-type': 'application/json' };
const get = (path: string) => fetch(`${api.url}/api${path}`).then(r => r.json() as Promise<any>);
const post = (path: string, body: unknown = {}) => fetch(`${api.url}/api${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) });
// Days counted from the home time zone's today, as the app counts them (after 4 pm Pacific the UTC date is tomorrow).
const shift = (n: number) => new Date(Date.parse(`${homeToday()}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const ago = (n: number) => shift(-n);
const ahead = (n: number) => shift(n);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Oceanside', state: 'CA', zip: '92054', type: 'RESIDENTIAL_MULTI' } });
  const unit = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'Unit A' } });
  const t = await db.tenant.create({ data: { userId: me.id, fullName: 'Jordan Rivera' } });
  const lease = await db.lease.create({ data: { unitId: unit.id, rentAmount: 2400, rentDueDay: 1, status: 'ACTIVE', startDate: new Date('2025-01-01T00:00:00Z'), endDate: new Date('2027-06-30T00:00:00Z'), arrearsBalance: 9600, leaseTenants: { create: [{ tenantId: t.id, isPrimary: true }] } } as any });
  ids.lease = lease.id;
  await db.rentNotice.create({ data: { leaseId: lease.id, noticeDate: new Date(`${ago(30)}T00:00:00Z`), lineItems: [{ amount: 9600, dueDate: ago(60) }], totalDue: 9600, signedByName: 'Owner' } as any });
  const other = await db.user.create({ data: { clerkUserId: 'user_other_evict', email: 'other-evict@example.com', fullName: 'Other Owner' } as any });
  ids.other = other.id;
});
after(async () => { if (!skip) await api.stop(); });

test('started from the lease: the 3-day notice is its first step; on Legal and the rent row', { skip }, async () => {
  const none = await get(`/evictions/lease/${ids.lease}`);
  assert.equal(none.matter, null);
  assert.equal(none.notices.length, 1);
  const r = await post(`/evictions/lease/${ids.lease}/start`);
  assert.equal(r.status, 201);
  const e = await r.json() as any;
  ids.matter = e.matter.id;
  assert.match(e.matter.title, /Eviction — Jordan Rivera · 1200 Elm Grove Ln Unit A/);
  assert.equal(e.matter.claimAmount, 9600);
  assert.equal(e.progress.steps.find((s: any) => s.key === 'NOTICE').done, true);
  assert.equal(e.progress.next, 'NOTICE_EXPIRED');
  // Starting again returns the same case.
  assert.equal(((await (await post(`/evictions/lease/${ids.lease}/start`)).json()) as any).matter.id, ids.matter);
  const legal = await get('/legal');
  assert.ok((legal.matters ?? legal).some((m: any) => m.id === ids.matter));
  const [y, mo] = homeToday().split('-').map(Number);
  const budget = await get(`/budget/monthly?year=${y}&month=${mo}`);
  const row = budget.rent.rows.find((x: any) => x.leaseId === ids.lease);
  assert.equal(row.eviction, 'PENDING_FILING');
});

test('steps: filed with the court and case, a trial set ahead, the judgment', { skip }, async () => {
  assert.equal((await post(`/evictions/${ids.matter}/steps/FILED`, { date: ago(15), court: 'Superior Court — North County', caseNumber: '26UD01234' })).status, 200);
  await post(`/evictions/${ids.matter}/steps/HEARING`, { date: ahead(10) });
  let e = await get(`/evictions/lease/${ids.lease}`);
  assert.equal(e.matter.caseNumber, '26UD01234');
  assert.equal(e.matter.filedDate, ago(15));
  assert.equal(e.matter.nextHearingDate, ahead(10));
  assert.equal(e.matter.status, 'AWAITING_HEARING');
  await post(`/evictions/${ids.matter}/steps/JUDGMENT`, { date: ago(1), amount: 10400 });
  e = await get(`/evictions/lease/${ids.lease}`);
  assert.equal(e.matter.judgmentAmount, 10400);
  assert.equal(e.matter.status, 'JUDGMENT');
  assert.equal((await post(`/evictions/${ids.matter}/steps/WRIT`, { date: '' })).status, 400);
});

test('papers kept by step', { skip }, async () => {
  const pdf = Buffer.from('%PDF-1.4\n%made up\n').toString('base64');
  const r = await post(`/legal/${ids.matter}/documents`, { fileData: pdf, filename: 'complaint.pdf', category: 'COURT_FILING', title: 'Complaint', notes: 'step:FILED' });
  assert.equal(r.status, 201);
  const e = await get(`/evictions/lease/${ids.lease}`);
  assert.deepEqual(e.documents.map((d: any) => [d.title, d.step]), [['Complaint', 'FILED']]);
});

test('the lockout: evicted, the lease ends, the timeline says so; cleared, the lease is back', { skip }, async () => {
  await post(`/evictions/${ids.matter}/steps/LOCKOUT`, { date: ago(0) });
  let lease = await api.db.lease.findUniqueOrThrow({ where: { id: ids.lease } });
  assert.deepEqual([lease.status, lease.endReason, lease.endDate?.toISOString().slice(0, 10)], ['TERMINATED', 'EVICTED', ago(0)]);
  const e = await get(`/evictions/lease/${ids.lease}`);
  assert.equal(e.progress.evicted, true);
  assert.equal(e.matter.status, 'COLLECTIONS'); // $10,400 judgment, nothing collected
  const tl = await get(`/timeline?leaseId=${ids.lease}`);
  assert.ok((tl.items ?? tl).some((i: any) => i.title === 'Evicted — possession back'));
  await post(`/evictions/${ids.matter}/steps/LOCKOUT`, { clear: true });
  lease = await api.db.lease.findUniqueOrThrow({ where: { id: ids.lease } });
  assert.deepEqual([lease.status, lease.endReason, lease.endDate?.toISOString().slice(0, 10)], ['ACTIVE', null, '2027-06-30']);
});

test('ended another way (moved out) and reopened; another owner refused', { skip }, async () => {
  await post(`/evictions/${ids.matter}/close`, { how: 'MOVED_OUT', date: ago(0) });
  let lease = await api.db.lease.findUniqueOrThrow({ where: { id: ids.lease } });
  assert.deepEqual([lease.status, lease.endReason], ['ENDED', 'MOVED_OUT']);
  let m = await api.db.legalMatter.findUniqueOrThrow({ where: { id: ids.matter } });
  assert.equal(m.status, 'CLOSED');
  await post(`/evictions/${ids.matter}/reopen`);
  lease = await api.db.lease.findUniqueOrThrow({ where: { id: ids.lease } });
  assert.deepEqual([lease.status, lease.endReason], ['ACTIVE', null]);
  m = await api.db.legalMatter.findUniqueOrThrow({ where: { id: ids.matter } });
  assert.equal(m.status, 'JUDGMENT');
  const svc = await import('../../src/services/evictions');
  await assert.rejects(svc.setStep(ids.other, ids.matter, 'WRIT', { date: ago(0) }), /not found/i);
  assert.equal(await svc.evictionOf(ids.other, ids.lease), null);
});

test('a case kept on the Legal page: its events read as steps, and a step saved takes the event over', { skip }, async () => {
  const { db } = api;
  const p = await db.property.findFirstOrThrow({ where: { userId: ids.user } });
  const unit = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'Unit B' } });
  const t = await db.tenant.create({ data: { userId: ids.user, fullName: 'Tomas Vela' } });
  const lease = await db.lease.create({ data: { unitId: unit.id, rentAmount: 1800, rentDueDay: 1, status: 'ACTIVE', startDate: new Date('2025-02-01T00:00:00Z'), arrearsBalance: 3600, leaseTenants: { create: [{ tenantId: t.id, isPrimary: true }] } } as any });
  const m = await db.legalMatter.create({ data: {
    userId: ids.user, propertyId: p.id, leaseId: lease.id, title: 'Unlawful detainer — Unit B', matterType: 'Unlawful detainer', status: 'FILED',
    filedDate: new Date(`${ago(20)}T00:00:00Z`),
    events: { create: [
      { date: new Date(`${ago(40)}T00:00:00Z`), eventType: 'NOTICE', title: '3-day notice posted', isCompleted: true },
      { date: new Date(`${ago(18)}T00:00:00Z`), eventType: 'SERVICE', title: 'Served by process server', isCompleted: true },
    ] },
  } as any });
  let e = await get(`/evictions/lease/${lease.id}`);
  assert.equal(e.matter.id, m.id);
  assert.deepEqual(e.progress.steps.filter((s: any) => s.done).map((s: any) => s.key), ['NOTICE', 'FILED', 'SERVED']);
  assert.equal(e.progress.next, 'ANSWER');
  // Saving the service step updates the Legal page's own event (it takes the step) rather than adding a second one.
  assert.equal((await post(`/evictions/${m.id}/steps/SERVED`, { date: ago(17), notes: 'Substituted service' })).status, 200);
  const events = await db.legalEvent.findMany({ where: { legalMatterId: m.id, eventType: 'SERVICE' } });
  assert.deepEqual(events.map(x => [x.step, x.date.toISOString().slice(0, 10), x.notes]), [['SERVED', ago(17), 'Substituted service']]);
  // Clearing the filing clears the case's filed date that stood for it.
  await post(`/evictions/${m.id}/steps/FILED`, { clear: true });
  e = await get(`/evictions/lease/${lease.id}`);
  assert.equal(e.matter.filedDate, null);
  assert.equal(e.progress.steps.find((s: any) => s.key === 'FILED').done, false);
});
