/**
 * A property's taxes and insurance over time and what comes next. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taxOutlook, insuranceOutlook, annualFromPolicy, startYearOf, assessmentCap } from '../../src/lib/propertyOutlook';

const ca = (over: Partial<Parameters<typeof taxOutlook>[0]> = {}) => taxOutlook({
  state: 'CA', homestead: false, estimatedValue: 900_000,
  years: [
    { taxYear: '2022-2023', assessedValue: 500_000, annualTaxAmount: 5_700, specials: 200 },
    { taxYear: '2023-24', assessedValue: 510_000, annualTaxAmount: 5_810, specials: 200 },
    { taxYear: '2025-2026', assessedValue: 530_604, annualTaxAmount: 6_036.64, specials: 200, balanceOwed: 3_018.32 },
  ],
  ...over,
});

test('tax years of any spelling, oldest first, with the change year to year and the years missing', () => {
  assert.equal(startYearOf('FY 2025'), 2025);
  const t = ca();
  assert.deepEqual(t.years.map(y => y.taxYear), ['2022-2023', '2023-24', '2025-2026']);
  assert.equal(t.years[1].assessedChangePct, 2);
  assert.equal(t.years[2].taxChangePct, null, 'no year before it on file to compare with');
  assert.deepEqual(t.gaps, [2024]);
  assert.equal(t.years[0].ratePct, 1.1, 'the rate worked out from the tax less the special assessments');
  assert.deepEqual(t.unpaid, [{ taxYear: '2025-2026', balance: 3018.32 }]);
});

test('California: projected at 2% a year; a sale would reassess at the value', () => {
  const t = ca();
  assert.equal(t.growthPct, 2);
  assert.equal(t.projection.length, 5);
  assert.equal(t.projection[0].taxYear, '2026-27');
  assert.equal(t.projection[0].assessedValue, Math.round(530_604 * 1.02));
  assert.ok(t.ifSold && t.ifSold.assessedValue === 900_000 && t.ifSold.moreAYear > 3_900);
  assert.equal(t.appeal, null);
});

test('worth less than it is assessed at: a decline-in-value review and what it saves', () => {
  const t = ca({ estimatedValue: 450_000 });
  assert.ok(t.appeal);
  assert.equal(t.appeal!.savingAYear, Math.round((530_604 - 450_000) * 0.011 * 100) / 100);
  assert.match(t.appeal!.how, /Prop 8/);
  assert.equal(t.ifSold, null);
});

test('elsewhere: the property’s own trend, held to the state’s cap', () => {
  const az = taxOutlook({ state: 'AZ', homestead: false, estimatedValue: null, years: [
    { taxYear: '2023', assessedValue: 100_000, annualTaxAmount: 1_000 },
    { taxYear: '2024', assessedValue: 110_000, annualTaxAmount: 1_100 },
  ] });
  assert.equal(az.cap.pct, 5);
  assert.equal(az.growthPct, 5, 'a 10% rise held to Arizona’s 5%');
  assert.equal(assessmentCap('FL', true).pct, 3);
  assert.equal(assessmentCap('TX', false, 6_000_000).pct, null);
});

test('insurance: paid each year from the bills, the change, the renewal on the trend, and cover short of the building', () => {
  const d = (s: string) => new Date(`${s}T12:00:00Z`);
  const bills = [
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(m => ({ accountId: 'a', carrier: 'Sample Mutual', date: d(`2024-${String(m).padStart(2, '0')}-05`), amount: 100 })),
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(m => ({ accountId: 'a', carrier: 'Sample Mutual', date: d(`2025-${String(m).padStart(2, '0')}-05`), amount: 120 })),
    { accountId: 'a', carrier: 'Sample Mutual', date: d('2026-01-05'), amount: 130 },
  ];
  const policy = { carrier: 'Sample Mutual', annualPremium: 1_560, effectiveDate: d('2026-01-01'), expirationDate: d('2027-01-01'), dwellingLimit: 300_000, deductible: 2_500, linkedAccountId: 'a' };
  const o = insuranceOutlook({ policies: [policy], bills, estimatedValue: 900_000, landValue: 400_000, today: d('2026-06-01') });
  assert.deepEqual(o.years.map(y => [y.year, y.paid, y.source, y.changePct]), [[2024, 1200, 'bills', null], [2025, 1440, 'bills', 20], [2026, 130, 'bills', null]]);
  assert.equal(o.avgChangePct, 20);
  assert.equal(o.renewal?.on, '2027-01-01');
  assert.equal(o.renewal?.expected, 1872);
  assert.equal(o.current?.perThousand, 5.2);
  assert.deepEqual(o.underinsured, { dwellingLimit: 300_000, buildingValue: 500_000, short: 200_000 });
});

test('a policy’s yearly premium from its term or its installments', () => {
  assert.equal(annualFromPolicy({ premiumAmount: 150, premiumFrequency: 'MONTHLY' }), 1800);
  assert.equal(annualFromPolicy({ premiumAmount: 999, premiumFrequency: 'MONTHLY', termPremium: 900, effectiveDate: new Date('2026-01-01'), expirationDate: new Date('2026-07-01') }), 1800);
});
