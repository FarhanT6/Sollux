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
  await line(chk.id, '2026-12-12', 3000, 'ONLINE TRANSFER TO SAV');
  await line(sav.id, '2026-12-12', -3000, 'ONLINE TRANSFER FROM CHK');
  await line(chk.id, '2026-12-14', 300, 'ATM WITHDRAWAL 1200 ELM GROVE LN');
  await line(chk.id, '2026-12-15', 80, 'PENDING THING', { pending: true });
  // The bank's balance on Dec 20: $10,000 at the start of the month, plus what moved since.
  await db.bankBalance.create({ data: { bankAccountId: chk.id, balance: 10_000 + 40_000 + 2400 - 1800 - 2000 - 1200 - 3000 - 300, asOfDate: d('2026-12-20'), source: 'plaid' } as any });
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
  assert.deepEqual([chk.start, chk.end], [10_000, 44_100]);
  assert.equal(b.summary.start, 30_000);
  assert.deepEqual([b.summary.in, b.summary.out, b.summary.between, b.summary.toCash], [42_400, 5300, 3000, 300]);
  assert.deepEqual(b.summary.outRecorded.groups.map((g: any) => [g.group, g.total]), [['Mortgages & loans', 1800]]);
  assert.deepEqual(b.summary.outUnrecorded.groups.map((g: any) => [g.group, g.total]), [['Credit cards', 2000], ['Sent to people', 1200]]);
  assert.equal(b.summary.inRecorded.total, 42_400);
  assert.equal(b.pending, 1);
  assert.ok(!b.lines.some((l: any) => l.name === 'PENDING THING'));
});

test('the owner says what a line was; another owner\'s line is out of reach', { skip }, async () => {
  assert.equal((await send('PATCH', `/money-flow/bank-lines/${ids.zelle}`, { kind: 'Projects', note: 'Through the site manager' })).status, 200);
  assert.equal((await send('PATCH', `/money-flow/bank-lines/${ids.zelle}`, { kind: 'Not a kind' })).status, 400);
  const b = await (await send('GET', '/money-flow/bank?from=2026-12-01&to=2026-12-31')).json() as any;
  const z = b.lines.find((l: any) => l.id === ids.zelle);
  assert.deepEqual([z.group, z.what, z.how], ['Projects', 'Through the site manager', 'you']);
  assert.equal((await send('PATCH', `/money-flow/bank-lines/${ids.theirs}`, { kind: 'Projects' })).status, 404);
});

test('paid each month counts a payment once, and the bank\'s unlogged card payment', { skip }, async () => {
  const res = await send('GET', '/money-flow/months?months=1&through=2026-12');
  assert.equal(res.status, 200);
  const m = await res.json() as any;
  const row = (g: string) => m.rows.find((r: any) => r.group === g);
  assert.equal(row('Mortgages & loans').byMonth['2026-12'], 1800);
  assert.deepEqual([row('Credit cards').byMonth['2026-12'], row('Credit cards').bankOnly['2026-12']], [2000, 2000]);
  assert.equal(row('Projects').byMonth['2026-12'], 1200);
  assert.ok(!row('Between your accounts') && !row('To your cash & apps'));
});
