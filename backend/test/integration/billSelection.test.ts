/**
 * Bills and loan months picked on the Bills page: where to pay exactly those from — each account's bills as one
 * payment at the amount picked, a loan's month beside them, nothing else planned, the owner's account followed and
 * autopay's account kept — and logged paid at once: one bill a payment, two bills one payment split over them, not out
 * of the account yet as one pending item there (gone when the payment is deleted), the same payment again skipped with
 * why, and another owner's account turned away. Made-up companies, accounts and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const json = { 'content-type': 'application/json' };
const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const bank = async (name: string, last4: string, available: number) => {
    const a = await db.bankAccount.create({ data: { userId: me.id, name, bank: 'Example Bank', last4, accountType: 'CHECKING' } as any });
    await db.bankBalance.create({ data: { bankAccountId: a.id, balance: available, available, asOfDate: new Date(), source: 'plaid' } as any });
    return a.id;
  };
  ids.x1111 = await bank('Operating ...1111', '1111', 5000);
  ids.x2222 = await bank('Reserve ...2222', '2222', 3000);
  const acct = (providerName: string, category: string, extra: object = {}) =>
    db.utilityAccount.create({ data: { propertyId: p.id, providerName, providerSlug: 'gmail-fallback', category, ...extra } as any });
  const water = await acct('Sample Water District', 'WATER');
  const trash = await acct('Example Disposal', 'TRASH');
  const power = await acct('Placeholder Power', 'ELECTRIC', { autopay: true, autopayBankAccountId: ids.x2222, autopaySince: daysAgo(400) });
  ids.water = water.id; ids.trash = trash.id; ids.power = power.id;
  const bill = async (accountId: string, issued: number, due: number, amount: number) =>
    (await db.statement.create({ data: { utilityAccountId: accountId, statementDate: daysAgo(issued), dueDate: daysAgo(due), amountDue: amount } as any })).id;
  ids.w1 = await bill(water.id, 70, 50, 120);
  ids.w2 = await bill(water.id, 40, 20, 130);
  ids.t1 = await bill(trash.id, 20, 5, 95.5);
  ids.p1 = await bill(power.id, 15, -5, 210);
  ids.loan = (await db.loan.create({ data: { userId: me.id, propertyId: p.id, lender: 'Sample Auto Finance', loanType: 'AUTO', isActive: true, monthlyPayment: 450, dueDay: 1 } as any })).id;
  const other = await db.user.create({ data: { clerkUserId: 'user_other_bills', email: 'other-bills@example.com', fullName: 'Other Owner' } as any });
  const op = await db.property.create({ data: { userId: other.id, address: '9 Sample Way', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const oa = await db.utilityAccount.create({ data: { propertyId: op.id, providerName: 'Not Yours Water', providerSlug: 'gmail-fallback', category: 'WATER' } as any });
  ids.otherAcct = oa.id;
  ids.otherBill = (await db.statement.create({ data: { utilityAccountId: oa.id, statementDate: daysAgo(10), dueDate: daysAgo(1), amountDue: 50 } as any })).id;
});
after(async () => { if (!skip) await api.stop(); });

const post = (path: string, body: unknown) => fetch(`${api.url}/api${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) });

test('only the bills and loan month picked: one payment an account, the owner\'s account followed, autopay kept on its own', { skip }, async () => {
  const r = await post('/pay-plan/bills', {
    bills: [
      { accountId: ids.water, amount: 250, dueDate: daysAgo(50).toISOString().slice(0, 10) },
      { accountId: ids.trash, amount: 95.5, dueDate: daysAgo(5).toISOString().slice(0, 10) },
      { accountId: ids.power, amount: 210, dueDate: today },
    ],
    loans: [{ loanId: ids.loan, amount: 450, dueDate: today }],
    choices: [{ payment: `utility:${ids.trash}`, account: ids.x2222 }],
  });
  assert.equal(r.status, 200);
  const plan = await r.json() as any;
  assert.deepEqual(plan.obligations.map((o: any) => [o.key, o.amount]).sort(), [
    [`loan:${ids.loan}`, 450], [`utility:${ids.power}`, 210], [`utility:${ids.trash}`, 95.5], [`utility:${ids.water}`, 250],
  ].sort());
  const from = (key: string) => plan.obligations.find((o: any) => o.key === key).payFrom[0].accountId;
  assert.equal(from(`utility:${ids.trash}`), ids.x2222, 'the owner\'s pick');
  assert.equal(from(`utility:${ids.power}`), ids.x2222, 'autopay draws from its own account');
  assert.match(plan.obligations.find((o: any) => o.key === `utility:${ids.power}`).howToPay, /^Autopay takes it/);
  // Nothing beyond what was picked: no other loan or bill crept in.
  assert.equal(plan.obligations.length, 4);
  // Nothing picked from a bank: every account listed, nothing planned.
  const none = await (await post('/pay-plan/bills', { bills: [], loans: [] })).json() as any;
  assert.deepEqual([none.obligations.length, none.accounts.length], [0, 2]);
});

test('logged together: a bill a payment, two bills one split payment, pending on the account until the bank shows it', { skip }, async () => {
  const { db } = api;
  const r = await post('/payments/batch', { items: [
    { utilityAccountId: ids.water, parts: [{ statementId: ids.w1, amount: 120 }, { statementId: ids.w2, amount: 130 }], paymentDate: today, paymentMethod: 'ONLINE', bankAccountId: ids.x1111, pendingFrom: ids.x1111 },
    { utilityAccountId: ids.trash, parts: [{ statementId: ids.t1, amount: 95.5 }], paymentDate: today, paymentMethod: 'CHECK', bankAccountId: ids.x2222, pendingFrom: ids.x2222 },
  ] });
  assert.equal(r.status, 201);
  const out = await r.json() as any;
  assert.deepEqual(out.logged.map((x: any) => [x.utilityAccountId, x.ids.length, x.amount]), [[ids.water, 2, 250], [ids.trash, 1, 95.5]]);
  assert.deepEqual(out.skipped, []);
  const waterPays = await db.payment.findMany({ where: { utilityAccountId: ids.water }, orderBy: { amount: 'asc' } });
  assert.equal(new Set(waterPays.map(p => p.splitGroupId)).size, 1, 'one payment, split over its bills');
  assert.deepEqual(waterPays.map(p => [p.statementId, Number(p.amount)]), [[ids.w1, 120], [ids.w2, 130]]);
  assert.equal(Number((await db.statement.findUnique({ where: { id: ids.w2 } }))!.amountPaid), 130);
  // One pending item for the whole water payment; the check to the hauler waits as a check.
  const pend = await db.pendingOutflow.findMany({ where: { userId: ids.user, sourceRef: { startsWith: 'billpay:' } }, orderBy: { amount: 'asc' } });
  assert.deepEqual(pend.map(x => [x.bankAccountId, Number(x.amount), x.kind]), [[ids.x2222, 95.5, 'CHECK'], [ids.x1111, 250, 'SCHEDULED']]);
  // The same payment again: skipped, with why.
  const again = await (await post('/payments/batch', { items: [{ utilityAccountId: ids.trash, parts: [{ statementId: ids.t1, amount: 95.5 }], paymentDate: today }] })).json() as any;
  assert.equal(again.logged.length, 0);
  assert.match(again.skipped[0].why, /already logged/);
  // Deleting a part of the split takes its amount off the pending item; the trash payment's goes with it.
  await fetch(`${api.url}/api/payments/${waterPays[0].id}`, { method: 'DELETE' });
  await fetch(`${api.url}/api/payments/${out.logged[1].ids[0]}`, { method: 'DELETE' });
  const left = await db.pendingOutflow.findMany({ where: { userId: ids.user, sourceRef: { startsWith: 'billpay:' } } });
  assert.deepEqual(left.map(x => Number(x.amount)), [130]);
});

test('another owner\'s account or bill is turned away, and nothing is written', { skip }, async () => {
  const { db } = api;
  const before = await db.payment.count();
  assert.equal((await post('/payments/batch', { items: [{ utilityAccountId: ids.otherAcct, parts: [{ statementId: ids.otherBill, amount: 50 }], paymentDate: today }] })).status, 404);
  assert.equal((await post('/payments/batch', { items: [{ utilityAccountId: ids.water, parts: [{ statementId: ids.otherBill, amount: 50 }], paymentDate: today }] })).status, 404);
  const plan = await (await post('/pay-plan/bills', { bills: [{ accountId: ids.otherAcct, amount: 50, dueDate: today }] })).json() as any;
  assert.equal(plan.obligations.length, 0);
  assert.equal(await db.payment.count(), before);
});
