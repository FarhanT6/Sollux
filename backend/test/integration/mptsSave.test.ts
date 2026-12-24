/**
 * Every year the county's MPTS pages show is saved: a year already on file is put right (its 1st installment had
 * the penalty counted in it and again beside it), the years left unpaid on the delinquent roll are added, and the
 * default keeps the later years it covers — so their installments are not asked for on top of the redemption.
 * Made-up parcel and figures.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const me = await api.db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  const p = await api.db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Imperial', state: 'CA', zip: '92251', county: 'Imperial', apn: '012-345-678-000', type: 'RESIDENTIAL_SINGLE' } });
  ids.property = p.id;
  await api.db.taxAssessment.create({ data: { propertyId: p.id, taxYear: '2026-2027', annualTaxAmount: 630, installment1Amount: 330, installment2Amount: 300, penaltiesOwed: 33 } });
});

after(async () => {
  if (skip) return;
  const queues = await import('../../src/workers/queues') as Record<string, any>;
  for (const q of Object.values(queues)) if (q && typeof q.disconnect === 'function') await Promise.resolve(q.disconnect()).catch(() => {});
  const { db } = await import('../../src/config/db');
  await db.$disconnect().catch(() => {});
  await api.stop();
});

test('the years and the default it covers are saved; a year on file is put right', { skip }, async () => {
  const { saveReport } = await import('../../src/services/propertyTaxLookup');
  const saved = await saveReport(ids.property, {
    found: true, apn: '012-345-678-000', taxingAuthority: 'Imperial County Tax Collector',
    years: [
      { taxYear: '2026-2027', annualTaxAmount: 600, status: 'DELINQUENT', installment1Amount: 300, installment1Due: '2026-11-01', installment1Delinquent: '2026-12-10', installment2Amount: 300, installment2Due: '2027-02-01', penaltiesOwed: 30, balanceOwed: 630 },
      { taxYear: '2025-2026', annualTaxAmount: 500, status: 'DELINQUENT', installment2Amount: 500, installment2Due: '2026-02-01', penaltiesOwed: 60, balanceOwed: 560 },
      { taxYear: '2024-2025', annualTaxAmount: 490, status: 'DELINQUENT', installment2Amount: 490, installment2Due: '2025-02-01', penaltiesOwed: 120, balanceOwed: 610 },
    ],
    defaults: [{ taxYear: '2024-2025', status: 'OPEN', defaultNumber: 'DEF200001234', defaultDate: '2025-06-30', amountToRedeem: 1250, redeemGoodThrough: '2026-12-31', coversYears: ['2025-2026'] }],
  });
  assert.deepEqual(saved, { years: 3, defaults: 1, added: 2 });
  const years = await api.db.taxAssessment.findMany({ where: { propertyId: ids.property }, orderBy: { taxYear: 'desc' } });
  assert.deepEqual(years.map(y => y.taxYear), ['2026-2027', '2025-2026', '2024-2025']);
  assert.equal(Number(years[0].installment1Amount), 300, 'the penalty no longer counted inside the installment');
  assert.equal(Number(years[0].penaltiesOwed), 30);
  assert.equal(years[1].status, 'DELINQUENT');
  const d = await api.db.taxDefault.findFirstOrThrow({ where: { propertyId: ids.property } });
  assert.deepEqual(d.coversYears, ['2025-2026']);
  assert.equal(Number(d.amountToRedeem), 1250);
});
