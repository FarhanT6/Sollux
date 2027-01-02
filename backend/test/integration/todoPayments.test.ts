/**
 * A payment logged checks its to-do off at once. The list was checked at most every ten minutes, so "Pay Sample
 * Water — $110.00 past due" stayed open beside the payment that had just paid it; and one dated the day the newest
 * bill is dated never counted toward the past due at all. Also: part of it paid, the to-do says what is left; the
 * payment deleted, it opens again; one the owner reopens is not closed again by the same evidence; an email whose
 * own words say a thing is still going on is not put to the owner as done. Made-up details and figures.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
let me = '', prop = '', acct = '';
const DAY = 86_400_000;
const day = (n: number) => { const t = new Date(); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + n)); };
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
/** The account's to-dos as its page loads them: nothing forced. */
const list = async () => ((await (await send('GET', `/todos?accountId=${acct}&status=all`)).json()) as any).todos as any[];
const pay = async (statementId: string | null, amount: number, on = day(0)) => {
  const r = await send('POST', '/payments', { utilityAccountId: acct, statementId, amount, paymentDate: ymd(on), paymentMethod: 'CARD', status: 'PAID' });
  assert.equal(r.status, 201, await r.clone().text());
  return ((await r.json()) as any).id as string;
};
/** The bill before, unpaid with its late fee, and the newest bill carrying it. */
const bills = async (newest: Date) => {
  const old = await api.db.statement.create({ data: { utilityAccountId: acct, statementDate: new Date(newest.getTime() - 30 * DAY), dueDate: new Date(newest.getTime() - 8 * DAY), amountDue: 110, penaltiesFees: 10, pastDueCarried: 0 } });
  const now = await api.db.statement.create({ data: { utilityAccountId: acct, statementDate: newest, dueDate: new Date(newest.getTime() + 22 * DAY), amountDue: 120, pastDueCarried: 110 } });
  return { old: old.id, now: now.id };
};
const priority = async () => ((await (await send('GET', '/priorities')).json()) as any[]).find(a => a.accountId === acct);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  me = (await api.db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any })).id;
});
beforeEach(async () => {
  if (skip) return;
  await api.db.propertyTask.deleteMany({ where: { userId: me } });
  await api.db.property.deleteMany({ where: { userId: me } });
  prop = (await api.db.property.create({ data: { userId: me, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } })).id;
  acct = (await api.db.utilityAccount.create({ data: { propertyId: prop, providerName: 'Sample Water', providerSlug: 'sample-water', category: 'WATER' } })).id;
  // Something saved since the last test's check, so the first list makes this one's to-do.
  await send('POST', '/todos', { title: 'Something else', propertyId: prop });
});
after(async () => {
  if (skip) return;
  const queues = await import('../../src/workers/queues') as Record<string, any>;
  for (const q of Object.values(queues)) if (q && typeof q.disconnect === 'function') await Promise.resolve(q.disconnect()).catch(() => {});
  const { db } = await import('../../src/config/db');
  await db.$disconnect().catch(() => {});
  await api.stop();
});

test('the past due paid: its to-do is checked off the next time the list loads, with the payment that did it', { skip }, async () => {
  const b = await bills(day(-14));
  const [todo] = await list();
  assert.equal(todo.title, 'Pay Sample Water — $110.00 past due');
  assert.equal(todo.status, 'OPEN');
  await pay(b.old, 110);
  const [now] = await list();
  assert.equal(now.status, 'DONE');
  assert.equal(now.doneBy, 'SOLLUX');
  assert.match(now.doneNote, /^A payment of \$110\.00 logged .+\. Nothing past due on the account now$/);
});

test('paid the day the newest bill is dated: counted, unless the bill says it had it already', { skip }, async () => {
  const b = await bills(day(0));
  assert.equal((await list())[0].status, 'OPEN');
  await pay(b.old, 110);
  assert.equal((await list())[0].status, 'DONE');
  assert.equal((await priority()).pastDue, 0);
  assert.equal((await priority()).balanceToCurrent, 120);
  // A bill that carried nothing in had counted that payment: the whole bill is still to pay.
  await api.db.statement.update({ where: { id: b.now }, data: { pastDueCarried: 0 } });
  assert.equal((await priority()).balanceToCurrent, 120);
});

test('part of it paid: the to-do says what is left; the rest paid closes it; the payment deleted opens it again', { skip }, async () => {
  const b = await bills(day(-14));
  const id = (await list())[0].id;
  await pay(b.old, 60);
  const left = await list();
  assert.deepEqual(left.map(t => [t.id, t.status, t.title]), [[id, 'OPEN', 'Pay Sample Water — $50.00 past due']]);
  const second = await pay(b.old, 50);
  const done = (await list())[0];
  assert.equal(done.status, 'DONE');
  assert.match(done.doneNote, /^2 payments, \$110\.00 in all, logged/);
  assert.ok((await send('DELETE', `/payments/${second}`)).ok);
  assert.deepEqual((await list()).map(t => [t.id, t.status, t.title]), [[id, 'OPEN', 'Pay Sample Water — $50.00 past due']]);
});

test('one the owner reopens stays open until something new shows it done', { skip }, async () => {
  const b = await bills(day(-14));
  const id = (await list())[0].id;
  await pay(b.old, 110);
  assert.equal((await list())[0].status, 'DONE');
  assert.ok((await send('POST', `/todos/${id}/reopen`)).ok);
  assert.equal((await list())[0].status, 'OPEN');
  assert.equal((await list())[0].status, 'OPEN');
  await pay(b.now, 120);
  assert.equal((await list())[0].status, 'DONE');
});

test('part of the newest bill paid comes off what to pay once, not twice', { skip }, async () => {
  const b = await bills(day(-14));
  await pay(b.old, 110);
  await pay(b.now, 50);
  assert.equal((await priority()).balanceToCurrent, 70);
  assert.equal((await priority()).payThisMonth, 70);
});

test('an email that says a thing is still going on is not put to the owner as done; one already asked goes back to open', { skip }, async () => {
  const t = await api.db.propertyTask.create({ data: { userId: me, propertyId: prop, title: 'Find out why the water use is high', source: 'EMAIL', sourceRef: 'email:x:0' } });
  const batch = [{ messageId: 'm-9', mailbox: 'owner@example.com', from: 'Sample Water <alerts@water.example>', fromRaw: 'Sample Water <alerts@water.example>', subject: 'High water use alert', date: '2026-12-10', receivedAt: new Date('2026-12-10T16:00:00Z') }];
  const still = 'Another high use alert confirms the ongoing use already flagged; a continuation, not new evidence of resolution — no closure shown, kept open instead';
  const { fileEmailTodos } = await import('../../src/ai/todoReader');
  for (const finished of [false, true, undefined]) {
    const r = await fileEmailTodos(me, batch, { tasks: [], done: [{ email: 1, taskId: t.id, evidence: still, finished }] }, new Set([t.id]), '2026-12-10');
    assert.deepEqual(r, { made: 0, closed: 0, asked: 0 });
  }
  // Asked before this was caught: back to open on the next check. One whose email does say so still waits.
  await api.db.propertyTask.update({ where: { id: t.id }, data: { status: 'REVIEW', reviewReason: 'An email says it is done — is it?', reviewEvidence: still, reviewAt: new Date() } });
  const real = await api.db.propertyTask.create({ data: { userId: me, propertyId: prop, title: 'Answer the HOA', status: 'REVIEW', reviewReason: 'An email says it is done — is it?', reviewEvidence: 'The HOA writes that the violation is closed' } });
  const { verifyTodos } = await import('../../src/services/todos');
  await verifyTodos(me);
  const back = await api.db.propertyTask.findUniqueOrThrow({ where: { id: t.id } });
  assert.deepEqual([back.status, back.reviewReason, back.reviewEvidence], ['OPEN', null, null]);
  assert.equal((await api.db.propertyTask.findUniqueOrThrow({ where: { id: real.id } })).status, 'REVIEW');
});
