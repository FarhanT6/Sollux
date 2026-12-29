/** Bills → Payments → Paid from: what each account and card paid in a span of days, the accounts found at the bank and on card statements, and the ones the owner sets. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00Z`);
const DAY = 86_400_000;
const day = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
const send = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const get = async (from = day(60), to = day(0)) => (await send('GET', `/payments/paid-from?from=${from}&to=${to}`)).json() as Promise<any>;
const pay = (o: Record<string, unknown>) => api.db.payment.create({ data: { utilityAccountId: ids.power, amount: 100, paymentDate: d(day(10)), status: 'PAID', ...o } as any });

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = TEST_DB;
  api = await startApi();
  const db = api.db;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } });
  const other = await db.user.create({ data: { clerkUserId: 'user_other', email: 'other@example.com', fullName: 'Someone Else' } });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Anytown', state: 'CA', zip: '90000', nickname: 'Elm Grove', type: 'RENTAL' } as any });
  const q = await db.property.create({ data: { userId: other.id, address: '9 Other St', city: 'Anytown', state: 'CA', zip: '90000', type: 'RENTAL' } as any });
  const acct = (propertyId: string, providerName: string, category: string) => db.utilityAccount.create({ data: { propertyId, providerName, providerSlug: providerName.toLowerCase().replace(/\W+/g, '-'), category } as any });
  ids.power = (await acct(p.id, 'Desert Power Co', 'ELECTRIC')).id;
  ids.water = (await acct(p.id, 'Harbor Water District', 'WATER')).id;
  ids.theirs = (await db.payment.create({ data: { utilityAccountId: (await acct(q.id, 'Desert Power Co', 'ELECTRIC')).id, amount: 1, paymentDate: d(day(5)), status: 'PAID' } as any })).id;
  const bank = (name: string, last4: string, accountType = 'CHECKING', userId = me.id) => db.bankAccount.create({ data: { userId, name, last4, bank: 'Example Bank', accountType } as any });
  ids.checking = (await bank('Everyday Checking', '7788')).id;
  ids.savings = (await bank('Rainy Day Savings', '9900', 'SAVINGS')).id;
  ids.notMine = (await bank('Not Mine', '0001', 'CHECKING', other.id)).id;
  ids.card = (await db.creditCard.create({ data: { userId: me.id, name: 'Store Card', issuer: 'Citi', last4: '1111' } })).id;
});
after(async () => { if (!skip) await api.stop(); });

test('each account with what it paid in the days asked for, a split payment once, the last used first', { skip }, async () => {
  await pay({ bankAccountId: ids.savings, amount: 40, paymentDate: d(day(200)) });
  await pay({ bankAccountId: ids.checking, amount: 60, feeAmount: 2.5, splitGroupId: 'g1' });
  await pay({ bankAccountId: ids.checking, amount: 40, splitGroupId: 'g1' });
  await pay({ bankAccountId: ids.checking, amount: 9, status: 'FAILED' });
  const r = await get();
  assert.deepEqual(r.accounts.map((a: any) => [a.name, a.last?.date ?? null, a.last?.company ?? null]), [['Everyday Checking', day(10), 'Desert Power Co'], ['Rainy Day Savings', day(200), 'Desert Power Co']]);
  assert.deepEqual(r.payments.filter((p: any) => p.status !== 'FAILED').map((p: any) => [p.accountId, p.amount, p.fee, p.bills, p.ids.length, p.property]), [[ids.checking, 100, 2.5, 2, 2, 'Elm Grove']]);
  assert.equal((await get(day(201), day(199))).payments.length, 1);
  assert.equal((await send('GET', '/payments/paid-from?from=nope&to=2026-01-01')).status, 400);
});

test('a payment logged without its account is found at the bank, or on a card statement; the owner’s word stands', { skip }, async () => {
  const db = api.db;
  const line = (id: string, account: string, n: number, amount: number, name: string) => db.bankLine.create({ data: { userId: ids.user, bankAccountId: account, plaidTransactionId: id, date: d(day(n)), amount, name } });
  await line('b1', ids.checking, 7, 84.13, 'HARBOR WATER DISTRICT WEB PMT');
  const found = await pay({ utilityAccountId: ids.water, amount: 84.13, paymentDate: d(day(8)) });
  const st = await db.cardStatement.create({ data: { cardId: ids.card, closingDate: d(day(2)), newBalance: 300 } });
  await db.cardTransaction.create({ data: { cardId: ids.card, statementId: st.id, date: d(day(12)), description: 'DESERT POWER CO ANYTOWN CA', amount: 131.95, kind: 'PURCHASE' } });
  const byCard = await pay({ amount: 129, feeAmount: 2.95, paymentDate: d(day(12)), paymentMethod: 'Card' });
  const unknown = await pay({ amount: 77.7, paymentDate: d(day(6)) });

  const r = await (await send('POST', '/payments/paid-from/find', { from: day(60) })).json() as any;
  assert.equal(r.found, 2);
  const of = async (id: string) => { const p = await db.payment.findUnique({ where: { id } }); return [p!.bankAccountId, p!.accountBy]; };
  assert.deepEqual(await of(found.id), [ids.checking, 'BANK']);
  const entry = await db.bankAccount.findFirst({ where: { userId: ids.user, accountType: 'CREDIT_CARD' } });
  assert.deepEqual([entry!.name, entry!.last4], ['Store Card', '1111'], 'the card can be picked from now on');
  assert.equal((await db.creditCard.findUnique({ where: { id: ids.card } }))!.bankAccountId, entry!.id);
  assert.deepEqual(await of(byCard.id), [entry!.id, 'BANK']);
  assert.deepEqual(await of(unknown.id), [null, null]);

  // The one left: offered the account this bill is usually paid from.
  const left = (await get()).payments.filter((p: any) => !p.accountId);
  assert.deepEqual(left.map((p: any) => [p.amount, p.usual]), [[77.7, ids.checking]]);

  // Put right by the owner — here cleared — and not found again.
  assert.equal((await send('POST', '/payments/paid-from', { items: [{ ids: [found.id], accountId: null }] })).status, 200);
  await send('POST', '/payments/paid-from/find', { from: day(60) });
  assert.deepEqual(await of(found.id), [null, 'OWNER']);
  // The payment's own edit form says it too.
  assert.equal((await send('PATCH', `/payments/${byCard.id}`, { bankAccountId: ids.savings })).status, 200);
  assert.deepEqual(await of(byCard.id), [ids.savings, 'OWNER']);
});

test('set for several at once, every part of a split one, and only the owner’s own', { skip }, async () => {
  const db = api.db;
  const part = await db.payment.findFirst({ where: { splitGroupId: 'g1' } });
  const lone = await db.payment.findFirst({ where: { amount: 77.7 } });
  const r = await send('POST', '/payments/paid-from', { items: [{ ids: [part!.id, lone!.id, ids.theirs], accountId: ids.savings }] });
  assert.deepEqual(await r.json(), { set: 2 });
  assert.equal(await db.payment.count({ where: { splitGroupId: 'g1', bankAccountId: ids.savings } }), 2);
  assert.equal((await db.payment.findUnique({ where: { id: ids.theirs } }))!.bankAccountId, null);
  assert.equal((await send('POST', '/payments/paid-from', { items: [{ ids: [lone!.id], accountId: ids.notMine }] })).status, 404);
  assert.equal((await send('POST', '/payments/paid-from', { items: [{ ids: [ids.theirs], accountId: ids.savings }] })).status, 404);
});
