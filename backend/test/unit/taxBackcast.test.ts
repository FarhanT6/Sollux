/**
 * Earlier tax years estimated from the first one on file, for the years no county site shows: taken back at the
 * state's cap on how fast the assessment grows (California's 2% statewide), back to the first year after the
 * purchase. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { earlierTaxYears, capPct } from '../../../frontend/src/lib/taxBackcast';

const years = [
  { taxYear: '2023-24', annualTaxAmount: 2_200, assessedValue: 200_000, taxRate: 1.05, specialAssessments: [{ amount: 100 }] },
  { taxYear: '2024-25', annualTaxAmount: 2_242, assessedValue: 204_000, taxRate: 1.05, specialAssessments: [{ amount: 100 }] },
];

test("California: 2% a year back from the first year on file, to the first year after the purchase", () => {
  const r = earlierTaxYears({ state: 'CA', homestead: false, acquisitionDate: '2020-03-15', years, today: '2026-12-10' });
  assert.deepEqual(r.years.map(y => y.taxYear), ['2022-23', '2021-22', '2020-21'], 'bought in March 2020: owned from the 2020-21 year');
  assert.equal(r.ratePct, 2);
  // The rate and the charges on file, on the lower value: 200,000 / 1.02 = 196,078 → 196,078 × 1.05% + 100.
  assert.equal(r.years[0].assessedValue, 196_078);
  assert.equal(r.years[0].annualTax, 2_158.82);
  assert.match(r.why, /Prop 13.*statewide.*from 2023-24 at 2% a year/);
  // Bought after July 1: that year was the seller's.
  assert.equal(earlierTaxYears({ state: 'CA', homestead: false, acquisitionDate: '2021-08-02', years, today: '2026-12-10' }).years.at(-1)!.taxYear, '2022-23');
  // No purchase date: five years back.
  assert.equal(earlierTaxYears({ state: 'CA', homestead: false, years, today: '2026-12-10' }).years.length, 5);
});

test("other states: their own cap, the property's trend held to it; none where there is no cap and too little history", () => {
  assert.deepEqual([capPct('AZ', false, 1), capPct('FL', true, 1), capPct('FL', false, 1), capPct('TX', true, 1), capPct('TX', false, 6_000_000), capPct('NV', false, 1)], [5, 3, 10, 10, null, null]);
  // Florida rental: the trend on file (2%) under its 10% cap; calendar-year tax years.
  const fl = earlierTaxYears({ state: 'FL', homestead: false, acquisitionDate: '2021-06-01', years: [{ taxYear: '2023', annualTaxAmount: 4_000 }, { taxYear: '2024', annualTaxAmount: 4_080 }], today: '2026-12-10' });
  assert.deepEqual(fl.years.map(y => [y.taxYear, y.annualTax]), [['2022', 3_921.57]]);
  assert.equal(fl.ratePct, 2);
  const nv = earlierTaxYears({ state: 'NV', homestead: false, years: [{ taxYear: '2024', annualTaxAmount: 3_000 }], today: '2026-12-10' });
  assert.equal(nv.years.length, 0);
  assert.match(nv.why, /no cap/);
});
