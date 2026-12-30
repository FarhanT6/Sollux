/**
 * Sync follows its run: pressing it makes the run at once (queued), the account's sync status reads that run —
 * not the last run's account status, which made the page stop after two seconds — and a second press while it
 * is going follows the same run instead of starting another. Autopay leaves a bill the provider's next bill
 * still carries as past due, and says why. Made-up details.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';
import { encrypt } from '../../src/crypto/encrypt';

let api: TestApi;
const ids: Record<string, string> = {};
// The first two bills have come due. The latest carries them both, but
// its own autopay date is still ahead. Keep that true every day of the year.
const anchor = Date.now();
const onDay = (offset: number) => new Date(anchor + offset * 86400000).toISOString().slice(0, 10);
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.acct = (await db.utilityAccount.create({ data: {
    propertyId: p.id, providerName: 'Sample Wireless', providerSlug: 'sample-wireless', category: 'PHONE', accountNumber: '****4321',
    usernameEnc: encrypt('owner@example.com'), passwordEnc: encrypt('not-a-real-password'), lastSyncStatus: 'SUCCESS', lastSyncedAt: d('2026-11-05'),
  } })).id;
  // An earlier run, long done.
  await db.syncJob.create({ data: { utilityAccountId: ids.acct, status: 'SUCCESS', createdAt: d('2026-11-05'), startedAt: d('2026-11-05'), completedAt: d('2026-11-05'), statementsFound: 1 } });

  // Autopay: the Dec bill carries Oct and Nov as past due.
  ids.wireless = (await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Mobile', providerSlug: 'sample-mobile', category: 'PHONE', accountNumber: '****9876' } })).id;
  ids.oct = (await db.statement.create({ data: { utilityAccountId: ids.wireless, statementDate: d(onDay(-67)), dueDate: d(onDay(-49)), amountDue: 194.4 } })).id;
  ids.nov = (await db.statement.create({ data: { utilityAccountId: ids.wireless, statementDate: d(onDay(-36)), dueDate: d(onDay(-18)), amountDue: 171.4, pastDueCarried: 194.4 } })).id;
  ids.dec = (await db.statement.create({ data: { utilityAccountId: ids.wireless, statementDate: d(onDay(-6)), dueDate: d(onDay(12)), amountDue: 171.6, pastDueCarried: 365.8 } })).id;
});
after(async () => { if (!skip) await api.stop(); });

test('Sync makes its run at once, and a second press follows the same run', { skip }, async () => {
  const before = await (await send('GET', `/utilities/${ids.acct}/sync-status`)).json() as any;
  assert.equal(before.run.state, 'done', 'the last run, before Sync');

  const r = await send('POST', `/utilities/${ids.acct}/sync`);
  assert.equal(r.status, 200, await r.clone().text());
  const started = await r.json() as { syncJobId: string; already?: boolean };
  assert.ok(started.syncJobId);
  assert.ok(!started.already);

  const now = await (await send('GET', `/utilities/${ids.acct}/sync-status`)).json() as any;
  assert.equal(now.run.state, 'queued', 'queued at once — not the last run\'s "done"');
  assert.equal(now.run.stuck, false);
  assert.match(now.run.progress, /Queued/);

  const again = await (await send('POST', `/utilities/${ids.acct}/sync`)).json() as { syncJobId: string; already?: boolean };
  assert.equal(again.syncJobId, started.syncJobId);
  assert.equal(again.already, true);
  assert.equal(await api.db.syncJob.count({ where: { utilityAccountId: ids.acct, status: 'PENDING' } }), 1);
});

test("another owner's account has no sync status to read", { skip }, async () => {
  const them = await api.db.user.create({ data: { email: 'someone-else@example.com', clerkUserId: 'user_other', fullName: 'Other Owner' } as any });
  const p = await api.db.property.create({ data: { userId: them.id, address: '5 Elsewhere Ct', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const a = await api.db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Theirs', providerSlug: 'theirs', category: 'WATER' } });
  assert.equal((await send('GET', `/utilities/${a.id}/sync-status`)).status, 404);
  assert.equal((await send('POST', `/utilities/${a.id}/sync`)).status, 404);
});

test("autopay leaves the bills the provider's next bill still carries, and says why", { skip }, async () => {
  const r = await send('PUT', `/utilities/${ids.wireless}/autopay`, { autopay: true, since: onDay(-72), preview: true });
  assert.equal(r.status, 200, await r.clone().text());
  const body = await r.json() as { recorded: any[]; skipped: any[] };
  assert.deepEqual(body.recorded, []);
  assert.deepEqual(body.skipped.map(k => [k.statementId, k.reason]), [[ids.oct, 'carried'], [ids.nov, 'carried']]);
  assert.equal(body.skipped[1].carriedBy.pastDue, 365.8);

  // Marked unpaid by the owner, without a later bill carrying it: "Autopay paid it" records it.
  await api.db.statement.update({ where: { id: ids.dec }, data: { pastDueCarried: 0 } });
  await api.db.statement.update({ where: { id: ids.nov }, data: { paidOverride: 'UNPAID' } });
  const marked = await (await send('PUT', `/utilities/${ids.wireless}/autopay`, { autopay: true, since: onDay(-41), preview: true })).json() as { recorded: any[]; skipped: any[] };
  assert.deepEqual(marked.skipped.map(k => [k.statementId, k.reason]), [[ids.nov, 'marked-unpaid']]);
  const saved = await (await send('PUT', `/utilities/${ids.wireless}/autopay`, { autopay: true, since: onDay(-41), force: [ids.nov] })).json() as { recorded: any[] };
  assert.deepEqual(saved.recorded.map(l => [l.statementId, l.amount]), [[ids.nov, 171.4]]);
  const nov = await api.db.statement.findUniqueOrThrow({ where: { id: ids.nov } });
  assert.equal(nov.paidOverride, null);
});
