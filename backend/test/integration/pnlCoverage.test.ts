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

after(async () => { if (!skip) await api.stop(); });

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
