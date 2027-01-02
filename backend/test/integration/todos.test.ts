/**
 * To-dos for each property: added and listed; one Sollux can check closes itself when the records show it
 * (a payment logged on the account); one it cannot is put to the owner once its date passes — approve or
 * deny, and a no is not asked again at once; an email that says one is done asks the owner unless the
 * records show it; the records' own to-dos (a shut-off notice, a repair) are made once and close with the
 * notice or the repair; Needs you lists those waiting on the owner; another owner's things are refused.
 * Made-up details.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.me = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.prop = p.id;
  ids.acct = (await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Water', providerSlug: 'sample-water', category: 'WATER' } })).id;
  ids.notice = (await db.serviceNotice.create({ data: { userId: me.id, utilityAccountId: ids.acct, kind: 'DISCONNECTION', provider: 'Sample Water', noticeDate: new Date(), cutoffDate: new Date(Date.now() + 5 * DAY), amountDemanded: 210.5 } })).id;
  ids.repair = (await db.maintenanceRequest.create({ data: { ownerUserId: me.id, propertyId: p.id, title: 'Gate latch broken', description: 'It will not close', urgency: 'URGENT', createdBy: 'OWNER' } })).id;
  const them = await db.user.create({ data: { email: 'someone-else@example.com', clerkUserId: 'user_other', fullName: 'Other Owner' } as any });
  const q = await db.property.create({ data: { userId: them.id, address: '5 Elsewhere Ct', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.theirProp = q.id;
  ids.theirAcct = (await db.utilityAccount.create({ data: { propertyId: q.id, providerName: 'Theirs', providerSlug: 'theirs', category: 'WATER' } })).id;
  ids.theirTodo = (await db.propertyTask.create({ data: { userId: them.id, propertyId: q.id, title: 'Their to-do' } })).id;
});
after(async () => {
  if (skip) return;
  // The email reader's imports open the queues' Redis connections, which keep the test process alive otherwise.
  const queues = await import('../../src/workers/queues') as Record<string, any>;
  for (const q of Object.values(queues)) {
    if (q && typeof q.disconnect === 'function') await Promise.resolve(q.disconnect()).catch(() => {});
  }
  const { db } = await import('../../src/config/db');
  await db.$disconnect().catch(() => {});
  await api.stop();
});

test('one Sollux can check: added, then closed by itself when the records show it', { skip }, async () => {
  const r = await send('POST', '/todos', { title: 'Pay the water bill', propertyId: ids.prop, category: 'BILL', check: { kind: 'account_paid', utilityAccountId: ids.acct, amount: 80 } });
  assert.equal(r.status, 200, await r.clone().text());
  const t = await r.json() as any;
  assert.equal(t.status, 'OPEN');
  // A smaller payment is not enough; the bill's amount is.
  await api.db.payment.create({ data: { utilityAccountId: ids.acct, amount: 30, paymentDate: new Date(), status: 'PAID' } });
  const { verifyTodos } = await import('../../src/services/todos');
  await verifyTodos(ids.me);
  assert.equal((await api.db.propertyTask.findUniqueOrThrow({ where: { id: t.id } })).status, 'OPEN');
  await api.db.payment.create({ data: { utilityAccountId: ids.acct, amount: 60, paymentDate: new Date(), status: 'PAID' } });
  await verifyTodos(ids.me);
  const done = await api.db.propertyTask.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(done.status, 'DONE');
  assert.equal(done.doneBy, 'SOLLUX');
  assert.match(done.doneNote ?? '', /2 payments, \$90\.00 in all/);
});

test("one Sollux can't check is put to the owner after its date: deny keeps it, approve closes it", { skip }, async () => {
  const r = await send('POST', '/todos', { title: 'Call the county about the permit', propertyId: ids.prop, dueDate: new Date(Date.now() - 3 * DAY).toISOString().slice(0, 10) });
  const t = await r.json() as any;
  const { verifyTodos, proposeDone } = await import('../../src/services/todos');
  await verifyTodos(ids.me);
  let row = await api.db.propertyTask.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(row.status, 'REVIEW');
  assert.match(row.reviewReason ?? '', /has passed/);
  // No, still to do: open again, and not asked again at once.
  assert.equal((await send('POST', `/todos/${t.id}/deny`)).status, 200);
  await verifyTodos(ids.me);
  row = await api.db.propertyTask.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(row.status, 'OPEN');
  // An email says it is done: asked again, with what it said.
  assert.equal(await proposeDone(ids.me, t.id, 'The county writes that the permit was issued'), 'asked');
  row = await api.db.propertyTask.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(row.status, 'REVIEW');
  // Needs you lists it.
  const needs = await (await send('GET', '/dashboard/needs-you')).json() as any;
  assert.ok(needs.sections.some((s: any) => s.key === 'todos' && s.items.some((i: any) => i.to === `/todos?focus=${t.id}`)), JSON.stringify(needs.sections.map((s: any) => s.key)));
  assert.equal((await send('POST', `/todos/${t.id}/approve`)).status, 200);
  row = await api.db.propertyTask.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(row.status, 'DONE');
  assert.equal(row.doneBy, 'OWNER');
  assert.match(row.doneNote ?? '', /permit was issued/);
});

test("the records' to-dos: made once, closed with the notice and the repair, a dismissed one not made again", { skip }, async () => {
  const list = await (await send('GET', `/todos?propertyId=${ids.prop}&refresh=1`)).json() as any;
  const notice = list.todos.find((t: any) => t.noticeId === ids.notice);
  const repair = list.todos.find((t: any) => t.repairId === ids.repair);
  assert.ok(notice && repair, JSON.stringify(list.todos.map((t: any) => t.title)));
  assert.match(notice.title, /Pay \$210\.50 to Sample Water to stop the shut-off/);
  assert.equal(notice.priority, 'HIGH');
  assert.equal(notice.source, 'SOLLUX');
  assert.match(notice.checkWords, /settled/);
  assert.equal(repair.priority, 'HIGH');
  // Made once.
  const { syncRecordTodos, verifyTodos } = await import('../../src/services/todos');
  assert.equal(await syncRecordTodos(ids.me), 0);
  // The repair done: its to-do closes. The notice's, dismissed, is not made again.
  await api.db.maintenanceRequest.update({ where: { id: ids.repair }, data: { status: 'COMPLETED', completedAt: new Date() } });
  await verifyTodos(ids.me);
  assert.equal((await api.db.propertyTask.findUniqueOrThrow({ where: { id: repair.id } })).status, 'DONE');
  assert.equal((await send('DELETE', `/todos/${notice.id}`)).status, 200);
  assert.equal((await api.db.propertyTask.findUniqueOrThrow({ where: { id: notice.id } })).status, 'DISMISSED');
  assert.equal(await syncRecordTodos(ids.me), 0);
});

test("another owner's property, account and to-dos are refused", { skip }, async () => {
  assert.equal((await send('POST', '/todos', { title: 'x', propertyId: ids.theirProp })).status, 404);
  assert.equal((await send('POST', '/todos', { title: 'x', propertyId: ids.prop, check: { kind: 'account_paid', utilityAccountId: ids.theirAcct } })).status, 400);
  assert.equal((await send('POST', `/todos/${ids.theirTodo}/done`)).status, 404);
  assert.equal((await send('PATCH', `/todos/${ids.theirTodo}`, { title: 'mine now' })).status, 404);
  assert.equal((await send('DELETE', `/todos/${ids.theirTodo}`)).status, 404);
  const mine = await (await send('GET', '/todos?status=all')).json() as any;
  assert.ok(!mine.todos.some((t: any) => t.id === ids.theirTodo));
});

test("an email reader's answer filed: to-dos on their property linked to the email, a repeat left out, a done email asks", { skip }, async () => {
  const open = await api.db.propertyTask.create({ data: { userId: ids.me, propertyId: ids.prop, title: 'Send the signed lease renewal to the tenant' } });
  const batch = [
    { messageId: 'm-1', mailbox: 'owner@example.com', from: 'City of Sampletown <code@sampletown.example>', fromRaw: 'City of Sampletown <code@sampletown.example>', subject: 'Notice of inspection', date: '2026-12-10', receivedAt: new Date('2026-12-10T16:00:00Z') },
    { messageId: 'm-2', mailbox: 'owner@example.com', from: 'Jordan Sample <jordan@example.com>', fromRaw: 'Jordan Sample <jordan@example.com>', subject: 'Re: renewal', date: '2026-12-11', receivedAt: new Date('2026-12-11T09:00:00Z') },
  ];
  const answer = {
    tasks: [
      { email: 1, propertyId: ids.prop, title: 'Book the smoke-detector inspection with the city by Dec 30', detail: 'The city asks for an inspection date.', dueDate: '2026-12-30', priority: 'HIGH', category: 'LEGAL' },
      // The same thing again (a second reminder): left out.
      { email: 1, propertyId: ids.prop, title: 'Book the smoke detector inspection with the city by Dec 30', priority: 'NORMAL', category: 'LEGAL' },
      { email: 2, propertyId: ids.theirProp, title: 'Pay the plumber', check: { kind: 'account_paid', utilityAccountId: ids.acct, amount: 1 } },
    ],
    done: [{ email: 2, taskId: open.id, evidence: 'The tenant writes that they got the signed renewal', finished: true }],
  };
  const { fileEmailTodos } = await import('../../src/ai/todoReader');
  const r = await fileEmailTodos(ids.me, batch, answer, new Set([open.id]), '2026-12-11');
  assert.deepEqual(r, { made: 2, closed: 0, asked: 1 });
  const inspection = await api.db.propertyTask.findFirstOrThrow({ where: { userId: ids.me, sourceRef: 'email:m-1:0' } });
  assert.equal(inspection.propertyId, ids.prop);
  assert.equal(inspection.priority, 'HIGH');
  assert.equal(inspection.sourceSubject, 'Notice of inspection');
  assert.equal(inspection.sourceUrl, 'https://mail.google.com/mail/u/owner%40example.com/#all/m-1');
  // Another owner's property is dropped (no property), and its check is the owner's own account's: met by the payments above.
  const plumber = await api.db.propertyTask.findFirstOrThrow({ where: { userId: ids.me, sourceRef: 'email:m-2:2' } });
  assert.equal(plumber.propertyId, null);
  assert.equal(plumber.status, 'DONE');
  const asked = await api.db.propertyTask.findUniqueOrThrow({ where: { id: open.id } });
  assert.equal(asked.status, 'REVIEW');
  assert.match(asked.reviewEvidence ?? '', /got the signed renewal \(email from Jordan Sample, 2026-12-11\)/);
});

test('marked done with a note and the paper that settled it, kept with the to-do and on the property', { skip }, async () => {
  const made = await (await send('POST', '/todos', { title: 'Renew the business license', propertyId: ids.prop })).json() as any;
  const pdf = Buffer.from('%PDF-1.4\n%made up receipt\n').toString('base64');
  const up = await send('POST', `/todos/${made.id}/documents`, { fileData: pdf, filename: 'license-receipt.pdf' });
  assert.equal(up.status, 201);
  const doc = await up.json() as any;
  const done = await (await send('POST', `/todos/${made.id}/done`, { note: 'Paid online, confirmation 55-120934' })).json() as any;
  assert.equal(done.status, 'DONE');
  assert.equal(done.doneNote, 'Paid online, confirmation 55-120934');
  const listed = (await (await send('GET', `/todos?status=all&propertyId=${ids.prop}`)).json() as any).todos.find((t: any) => t.id === made.id);
  assert.deepEqual(listed.documents, [{ id: doc.id, title: 'license-receipt.pdf' }]);
  assert.equal((await send('GET', `/todos/${made.id}/documents/${doc.id}/url`)).status, 200);
  const files = await (await send('GET', `/properties/${ids.prop}/files`)).json() as any;
  const f = (files.files ?? files).find((x: any) => x.title === 'license-receipt.pdf');
  assert.ok(f, 'on the property’s Documents tab');
  assert.equal(f.tab, 'To do');
  // Plain done keeps its usual note.
  const other = await (await send('POST', '/todos', { title: 'Call the inspector', propertyId: ids.prop })).json() as any;
  assert.equal(((await (await send('POST', `/todos/${other.id}/done`)).json()) as any).doneNote, 'Marked done by you');
  // Another owner's to-do takes no papers.
  const theirs = await api.db.propertyTask.create({ data: { userId: ids.them ?? (await api.db.user.findFirstOrThrow({ where: { NOT: { id: ids.me } } })).id, title: 'Theirs', source: 'OWNER' } as any });
  assert.equal((await send('POST', `/todos/${theirs.id}/documents`, { fileData: pdf, filename: 'x.pdf' })).status, 404);
  assert.equal((await send('DELETE', `/todos/${made.id}/documents/${doc.id}`)).status, 204);
});
