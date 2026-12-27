/**
 * MPTS tax pages read in code: a year on the current roll, years left unpaid on the delinquent roll (each its own
 * year, part of the default), the default and the years it covers, the bill's values by its stub's year (its heading
 * prints the year it was printed). Made-up parcel, address and figures, in the site's own markup.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMptsDetails, parseMptsBill, parseMailedBill, mptsReport, mptsBillUrl, mptsOriginalBillUrl } from '../../src/lib/mptsPage';
import { pageText, billLinksIn, directPagesFor, billYearOf, sameTaxYear } from '../../src/lib/taxLookupReport';

const dl = (pairs: [string, string][]) => `<dl class="dl-horizontal">${pairs.map(([k, v]) => `<dt>${k}</dt>\n<dd>${v}</dd>`).join('\n')}</dl>`;
const inst = (status: string, delinq: string, due: string, paid: string, bal: string) =>
  dl([['Paid Status', status], ['<span class="sr-only">Delinquent</span><span aria-hidden="true">Delinq.</span> Date', delinq], ['Total Due', due], ['Total Paid', paid], ['Balance', bal]]);
const code = (c: string, d: string, rate: string, a: string, b: string, t: string) =>
  dl([['Tax Code', c], ['Description', d], ['Rate', rate], ['1<sup>st</sup> Installment', a], ['2<sup>nd</sup> Installment', b], ['Total', t], ['Phone', '']]);
const page = (fy: number, roll: string, installments: string, codes: string, totalBalance: string, links = '') => `<html><body>
  <span class="sr-only">Taxes tab</span>${links}${installments}
  ${dl([['Total Due', totalBalance], ['Total Paid', '$0.00'], ['Total Balance', totalBalance]])}
  <span class="sr-only">Assessment Info tab</span>${dl([['Assessment', '012-345-678-000'], ['Tax Year', String(fy)], ['Parcel Number', '012-345-678-000'], ['Roll Category', roll], ['Address', '1200 ELM GROVE LN']])}
  <span class="sr-only">Tax Code Info tab</span>${codes}
  <span class="sr-only">Pay Defaulted Taxes tab</span>
  <div class="col-sm-3"><div><strong>Default Number</strong></div><div>DEF200001234</div></div>
  <div class="col-sm-3"><div><strong>Pay Plan in Effect</strong></div><div>NO</div></div>
  <div class="col-sm-3"><div><strong>Annual Payment</strong></div><div>N/A</div></div>
  <div class="col-sm-3"><div><strong>Balance</strong></div><div>$2,500.00</div></div>
</body></html>`;

const current = page(2026, 'CS - Current Secured',
  inst('LATE', '12/10/2026', '$330.00', '$0.00', '$330.00') + inst('DUE', '4/10/2027', '$300.00', '$0.00', '$300.00'),
  code('00001', '1 PERCENT FULL VALUE', '1.000000', '$250.00', '$250.00', '$500.00') + code('38300', 'COMMUNITY COLLEGE BD', '0.100000', '$40.00', '$40.00', '$80.00')
  + code('95500', 'MOSQUITO ABATE FEE', '0.000000', '$10.00', '$10.00', '$20.00'), '$630.00',
  '<a href="https://apps.mptsweb.com/TaxBillv2/Default.aspx?County=imperial&amp;Asmt=012345678000&amp;TaxYear=2026&amp;RollCat=CS&amp;RollYr=&amp;RollType=S">VIEW CURRENT TAX BILL</a>'
  + '<a href="https://apps.mptsweb.com/TaxBillv2/Default.aspx?County=imperial&amp;Asmt=012345678000&amp;TaxYear=2026&amp;RollCat=CS&amp;RollYr=&amp;RollType=S&amp;DisplayType=HTML">accessible</a>');
const delinquent = (fy: number, total: string, due: string) => page(fy, 'DS - Delinquent Secured',
  inst('', '', '$0.00', '$0.00', '$0.00') + inst('LATE', `4/10/${fy + 1}`, due, '$0.00', due),
  code('00001', '1 PERCENT FULL VALUE', '1.000000', '$0.00', total, total) + code('95500', 'MOSQUITO ABATE FEE', '0.000000', '$0.00', '$20.00', '$20.00'), due);
const billText = (stubYear: number) => pageText(`<html><body><p>IMPERIAL COUNTY 2026 - 2027 PROPERTY TAX BILL</p>
  <p>Original bill date 08/21/${stubYear}</p><p>Default #DEF200001234, default date 06/30/2024</p><p>Escape year: ${stubYear}</p>
  <p>COUNTY VALUES, EXEMPTIONS, AND TAXES</p><p>TAX COLLECTOR (555) 010-1270</p><p>LAND</p><p>0</p><p>40000</p><p>40000</p>
  <p>ASSESSOR (555) 010-1300</p><p>0</p><p>0</p><p>0</p><p>STRUCTURAL IMPROVEMENTS</p><p>0</p><p>9000</p><p>9000</p>
  <p>HOMEOWNERS EXEMPTION</p><p>0</p><p>-7000</p><p>-7000</p><p>NET TAXABLE VALUE</p><p>42000</p>
  <p>TAX YEAR:</p><p>${stubYear}</p></body></html>`);

test('a year on the current roll: installments, penalty from what is owed beyond the charges, the bill links', () => {
  const d = parseMptsDetails(current)!;
  assert.equal(d.fy, 2026);
  assert.equal(d.roll, 'CS');
  assert.equal(d.installments[0].delinquent, '2026-12-10');
  assert.equal(d.charges.length, 3);
  assert.deepEqual(d.defaulted, { number: 'DEF200001234', plan: false, annualPayment: null, balance: 2500 });
  assert.match(d.billPdf!, /TaxYear=2026&RollCat=CS&RollYr=&RollType=S$/);
  assert.match(d.billPage!, /DisplayType=HTML$/);
  assert.match(billLinksIn(current, 'https://common2.mptsweb.com/')[0], /DisplayType=HTML/, 'the readable bill first, not the PDF');
  assert.equal(parseMptsDetails('<html><head><title>ERROR</title></head><body></body></html>'), null);
});

test('the bill: values by row, the year from its stub not its heading, the default', () => {
  const b = parseMptsBill(billText(2025));
  assert.equal(b.taxYear, 2025, 'the heading says 2026 - 2027; the stub says 2025');
  assert.equal(b.land, 40000);
  assert.equal(b.improvements, 9000);
  assert.equal(b.exemptions, 7000);
  assert.equal(b.net, 42000);
  assert.equal(b.defaultNumber, 'DEF200001234');
  assert.equal(b.defaultDate, '2024-06-30');
  assert.equal(b.escapeYear, 2025);
});

test('every year the county shows, the unpaid ones as their own years, the default covering the later ones', () => {
  const pages = [
    { url: 'p/2026', details: parseMptsDetails(current)!, bill: null },
    { url: 'p/2025', details: parseMptsDetails(delinquent(2025, '$480.00', '$560.00'))!, bill: parseMptsBill(billText(2025)) },
    { url: 'p/2024', details: parseMptsDetails(delinquent(2024, '$470.00', '$610.00'))!, bill: null },
    { url: 'p/2023', details: parseMptsDetails(delinquent(2023, '$460.00', '$650.00'))!, bill: null },
  ];
  const r = mptsReport(pages, '012-345-678-000', '2026-12-23', 'Imperial')!;
  assert.deepEqual(r.years!.map(y => y.taxYear), ['2026-2027', '2025-2026', '2024-2025', '2023-2024']);
  const now = r.years![0];
  assert.equal(now.annualTaxAmount, 600);
  assert.equal(now.installment1Amount, 300, 'the charges, not the total due with its penalty');
  assert.equal(now.penaltiesOwed, 30);
  assert.equal(now.balanceOwed, 630);
  assert.equal(now.status, 'DELINQUENT');
  assert.equal(now.installment1Due, '2026-11-01');
  assert.deepEqual(now.specialAssessments, [{ name: 'COMMUNITY COLLEGE BD', amount: 80 }, { name: 'MOSQUITO ABATE FEE', amount: 20 }], 'the 1% levy is not a special assessment');
  assert.equal(now.taxRate, 1.1);
  assert.equal(now.assessedValue, 50000, 'from the 1% levy when no bill was read');
  const left = r.years![1];
  assert.equal(left.status, 'DELINQUENT');
  assert.equal(left.annualTaxAmount, 500);
  assert.equal(left.installment1Amount, null, 'all of it billed in the 2nd installment');
  assert.equal(left.installment2Amount, 500);
  assert.equal(left.penaltiesOwed, 60);
  assert.equal(left.balanceOwed, 560);
  assert.equal(left.assessedValue, 42000, "the bill's net taxable value");
  assert.match(left.readFrom!, /delinquent/i);
  assert.equal(r.defaults!.length, 1);
  const d = r.defaults![0];
  assert.equal(d.taxYear, '2023-2024', 'the fiscal year that ended on the default date');
  assert.equal(d.amountToRedeem, 2500);
  assert.equal(d.redeemGoodThrough, '2026-12-31');
  assert.deepEqual(d.coversYears, ['2024-2025', '2025-2026']);
});

test("a past year's bill is the one mailed that year: its own roll year, never this year's reprint", () => {
  // Without a roll year the county answers with the year as it stands on this year's roll: for a year left unpaid, a
  // reprint headed with this year — which a lookup put on every earlier year.
  assert.equal(mptsBillUrl('imperial', '012-345-678-000', 2024), 'https://apps.mptsweb.com/TaxBillv2/Default.aspx?County=imperial&Asmt=012345678000&TaxYear=2024&RollCat=CS&RollYr=&RollType=S');
  assert.match(mptsBillUrl('imperial', '012345678000', 2024, true), /&DisplayType=HTML$/);
  assert.equal(mptsOriginalBillUrl('imperial', '012-345-678-000', 2024), 'https://apps.mptsweb.com/TaxBillv2/Default.aspx?County=imperial&Asmt=012345678000&TaxYear=2024&RollCat=CS&RollYr=2024&RollType=S');
  const pages = directPagesFor('CA', 'Imperial', '012-345-678-000', '2026-12-26', 4)!;
  assert.deepEqual(pages.map(p => p.fy), [2026, 2025, 2024, 2023]);
  assert.match(pages[0].billPdf!, /TaxYear=2026&RollCat=CS&RollYr=&/, "the current year's roll is not closed: its own bill, no roll year");
  for (const p of pages.slice(1)) assert.match(p.billPdf!, new RegExp(`TaxYear=${p.fy}&RollCat=CS&RollYr=${p.fy}&RollType=S$`));
  assert.match(pages[1].bill!, /TaxYear=2025&RollCat=CS&RollYr=&RollType=S&DisplayType=HTML$/, 'the page read for its figures is unchanged');
});

// A bill as layoutText gives it (made-up parcel and figures, the county's layout).
const billPdfText = (heading: number, stub: number) => `TBUN2 IMPERIAL COUNTY ${heading} - ${heading + 1} PROPERTY TAX BILL 12/25/2026
SECURED TAX ROLL FOR FISCAL YEAR JULY 1, ${heading} - JUNE 30, ${heading + 1}
ASSESSMENT: 012-345-678-000 TAX RATE AREA: 004000 Original bill date 08/21/${stub}
35500 EL CENTRO ELEM 2015A 234600 0.018300 $42.92
CUHSD 2016 SER 2019 BD 234600 0.015500 $36.36
TAX YEAR: ${stub}`;

test("a bill's year is the one its heading names; a reprint of an unpaid year is not that year's statement", () => {
  assert.equal(billYearOf(billPdfText(2024, 2024)), '2024-2025');
  const reprint = billPdfText(2026, 2025);
  assert.equal(billYearOf(reprint), '2026-2027', 'the heading, not the stub');
  assert.equal(sameTaxYear(billYearOf(reprint)!, '2025-2026'), false, "not 2025-26's statement");
  assert.equal(sameTaxYear(billYearOf(reprint)!, '2026-27'), true);
  assert.equal(billYearOf('COUNTY OF SAMPLE\n2025-26 ANNUAL SECURED PROPERTY TAX BILL\nTotal $1,234.56'), '2025-2026');
  assert.equal(billYearOf('Secured property tax for FISCAL YEAR JULY 1, 2023 TO JUNE 30, 2024'), '2023-2024');
  assert.equal(billYearOf('FISCAL YEAR 1999-00 SECURED'), '1999-2000');
  // Names none plainly: the year it was asked for stands.
  assert.equal(billYearOf('TAX YEAR: 2025\nCUHSD 2016 SER 2019 BD $36.36\n2016 - 2019 BONDS'), null);
  assert.equal(billYearOf(''), null);
  assert.equal(billYearOf('2024 - 2026 PROPERTY TAX BILL'), null, 'not one fiscal year');
});

/** A mailed bill's text as layoutText gives it. */
const mailed = (fy: number, first: string, second: string, extra: string, marks: string, total: string, stub = fy) => `IMPERIAL COUNTY ${fy} - ${fy + 1} PROPERTY TAX BILL
Original bill date 08/21/${fy}
LAND 0 40,000 40,000
STRUCTURAL IMPROVEMENTS 0 9,000 9,000
NET TAXABLE VALUE 49,000
PENALTY & COST $${extra}   FEES $0.00
1st INSTALLMENT $${first}   2nd INSTALLMENT $${second}   TOTAL TAXES
${marks}  $${total}
2nd INSTALLMENT PAYMENT STUB   TAX YEAR: ${stub}
DELINQUENT AFTER 04/10/${fy + 1} (INCLUDES 10% PENALTY OF $40.01 AND $10.00 COST) $450.11`;

test('a year’s own bill: each half without its penalty, the penalty charged on it, and when it was paid', () => {
  // The 1st paid after December 10: its 10% is inside the figure the bill prints.
  const late = parseMailedBill(mailed(2025, '440.11', '400.10', '40.01', 'PAID ON 12/22/2025   PAID ON 03/30/2026', '840.21'))!;
  assert.deepEqual([late.annual, late.installments, late.penalties, late.paid], [800.2, [400.1, 400.1], [40.01, 0], ['2025-12-22', '2026-03-30']]);
  assert.deepEqual([late.net, late.land, late.improvements, late.billDate], [49000, 40000, 9000, '2025-08-21']);
  // Neither paid: both penalties, the 2nd's $10 cost with it.
  const none = parseMailedBill(mailed(2025, '440.11', '450.11', '90.02', 'DELINQUENT AFTER 12/10/2025   DELINQUENT AFTER 04/10/2026', '890.22'))!;
  assert.deepEqual([none.penalties, none.paid, none.delinquent], [[40.01, 50.01], [null, null], ['2025-12-10', '2026-04-10']]);
  // Not due yet: the penalty its stub says a late payment would add is not one.
  assert.deepEqual(parseMailedBill(mailed(2025, '400.10', '400.10', '0.00', 'PAID ON 12/01/2025   DELINQUENT AFTER 04/10/2026', '800.20'))!.penalties, [0, 0]);
  // Figures that do not add up, another year's reprint: not read.
  assert.equal(parseMailedBill(mailed(2025, '440.11', '400.10', '0.00', 'PAID ON 12/22/2025   PAID ON 03/30/2026', '840.21')), null);
  assert.equal(parseMailedBill(mailed(2025, '440.11', '400.10', '40.01', 'PAID ON 12/22/2025   PAID ON 03/30/2026', '840.21', 2022)), null);
});

test('the late penalty charged on each installment, paid since or not; a year on the delinquent roll from its own bill', () => {
  const url = 'https://common2.mptsweb.com/MBC/imperial/tax/main/012345678000/2025/0000';
  const codes = code('00001', '1 PERCENT FULL VALUE', '1.000000', '$400.10', '$400.10', '$800.20');
  const paidLate = parseMptsDetails(page(2025, 'CS - Current Secured', inst('PAID', '12/10/2025', '$440.11', '$440.11', '$0.00') + inst('DUE', '4/10/2026', '$400.10', '$0.00', '$400.10'), codes, '$400.10'))!;
  const [y] = mptsReport([{ url, details: paidLate, bill: null }], '012-345-678', '2026-01-15', 'Imperial')!.years!;
  assert.deepEqual([y.installment1Amount, y.installment1Penalty, y.installment2Penalty, y.penaltiesOwed], [400.1, 40.01, null, null]);

  const roll = parseMptsDetails(delinquent(2025, '$780.20', '$962.24'))!;
  const bill = parseMailedBill(mailed(2025, '440.11', '450.11', '90.02', 'DELINQUENT AFTER 12/10/2025   DELINQUENT AFTER 04/10/2026', '890.22'))!;
  const older = parseMailedBill(mailed(2024, '390.00', '390.00', '0.00', 'PAID ON 12/01/2024   PAID ON 03/30/2025', '780.00'))!;
  const r = mptsReport([{ url, details: roll, bill: null, mailed: bill }], '012-345-678', '2026-12-26', 'Imperial', [older])!;
  assert.deepEqual(r.years!.map(x => [x.taxYear, x.status, x.annualTaxAmount, x.installment1Amount, x.installment2Amount, x.installment1Penalty, x.installment2Penalty, x.balanceOwed ?? null, !!x.fillOnly]),
    [['2025-2026', 'DELINQUENT', 800.2, 400.1, 400.1, 40.01, 50.01, 962.24, false], ['2024-2025', 'PAID', 780, 390, 390, null, null, null, true]]);
});
