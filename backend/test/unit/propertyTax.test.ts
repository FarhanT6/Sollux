/** Property tax rules by state: installment dates, defaults, redemption, sale dates. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calendarFor, defaultTimeline, redemptionEstimate, nextBusinessDay, monthsFrom, installmentStatus, firstYear, yearInstallments, type YearInstallments } from '../../src/lib/propertyTaxRules';

test('California fiscal year: Nov 1 / Dec 10 and Feb 1 / Apr 10, weekends move to Monday', () => {
  const cal = calendarFor('CA', '2026-2027')!;
  assert.equal(cal.yearLabel, '2026-27');
  assert.deepEqual(cal.installments.map(i => [i.due, i.delinquentAfter]), [['2026-11-01', '2026-12-10'], ['2027-02-01', '2027-04-12']]); // Apr 10, 2027 is a Saturday
  assert.equal(nextBusinessDay('2028-12-10'), '2028-12-11');                                                                          // a Sunday
  assert.equal(firstYear('FY 2025/26'), 2025);
});

test('a delinquent California installment carries 10%, the second also $10', () => {
  const [i1, i2] = calendarFor('CA', '2026-27')!.installments;
  assert.deepEqual(installmentStatus(i1, 1000, null, '2026-12-11'), { state: 'delinquent', penalty: 100 });
  assert.deepEqual(installmentStatus(i2, 1000, null, '2027-04-13'), { state: 'delinquent', penalty: 110 });
  assert.equal(installmentStatus(i1, 1000, '2026-12-01', '2027-01-01').state, 'paid');
  assert.equal(installmentStatus(i1, 1000, null, '2026-11-15').state, 'due');
});

test('California default: July 1 after the fiscal year, power to sell in 5 years (3 for commercial)', () => {
  const tl = defaultTimeline('CA', '2022-23')!;
  assert.equal(tl.defaultDate, '2023-07-01');
  assert.equal(tl.powerToSell, '2028-07-01');
  assert.equal(tl.powerToSellCommercial, '2026-07-01');
});

test('California redemption: tax, penalties, costs, $15 and 1.5% a month on the tax', () => {
  assert.equal(monthsFrom('2025-07-01', '2025-07-01'), 1);
  assert.equal(monthsFrom('2025-07-01', '2025-09-30'), 3);
  const r = redemptionEstimate('CA', { tax: 2000, penalties: 210, costs: 0, defaultDate: '2025-07-01' }, '2026-06-30')!;
  assert.equal(r.months, 12);
  assert.equal(r.total, 2000 + 210 + 360 + 15);
});

test('Florida: discounts, April 1 delinquency, certificate deed in 2 years, void in 7', () => {
  const cal = calendarFor('FL', '2026')!;
  assert.deepEqual(cal.discounts!.map(d => d.rate), [0.04, 0.03, 0.02, 0.01]);
  assert.equal(cal.discounts![3].by, '2027-02-28');
  const tl = defaultTimeline('FL', '2026', { certificateIssued: '2027-05-28' })!;
  assert.equal(tl.defaultDate, '2027-04-01');
  assert.equal(tl.deedEligible, '2029-04-01');
  assert.equal(tl.certificateExpires, '2034-05-28');
});

test('a state without rules gets none (the bill\'s own dates stand)', () => {
  assert.equal(calendarFor('OH', '2026'), null);
  assert.equal(defaultTimeline('OH', '2026'), null);
});

test('lookup starts on the county site Sollux knows, a Florida county-taxes page, or a search', async () => {
  const { startUrlFor, cleanReport } = await import('../../src/lib/taxLookupReport');
  assert.equal(startUrlFor('FL', 'Brevard County', '123'), 'https://brevard.county-taxes.com/public');
  assert.equal(startUrlFor('FL', 'St. Lucie', '123'), 'https://stlucie.county-taxes.com/public');
  assert.match(startUrlFor('OH', 'Franklin', '010-000123'), /^https:\/\/duckduckgo\.com\/html\/\?q=franklin%20county%20OH%20/);

  // What the agent reports is typed and trimmed; malformed entries are dropped.
  const r = cleanReport({
    found: true, sourceUrl: 'javascript:alert(1)',
    years: [{ taxYear: '2026-27', installment1Amount: '1,200.50', installment1Due: '2026-11-01', exemptionsValue: -7000, specialAssessments: [{ name: 'CFD 2006-1', amount: 300 }, { name: '', amount: 5 }] }, { annualTaxAmount: 9 }],
    defaults: [{ taxYear: '2022-23', defaultNumber: 'DEF230000001', defaultDate: 'July 1', amountToRedeem: 4100 }],
  });
  assert.equal(r.sourceUrl, null);
  assert.equal(r.years!.length, 1);
  assert.equal(r.years![0].installment1Amount, 1200.5);
  assert.equal(r.years![0].exemptionsValue, 7000);
  assert.deepEqual(r.years![0].specialAssessments, [{ name: 'CFD 2006-1', amount: 300, phone: null, cfd: true }]);
  assert.equal(r.defaults![0].defaultDate, null);
});

test('a parcel found by address is ours only when the street number and name agree', async () => {
  const { sameStreetAddress } = await import('../../src/lib/taxLookupReport');
  assert.equal(sameStreetAddress('1200 Elm Grove Ln', '1200 ELM GROVE LANE ESCONDIDO CA 92029'), true);
  assert.equal(sameStreetAddress('1200 N Elm Grove Ln', '1200 ELM GROVE LN'), true);
  assert.equal(sameStreetAddress('1200 Elm Grove Ln', '1204 ELM GROVE LN'), false);
  assert.equal(sameStreetAddress('1200 Elm Grove Ln', '1200 OAK ST'), false);
  assert.equal(sameStreetAddress('1200 Elm Grove Ln', null), false);
  // A building over a range of numbers agrees with any number in it, on the same street.
  assert.equal(sameStreetAddress('1200-1202 Elm Grove Ln', '1202 ELM GROVE LN'), true);
  assert.equal(sameStreetAddress('1200 Elm Grove Ln', '1198-1200 ELM GROVE LN'), true);
  assert.equal(sameStreetAddress('1200-1202 Elm Grove Ln', '1204 ELM GROVE LN'), false);
  assert.equal(sameStreetAddress('1200-1202 Elm Grove Ln', '1201 OAK ST'), false);
});

test('each year the lookup reads keeps where on the site it was read', async () => {
  const { cleanReport } = await import('../../src/lib/taxLookupReport');
  const r = cleanReport({ found: true, years: [
    { taxYear: '2026-27', annualTaxAmount: 9000, readFrom: 'current bill page', pageUrl: 'https://county.example.gov/bill?apn=1234567800' },
    { taxYear: '2024-25', annualTaxAmount: 8800, readFrom: 'defaulted bill', pageUrl: 'javascript:alert(1)' },
  ] });
  assert.deepEqual(r.years!.map(y => [y.readFrom, y.pageUrl]), [['current bill page', 'https://county.example.gov/bill?apn=1234567800'], ['defaulted bill', null]]);
});

test('Imperial County starts on the parcel’s MPTS Tax Details page, for the fiscal year under way', async () => {
  const { startUrlFor, siteNoteFor, taxYearStart } = await import('../../src/lib/taxLookupReport');
  assert.equal(taxYearStart('2026-12-08'), 2026);
  assert.equal(taxYearStart('2027-03-01'), 2026);
  assert.equal(taxYearStart('2027-07-01'), 2027);
  // A made-up parcel number, with and without its last three digits.
  assert.equal(startUrlFor('CA', 'Imperial County', '012-345-678-000', null, '2026-12-08'), 'https://common2.mptsweb.com/MBC/imperial/tax/main/012345678000/2026/0000');
  assert.equal(startUrlFor('CA', 'Imperial', '012-345-678', null, '2027-02-01'), 'https://common2.mptsweb.com/MBC/imperial/tax/main/012345678000/2026/0000');
  // No parcel number to open it by: the county's search.
  assert.equal(startUrlFor('CA', 'Imperial', '', null, '2026-12-08'), 'https://common2.mptsweb.com/MBC/imperial/tax/search');
  const note = siteNoteFor('CA', 'Imperial', '012-345-678-000', '2026-12-08');
  assert.match(note, /PAY DEFAULTED TAXES/);
  assert.match(note, /never click it again/);
  assert.equal(siteNoteFor('CA', 'Riverside', '123', '2026-12-08'), '');
});

test("San Diego's earlier years are in a search of their own, and the lookup is sent there", async () => {
  const { siteNoteFor } = await import('../../src/lib/taxLookupReport');
  const note = siteNoteFor('CA', 'San Diego County', '123-456-78-00', '2026-12-10');
  assert.match(note, /Prior-Year Property Tax Records search: https:\/\/www\.sdttc\.com\/content\/ttc\/en\/tax-collection\/prior-year-tax-records\.html/);
  assert.match(note, /"Property Tax Year" dropdown with the last three years only/);
  assert.match(note, /"Record not found" for a year means it was not paid in full by June 30/);
});

test('bills the lookup downloaded add their years when the site gave none, and fill what it left out', async () => {
  const { mergeBillYears } = await import('../../src/lib/taxLookupReport');
  // The site reported nothing; three copies of one bill and a prior year's bill were read.
  const bill = { taxYear: '2026-2027', annualTaxAmount: 2400.5, installment1Amount: 1200.25, installment2Amount: 1200.25, status: 'UNPAID', landValue: 50000, improvementValue: 100000,
    priorYearsDelinquent: [{ taxYear: '2020-2021', defaultNumber: 'DEF000000001', defaultDate: '2021-06-30', amount: null, onPlan: true }] };
  const r = mergeBillYears({ found: true, notes: 'Bills downloaded.' }, [bill, bill, { ...bill, taxYear: '2025-2026', annualTaxAmount: 2350, priorYearsDelinquent: null }]);
  assert.equal(r.report.found, true);
  assert.deepEqual(r.report.years!.map(y => [y.taxYear, y.annualTaxAmount, y.readFrom]), [['2026-2027', 2400.5, "the county's tax bill PDF"], ['2025-2026', 2350, "the county's tax bill PDF"]]);
  assert.equal(r.fromBills, 2);
  assert.deepEqual(r.report.defaults!.map(d => [d.taxYear, d.status, d.defaultNumber]), [['2020-2021', 'PLAN', 'DEF000000001']]);

  // The site's own figures stand; the bill fills only what the site left out.
  const site = { found: true, years: [{ taxYear: '2026-27', annualTaxAmount: 2400.5, status: 'PAID' as const, installment1Paid: '2026-11-30' }] };
  const m = mergeBillYears(site, [bill]);
  assert.equal(m.report.years!.length, 1);
  assert.deepEqual([m.report.years![0].status, m.report.years![0].installment1Paid, m.report.years![0].landValue], ['PAID', '2026-11-30', 50000]);
  assert.equal(m.fromBills, 0);
  // Nothing read: still not found.
  assert.equal(mergeBillYears(null, [{ taxYear: null }]).report.found, false);
});

const YEAR: YearInstallments = {
  taxYear: '2025-2026', status: 'DELINQUENT', annual: 621.18, amounts: [310.59, 310.59], delinquent: ['2025-12-10', '2026-04-10'],
  paid: [null, null], logged: [null, null], penaltiesOwed: 72.1, balanceOwed: 693.28, lookedUpAt: '2026-12-20',
};
const late = (o: Partial<YearInstallments>, asOf = '2026-12-26') => yearInstallments('CA', { ...YEAR, ...o }, asOf).penalties;

test('the 10% on a late installment is cut to the cent, as the county prints it', () => {
  const i2 = calendarFor('CA', '2025-2026')!.installments[1];
  assert.equal(installmentStatus(i2, 310.59, null, '2026-12-26').penalty, 41.05, '$31.05 and the $10 cost');
  assert.equal(installmentStatus({ ...i2, cost: 0 }, 300, null, '2026-12-26').penalty, 30);
});

test('the county’s late penalties go on the installments they are for', () => {
  assert.deepEqual(yearInstallments('CA', YEAR, '2026-12-26'), { installments: [310.59, 310.59], penalties: [31.05, 41.05] });
  // Read in January: only the 1st was late, whatever has passed since.
  assert.deepEqual(late({ lookedUpAt: '2026-01-05', penaltiesOwed: 31.05, balanceOwed: 652.23 }), [31.05, 0]);
  // The 1st paid on time: the 2nd's alone. Part paid with no dates: the same.
  assert.deepEqual(late({ status: 'PARTIALLY_PAID', paid: ['2025-12-01', null], penaltiesOwed: 41.05, balanceOwed: 351.64 }), [0, 41.05]);
  assert.deepEqual(late({ status: 'PARTIALLY_PAID', penaltiesOwed: 41.05, balanceOwed: 351.64 }), [0, 41.05]);
  // Paid off since (a redemption gives no installment dates): the year still carried them.
  assert.deepEqual(late({ status: 'PAID' }), [31.05, 41.05]);
});

test('a logged payment says what was paid late; nothing is made up without a figure', () => {
  assert.deepEqual(late({ logged: [310.59, 351.64], paid: ['2025-12-01', '2026-05-01'], status: 'PAID' }), [0, 41.05]);
  assert.deepEqual(late({ penaltiesOwed: null, balanceOwed: null }), [0, 0], 'past its date and not marked paid, but no penalty on file');
  assert.deepEqual(late({ amounts: [341.64, 351.64], annual: 693.28 }), [0, 0], 'a bill read with the penalties inside its installments');
  // One figure for the year, no installments on file: halves by the state; billed once elsewhere.
  assert.deepEqual(yearInstallments('CA', { ...YEAR, amounts: [null, null] }, '2026-12-26').installments, [310.59, 310.59]);
  assert.equal(yearInstallments('FL', { ...YEAR, taxYear: '2025', amounts: [null, null] }, '2026-12-26').installments, null);
});
