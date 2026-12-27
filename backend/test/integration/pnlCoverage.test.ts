/**
 * A calendar year's P&L counts property tax and insurance by the months each covers, on the billed basis: half of the
 * tax year that ended in June (not on file: estimated from the next one and named) and half of the one that began
 * in July; the policy whose premium was financed, from its premium finance agreement (the policy on file has no
 * premium or dates), with its finance charge as its own kind of charge, and the months before it named as missing.
 * Made-up property and figures.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const y = new Date().getUTCFullYear() - 1;
const get = (path: string) => fetch(`${api.url}/api${path}`).then(r => r.json() as Promise<any>);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Imperial', state: 'CA', zip: '92251', type: 'RESIDENTIAL_SINGLE' } as any });
  ids.p = p.id;
  await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: `${y}-${y + 1}`, annualTaxAmount: 600, installment1Amount: 300, installment1Due: new Date(`${y}-11-01T12:00:00Z`), installment2Amount: 300, installment2Due: new Date(`${y + 1}-02-01T12:00:00Z`) } });
  const acct = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Harbor Premium Finance', providerSlug: 'gmail-fallback', category: 'INSURANCE' } as any });
  await db.insurancePolicy.create({ data: { propertyId: p.id, utilityAccountId: acct.id, carrier: 'Harbor Mutual', policyNumber: '000111', premiumAmount: 0 } as any });
  await db.loan.create({ data: { userId: me.id, propertyId: p.id, utilityAccountId: acct.id, lender: 'Harbor Premium Finance', loanType: 'INSTALLMENT_PLAN', originalAmount: 730, downPayment: 300, originationDate: new Date(`${y}-05-15T12:00:00Z`), notes: 'Premium finance agreement — finance charge $73.00 over the term' } as any });
});

after(async () => {
  if (skip) return;
  // saveReport runs in this process: its queue and database connections are closed, or the run never ends.
  const queues = await import('../../src/workers/queues');
  for (const q of Object.values(queues) as any[]) if (q && typeof q.close === 'function') await Promise.resolve(q.close()).catch(() => {});
  for (const q of Object.values(queues) as any[]) if (q && typeof q.disconnect === 'function') await Promise.resolve(q.disconnect()).catch(() => {});
  const { db } = await import('../../src/config/db');
  await db.$disconnect().catch(() => {});
  await api.stop();
});

test('property tax and insurance by the months each covers, and what is missing named', { skip }, async () => {
  const s = await get(`/pnl/statement/${ids.p}?from=${y}-01&to=${y}-12&basis=billed`);
  const tax = s.sections.find((x: any) => x.key === 'PROPERTY_TAX');
  assert.equal(tax.how, 'covered');
  const est = tax.lines.find((l: any) => l.missing);
  assert.equal(est.label, `Tax year ${y - 1}-${y} (estimated)`);
  assert.equal(est.amount, 294.12, 'Jan–Jun, from the next year less the 2% cap');
  assert.equal(tax.lines.find((l: any) => !l.missing).amount, 300, 'Jul–Dec of the year on file');
  const ins = s.sections.find((x: any) => x.key === 'INSURANCE');
  assert.equal(ins.how, 'covered');
  const term = ins.lines.find((l: any) => l.key.startsWith('cover:policy:'));
  assert.equal(term.label, 'Harbor Mutual');
  assert.ok(term.charges.some((c: any) => c.key === 'finance charge' && c.total > 0), 'the finance charge, its own kind of charge');
  assert.ok(!ins.lines.some((l: any) => l.key.startsWith('account:')), 'the account’s bills are the policy’s: not counted again');
  assert.deepEqual(s.gaps.map((g: any) => g.section).sort(), ['INSURANCE', 'PROPERTY_TAX']);
  assert.match(s.gaps.find((g: any) => g.section === 'INSURANCE').period, new RegExp(`^Jan 1, ${y} – May 14, ${y}$`));

  // The cash basis counts what was paid unless coverage is asked for.
  const cash = await get(`/pnl/statement/${ids.p}?from=${y}-01&to=${y}-12&basis=paid`);
  assert.equal(cash.sections.find((x: any) => x.key === 'INSURANCE')?.how ?? 'actual', 'actual');
  assert.deepEqual(cash.coverable.sort(), ['INSURANCE', 'PROPERTY_TAX']);
});

test('January to June is the 2nd installment, its late penalty and interest left off unless asked for; to the cent', { skip }, async () => {
  const { db } = api;
  const p = await db.property.create({ data: { userId: (await db.user.findFirstOrThrow()).id, address: '1210 Elm Grove Ln', city: 'Imperial', state: 'CA', zip: '92251', type: 'LAND' } as any });
  const day = (d: string) => new Date(`${d}T12:00:00Z`);
  await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: `${y - 1}-${y}`, status: 'DELINQUENT', annualTaxAmount: 621.18, installment1Amount: 310.59, installment2Amount: 310.59, installment1Delinquent: day(`${y - 1}-12-10`), installment2Delinquent: day(`${y}-04-10`), penaltiesOwed: 72.1, balanceOwed: 693.28, lookedUpAt: day(`${y}-12-20`) } });
  const next = await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: `${y}-${y + 1}`, status: 'UNPAID', annualTaxAmount: 683.12, installment1Amount: 341.56, installment2Amount: 341.56, installment1Delinquent: day(`${y}-12-10`), installment2Delinquent: day(`${y + 1}-04-10`) } });
  const amounts = async () => (await get(`/pnl/statement/${p.id}?from=${y}-01&to=${y}-12&basis=billed`)).sections.find((x: any) => x.key === 'PROPERTY_TAX').lines.map((l: any) => l.amount);
  assert.deepEqual(await amounts(), [310.59, 341.56, 0], 'left off: the installments alone');
  await fetch(`${api.url}/api/pnl/statement/${p.id}/picks`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taxLate: true }) });
  // The last: the interest on that unpaid year, July to December (1.5% a month of $621.18).
  assert.deepEqual(await amounts(), [351.64, 341.56, 55.91]);
  // Paid late and logged: what was paid, the processor's fee included.
  await db.propertyTaxPayment.create({ data: { userId: (await db.user.findFirstOrThrow()).id, propertyId: p.id, groupId: 'g1', kind: 'INSTALLMENT', taxYear: next.taxYear, taxAssessmentId: next.id, installment: 1, amount: 375.71, fee: 1.5, date: day(`${y}-12-22`) } as any });
  assert.deepEqual(await amounts(), [351.64, 377.21, 55.91]);
  const s = await get(`/pnl/statement/${p.id}?from=${y}-01&to=${y}-12&basis=billed`);
  await fetch(`${api.url}/api/pnl/statement/${p.id}/picks`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...s.picks, noFees: true }) });
  assert.deepEqual(await amounts(), [310.59, 341.56, 0]);
});

test('a year on the county’s delinquent roll: its 2nd half with its own penalty, the interest since July a line of its own', { skip }, async () => {
  const { db } = api;
  const p = await db.property.create({ data: { userId: (await db.user.findFirstOrThrow()).id, address: '1212 Elm Grove Ln', city: 'Imperial', state: 'CA', zip: '92251', type: 'LAND' } as any });
  const day = (d: string) => new Date(`${d}T12:00:00Z`);
  // As the county's page gives it: all of the tax in the 2nd installment, penalties and six months' interest together.
  const late = await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: `${y - 1}-${y}`, status: 'DELINQUENT', annualTaxAmount: 800.2, installment2Amount: 800.2, installment2Delinquent: day(`${y}-04-10`), penaltiesOwed: 162.04, balanceOwed: 962.24, lookedUpAt: day(`${y}-12-20`) } });
  await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: `${y}-${y + 1}`, status: 'UNPAID', annualTaxAmount: 683.12, installment1Amount: 341.56, installment2Amount: 341.56, installment1Delinquent: day(`${y}-12-10`), installment2Delinquent: day(`${y + 1}-04-10`) } });
  const statement = (basis = 'billed') => get(`/pnl/statement/${p.id}?from=${y}-01&to=${y}-12&basis=${basis}`);
  const taxLines = async (basis?: string) => ((await statement(basis)).sections.find((x: any) => x.key === 'PROPERTY_TAX')?.lines ?? []).map((l: any) => [l.label, l.amount]);
  assert.deepEqual((await taxLines()).map((l: any) => l[1]), [400.1, 341.56, 0], 'left off unless asked for');
  const plain = await (await fetch(`${api.url}/api/pnl/statement/${p.id}.csv?from=${y}-01&to=${y}-12&basis=billed`)).text();
  assert.doesNotMatch(plain, /interest|penalt/i, 'nothing about it in the files');
  await fetch(`${api.url}/api/pnl/statement/${p.id}/picks`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taxLate: true }) });
  assert.deepEqual(await taxLines(), [[`Tax year ${y - 1}-${y}`, 450.11], [`Tax year ${y}-${y + 1}`, 341.56], ['Interest on unpaid property tax', 72.02]]);

  // A lookup since, with the year's own bill: its halves and penalties, the same statement.
  const { saveReport } = await import('../../src/services/propertyTaxLookup');
  await saveReport(p.id, { found: true, years: [{ taxYear: `${y - 1}-${y}`, status: 'DELINQUENT', annualTaxAmount: 800.2, installment1Amount: 400.1, installment1Delinquent: `${y - 1}-12-10`, installment1Penalty: 40.01, installment2Amount: 400.1, installment2Penalty: 50.01, penaltiesOwed: 162.04, balanceOwed: 962.24 }] });
  assert.deepEqual(await taxLines(), [[`Tax year ${y - 1}-${y}`, 450.11], [`Tax year ${y}-${y + 1}`, 341.56], ['Interest on unpaid property tax', 72.02]]);
  const s = await statement();
  await fetch(`${api.url}/api/pnl/statement/${p.id}/picks`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...s.picks, noFees: true }) });
  assert.deepEqual((await taxLines()).map(l => l[1]), [400.1, 341.56, 0], 'left out with the late fees');
  const pdf = await fetch(`${api.url}/api/pnl/statement/${p.id}.pdf?from=${y}-01&to=${y}-12&basis=billed`);
  assert.equal(pdf.status, 200);
  assert.equal((await db.taxAssessment.findUniqueOrThrow({ where: { id: late.id } })).installment1Amount?.toString(), '400.1');
});

test('an installment paid late: named while its penalty is not on file, then counted on both bases; a paid year’s bill fills only blanks', { skip }, async () => {
  const { db } = api;
  const me = await db.user.findFirstOrThrow();
  const p = await db.property.create({ data: { userId: me.id, address: '1214 Elm Grove Ln', city: 'Imperial', state: 'CA', zip: '92251', type: 'LAND' } as any });
  const day = (d: string) => new Date(`${d}T12:00:00Z`);
  const t = await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: `${y - 1}-${y}`, status: 'PAID', annualTaxAmount: 800.2, installment1Amount: 400.1, installment2Amount: 400.1, installment1Delinquent: day(`${y - 1}-12-10`), installment1Paid: day(`${y - 1}-12-01`), installment2Delinquent: day(`${y}-04-10`), installment2Paid: day(`${y}-05-02`) } });
  const line = async (basis: string) => (await get(`/pnl/statement/${p.id}?from=${y}-01&to=${y}-06&basis=${basis}`)).sections.find((x: any) => x.key === 'PROPERTY_TAX').lines[0];
  await fetch(`${api.url}/api/pnl/statement/${p.id}/picks`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taxLate: true }) });
  const before = await line('billed');
  assert.deepEqual([before.amount, (await line('paid')).amount], [400.1, 400.1]);
  assert.match(before.lateNote, /2nd installment was paid late with no penalty on file/);
  const row = (await get(`/taxes?propertyId=${p.id}`)).find((x: any) => x.id === t.id);
  assert.deepEqual(row.computed.installments.map((i: any) => i.paidLate ?? null), [null, { penalty: null, byRule: 50.01 }]);

  // The year's own bill: the penalty fills in; the paid date on file stands. A year before it is new.
  const { saveReport } = await import('../../src/services/propertyTaxLookup');
  const older = (fy: number) => ({ taxYear: `${fy}-${fy + 1}`, status: 'PAID' as const, annualTaxAmount: 780, installment1Amount: 390, installment1Paid: `${fy}-12-01`, installment2Amount: 390, installment2Paid: `${fy + 1}-03-30`, fillOnly: true });
  await db.propertyTaxPayment.create({ data: { userId: me.id, propertyId: p.id, groupId: 'other', kind: 'OTHER', taxYear: `${y - 3}-${y - 2}`, amount: 780, date: day(`${y - 3}-12-01`) } as any });
  const saved = await saveReport(p.id, { found: true, years: [
    { taxYear: `${y - 1}-${y}`, status: 'PAID', annualTaxAmount: 800.2, installment1Amount: 400.1, installment2Amount: 400.1, installment2Paid: `${y}-05-04`, installment2Penalty: 50.01, fillOnly: true },
    older(y - 2), older(y - 3),
  ] });
  assert.deepEqual([saved.years, saved.added], [2, 1], 'the year whose payment is logged on its own is not added beside it');
  const now = await db.taxAssessment.findUniqueOrThrow({ where: { id: t.id } });
  assert.deepEqual([Number(now.installment2Penalty), now.installment2Paid!.toISOString().slice(0, 10)], [50.01, `${y}-05-02`]);
  assert.deepEqual([(await line('billed')).amount, (await line('paid')).amount], [450.11, 450.11]);
});
