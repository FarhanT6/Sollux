/**
 * A credit the provider promised: logged, left out of what is owed while it waits, and decided by the bill it should
 * be on — credited (a credit line, or the balance it carried in) or missing (an alert and a to-do with the words to
 * send). Made-up account and figures.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const send = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const a = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Hauler', providerSlug: 'gmail-fallback', category: 'TRASH', accountNumber: '123456-654321', billingCadence: 'MONTHLY' } });
  ids.account = a.id;
  // The December bill asked $512.40; $320.00 and $80.00 were paid; $112.40 was waived.
  const dec = await db.statement.create({ data: { utilityAccountId: a.id, statementDate: day('2026-12-01'), dueDate: day('2026-12-20'), amountDue: 300, pastDueCarried: 212.40, sourceType: 'MANUAL', rawDataJson: { chargeBreakdown: { 'Trash service': 187.60, 'Contamination charge': 112.40 } } } });
  ids.dec = dec.id;
  await db.payment.create({ data: { utilityAccountId: a.id, statementId: dec.id, amount: 320.00, paymentDate: day('2026-12-06'), paymentMethod: 'CARD', status: 'PAID' } });
  await db.payment.create({ data: { utilityAccountId: a.id, amount: 80, paymentDate: day('2026-12-24'), paymentMethod: 'ACH', status: 'PAID' } });
});

after(async () => {
  if (skip) return;
  const queues = await import('../../src/workers/queues') as Record<string, any>;
  for (const q of Object.values(queues)) if (q && typeof q.disconnect === 'function') await Promise.resolve(q.disconnect()).catch(() => {});
  const { db } = await import('../../src/config/db');
  await db.$disconnect().catch(() => {});
  await api.stop();
});

test('logged: a to-do follows it, it comes off what is owed, and another owner cannot reach it', { skip }, async () => {
  const { db } = api;
  const res = await send('POST', `/utilities/${ids.account}/credits`, { amount: 112.40, reason: 'Contamination charge', promisedOn: '2026-12-24', expectedBy: '2027-01-01', forStatementId: ids.dec, reference: 'TK-1001' });
  assert.equal(res.status, 201);
  const list = await res.json() as any[];
  assert.deepEqual([list.length, list[0].status, list[0].amount], [1, 'PENDING', 112.40]);
  ids.credit = list[0].id;
  const todo = await db.propertyTask.findFirst({ where: { sourceRef: `promised-credit:${ids.credit}` } });
  assert.equal(todo?.status, 'OPEN');
  assert.match(todo!.title, /Check Sample Hauler's next bill shows the \$112\.40 credit for Contamination charge/);
  // What to pay: the $112.40 left of December is the waived charge, not owed.
  const { getPaymentPriorities } = await import('../../src/services/paymentPriority');
  const pr = (await getPaymentPriorities(ids.user)).find((x: any) => x.accountId === ids.account)!;
  assert.equal(pr.balanceToCurrent, 0);
  assert.ok(pr.reasons.some((r: string) => /112\.40 credit promised \(Contamination charge\)/.test(r)));
  // The account page carries it.
  const acct = await (await send('GET', `/utilities/${ids.account}`)).json() as any;
  assert.equal(acct.promisedCredits.length, 1);
  // Another owner's account is not found.
  const other = await db.user.create({ data: { clerkUserId: 'user_other_credit', email: 'other-credit@example.com', fullName: 'Sample Other' } });
  const op = await db.property.create({ data: { userId: other.id, address: '9 Sample Way', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const oa = await db.utilityAccount.create({ data: { propertyId: op.id, providerName: 'Other Hauler', providerSlug: 'gmail-fallback', category: 'TRASH' } });
  assert.equal((await send('POST', `/utilities/${oa.id}/credits`, { amount: 5, reason: 'x', promisedOn: '2026-12-24' })).status, 404);
  assert.equal((await send('PATCH', `/utilities/${oa.id}/credits/${ids.credit}`, { status: 'APPLIED' })).status, 404);
});

test('the January bill without it: missing, an alert, and the to-do becomes the request to make', { skip }, async () => {
  const { db } = api;
  const jan = await db.statement.create({ data: { utilityAccountId: ids.account, statementDate: day('2027-01-01'), dueDate: day('2027-01-20'), amountDue: 187.60, pastDueCarried: 112.40, sourceType: 'MANUAL', rawDataJson: { chargeBreakdown: { 'Trash service': 187.60 } } } });
  const { checkPromisedCredits } = await import('../../src/services/promisedCredits');
  assert.deepEqual(await checkPromisedCredits(ids.account), { applied: 0, missing: 1 });
  const c = await db.promisedCredit.findUnique({ where: { id: ids.credit } });
  assert.equal(c!.status, 'MISSING');
  assert.equal(c!.checkedStatementId, jan.id);
  assert.match(c!.checkNote!, /does not show the \$112\.40 credit: it lists no credit and carried in \$112\.40/);
  const todo = await db.propertyTask.findFirst({ where: { sourceRef: `promised-credit:${ids.credit}` } });
  assert.deepEqual([todo!.status, todo!.priority], ['OPEN', 'HIGH']);
  assert.match(todo!.title, /Ask Sample Hauler to apply the \$112\.40 credit for Contamination charge — not on the Jan 2027 bill/);
  assert.match(todo!.detail!, /reference TK-1001/);
  assert.equal(await db.aIInsight.count({ where: { dedupeKey: `promised-credit-missing:${ids.credit}`, isDismissed: false } }), 1);
  // Missing, it is no longer taken off: the bill decides what is owed.
  const { getPaymentPriorities } = await import('../../src/services/paymentPriority');
  const pr = (await getPaymentPriorities(ids.user)).find((x: any) => x.accountId === ids.account)!;
  assert.equal(pr.balanceToCurrent, 300);
  // The provider fixed it on a corrected bill: waiting again, the corrected bill shows it, credited.
  await send('PATCH', `/utilities/${ids.account}/credits/${ids.credit}`, { status: 'PENDING' });
  // Waiting again, the January bill as it stands does not decide it a second time.
  assert.equal((await db.promisedCredit.findUnique({ where: { id: ids.credit } }))!.status, 'PENDING');
  assert.equal((await db.promisedCredit.findUnique({ where: { id: ids.credit } }))!.expectedBy!.toISOString().slice(0, 10), '2027-01-02');
  await db.statement.update({ where: { id: jan.id }, data: { pastDueCarried: 0, rawDataJson: { chargeBreakdown: { 'Trash service': 187.60 } } } });
  assert.deepEqual(await checkPromisedCredits(ids.account), { applied: 1, missing: 0 });
  const done = await db.promisedCredit.findUnique({ where: { id: ids.credit } });
  assert.equal(done!.status, 'APPLIED');
  assert.match(done!.checkNote!, /carried in \$0\.00/);
  const closed = await db.propertyTask.findFirst({ where: { sourceRef: `promised-credit:${ids.credit}` } });
  assert.deepEqual([closed!.status, closed!.doneBy], ['DONE', 'SOLLUX']);
  assert.equal(await db.aIInsight.count({ where: { dedupeKey: `promised-credit-missing:${ids.credit}`, isDismissed: false } }), 0);
});

test('a credit line on the bill; taken back and deleted by the owner', { skip }, async () => {
  const { db } = api;
  let list = await (await send('POST', `/utilities/${ids.account}/credits`, { amount: 25, reason: 'Late fee', promisedOn: '2027-01-05', expectedBy: '2027-02-01' })).json() as any[];
  const fee = list.find(c => c.reason === 'Late fee');
  await db.statement.create({ data: { utilityAccountId: ids.account, statementDate: day('2027-02-01'), dueDate: day('2027-02-20'), amountDue: 162.60, pastDueCarried: 0, sourceType: 'MANUAL', rawDataJson: { chargeBreakdown: { 'Trash service': 187.60, 'Courtesy credit': -25 } } } });
  const { checkPromisedCredits } = await import('../../src/services/promisedCredits');
  await checkPromisedCredits(ids.account);
  const c = await db.promisedCredit.findUnique({ where: { id: fee.id } });
  assert.equal(c!.status, 'APPLIED');
  assert.match(c!.checkNote!, /“Courtesy credit” −\$25\.00/);
  // Another, taken back and then deleted: its to-do goes.
  list = await (await send('POST', `/utilities/${ids.account}/credits`, { amount: 10, reason: 'Extra pickup', promisedOn: '2027-02-02' })).json() as any[];
  const extra = list.find(x => x.reason === 'Extra pickup');
  list = await (await send('PATCH', `/utilities/${ids.account}/credits/${extra.id}`, { status: 'CANCELLED' })).json() as any[];
  assert.equal(list.find(x => x.id === extra.id).status, 'CANCELLED');
  assert.equal((await db.propertyTask.findFirst({ where: { sourceRef: `promised-credit:${extra.id}` } }))!.status, 'DONE');
  list = await (await send('DELETE', `/utilities/${ids.account}/credits/${extra.id}`)).json() as any[];
  assert.ok(!list.some(x => x.id === extra.id));
});
