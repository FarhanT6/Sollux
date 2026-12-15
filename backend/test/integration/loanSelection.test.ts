/**
 * Several loans picked on Payments by month: where to pay exactly those from — at the amounts picked,
 * nothing else planned, the owner's account followed and the rest placed around it, a short account made
 * up from cash on hand — and logged as paid at once, a payment already on record skipped with why and
 * another owner's loan turned away. Made-up lenders, accounts and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const json = { 'content-type': 'application/json' };
const today = new Date().toISOString().slice(0, 10);
const month = today.slice(0, 7);
const due = `${month}-01`;

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const prop = (address: string) => db.property.create({ data: { userId: me.id, address, city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const loan = async (lender: string, address: string, monthlyPayment: number) =>
    (await db.loan.create({ data: { userId: me.id, propertyId: (await prop(address)).id, lender, loanType: 'MORTGAGE', isActive: true, monthlyPayment, dueDay: 1, interestRate: 7 } as any })).id;
  ids.a = await loan('Sample Servicing Co', '201 Example St', 5000);
  ids.b = await loan('Example Wholesale Mortgage', '432 Sample St', 3000);
  ids.c = await loan('Placeholder Servicing', '1015 Example Hwy', 9000);
  const bank = async (name: string, last4: string, available: number) => {
    const a = await db.bankAccount.create({ data: { userId: me.id, name, bank: 'Example Bank', last4, accountType: 'CHECKING' } as any });
    await db.bankBalance.create({ data: { bankAccountId: a.id, balance: available, available, asOfDate: new Date(), source: 'plaid' } as any });
    return a.id;
  };
  ids.x1111 = await bank('BUSINESS CHECKING ...1111', '1111', 6000);
  ids.x2222 = await bank('BUSINESS CHECKING ...2222', '2222', 2500);
  const { ensureWallets } = await import('../../src/services/wallets');
  const w = await ensureWallets(me.id);
  await db.wallet.update({ where: { id: w.find(x => x.kind === 'CASH')!.id }, data: { openingBalance: 1000, startedAt: new Date(Date.now() - 5 * DAY) } });
  ids.other = (await db.loan.create({ data: { userId: (await db.user.create({ data: { clerkUserId: 'user_other', email: 'other@example.com', fullName: 'Other Owner' } as any })).id, lender: 'Not Yours Servicing', loanType: 'MORTGAGE', isActive: true, monthlyPayment: 100 } as any })).id;
});
after(async () => { if (!skip) await api.stop(); });

const post = (path: string, body: unknown) => fetch(`${api.url}/api${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) });

test('only the loans picked, at the amounts picked; the owner\'s account followed; cash deposited where one is short', { skip }, async () => {
  const r = await post('/pay-plan/loans', {
    loans: [{ loanId: ids.a, amount: 5000, dueDate: due }, { loanId: ids.b, amount: 2800, dueDate: due }],
    choices: [{ payment: `loan:${ids.b}`, account: ids.x2222 }],
  });
  assert.equal(r.status, 200);
  const plan = await r.json() as any;
  assert.deepEqual(plan.obligations.map((o: any) => [o.id, o.amount]).sort(), [[ids.a, 5000], [ids.b, 2800]].sort());
  const from = (id: string) => plan.obligations.find((o: any) => o.id === id).payFrom[0].accountId;
  assert.equal(from(ids.b), ids.x2222);
  assert.equal(from(ids.a), ids.x1111);
  // ··2222 has 2,500 for a 2,800 payment: the cash on hand makes up the 300.
  const dep = plan.deposits.find((d: any) => d.intoAccountId === ids.x2222 && d.makeUp);
  assert.deepEqual([dep.kind, dep.from, dep.amount], ['DEPOSIT', 'Cash', 300]);
  assert.equal(plan.totals.short, 0);
});

test('an account below zero with nothing planned from it takes no deposit; cash put toward a lender is not deposited too', { skip }, async () => {
  const neg = await api.db.bankAccount.create({ data: { userId: ids.user, name: 'SAVINGS ...3333', bank: 'Example Bank', last4: '3333', accountType: 'SAVINGS' } as any });
  await api.db.bankBalance.create({ data: { bankAccountId: neg.id, balance: 100, available: 100, asOfDate: new Date(), source: 'plaid' } as any });
  await api.db.pendingOutflow.create({ data: { userId: ids.user, bankAccountId: neg.id, amount: 400, description: 'A check not cashed yet', kind: 'CHECK', direction: 'OUT', expectedDate: new Date() } as any });
  const plan = await (await post('/pay-plan/loans', { loans: [{ loanId: ids.a, amount: 1000, dueDate: due }], fundsHeld: { Cash: 600 } })).json() as any;
  assert.equal(plan.deposits.filter((d: any) => d.intoAccountId === neg.id).length, 0);
  assert.equal(plan.accounts.find((a: any) => a.id === neg.id).shortBy, 0);
  assert.equal(plan.funds.find((f: any) => f.label === 'Cash').amount, 400);
  // Nothing from a bank: the accounts are still listed to allocate by.
  const none = await (await post('/pay-plan/loans', { loans: [] })).json() as any;
  assert.ok(none.accounts.length >= 3);
  assert.equal(none.obligations.length, 0);
  await api.db.pendingOutflow.deleteMany({ where: { bankAccountId: neg.id } });
  await api.db.bankAccount.update({ where: { id: neg.id }, data: { isActive: false } });
});

test('a part already sent and still pending does not make the rest read as sent', { skip }, async () => {
  await api.db.pendingOutflow.create({ data: { userId: ids.user, bankAccountId: ids.x1111, amount: 4000, description: 'Part of the month sent', kind: 'SCHEDULED', direction: 'OUT', expectedDate: new Date(`${due}T00:00:00Z`), loanId: ids.c } as any });
  const plan = await (await post('/pay-plan/loans', { loans: [{ loanId: ids.c, amount: 1000, dueDate: due }] })).json() as any;
  const o = plan.obligations.find((x: any) => x.id === ids.c);
  assert.equal(o.status, 'DUE');
  assert.equal(o.payFrom.length, 1);
  await api.db.pendingOutflow.deleteMany({ where: { userId: ids.user, loanId: ids.c } });
});

test('logged as paid together; one already on record is skipped and said so', { skip }, async () => {
  await api.db.loanPayment.create({ data: { loanId: ids.c, date: new Date(`${today}T00:00:00Z`), amount: 9000, periodDate: new Date(`${due}T00:00:00Z`), status: 'PAID' } as any });
  const item = (loanId: string, amount: number) => ({ loanId, date: today, amount, status: 'PAID', periodMonth: month, method: 'ONLINE', pendingFrom: ids.x1111 });
  const r = await post('/loans/batch-payments', { items: [item(ids.a, 5000), item(ids.b, 2800), item(ids.c, 9000)] });
  assert.equal(r.status, 201);
  const out = await r.json() as any;
  assert.deepEqual(out.logged.map((x: any) => x.loanId).sort(), [ids.a, ids.b].sort());
  assert.equal(out.skipped.length, 1);
  assert.equal(out.skipped[0].loanId, ids.c);
  assert.match(out.skipped[0].why, /already logged/);
  const pending = await api.db.pendingOutflow.findMany({ where: { userId: ids.user, bankAccountId: ids.x1111, cleared: false } });
  assert.equal(pending.length, 2);
  assert.equal((await api.db.loanPayment.findMany({ where: { loanId: ids.a } })).length, 1);
});

test("another owner's loan turns the whole batch away, nothing written", { skip }, async () => {
  const before = await api.db.loanPayment.count();
  const r = await post('/loans/batch-payments', { items: [{ loanId: ids.a, date: today, amount: 10, periodMonth: month }, { loanId: ids.other, date: today, amount: 10 }] });
  assert.equal(r.status, 404);
  assert.equal(await api.db.loanPayment.count(), before);
  const p = await post('/pay-plan/loans', { loans: [{ loanId: ids.other, amount: 10, dueDate: due }] });
  const plan = await p.json() as any;
  assert.equal(plan.obligations.length, 0);
});
