/**
 * Where it went, from the records: rent and a large check in; loan, bill and card payments as regular costs; a tax
 * payment, a repair, money sent to a project and cash spent as one-time costs — the wallet entry the loans panel wrote
 * beside its payment not counted again; a cost still to pay, then paid into the record it is. Made-up figures.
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
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.property = p.id;
  const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'A' } });
  const l = await db.lease.create({ data: { unitId: u.id, rentAmount: 2400, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', startDate: d('2025-01-01') } as any });
  await db.rentPayment.create({ data: { leaseId: l.id, periodDate: d('2026-12-01'), amount: 2400, paidDate: d('2026-12-03'), status: 'RECEIVED' } as any });
  const check = await db.otherIncome.create({ data: { userId: me.id, category: 'OTHER', description: 'Check from the sale', amount: 40_000, receivedDate: d('2026-12-02') } });
  ids.check = check.id;
  const loan = await db.loan.create({ data: { userId: me.id, propertyId: p.id, lender: 'Sample Bank', loanType: 'MORTGAGE', isActive: true, monthlyPayment: 1800 } as any });
  await db.loanPayment.create({ data: { loanId: loan.id, date: d('2026-12-05'), amount: 1800, status: 'PAID' } as any });
  const power = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Power', providerSlug: 'gmail-fallback', category: 'ELECTRIC' } });
  await db.payment.create({ data: { utilityAccountId: power.id, amount: 140, paymentDate: d('2026-12-08'), status: 'PAID' } as any });
  const tax = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample County Tax Collector', providerSlug: 'gmail-fallback', category: 'TAXES' } });
  await db.payment.create({ data: { utilityAccountId: tax.id, amount: 1650, paymentDate: d('2026-12-09'), status: 'PAID' } as any });
  await db.expense.create({ data: { userId: me.id, propertyId: p.id, category: 'CAPITAL_IMPROVEMENT', amount: 5000, date: d('2026-12-10'), description: 'Demolition and excavation — first half', vendor: 'Sample Demolition' } });
  const project = await db.developmentProject.create({ data: { userId: me.id, name: 'Sample apartment build', country: 'BD' } });
  ids.project = project.id;
  await db.projectTransfer.create({ data: { projectId: project.id, date: d('2026-12-12'), amountUsd: 7000, feeUsd: 15, method: 'TapTap Send', recipient: 'Site manager', purpose: 'STRUCTURE' } });
  const cash = await db.wallet.create({ data: { userId: me.id, kind: 'CASH', startedAt: d('2026-01-01'), openingBalance: 0 } as any });
  await db.walletMovement.create({ data: { walletId: cash.id, date: d('2026-12-14'), amount: -600, type: 'SPENT', category: 'PERSONAL', description: 'Family visit', source: 'manual' } });
  // Paid from cash through the loans panel: the payment is on the loan; this is its echo.
  await db.walletMovement.create({ data: { walletId: cash.id, date: d('2026-12-05'), amount: -1800, type: 'SPENT', description: 'Loan payment — Sample Bank', source: 'manual' } });
});

after(async () => {
  if (skip) return;
  const queues = await import('../../src/workers/queues') as Record<string, any>;
  for (const q of Object.values(queues)) if (q && typeof q.disconnect === 'function') await Promise.resolve(q.disconnect()).catch(() => {});
  const { db } = await import('../../src/config/db');
  await db.$disconnect().catch(() => {});
  await api.stop();
});

test('December: what came in, the regular costs, the one-time costs, and what is left of the check', { skip }, async () => {
  const res = await send('GET', `/money-flow?from=2026-12-01&to=2026-12-31&start=${ids.check}`);
  assert.equal(res.status, 200);
  const f = await res.json() as any;
  assert.deepEqual([f.in.total, f.in.regular, f.in.extra], [42_400, 2400, 40_000]);
  assert.deepEqual(f.regular.groups.map((g: any) => [g.group, g.total]), [['Mortgages & loans', 1800], ['Utilities', 140]]);
  assert.deepEqual(f.oneTime.groups.map((g: any) => [g.group, g.total]), [['Property tax', 1650], ['Improvements & demolition', 5000], ['Projects', 7015], ['Personal', 600]]);
  assert.equal(f.oneTime.total, 14_265);
  assert.equal(f.regularLeft, 460);
  assert.equal(f.left, 42_400 - 1940 - 14_265);
  assert.deepEqual([f.fromSum.oneTime, f.fromSum.shortfall, f.fromSum.left], [14_265, 0, 25_735]);
  assert.ok(f.sums.some((s: any) => s.id === ids.check));
  const sent = f.outs.find((o: any) => o.group === 'Projects');
  assert.deepEqual([sent.for, sent.how], ['Sample apartment build', 'TapTap Send']);
});

test('a cost still to pay is coming up, and paid becomes the expense it is', { skip }, async () => {
  const { db } = api;
  const made = await send('POST', '/money-flow/planned', { amount: 5000, dueDate: '2026-12-31', description: 'Demolition and excavation — second half', category: 'CAPITAL_IMPROVEMENT', propertyId: ids.property, payee: 'Sample Demolition' });
  assert.equal(made.status, 201);
  const plan = await made.json() as any;
  let f = await (await send('GET', '/money-flow?from=2026-12-01&to=2026-12-31')).json() as any;
  assert.equal(f.planned.length, 1);
  assert.equal(f.planned[0].for, '1200 Elm Grove Ln');
  assert.equal(f.oneTime.total, 14_265, 'not counted until paid');
  assert.equal((await send('POST', `/money-flow/planned/${plan.id}/paid`, { date: '2026-12-28' })).status, 200);
  f = await (await send('GET', '/money-flow?from=2026-12-01&to=2026-12-31')).json() as any;
  assert.equal(f.planned.length, 0);
  assert.equal(f.oneTime.groups.find((g: any) => g.group === 'Improvements & demolition').total, 10_000);
  const exp = await db.expense.findFirst({ where: { description: 'Demolition and excavation — second half' } });
  assert.deepEqual([Number(exp!.amount), exp!.isCapEx, exp!.propertyId], [5000, true, ids.property]);
  // To a project, paid, it is the project's transfer.
  const toProject = await (await send('POST', '/money-flow/planned', { amount: 3000, dueDate: '2027-01-10', description: 'Third floor', category: 'STRUCTURE', projectId: ids.project })).json() as any;
  await send('POST', `/money-flow/planned/${toProject.id}/paid`, { date: '2027-01-08', method: 'TapTap Send' });
  assert.equal(await db.projectTransfer.count({ where: { projectId: ids.project } }), 2);
});

test("another owner's plans and properties are out of reach", { skip }, async () => {
  const { db } = api;
  const other = await db.user.create({ data: { clerkUserId: 'user_other_flow', email: 'other-flow@example.com', fullName: 'Sample Other' } });
  const op = await db.property.create({ data: { userId: other.id, address: '9 Sample Way', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  assert.equal((await send('POST', '/money-flow/planned', { amount: 10, dueDate: '2027-01-01', description: 'x', propertyId: op.id })).status, 404);
  const theirs = await db.plannedSpend.create({ data: { userId: other.id, amount: 10, dueDate: d('2027-01-01'), description: 'theirs' } });
  assert.equal((await send('POST', `/money-flow/planned/${theirs.id}/paid`, { date: '2027-01-01' })).status, 404);
  assert.equal((await send('DELETE', `/money-flow/planned/${theirs.id}`)).status, 404);
  assert.equal((await send('GET', '/money-flow?from=2026-12-31&to=2026-12-01')).status, 400);
});
