/**
 * A refinance (made-up lenders, properties and figures): a $600,000 loan secured by two properties paid off from a
 * $650,000 loan under a lender already on file, which secures one of them; the rest paid a tax installment and closing
 * costs at closing and was kept as cash. The old loan is paid off (kept as history, the tracker shows it through its
 * payoff month), the other property is released, the new loan takes the lender's payment details, escrow comes off,
 * the lender's manager statements find the new loan; it does not save when the proceeds do not add up; Undo puts
 * everything back; another owner is refused.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';
import { homeToday } from '../../src/lib/rentDueState';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const json = { 'content-type': 'application/json' };
const get = (path: string) => fetch(`${api.url}/api${path}`).then(r => r.json() as Promise<any>);
const post = (path: string, body: unknown = {}) => fetch(`${api.url}/api${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) });
const shift = (n: number) => new Date(Date.parse(`${homeToday()}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const at = (iso: string) => new Date(`${iso}T12:00:00Z`);
// Closing on the 5th of this month (or last month's, early in a month), so the payoff month is one the tracker reads.
const closing = (() => { const t = homeToday(); return Number(t.slice(8)) >= 5 ? `${t.slice(0, 7)}-05` : shift(-10); })();

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const mk = (address: string, city: string) => db.property.create({ data: { userId: me.id, address, city, state: 'CA', zip: '92054', type: 'RESIDENTIAL_SINGLE' } as any });
  ids.a = (await mk('1200 Elm Grove Ln', 'Oceanside')).id;
  ids.b = (await mk('88 Canyon Rd', 'Fallbrook')).id;
  ids.c = (await mk('14 Harbor View Dr', 'Vista')).id;
  const old = await db.loan.create({ data: {
    userId: me.id, propertyId: ids.a, lender: 'Coastline Mortgage Co.', loanType: 'MORTGAGE', originalAmount: 600000, currentBalance: 600000,
    interestRate: 11, paymentType: 'INTEREST_ONLY', monthlyPayment: 5500, dueDay: 1, gracePeriodDays: 10, originationDate: at('2024-11-01'),
    collateral: { create: [{ propertyId: ids.b }] },
  } as any });
  ids.old = old.id;
  const theirs = await db.loan.create({ data: {
    userId: me.id, propertyId: ids.c, lender: 'Dana Whitfield (14 Harbor View Dr)', loanType: 'MORTGAGE', originalAmount: 300000, currentBalance: 300000,
    interestRate: 9, monthlyPayment: 2250, dueDay: 1, paymentMethods: ['DEDUCTED'], paymentInstructions: 'Deducted on the manager’s statement',
  } as any });
  ids.theirs = theirs.id;
  ids.profile = (await db.reconciliationProfile.create({ data: { userId: me.id, name: 'Dana Whitfield · Harborline Realty', loanIds: [theirs.id] } as any })).id;
  ids.insurance = (await db.utilityAccount.create({ data: { propertyId: ids.a, providerName: 'Sample Insurance', providerSlug: 'gmail-fallback', category: 'INSURANCE', escrowLoanId: old.id } as any })).id;
  ids.tax = (await db.taxAssessment.create({ data: { propertyId: ids.a, taxYear: '2026-27', annualTaxAmount: 8000, installment1Amount: 4000, installment2Amount: 4000, installment1Due: at('2026-11-01'), installment2Due: at('2027-02-01') } as any })).id;
  ids.bank = (await db.bankAccount.create({ data: { userId: me.id, name: 'Operating checking', last4: '4321' } as any })).id;
  ids.other = (await db.user.create({ data: { clerkUserId: 'user_other_refi', email: 'other-refi@example.com', fullName: 'Other Owner' } as any })).id;
});
after(async () => { if (!skip) await api.stop(); });

const body = (over: Record<string, unknown> = {}) => ({
  date: closing, amount: 650000,
  payoffs: [{ loanId: ids.old, amount: 600000 }],
  newLoan: { mode: 'create', lenderFrom: ids.theirs, lender: 'Dana Whitfield (1200 Elm Grove Ln)', loanType: 'HARD_MONEY', interestRate: 10, paymentType: 'INTEREST_ONLY', monthlyPayment: 5416.67, dueDay: 1, gracePeriodDays: 10 },
  keep: [ids.a], escrow: 'drop',
  uses: [
    { kind: 'PROPERTY_TAX', amount: 4000, propertyId: ids.a, taxParts: [{ propertyId: ids.a, kind: 'INSTALLMENT', taxYear: '2026-27', taxAssessmentId: ids.tax, installment: 1, amount: 4000 }] },
    { kind: 'CLOSING_COSTS', amount: 13000, label: 'Points and lender fees' },
    { kind: 'CASH_OUT', amount: 33000, bankAccountId: ids.bank },
  ],
  ...over,
});

test('before: the old loan is on both properties it secures; the dialog starts from it', { skip }, async () => {
  assert.ok((await get(`/loans?propertyId=${ids.b}`)).some((l: any) => l.id === ids.old), 'listed on the property it secures as collateral');
  const o = await get(`/refinances/options/${ids.old}`);
  assert.deepEqual(o.secured.map((s: any) => s.name), ['1200 Elm Grove Ln', '88 Canyon Rd']);
  const lender = o.lenders.find((l: any) => l.name === 'Dana Whitfield');
  assert.equal(lender.copyFrom, ids.theirs);
  assert.deepEqual(o.escrowed.accounts.map((a: any) => a.name), ['Sample Insurance']);
});

test('it does not save when the proceeds do not add up', { skip }, async () => {
  const r = await post('/refinances', body({ uses: [{ kind: 'CASH_OUT', amount: 20000, bankAccountId: ids.bank }] }));
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as any).error, /\$30,000\.00 of the \$650,000\.00 is not placed/);
  assert.equal((await api.db.loan.findUniqueOrThrow({ where: { id: ids.old } })).isActive, true);
});

test('recorded: the old loan paid off, the other property released, the new loan under the lender, the rest where it went', { skip }, async () => {
  const r = await post('/refinances', body());
  assert.equal(r.status, 201);
  const res = await r.json() as any;
  ids.refi = res.id; ids.new = res.newLoanId;
  assert.deepEqual(res.released, ['88 Canyon Rd']);
  assert.equal(res.managers[0].id, ids.profile);
  const { db } = api;
  const old = await db.loan.findUniqueOrThrow({ where: { id: ids.old }, include: { collateral: true } });
  assert.deepEqual([old.isActive, Number(old.currentBalance), Number(old.payoffAmount), old.endReason, old.paidOffAt?.toISOString().slice(0, 10)], [false, 0, 600000, 'REFINANCED', closing]);
  assert.ok(old.collateral[0].releasedAt, 'the other property released');
  const nl = await db.loan.findUniqueOrThrow({ where: { id: ids.new } });
  assert.deepEqual([nl.lender, nl.loanType, nl.propertyId, Number(nl.currentBalance), Number(nl.monthlyPayment), nl.paymentType], ['Dana Whitfield (1200 Elm Grove Ln)', 'HARD_MONEY', ids.a, 650000, 5416.67, 'INTEREST_ONLY']);
  assert.deepEqual([nl.paymentMethods, nl.paymentInstructions], [['DEDUCTED'], 'Deducted on the manager’s statement'], 'paid as the lender’s other loan is');
  const tax = await db.taxAssessment.findUniqueOrThrow({ where: { id: ids.tax } });
  assert.equal(tax.installment1Paid?.toISOString().slice(0, 10), closing);
  const exp = await db.expense.findMany({ where: { userId: ids.user } });
  assert.deepEqual(exp.map(e => [e.category, Number(e.amount), e.propertyId]), [['MORTGAGE_DEBT_SERVICE', 13000, ids.a]]);
  const pend = await db.pendingOutflow.findMany({ where: { userId: ids.user } });
  assert.deepEqual(pend.map(p => [p.direction, Number(p.amount), p.bankAccountId]), [['IN', 33000, ids.bank]]);
  assert.equal((await db.utilityAccount.findUniqueOrThrow({ where: { id: ids.insurance } })).escrowLoanId, null, 'off escrow');
  assert.deepEqual((await db.reconciliationProfile.findUniqueOrThrow({ where: { id: ids.profile } })).loanIds, [ids.theirs, ids.new]);
  // The loan page tells both sides.
  const oldView = await get(`/loans/${ids.old}`);
  assert.equal(oldView.refinances[0].role, 'paid-off');
  assert.deepEqual(oldView.refinances[0].released, ['88 Canyon Rd']);
  assert.equal((await get(`/loans/${ids.new}`)).refinances[0].role, 'made');
  assert.ok(!(await get(`/loans?propertyId=${ids.b}`)).some((l: any) => l.isActive), 'the released property has no active loan');
});

test('the tracker: paid off in its payoff month, gone after; the new loan from its first payment', { skip }, async () => {
  const month = closing.slice(0, 7);
  const t = await get(`/loans/tracker?month=${month}&today=${homeToday()}`);
  const row = t.rows.find((x: any) => x.loanId === ids.old);
  assert.equal(row.status, 'payoff');
  assert.equal(row.remaining, 0);
  assert.equal(row.paidOff.reason, 'REFINANCED');
  const [y, m] = month.split('-').map(Number);
  const next = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}`;
  const t2 = await get(`/loans/tracker?month=${next}&today=${homeToday()}`);
  assert.ok(!t2.rows.some((x: any) => x.loanId === ids.old), 'not in the month after its payoff');
  assert.ok(t2.rows.some((x: any) => x.loanId === ids.new), 'the new loan owes from the month after it funds');
});

test('the lender’s manager statement finds the new loan', { skip }, async () => {
  const { matchManagerStatement } = await import('../../src/services/managerStatement');
  const after = shift(1) > closing ? shift(1) : closing;
  const draft = await matchManagerStatement(ids.user, {
    manager: 'Dana Whitfield · Harborline Realty', statementDate: after, periodEnd: after,
    lines: [{ date: after, description: 'Loan interest - Dana Whitfield', kind: 'LOAN_PAYMENT', amount: 5416.67, direction: 'OUT', property: '1200 Elm Grove Ln' }],
  }, ids.profile);
  assert.equal(draft.lines[0].loanId, ids.new);
});

test('undone: everything as it was, the new loan removed', { skip }, async () => {
  const another = await import('../../src/services/refinance');
  await assert.rejects(another.undoRefinance(ids.other, ids.refi), /not found/i);
  const r = await post(`/refinances/${ids.refi}/undo`);
  assert.equal(r.status, 200);
  const { db } = api;
  const old = await db.loan.findUniqueOrThrow({ where: { id: ids.old }, include: { collateral: true } });
  assert.deepEqual([old.isActive, Number(old.currentBalance), old.paidOffAt, old.endReason], [true, 600000, null, null]);
  assert.equal(old.collateral[0].releasedAt, null);
  assert.equal(await db.loan.count({ where: { id: ids.new } }), 0);
  assert.equal((await db.taxAssessment.findUniqueOrThrow({ where: { id: ids.tax } })).installment1Paid, null);
  assert.equal(await db.expense.count({ where: { userId: ids.user } }), 0);
  assert.equal(await db.pendingOutflow.count({ where: { userId: ids.user } }), 0);
  assert.equal((await db.utilityAccount.findUniqueOrThrow({ where: { id: ids.insurance } })).escrowLoanId, ids.old);
  assert.deepEqual((await db.reconciliationProfile.findUniqueOrThrow({ where: { id: ids.profile } })).loanIds, [ids.theirs]);
});

test('a property the old loan also covered, not on file, is put on it and released; Undo takes it off again', { skip }, async () => {
  const { db } = api;
  const lone = await db.loan.create({ data: { userId: ids.user, propertyId: ids.c, lender: 'Mesa Private Funding', loanType: 'HARD_MONEY', originalAmount: 100000, currentBalance: 100000, monthlyPayment: 1000, dueDay: 1 } as any });
  const r = await post('/refinances', {
    date: closing, amount: 100000, payoffs: [{ loanId: lone.id, amount: 100000 }],
    newLoan: { mode: 'create', lender: 'Harbor Capital', loanType: 'HARD_MONEY', interestRate: 10, paymentType: 'INTEREST_ONLY', monthlyPayment: 833.33 },
    keep: [ids.c], oldAlso: [ids.b], uses: [],
  });
  assert.equal(r.status, 201);
  const res = await r.json() as any;
  assert.deepEqual(res.released, ['88 Canyon Rd']);
  const col = await db.loanCollateral.findMany({ where: { loanId: lone.id } });
  assert.deepEqual(col.map(c => [c.propertyId, !!c.releasedAt]), [[ids.b, true]]);
  assert.equal((await post(`/refinances/${res.id}/undo`)).status, 200);
  assert.equal(await db.loanCollateral.count({ where: { loanId: lone.id } }), 0);
  assert.equal((await db.loan.findUniqueOrThrow({ where: { id: lone.id } })).isActive, true);
});

test('another owner cannot refinance these loans', { skip }, async () => {
  const svc = await import('../../src/services/refinance');
  await assert.rejects(svc.createRefinance(ids.other, body() as any), /not found/i);
  await assert.rejects(svc.refinanceOptions(ids.other, ids.old), /not found/i);
});
