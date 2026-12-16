/**
 * A tenant's rent ledger and the timeline through the API: the ledger's balance after each payment is the payment
 * history's "past due after", its last line is today's balance, and it comes as a PDF and a CSV; the timeline lists
 * what the owner logged beside the payments, late fees, notices and repairs on record, filters by topic and words, and
 * keeps another owner's tenants and entries out. Made-up names, addresses and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const json = { 'content-type': 'application/json' };
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const now = Date.now();

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(now + 10 * DAY) } as any });
  ids.user = me.id;
  const prop = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Vista', state: 'CA', zip: '92083', type: 'RESIDENTIAL_SINGLE' } });
  ids.property = prop.id;
  const unit = await db.unit.create({ data: { propertyId: prop.id, unitLabel: 'B' } });
  const tenant = await db.tenant.create({ data: { userId: me.id, fullName: 'Jordan Rivera' } });
  ids.tenant = tenant.id;
  // Moved in four months ago, $1,500 due the 1st, the late fee after 4 days; nothing rolled into back rent yet.
  const start = new Date(now - 120 * DAY);
  const startMonth = `${iso(start.getTime()).slice(0, 7)}-01`;
  const lease = await db.lease.create({ data: {
    unitId: unit.id, startDate: d(startMonth), rentAmount: 1500, rentDueDay: 1, lateFeeGraceDays: 4, status: 'ACTIVE',
    arrearsCaughtUpThrough: d(startMonth), leaseTenants: { create: [{ tenantId: tenant.id, isPrimary: true }] },
  } as any });
  ids.lease = lease.id;
  const pay = (daysAgo: number, amount: number, extra: Record<string, unknown> = {}) => db.rentPayment.create({ data: {
    leaseId: lease.id, amount, paidDate: d(iso(now - daysAgo * DAY)), periodDate: d(`${iso(now - daysAgo * DAY).slice(0, 7)}-01`), method: 'ZELLE', ...extra,
  } as any });
  await pay(100, 1500, { notes: 'from J. Rivera' });
  await pay(70, 1000);
  await pay(40, 1500, { method: 'CHECK' });
  await db.rentNotice.create({ data: { leaseId: lease.id, noticeDate: d(iso(now - 60 * DAY)), lineItems: [], totalDue: 500, signedByName: 'Owner' } as any });
  await db.maintenanceRequest.create({ data: { ownerUserId: me.id, propertyId: prop.id, leaseId: lease.id, tenantId: tenant.id, title: 'Leaking kitchen faucet', description: 'Drips all night', createdAt: new Date(now - 10 * DAY) } as any });
  // Another owner, with a tenant of their own.
  const other = await db.user.create({ data: { clerkUserId: 'user_other_ledger', email: 'other-ledger@example.com', fullName: 'Other Owner' } as any });
  ids.otherTenant = (await db.tenant.create({ data: { userId: other.id, fullName: 'Not Yours' } })).id;
  ids.otherEntry = (await db.timelineEntry.create({ data: { userId: other.id, occurredAt: new Date(), title: 'Someone else’s note' } })).id;
});
after(async () => { if (!skip) await api.stop(); });

const get = (path: string) => fetch(`${api.url}/api${path}`);
const send = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: json, body: body == null ? undefined : JSON.stringify(body) });

test('the ledger agrees with the payment history and ends at today’s balance', { skip }, async () => {
  const [lr, hr] = await Promise.all([get(`/leases/${ids.lease}/ledger`), get(`/leases/${ids.lease}/past-due-history`)]);
  assert.equal(lr.status, 200);
  const { heading, ledger } = await lr.json() as any;
  const history = await hr.json() as any;
  assert.deepEqual(heading.tenants, ['Jordan Rivera']);
  assert.match(heading.premises, /1200 Elm Grove Ln/);
  for (const [paymentId, after] of Object.entries(history.byPayment)) {
    if (after == null) continue;
    assert.equal(ledger.rows.find((r: any) => r.id === `payment:${paymentId}`)?.balance, after, paymentId);
  }
  assert.equal(ledger.closing, history.now);
  assert.equal(ledger.rows.filter((r: any) => r.kind === 'RENT').length >= 4, true);
  assert.equal(ledger.rows.find((r: any) => r.kind === 'NOTICE')?.balance, null);
});

test('the ledger as a PDF and a CSV', { skip }, async () => {
  const pdf = await get(`/leases/${ids.lease}/ledger.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  const csv = await get(`/leases/${ids.lease}/ledger.csv?notes=0`);
  const text = await csv.text();
  assert.equal(text.split('\n')[0], 'Date,Description,Charge,Payment,Balance');
  assert.match(csv.headers.get('content-disposition') ?? '', /Rent ledger - Rivera - 1200 Elm Grove Ln/);
});

test('a note logged on the tenant sits beside the records; topics and words filter it', { skip }, async () => {
  const add = await send('POST', '/timeline', {
    occurredAt: iso(now - 5 * DAY), hasTime: false, leaseId: ids.lease, kind: 'CALL', who: 'TENANT',
    title: 'Called — will pay the rest Friday', detail: 'Said the employer’s check was late.',
  });
  assert.equal(add.status, 201);
  const entry = await add.json() as any;
  ids.entry = entry.id;
  assert.equal(entry.propertyId, ids.property); // the lease's property
  assert.equal(entry.tenantId, ids.tenant);

  const all = await (await get(`/timeline?leaseId=${ids.lease}`)).json() as any;
  const sources = new Set(all.items.map((i: any) => i.source));
  for (const s of ['NOTE', 'PAYMENT', 'NOTICE', 'REPAIR', 'LEASE']) assert.equal(sources.has(s), true, s);
  const note = all.items.find((i: any) => i.entryId === ids.entry);
  assert.equal(note.who, 'The tenant');
  assert.deepEqual(note.tenants, ['Jordan Rivera']);

  const repairs = await (await get(`/timeline?tenantId=${ids.tenant}&groups=repairs`)).json() as any;
  assert.deepEqual([...new Set(repairs.items.map((i: any) => i.source))], ['REPAIR']);
  const found = await (await get(`/timeline?propertyId=${ids.property}&q=friday`)).json() as any;
  assert.deepEqual(found.items.map((i: any) => i.entryId), [ids.entry]);
});

test('an entry is changed, gets a file, and is deleted with it', { skip }, async () => {
  const at = new Date(now - 3 * DAY).toISOString();
  assert.equal((await send('PATCH', `/timeline/${ids.entry}`, { occurredAt: at, hasTime: true, kind: 'TEXT' })).status, 200);
  const file = await send('POST', `/timeline/${ids.entry}/files`, { fileData: Buffer.from('%PDF-1.4 test').toString('base64'), filename: 'text screenshot.pdf' });
  // Storage may be unavailable in a test run; the entry and its listing are what is checked here.
  if (file.status === 201) {
    const listed = await (await get(`/timeline?leaseId=${ids.lease}&groups=notes`)).json() as any;
    assert.equal(listed.items[0].files.length, 1);
  }
  const csv = await (await get(`/timeline/export.csv?leaseId=${ids.lease}&groups=notes`)).text();
  assert.match(csv, /Text message,Called — will pay the rest Friday/);
  const pdf = await get(`/timeline/export.pdf?leaseId=${ids.lease}`);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  assert.equal((await send('DELETE', `/timeline/${ids.entry}`)).status, 204);
  assert.equal(await api.db.document.count({ where: { linkedType: 'TimelineEntry', linkedId: ids.entry } }), 0);
});

test('another owner’s tenant, entry and lease are refused', { skip }, async () => {
  assert.equal((await get(`/timeline?tenantId=${ids.otherTenant}`)).status, 404);
  assert.equal((await send('PATCH', `/timeline/${ids.otherEntry}`, { title: 'mine now' })).status, 404);
  assert.equal((await send('DELETE', `/timeline/${ids.otherEntry}`)).status, 404);
  assert.equal((await send('POST', '/timeline', { occurredAt: iso(now), hasTime: false, tenantId: ids.otherTenant, kind: 'NOTE', title: 'x' })).status, 404);
  const mine = await (await get('/timeline')).json() as any;
  assert.equal(mine.items.some((i: any) => i.title === 'Someone else’s note'), false);
});
