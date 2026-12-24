/**
 * MPTS tax pages read in code: a year on the current roll, years left unpaid on the delinquent roll (each its own
 * year, part of the default), the default and the years it covers, the bill's values by its stub's year (its heading
 * prints the year it was printed). Made-up parcel, address and figures, in the site's own markup.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMptsDetails, parseMptsBill, mptsReport, mptsBillUrl } from '../../src/lib/mptsPage';
import { pageText, billLinksIn } from '../../src/lib/taxLookupReport';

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

test("a past year's bill is its original one", () => {
  assert.equal(mptsBillUrl('imperial', '012-345-678-000', 2024), 'https://apps.mptsweb.com/TaxBillv2/Default.aspx?County=imperial&Asmt=012345678000&TaxYear=2024&RollCat=CS&RollYr=&RollType=S');
  assert.match(mptsBillUrl('imperial', '012345678000', 2024, true), /&DisplayType=HTML$/);
});
