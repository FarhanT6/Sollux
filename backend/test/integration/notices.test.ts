/**
 * Notices say what they are about and open to it: a loan's notice is a missed payment with how late it is
 * (not "no cut-off date stated"), a notice whose sender was read as the owner's own company is marked so and
 * not alerted, a landlord's 3-day notice to a tenant is never a notice to the owner, the notice itself opens
 * through a signed link, and an unmatched one can be put on its account. Made-up details.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const blank = { statementDate: null, dueDate: null, amountDue: null, accountNumber: null, alerts: [] as string[] };

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  ids.me = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200-1210 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'COMMERCIAL', nickname: 'Elm Grove' } });
  ids.p = p.id;
  ids.loan = (await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Harbor Mortgage Servicing', providerSlug: 'gmail-fallback', category: 'LOAN', accountNumber: '****5521' } })).id;
  for (const [stmt, due, carried] of [['2026-09-15', '2026-10-01', 0], ['2026-10-15', '2026-11-01', 0], ['2026-11-15', '2026-12-01', 1800]] as [string, string, number][]) {
    await db.statement.create({ data: { utilityAccountId: ids.loan, statementDate: d(stmt), dueDate: d(due), amountDue: 900, pastDueCarried: carried } });
  }
  ids.power = (await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Power', providerSlug: 'gmail-fallback', category: 'ELECTRIC', accountNumber: '****7788' } })).id;
});
after(async () => { if (!skip) await api.stop(); });

test("a loan's notice: a missed mortgage payment, since the oldest bill still owed", { skip }, async () => {
  const { recordNotice } = await import('../../src/services/noticeTracker');
  await recordNotice(ids.me, ids.loan, { ...blank, providerName: 'Harbor Mortgage Servicing', statementDate: '2026-12-05', previousBalance: 1800, alerts: ['Your account is past due'] } as any, { quiet: true });
  const list = await (await send('GET', '/service-notices')).json() as any[];
  const n = list.find(x => x.utilityAccountId === ids.loan);
  assert.equal(n.accountKind, 'MORTGAGE');
  assert.equal(n.pastDueSince, '2026-10-01', 'the Oct and Nov payments are the $1,800 carried');
  assert.equal(n.fromYou, null);
});

test("a notice whose sender was read as the owner's own company: kept, marked, not alerted; it opens and goes on its account", { skip }, async () => {
  const { recordNotice } = await import('../../src/services/noticeTracker');
  const key = `${ids.me}/notices/test_notice.pdf`;
  const n = await recordNotice(ids.me, null, { ...blank, providerName: '1200-1210 Elm Grove Ln LLC', statementDate: '2026-12-08', penaltyDate: '2026-12-11', previousBalance: 412.5, alerts: ['Service will be disconnected'] } as any, { source: 'upload', pdfS3Key: key });
  assert.ok(n);
  const row = await api.db.serviceNotice.findUniqueOrThrow({ where: { id: n!.id } });
  assert.equal(row.alertedAt, null, 'not alerted in the owner\'s name');

  const list = await (await send('GET', '/service-notices')).json() as any[];
  const mine = list.find(x => x.id === n!.id);
  assert.equal(mine.fromYou.why, 'address');
  assert.equal(mine.fromYou.propertyId, ids.p);
  assert.equal(mine.hasPdf, true);
  assert.equal(mine.accountKind, 'UTILITY');

  const pdf = await send('GET', `/service-notices/${n!.id}/pdf`);
  assert.equal(pdf.status, 200);
  assert.match((await pdf.json() as { url: string }).url, /sig|X-Amz-Signature/);

  assert.equal((await send('PATCH', `/service-notices/${n!.id}`, { utilityAccountId: ids.power })).status, 200);
  const after = (await (await send('GET', '/service-notices')).json() as any[]).find(x => x.id === n!.id);
  assert.equal(after.utilityAccountId, ids.power);
  assert.equal(after.provider, 'Sample Power', 'named by its account now');
  assert.equal(after.fromYou, null);
});

test("a landlord's 3-day notice to a tenant is never recorded as a notice to the owner", { skip }, async () => {
  const { recordNotice } = await import('../../src/services/noticeTracker');
  const before = await api.db.serviceNotice.count();
  const r = await recordNotice(ids.me, null, { ...blank, providerName: 'Elm Grove Holdings', statementDate: '2026-12-08', penaltyDate: '2026-12-11', previousBalance: 1100, alerts: ['3-Day Notice to Pay Rent or Quit'] } as any, { source: 'upload' });
  assert.equal(r, null);
  assert.equal(await api.db.serviceNotice.count(), before);
});

test('a second shut-off notice on the account replaces the first; one read late is history; one opened again stays', { skip }, async () => {
  const { recordNotice } = await import('../../src/services/noticeTracker');
  const { db } = api;
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const acct = (await db.utilityAccount.create({ data: { propertyId: ids.p, providerName: 'Sample Electric', providerSlug: 'gmail-fallback', category: 'ELECTRIC', accountNumber: '****4411' } })).id;
  const shutoff = (sent: number, cutoff: number, owed: number) => ({ ...blank, providerName: 'Sample Electric', statementDate: day(sent), penaltyDate: day(cutoff), previousBalance: owed, alerts: ['Service will be disconnected'] }) as any;
  const first = await recordNotice(ids.me, acct, shutoff(-16, -2, 930), { quiet: true });
  const final = await recordNotice(ids.me, acct, shutoff(-5, 5, 730), { quiet: true });
  const listed = async () => ((await (await send('GET', '/service-notices')).json()) as any[]).filter(x => x.utilityAccountId === acct).map(x => x.id);
  assert.deepEqual(await listed(), [final!.id]);
  assert.match((await db.serviceNotice.findUniqueOrThrow({ where: { id: first!.id } })).resolvedReason ?? '', /^Replaced by the newer notice of /);
  // An even earlier letter read after them: kept, closed, never news.
  const late = await recordNotice(ids.me, acct, shutoff(-30, -20, 500));
  assert.deepEqual([late!.status, late!.alertedAt], ['RESOLVED', null]);
  // The owner opens the first again: it stays.
  assert.equal((await send('POST', `/service-notices/${first!.id}/reopen`)).status, 200);
  assert.deepEqual((await listed()).sort(), [first!.id, final!.id].sort());
});

test("another owner's notice cannot be read or opened", { skip }, async () => {
  const them = await api.db.user.create({ data: { email: 'someone-else@example.com', clerkUserId: 'user_other', fullName: 'Other Owner' } as any });
  const theirs = await api.db.serviceNotice.create({ data: { userId: them.id, kind: 'PAST_DUE', provider: 'Theirs', noticeDate: d('2026-12-01'), pdfS3Key: 'x/notices/theirs.pdf' } });
  assert.equal((await send('GET', `/service-notices/${theirs.id}/pdf`)).status, 404);
  const list = await (await send('GET', '/service-notices')).json() as any[];
  assert.ok(!list.some(x => x.id === theirs.id));
});
