/**
 * The bank check and paid each month, against a real database: the bank's lines matched to the records they stand
 * for (rent, the large check, a loan payment), a transfer to savings left out, cash taken out kept apart, a card
 * payment and Zelle to someone listed as not in Sollux, the start balance worked back from the balance, the owner's
 * word for a line kept, and another owner's line out of reach. Made-up figures.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (iso: string) => new Date(`${iso}T00:00:00Z`);
const send = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const chk = await db.bankAccount.create({ data: { userId: me.id, name: 'Operating', last4: '1111', accountType: 'CHECKING' } });
  const sav = await db.bankAccount.create({ data: { userId: me.id, name: 'Savings', last4: '2222', accountType: 'SAVINGS' } });
  const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'A' } });
  const l = await db.lease.create({ data: { unitId: u.id, rentAmount: 2400, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', startDate: d('2025-01-01') } as any });
  await db.rentPayment.create({ data: { leaseId: l.id, periodDate: d('2026-12-01'), amount: 2400, paidDate: d('2026-12-03'), status: 'RECEIVED', method: 'ZELLE', bankAccountId: chk.id } as any });
  await db.otherIncome.create({ data: { userId: me.id, category: 'OTHER', description: 'Check from the sale', amount: 40_000, receivedDate: d('2026-12-02') } });
  const loan = await db.loan.create({ data: { userId: me.id, propertyId: p.id, lender: 'Sample Home Loans', loanType: 'MORTGAGE', isActive: true, monthlyPayment: 1800, payFromBankAccountId: chk.id } as any });
  await db.loanPayment.create({ data: { loanId: loan.id, date: d('2026-12-05'), amount: 1800, status: 'PAID' } as any });

  let n = 0;
  const line = (acct: string, date: string, amount: number, name: string, extra: Record<string, unknown> = {}) =>
    db.bankLine.create({ data: { userId: me.id, bankAccountId: acct, plaidTransactionId: `t-${++n}`, date: d(date), amount, name, ...extra } });
  await line(chk.id, '2026-12-02', -40_000, 'MOBILE DEPOSIT');
  await line(chk.id, '2026-12-03', -2400, 'ZELLE FROM A TENANT');
  await line(chk.id, '2026-12-06', 1800, 'SAMPLE HOME LOANS ONLINE PMT');
  await line(chk.id, '2026-12-10', 2000, 'CHASE CREDIT CRD AUTOPAY', { category: 'LOAN_PAYMENTS', detailedCategory: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' });
  const zelle = await line(chk.id, '2026-12-11', 1200, 'Zelle payment to Sam R');
  ids.zelle = zelle.plaidTransactionId;
  // A purchase of a loan's exact payment, logged by Sollux as that loan's payment before it read the words.
  const small = await db.loan.create({ data: { userId: me.id, lender: 'Side Street Notes', loanType: 'PERSONAL', isActive: true, monthlyPayment: 500, payFromBankAccountId: chk.id } as any });
  const bought = await line(chk.id, '2026-12-13', 500, 'PURCHASE AUTHORIZED ON 12/12 LOWES #1111 RIVERSIDE CA S586350012345678 CARD 4321');
  ids.bought = bought.plaidTransactionId;
  const wrongPay = await db.loanPayment.create({ data: { loanId: small.id, date: d('2026-12-13'), amount: 500, status: 'PAID', notes: 'From the bank: "LOWES"' } as any });
  ids.wrongPay = wrongPay.id;
  await db.outgoingTransaction.create({ data: { userId: me.id, bankAccountId: chk.id, plaidTransactionId: bought.plaidTransactionId, amount: 500, date: d('2026-12-13'), name: 'LOWES', matchType: 'LOAN', loanId: small.id, status: 'APPLIED', appliedType: 'LOAN_PAYMENT', appliedId: wrongPay.id } as any });
  ids.sav = sav.id;
  const proj = await db.developmentProject.create({ data: { userId: me.id, name: 'Hillside house' } as any });
  ids.proj = proj.id;
  await line(chk.id, '2026-12-12', 3000, 'ONLINE TRANSFER TO SAV');
  await line(sav.id, '2026-12-12', -3000, 'ONLINE TRANSFER FROM CHK');
  await line(chk.id, '2026-12-14', 300, 'ATM WITHDRAWAL 1200 ELM GROVE LN');
  await line(chk.id, '2026-12-15', 80, 'PENDING THING', { pending: true });
  // The bank's balance on Dec 20: $10,000 at the start of the month, plus what moved since.
  await db.bankBalance.create({ data: { bankAccountId: chk.id, balance: 10_000 + 40_000 + 2400 - 1800 - 2000 - 1200 - 500 - 3000 - 300, asOfDate: d('2026-12-20'), source: 'plaid' } as any });
  await db.bankBalance.create({ data: { bankAccountId: sav.id, balance: 23_000, asOfDate: d('2026-12-20'), source: 'plaid' } as any });

  // Someone else's line: never theirs to label.
  const other = await db.user.create({ data: { clerkUserId: 'user_other_bank_trail', email: 'other-bank@example.com', fullName: 'Someone Else' } as any });
  const otherAcct = await db.bankAccount.create({ data: { userId: other.id, name: 'Theirs', accountType: 'CHECKING' } });
  const theirs = await db.bankLine.create({ data: { userId: other.id, bankAccountId: otherAcct.id, plaidTransactionId: 'theirs-1', date: d('2026-12-10'), amount: 50, name: 'THEIRS' } });
  ids.theirs = theirs.plaidTransactionId;
});

after(async () => {
  if (skip) return;
  const queues = await import('../../src/workers/queues') as Record<string, any>;
  for (const q of Object.values(queues)) if (q && typeof q.disconnect === 'function') await Promise.resolve(q.disconnect()).catch(() => {});
  const { db } = await import('../../src/config/db');
  await db.$disconnect().catch(() => {});
  await api.stop();
});

test('December by the bank: start balance, what is on record, what is not, moves kept apart', { skip }, async () => {
  const res = await send('GET', '/money-flow/bank?from=2026-12-01&to=2026-12-31');
  assert.equal(res.status, 200);
  const b = await res.json() as any;
  assert.equal(b.connected, true);
  const chk = b.accounts.find((a: any) => a.name.startsWith('Operating'));
  assert.deepEqual([chk.start, chk.end], [10_000, 43_600]);
  assert.equal(b.summary.start, 30_000);
  assert.deepEqual([b.summary.in, b.summary.out, b.summary.between, b.summary.toCash], [42_400, 5800, 3000, 300]);
  assert.deepEqual([b.summary.outRecorded, b.summary.outUnrecorded], [1800, 3700]);
  const out = b.lines.filter((l: any) => l.out && l.kind !== 'move');
  assert.deepEqual(out.filter((l: any) => l.recorded).map((l: any) => [l.main, l.amount]), [['Mortgages & loans', 1800]]);
  assert.deepEqual(out.filter((l: any) => !l.recorded).map((l: any) => [l.main, l.group, l.amount]),
    [['Property work', 'Materials & supplies', 500], ['People, checks & transfers', 'Sent to people', 1200], ['Credit card payments', 'Credit cards', 2000]]);
  assert.ok(b.lines.filter((l: any) => !l.out && l.kind === 'in').every((l: any) => l.recorded));
  assert.equal(b.pending, 1);
  assert.ok(!b.lines.some((l: any) => l.name === 'PENDING THING'));
});

test('the owner says what a line was; another owner\'s line is out of reach', { skip }, async () => {
  assert.equal((await send('PATCH', `/money-flow/bank-lines/${ids.zelle}`, { kind: 'Projects', note: 'Through the site manager' })).status, 200);
  assert.equal((await send('PATCH', `/money-flow/bank-lines/${ids.zelle}`, { kind: 'Not a kind' })).status, 400);
  const b = await (await send('GET', '/money-flow/bank?from=2026-12-01&to=2026-12-31')).json() as any;
  const z = b.lines.find((l: any) => l.id === ids.zelle);
  assert.deepEqual([z.main, z.group, z.what, z.how], ['Projects & money abroad', 'Projects', 'Through the site manager', 'you']);
  assert.equal((await send('PATCH', `/money-flow/bank-lines/${ids.theirs}`, { kind: 'Projects' })).status, 404);
});

test('a payment logged from a purchase is pointed out and taken off; a line said to be a project\'s is logged to it', { skip }, async () => {
  const get = async () => (await (await send('GET', '/money-flow/bank?from=2026-12-01&to=2026-12-31')).json()) as any;
  const { db } = api;
  const buy = (await get()).lines.find((l: any) => l.id === ids.bought);
  assert.deepEqual([buy.group, buy.recorded, buy.wrong?.ref], ['Materials & supplies', null, `loanpay:${ids.wrongPay}`]);
  const off = await (await send('POST', `/money-flow/bank-lines/${ids.bought}/not-record`, { ref: `loanpay:${ids.wrongPay}`, takeOff: true })).json() as any;
  assert.equal(off.removed, true);
  assert.equal(await db.loanPayment.findUnique({ where: { id: ids.wrongPay } }), null);
  assert.equal((await get()).lines.find((l: any) => l.id === ids.bought).wrong, null);

  assert.equal((await send('PATCH', `/money-flow/bank-lines/${ids.zelle}`, { kind: 'Projects', projectId: ids.proj })).status, 200);
  const sent = await db.projectTransfer.findMany({ where: { projectId: ids.proj } });
  assert.deepEqual(sent.map((t: any) => [Number(t.amountUsd), t.recipient, t.method]), [[1200, 'Sam R', 'Zelle']]);
  const z = (await get()).lines.find((l: any) => l.id === ids.zelle);
  assert.deepEqual([z.recorded, z.how], [`transfer:${sent[0].id}`, 'you']);
  // Said again to be something else: the transfer it made goes.
  assert.equal((await send('PATCH', `/money-flow/bank-lines/${ids.zelle}`, { kind: 'Weddings & helping others' })).status, 200);
  assert.equal(await db.projectTransfer.count({ where: { projectId: ids.proj } }), 0);
  assert.deepEqual(await (await send('POST', '/money-flow/bank-lines/label', { ids: [ids.zelle, ids.theirs], kind: 'Projects', all: false })).json(), { labelled: 1 });
});

test('an account left out is not listed; money moved to it only moved', { skip }, async () => {
  assert.equal((await send('PUT', `/money-flow/bank-accounts/${ids.sav}/left-out`, { leftOut: true })).status, 200);
  const b = await (await send('GET', '/money-flow/bank?from=2026-12-01&to=2026-12-31')).json() as any;
  assert.ok(!b.lines.some((l: any) => l.accountId === ids.sav));
  assert.deepEqual([b.summary.start, b.summary.toLeftOut, b.summary.between, b.summary.outUnrecorded], [10_000, 3000, 0, 3700]);
  assert.equal(b.accounts.find((a: any) => a.id === ids.sav).leftOut, true);
  assert.equal((await send('PUT', `/money-flow/bank-accounts/${ids.sav}/left-out`, { leftOut: false })).status, 200);
  assert.equal((await send('PUT', '/money-flow/bank-accounts/nope/left-out', { leftOut: true })).status, 404);
});

test('paid each month counts a payment once, and the bank\'s unlogged card payment', { skip }, async () => {
  const res = await send('GET', '/money-flow/months?months=1&through=2026-12');
  assert.equal(res.status, 200);
  const m = await res.json() as any;
  const cat = (n: string) => m.categories.find((c: any) => c.name === n);
  assert.equal(cat('Mortgages & loans').byMonth['2026-12'], 1800);
  assert.deepEqual([cat('Credit card payments').byMonth['2026-12'], cat('Credit card payments').bankOnly['2026-12']], [2000, 2000]);
  assert.equal(cat('Projects & money abroad').byMonth['2026-12'], 1200);
  assert.ok(!cat('Moved'));
});
