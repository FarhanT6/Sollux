/**
 * Financed on a bill: a phone on the carrier's installment plan added to the account, listed with where it
 * stands, edited, marked paid off and removed; another owner's account and items are refused. Made-up details.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.acct = (await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Wireless', providerSlug: 'sample-wireless', category: 'PHONE' } })).id;
  const them = await db.user.create({ data: { email: 'someone-else@example.com', clerkUserId: 'user_other', fullName: 'Other Owner' } as any });
  const q = await db.property.create({ data: { userId: them.id, address: '5 Elsewhere Ct', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.theirAcct = (await db.utilityAccount.create({ data: { propertyId: q.id, providerName: 'Theirs', providerSlug: 'theirs', category: 'PHONE' } })).id;
  ids.theirItem = (await db.financedItem.create({ data: { userId: them.id, utilityAccountId: ids.theirAcct, label: 'Theirs', monthly: 10, paymentsMade: 1, paymentsTotal: 24, asOf: new Date() } })).id;
});
after(async () => { if (!skip) await api.stop(); });

test('a phone on an installment plan: added, listed with where it stands, edited, paid off, removed', { skip }, async () => {
  const add = await send('POST', '/financed', { accountId: ids.acct, label: 'Sample phone', lineLast4: '4471', monthly: 40, paymentsMade: 12, paymentsTotal: 24, remaining: 480, totalAmount: 959.99, asOf: '2026-12-05' });
  assert.equal(add.status, 201, await add.clone().text());
  const { id } = await add.json() as { id: string };
  const bad = await send('POST', '/financed', { accountId: ids.acct, label: 'Wrong', monthly: 40, paymentsMade: 30, paymentsTotal: 24 });
  assert.equal(bad.status, 400);

  const list = await (await send('GET', `/financed?accountId=${ids.acct}`)).json() as any;
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].lineLast4, '4471');
  assert.equal(list.items[0].now.payoffMonth, '2027-12');
  assert.equal(list.summary.count, 1);
  assert.equal(list.summary.monthly, 40);

  assert.equal((await send('PATCH', `/financed/${id}`, { monthly: 45, asOf: '2026-12-05' })).status, 200);
  assert.equal(Number((await api.db.financedItem.findUniqueOrThrow({ where: { id } })).monthly), 45);
  assert.equal((await send('PATCH', `/financed/${id}`, { paidOff: true })).status, 200);
  const after = await (await send('GET', `/financed?accountId=${ids.acct}`)).json() as any;
  assert.equal(after.items[0].now.done, true);
  assert.equal(after.summary.count, 0);
  assert.equal((await send('DELETE', `/financed/${id}`)).status, 204);
});

test("another owner's account and items are refused", { skip }, async () => {
  assert.equal((await send('GET', `/financed?accountId=${ids.theirAcct}`)).status, 404);
  assert.equal((await send('POST', '/financed', { accountId: ids.theirAcct, label: 'X', monthly: 10, paymentsMade: 1, paymentsTotal: 24 })).status, 404);
  assert.equal((await send('PATCH', `/financed/${ids.theirItem}`, { paidOff: true })).status, 404);
  assert.equal((await send('DELETE', `/financed/${ids.theirItem}`)).status, 404);
  assert.equal((await api.db.financedItem.findUniqueOrThrow({ where: { id: ids.theirItem } })).paidOffAt, null);
});
