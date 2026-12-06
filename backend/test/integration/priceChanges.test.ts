/**
 * Price changes (Money → Price changes): rent by month with its increase, a bill by month as its own charge (a late
 * fee on it is not the price going up), insurance by finished year, property tax by tax year — each with the
 * change its chart leads with. Made-up property, bills and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
let userId = '', propertyId = '';
const d = (s: string) => new Date(`${s}T00:00:00Z`);
const TODAY = d('2026-11-25');

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  userId = (await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any })).id;
  propertyId = (await db.property.create({ data: { userId, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } })).id;
  // Rent: $2,000 from June 2025, $2,100 from June 2026.
  const unit = await db.unit.create({ data: { propertyId, unitLabel: 'A' } });
  const lease = await db.lease.create({ data: { unitId: unit.id, rentAmount: 2100, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', startDate: d('2025-06-01'), arrearsBalance: 0, rentDueDay: 1 } as any });
  await db.rentChange.create({ data: { leaseId: lease.id, effectiveDate: d('2026-06-01'), previousAmount: 2000, newAmount: 2100 } });
  // A water bill each month: $50 in the year to Nov 2025, $55 since; one bill with a $10 late fee on it.
  const water = await db.utilityAccount.create({ data: { propertyId, providerName: 'Sample Water', providerSlug: 'gmail-fallback', category: 'WATER', accountNumber: '123456-654321' } as any });
  for (let i = 0; i < 24; i++) {
    const at = new Date(Date.UTC(2024, 11 + i, 10));
    const charge = i < 12 ? 50 : 55;
    const fee = i === 20 ? 10 : 0;
    await db.statement.create({ data: { utilityAccountId: water.id, statementDate: at, amountDue: charge + fee, penaltiesFees: fee || null } as any });
  }
  // Insurance billed on its account: $1,200 in 2024, $1,380 in 2025, part of 2026 so far.
  const ins = await db.utilityAccount.create({ data: { propertyId, providerName: 'Sample Insurance', providerSlug: 'gmail-fallback', category: 'INSURANCE' } as any });
  for (const [date, amount] of [['2024-03-01', 1200], ['2025-03-01', 1380], ['2026-03-01', 700]] as const) {
    await db.statement.create({ data: { utilityAccountId: ins.id, statementDate: d(date), amountDue: amount } as any });
  }
  // Property tax by tax year.
  for (const [taxYear, amt] of [['2024-25', 4000], ['2025-26', 4080], ['2026-27', 4200]] as const) {
    await db.taxAssessment.create({ data: { propertyId, taxYear, annualTaxAmount: amt } as any });
  }
});
after(async () => { if (!skip) await api.stop(); });

test('rent, the bill, insurance and tax each come back with their history and change', { skip }, async () => {
  const { priceChanges } = await import('../../src/services/priceChanges');
  const { series, thisMonth } = await priceChanges(userId, { today: TODAY });
  assert.equal(thisMonth, '2026-11');
  const of = (kind: string) => series.find(s => s.kind === kind)!;

  const rent = of('rent');
  assert.equal(rent.title, 'Rent');
  assert.equal(rent.points[0].at, '2025-06');
  assert.equal(rent.points.find(p => p.at === '2026-05')!.value, 2000);
  assert.equal(rent.points[rent.points.length - 1].value, 2100);
  assert.deepEqual([rent.change!.pct, rent.change!.basis], [5, 'now vs a year ago']);

  const bill = of('bill');
  assert.equal(bill.title, 'Sample Water');
  assert.equal(bill.detail, '··4321');
  assert.ok(bill.points.every(p => p.value === 50 || p.value === 55), 'the late fee is not part of the price');
  assert.deepEqual([bill.change!.from, bill.change!.to, bill.change!.pct], [50, 55, 10]);
  assert.match(bill.link, /\/utilities\//);

  const insurance = of('insurance');
  assert.deepEqual(insurance.points.map(p => p.at), ['2024', '2025'], 'the year still under way is left off');
  assert.equal(insurance.change!.pct, 15);

  const tax = of('tax');
  assert.deepEqual(tax.points.map(p => p.value), [4000, 4080, 4200]);
  assert.equal(tax.change!.basis, '2026-27 vs 2025-26');
});

test('the route answers for the signed-in owner, and one property at a time', { skip }, async () => {
  const r = await fetch(`${api.url}/api/price-changes?propertyId=${propertyId}`);
  assert.equal(r.status, 200, await r.clone().text());
  const body = await r.json() as { series: { kind: string }[] };
  assert.deepEqual([...new Set(body.series.map(s => s.kind))].sort(), ['bill', 'insurance', 'rent', 'tax']);
  const none = await (await fetch(`${api.url}/api/price-changes?propertyId=not-mine`)).json() as { series: unknown[] };
  assert.equal(none.series.length, 0);
});
