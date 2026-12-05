/**
 * The research half of the property report, cleaned to what the page shows: ranges put in order, links
 * kept only when they are links, opportunities ranked by what they are worth. Made-up content.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanResearch } from '../../src/services/propertyReport';

test('a report is kept only with a summary; ranges, links and categories are tidied', () => {
  assert.equal(cleanResearch({ opportunities: [] }), null);
  const r = cleanResearch({
    summary: 'A fourplex on a lot zoned for more.',
    site: { zoning: 'R-3', sources: ['https://example.com/zoning', 'not a link'] },
    opportunities: [
      { title: 'Raise unit B to market', category: 'rent', annualGain: { low: 3600, high: 2400 }, confidence: 'high', why: 'Rents nearby are higher.', steps: ['Give notice'], sources: ['https://example.com/rents'] },
      { title: 'Add a detached ADU', category: 'expansion', annualGain: { low: 24000, high: 30000 }, valueGain: { low: 150000, high: 220000 }, cost: { low: 180000, high: 240000 }, confidence: 'medium', why: 'The zone allows it.', steps: [] },
      { title: '', why: 'no title' },
      { title: 'Something odd', category: 'made-up', why: 'Kept as other.' },
    ],
  })!;
  assert.deepEqual(r.site.sources, ['https://example.com/zoning']);
  assert.deepEqual(r.opportunities.map(o => o.title), ['Add a detached ADU', 'Raise unit B to market', 'Something odd']);
  assert.deepEqual(r.opportunities[1].annualGain, { low: 2400, high: 3600 });
  assert.equal(r.opportunities[2].category, 'other');
  assert.equal(r.opportunities[2].confidence, 'low');
  assert.deepEqual(r.risks, []);
});

test('comparables and the valuation are kept, and the value is worked out again in code', async () => {
  const { checkValue } = await import('../../src/services/propertyReport');
  const r = cleanResearch({
    summary: 'A fourplex.',
    subject: { beds: 8, baths: 4, buildingSqft: 3_600, units: 4, lastSale: { date: '2020-07-14', price: 1_395_000 }, sources: ['https://example.com/assessor'] },
    comps: {
      sales: [
        { address: '1 Sample St', soldOn: '2026-08-01', price: 1_600_000, sqft: 3_400, units: 4, similarity: 'Same use, a block away', source: 'https://example.com/a' },
        { address: '2 Sample St', soldOn: '2026-05-01', price: 1_750_000, sqft: 3_800, units: 4, similarity: 'Newer', source: 'https://example.com/b' },
        { address: '3 Sample St', soldOn: 'last spring', price: 1_500_000, sqft: 3_300, units: 4, similarity: '', source: 'not a link' },
        { address: '', price: 900_000 },
      ],
      rentals: [{ unitType: '2 bed', rent: 2_650, source: 'https://example.com/r' }, { unitType: '', rent: 100 }],
    },
    valuation: { bySales: { low: 1_550_000, high: 1_700_000 }, byIncome: { low: 1_450_000, high: 1_650_000 }, marketCapRatePct: { low: 5.5, high: 5 }, marketRentRoll: 10_600, conclusion: { low: 1_550_000, high: 1_680_000 }, reasoning: 'Sales and income agree.' },
  })!;
  assert.equal(r.comps.sales.length, 3);
  assert.equal(r.comps.sales[2].soldOn, null, 'a date it could not read is left empty');
  assert.equal(r.comps.sales[2].source, null);
  assert.equal(r.comps.rentals.length, 1);
  assert.deepEqual(r.valuation.marketCapRatePct, { low: 5, high: 5.5 });
  assert.deepEqual(r.market.value, { low: 1_550_000, high: 1_680_000 }, 'the concluded value stands in for the old field');
  const facts = { units: [{ sqft: null }], occupancy: { units: 4 }, lastTwelveMonths: { rentScheduled: 120_000, noi: 84_000 }, rentRollMonthly: 10_000 } as any;
  const c = checkValue(facts, r, new Date('2026-12-04T12:00:00Z'));
  assert.equal(c.used, 3);
  assert.ok(c.bySqft && c.bySqft.mid > 1_500_000 && c.bySqft.mid < 1_800_000);
  assert.equal(c.byUnit!.mid, 1_600_000);
  assert.ok(c.byIncome && c.atMarketRents && c.atMarketRents.mid > c.byIncome.mid);
});

test('changes not on the record: valued by the record and as it is, each worked out from the same sales', async () => {
  const { checkValue, checkImproved } = await import('../../src/services/propertyReport');
  const sales = [
    { address: '1 Sample St', soldOn: '2026-08-01', price: 900_000, sqft: 1_500, units: 1, source: 'https://example.com/a' },
    { address: '2 Sample St', soldOn: '2026-06-01', price: 960_000, sqft: 1_600, units: 1, source: 'https://example.com/b' },
    { address: '3 Sample St', soldOn: '2026-04-01', price: 1_000_000, sqft: 1_700, units: 1, source: 'https://example.com/c' },
  ];
  const r = cleanResearch({
    summary: 'A house with a garage made into a studio.',
    subject: { beds: 3, baths: 2, buildingSqft: 1_400, units: 1 },
    comps: { sales },
    valuation: { conclusion: { low: 820_000, high: 880_000 }, marketCapRatePct: { low: 5, high: 5.5 }, marketRentRoll: 3_600, reasoning: 'By the record.' },
    subjectAsImproved: { beds: 4, baths: 3, buildingSqft: 1_800, units: 2 },
    valuationImproved: { conclusion: { low: 940_000, high: 1_020_000 }, marketCapRatePct: { low: 5, high: 5.5 }, marketRentRoll: 5_400, reasoning: 'With the studio, unpermitted.' },
  })!;
  assert.deepEqual(r.subjectAsImproved, { beds: 4, baths: 3, buildingSqft: 1_800, units: 2 });
  assert.ok(r.valuationImproved?.conclusion);
  const facts = {
    units: [{ sqft: null }, { sqft: null }], occupancy: { units: 2 }, lastTwelveMonths: { rentScheduled: 60_000, noi: 42_000 }, rentRollMonthly: 5_000,
    asImproved: { changes: 1, sqft: 400, bedrooms: 1, bathrooms: 1, units: 1, cost: 40_000, unpermitted: 1 },
  } as any;
  const today = new Date('2026-12-04T12:00:00Z');
  const byRecord = checkValue(facts, r, today);
  const asIs = checkImproved(facts, r, today)!;
  assert.ok(byRecord.bySqft && asIs.bySqft);
  assert.ok(asIs.bySqft.mid > byRecord.bySqft.mid, 'the added 400 sq ft is in the value as it is');
  assert.equal(byRecord.byIncome, null, 'today’s rents include the unit not on record, so no income check by the record');
  assert.ok(asIs.byIncome, 'as it is, its own income counts');
  // Without changes there is nothing to value apart.
  assert.equal(checkImproved({ ...facts, asImproved: null }, r, today), null);
});
