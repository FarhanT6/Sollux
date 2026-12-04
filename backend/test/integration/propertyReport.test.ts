/**
 * The property report (made-up property and figures): what Sollux knows is gathered with no AI — units,
 * the last twelve months, loans, value, and the taxes and insurance over time with what comes next —
 * and a report runs in the background, one at a time, refused for the demo account.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;

before(async () => {
  if (skip) return;
  api = await startApi({ ANTHROPIC_API_KEY: '' });
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', county: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_MULTI', estimatedValue: 900_000, landValue: 400_000, lotSqft: 7_000 } });
  const a = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'A', bedrooms: 2, bathrooms: 1, sqft: 850 } });
  await db.unit.create({ data: { propertyId: p.id, unitLabel: 'B', bedrooms: 2, bathrooms: 1 } });
  await db.lease.create({ data: { unitId: a.id, rentAmount: 2_000, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', startDate: new Date('2024-01-01') } });
  await db.loan.create({ data: { userId: me.id, propertyId: p.id, lender: 'Sample Bank', loanType: 'MORTGAGE', currentBalance: 400_000, interestRate: 6.5, monthlyPayment: 2_600 } as any });
  await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: '2024-2025', assessedValue: 500_000, annualTaxAmount: 5_700, specialAssessmentsJson: [{ name: 'Sample CFD', amount: 200 }], status: 'PAID' } });
  await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: '2025-26', assessedValue: 510_000, annualTaxAmount: 5_810, specialAssessmentsJson: [{ name: 'Sample CFD', amount: 200 }], status: 'PAID' } });
  const ins = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Mutual', providerSlug: 'gmail-fallback', category: 'INSURANCE' } });
  for (const [y, amt] of [[2024, 100], [2025, 115]] as const) for (let m = 0; m < 12; m++) await db.statement.create({ data: { utilityAccountId: ins.id, statementDate: new Date(Date.UTC(y, m, 5)), dueDate: new Date(Date.UTC(y, m, 20)), amountDue: amt } });
  await db.insurancePolicy.create({ data: { propertyId: p.id, utilityAccountId: ins.id, carrier: 'Sample Mutual', premiumAmount: 115, premiumFrequency: 'MONTHLY', dwellingLimit: 350_000, effectiveDate: new Date('2025-01-01'), expirationDate: new Date('2027-01-01') } });
  Object.assign(ids, { user: me.id, property: p.id });
});
after(async () => { if (!skip) await api.stop(); });

test('what Sollux knows, with no AI: units, value, loans, taxes and insurance with what comes next', { skip }, async () => {
  const f = await fetch(`${api.url}/api/properties/${ids.property}/facts`).then(r => r.json() as Promise<any>);
  assert.deepEqual(f.occupancy, { units: 2, leased: 1, vacant: 1 });
  assert.equal(f.rentRollMonthly, 2000);
  assert.equal(f.value.equity, 500_000);
  assert.equal(f.value.loanToValuePct, 44.44);
  assert.equal(f.taxes.yearsOnFile, 2);
  assert.equal(f.taxes.years[1].assessedChangePct, 2);
  assert.equal(f.taxes.growthPct, 2);
  assert.equal(f.taxes.projection.length, 5);
  assert.ok(f.taxes.ifSold.moreAYear > 4_000, 'a sale reassesses at the value');
  assert.deepEqual(f.insurance.years.filter((y: any) => y.year <= 2025).map((y: any) => [y.year, y.paid, y.changePct]), [[2024, 1200, null], [2025, 1380, 15]]);
  // $350,000 of dwelling cover against a $500,000 building (value less land): short.
  assert.deepEqual(f.insurance.underinsured, { dwellingLimit: 350_000, buildingValue: 500_000, short: 150_000 });
});

test('a report runs in the background, once at a time; without the AI key it says so', { skip }, async () => {
  const first = await fetch(`${api.url}/api/properties/${ids.property}/report`, { method: 'POST' }).then(r => r.json() as Promise<{ id: string; already: boolean }>);
  assert.equal(first.already, false);
  let latest: any = null;
  for (let i = 0; i < 40; i++) {
    latest = (await fetch(`${api.url}/api/properties/${ids.property}/report`).then(r => r.json() as Promise<any>)).latest;
    if (latest?.status !== 'RUNNING') break;
    await new Promise(r => setTimeout(r, 250));
  }
  assert.equal(latest.status, 'FAILED');
  assert.match(latest.error, /AI key/);
  // The exact half was saved before the research began.
  assert.equal(latest.report.facts.taxes.yearsOnFile, 2);
});

test('the demo account is not researched on the web', { skip }, async () => {
  await api.db.user.update({ where: { id: ids.user }, data: { isDemo: true } });
  const r = await fetch(`${api.url}/api/properties/${ids.property}/report`, { method: 'POST' });
  assert.equal(r.status, 400);
  await api.db.user.update({ where: { id: ids.user }, data: { isDemo: false } });
});
