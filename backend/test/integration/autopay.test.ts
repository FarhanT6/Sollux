/**
 * An account on autopay (made-up phone account and figures): turned on from the oldest open bill, the
 * bills whose autopay day has come are recorded paid once — through the API, as the owner does it —
 * the next bill's "payments received" does not record them again, a record the owner deletes is not
 * recorded again, and the real payment logged as well takes the record's place.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00Z`);
const DAY = 86_400_000;
const iso = (t: Date) => t.toISOString().slice(0, 10);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const bank = await db.bankAccount.create({ data: { userId: me.id, name: 'Sample Checking', last4: '1111', accountType: 'CHECKING' } as any });
  const phone = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Wireless', providerSlug: 'gmail-fallback', category: 'PHONE', accountNumber: '****9876' } });
  // Three monthly bills relative to today: two due already, one due in ten days.
  const now = new Date(); const today = d(iso(now));
  const bill = (issuedAgo: number, dueAgo: number, amount: number) => db.statement.create({ data: {
    utilityAccountId: phone.id, statementDate: new Date(today.getTime() - issuedAgo * DAY), dueDate: new Date(today.getTime() - dueAgo * DAY), amountDue: amount, rawDataJson: { source: 'email' },
  } });
  ids.first = (await bill(68, 49, 194.4)).id;
  ids.second = (await bill(38, 19, 171.4)).id;
  ids.third = (await bill(8, -10, 171.4)).id;
  Object.assign(ids, { phone: phone.id, bank: bank.id, property: p.id });
});
after(async () => { if (!skip) await api.stop(); });

const put = (body: unknown) => fetch(`${api.url}/api/utilities/${ids.phone}/autopay`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json() as Promise<{ recorded: { statementId: string; amount: number; date: string }[] }>);

test('turned on from the oldest open bill: the preview saves nothing, saving records the bills already taken', { skip }, async () => {
  const first = await api.db.statement.findUniqueOrThrow({ where: { id: ids.first } });
  const since = iso(first.dueDate!);
  const preview = await put({ autopay: true, bankAccountId: ids.bank, daysBefore: 2, since, preview: true });
  assert.deepEqual(preview.recorded.map(l => [l.statementId, l.amount]), [[ids.first, 194.4], [ids.second, 171.4]]);
  assert.equal(await api.db.payment.count({ where: { utilityAccountId: ids.phone } }), 0);

  const saved = await put({ autopay: true, bankAccountId: ids.bank, daysBefore: 2, since });
  assert.equal(saved.recorded.length, 2);
  const pays = await api.db.payment.findMany({ where: { utilityAccountId: ids.phone }, orderBy: { paymentDate: 'asc' } });
  assert.deepEqual(pays.map(p => [p.statementId, Number(p.amount), p.paymentMethod, p.bankAccountId]), [[ids.first, 194.4, 'AUTOPAY', ids.bank], [ids.second, 171.4, 'AUTOPAY', ids.bank]]);
  // Two days before the due date.
  assert.equal(iso(pays[0].paymentDate), iso(new Date(first.dueDate!.getTime() - 2 * DAY)));
  // The bill's paid figure follows, and loading the account page records nothing more.
  assert.equal(Number((await api.db.statement.findUniqueOrThrow({ where: { id: ids.first } })).amountPaid), 194.4);
  const page = await fetch(`${api.url}/api/utilities/${ids.phone}`).then(r => r.json() as Promise<{ autopay: boolean; autopayBankAccount: { last4: string } | null }>);
  assert.equal(page.autopay, true);
  assert.equal(page.autopayBankAccount?.last4, '1111');
  assert.equal(await api.db.payment.count({ where: { utilityAccountId: ids.phone } }), 2);
});

test("the next bill's printed payments received are not recorded a second time", { skip }, async () => {
  const { recordConfirmedPayment } = await import('../../src/services/pdfImportService');
  const third = await api.db.statement.findUniqueOrThrow({ where: { id: ids.third } });
  await recordConfirmedPayment(ids.phone, ids.third, { statementDate: iso(third.statementDate), paymentsReceived: -171.4 } as any);
  assert.equal(await api.db.payment.count({ where: { utilityAccountId: ids.phone } }), 2);
});

test('a record the owner deletes is not recorded again; the real payment logged as well takes its place', { skip }, async () => {
  const { settleAutopay } = await import('../../src/services/autopay');
  const rec = await api.db.payment.findFirstOrThrow({ where: { statementId: ids.second } });
  const del = await fetch(`${api.url}/api/payments/${rec.id}`, { method: 'DELETE' });
  assert.equal(del.status, 204);
  assert.deepEqual(await settleAutopay(ids.phone), []);
  assert.equal(await api.db.payment.count({ where: { statementId: ids.second } }), 0);

  // The owner logs the first bill's payment by hand too, a day off and against no bill.
  const first = await api.db.payment.findFirstOrThrow({ where: { statementId: ids.first } });
  const real = await api.db.payment.create({ data: { utilityAccountId: ids.phone, amount: 194.4, paymentDate: new Date(first.paymentDate.getTime() + DAY), status: 'PAID', notes: 'Paid online' } });
  await settleAutopay(ids.phone);
  const left = await api.db.payment.findMany({ where: { utilityAccountId: ids.phone } });
  assert.deepEqual(left.map(p => p.id), [real.id]);
  assert.equal(left[0].statementId, ids.first);
  assert.equal(Number((await api.db.statement.findUniqueOrThrow({ where: { id: ids.first } })).amountPaid), 194.4);
});

test('a pending payment does not take autopay\'s place; the account page says why a bill on autopay is not recorded', { skip }, async () => {
  const { settleAutopay } = await import('../../src/services/autopay');
  // Another line on autopay, its bill due five days ago; the owner logged the carrier's draft as pending.
  const today = d(iso(new Date()));
  const line = await api.db.utilityAccount.create({ data: { propertyId: ids.property, providerName: 'Sample Wireless 2', providerSlug: 'gmail-fallback', category: 'PHONE', accountNumber: '****5432' } });
  const due = new Date(today.getTime() - 5 * DAY);
  const st = await api.db.statement.create({ data: { utilityAccountId: line.id, statementDate: new Date(today.getTime() - 24 * DAY), dueDate: due, amountDue: 88.25, rawDataJson: { source: 'email' } } });
  await api.db.payment.create({ data: { utilityAccountId: line.id, statementId: st.id, amount: 88.25, paymentDate: due, status: 'PENDING', notes: 'Autopay scheduled' } });
  const on = await fetch(`${api.url}/api/utilities/${line.id}/autopay`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ autopay: true, since: iso(due) }) }).then(r => r.json() as Promise<{ recorded: { statementId: string }[] }>);
  assert.deepEqual(on.recorded.map(l => l.statementId), [st.id], 'a pending payment pays nothing: autopay records the bill');
  await settleAutopay(line.id);
  const pays = await api.db.payment.findMany({ where: { utilityAccountId: line.id }, orderBy: { status: 'asc' } });
  assert.deepEqual(pays.map(p => [p.status, p.paymentMethod]), [['PAID', 'AUTOPAY'], ['PENDING', null]], "autopay's record stays beside the pending one");

  // The first line: its second bill's record was deleted by the owner, so the page says so; the first is paid.
  const page = await fetch(`${api.url}/api/utilities/${ids.phone}`).then(r => r.json() as Promise<{ autopaySkipped: { statementId: string; reason: string }[] }>);
  assert.deepEqual(page.autopaySkipped.map(k => [k.statementId, k.reason]), [[ids.second, 'removed']]);
});

test('the pay planner takes the next autopay bill from the account autopay draws on', { skip }, async () => {
  const { buildPayPlan } = await import('../../src/lib/payPlan');
  await api.db.bankBalance.create({ data: { bankAccountId: ids.bank, balance: 2_000, asOfDate: new Date() } as any });
  const userId = (await api.db.user.findFirstOrThrow()).id;
  const plan = await buildPayPlan(userId, { horizonDays: 14 });
  const o = plan.obligations.find(x => x.key === `utility:${ids.phone}`);
  assert.ok(o, JSON.stringify(plan.obligations.map(x => x.key)));
  assert.deepEqual(o!.payFrom.map(f => f.accountId), [ids.bank]);
  assert.match(o!.howToPay ?? '', /^Autopay takes it on \d{4}-\d{2}-\d{2}/);
  assert.match(o!.reason, /^Autopay draws it from here/);
});

test('turned off: what it recorded stays, and nothing more is recorded', { skip }, async () => {
  const off = await put({ autopay: false });
  assert.deepEqual(off.recorded, []);
  const { settleAllAutopay } = await import('../../src/services/autopay');
  assert.equal(await settleAllAutopay(), 0);
  assert.equal(await api.db.payment.count({ where: { utilityAccountId: ids.phone } }), 1);
});
