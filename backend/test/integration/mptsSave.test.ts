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

// ── Each year's own bill PDF ────────────────────────────────────────────────────────────────────────────────────────
// The county's bill server as it answers (made-up parcel and figures): a year asked for without its roll year is the
// year as it stands on this year's roll — for a year left unpaid, a reprint headed with this year; with its roll year,
// the bill mailed that year. A lookup asked without the roll year and put the reprint on every earlier year.
const dl = (pairs: [string, string][]) => `<dl class="dl-horizontal">${pairs.map(([k, v]) => `<dt>${k}</dt>\n<dd>${v}</dd>`).join('\n')}</dl>`;
const inst = (status: string, due: string, bal: string) => dl([['Paid Status', status], ['Delinq. Date', ''], ['Total Due', due], ['Total Paid', '$0.00'], ['Balance', bal]]);
const detailsPage = (fy: number, roll: string, links: string) => `<html><body>${links}
  ${inst('', '$0.00', '$0.00')}${inst('LATE', '$560.00', '$560.00')}
  ${dl([['Total Due', '$560.00'], ['Total Paid', '$0.00'], ['Total Balance', '$560.00']])}
  ${dl([['Assessment', '012-345-678-000'], ['Tax Year', String(fy)], ['Roll Category', roll]])}
  ${dl([['Tax Code', '00001'], ['Description', '1 PERCENT FULL VALUE'], ['Rate', '1.000000'], ['1<sup>st</sup> Installment', '$0.00'], ['2<sup>nd</sup> Installment', '$500.00'], ['Total', '$500.00']])}
</body></html>`;
const billText = (heading: number, stub: number) => `IMPERIAL COUNTY ${heading} - ${heading + 1} PROPERTY TAX BILL\nSECURED TAX ROLL FOR FISCAL YEAR JULY 1, ${heading} - JUNE 30, ${heading + 1}\nASSESSMENT: 012-345-678-000 Original bill date 08/21/${stub}\nTOTAL $500.00\nTAX YEAR: ${stub}`;
async function pdfOf(text: string): Promise<Buffer> {
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  text.split('\n').forEach((line, i) => page.drawText(line, { x: 40, y: 740 - i * 16, size: 10, font }));
  return Buffer.from(await doc.save());
}
const headingOf = async (pdf: Buffer) => (await import('../../src/lib/taxLookupReport')).billYearOf(await (await import('../../src/services/pdfForms')).layoutText(pdf));

async function withCountySite<T>(opts: { originals: boolean }, run: (now: number) => Promise<T>): Promise<T> {
  const { taxYearStart } = await import('../../src/lib/taxLookupReport');
  const { homeToday } = await import('../../src/lib/rentDueState');
  const now = taxYearStart(homeToday());
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
    const main = url.pathname.match(/\/tax\/main\/012345678000\/(\d{4})\/0000$/);
    if (main) {
      const fy = Number(main[1]);
      if (fy === now) return html(detailsPage(fy, 'CS - Current Secured',
        `<a href="https://apps.mptsweb.com/TaxBillv2/Default.aspx?County=imperial&amp;Asmt=012345678000&amp;TaxYear=${fy}&amp;RollCat=CS&amp;RollYr=&amp;RollType=S">VIEW CURRENT TAX BILL</a>`));
      if (fy >= now - 2) return html(detailsPage(fy, 'DS - Delinquent Secured', ''));
      return html('<html><head><title>ERROR</title></head><body></body></html>');
    }
    if (url.hostname === 'apps.mptsweb.com') {
      if (url.searchParams.get('DisplayType') === 'HTML') return html('', 404);
      const fy = Number(url.searchParams.get('TaxYear'));
      const rollYr = url.searchParams.get('RollYr');
      const errorPage = html('<html><body>We have encountered an error while processing your request</body></html>');
      if (!rollYr) return new Response(new Uint8Array(await pdfOf(billText(now, fy))), { headers: { 'content-type': 'application/pdf' } });
      if (Number(rollYr) !== fy || fy === now || !opts.originals) return errorPage;
      return new Response(new Uint8Array(await pdfOf(billText(fy, fy))), { headers: { 'content-type': 'application/pdf' } });
    }
    return html('', 404);
  }) as typeof fetch;
  try { return await run(now); } finally { globalThis.fetch = real; }
}

const imperialProp = () => ({ id: ids.property, userId: '', address: '1200 Elm Grove Ln', city: 'Imperial', state: 'CA', zip: '92251', county: 'Imperial', apn: '012-345-678-000' });

test("each year keeps the bill mailed that year, not this year's reprint of it", { skip }, async () => {
  const { readTaxesDirect } = await import('../../src/services/propertyTaxLookup');
  await withCountySite({ originals: true }, async now => {
    const run = (await readTaxesDirect(imperialProp() as any, () => {}, async () => false))!;
    assert.equal(run.ok, true, run.error);
    const got = await Promise.all(run.bills!.map(async b => [b.taxYear, await headingOf(b.pdf)]));
    assert.deepEqual(got, [now, now - 1, now - 2].map(fy => [`${fy}-${fy + 1}`, `${fy}-${fy + 1}`]), 'each bill headed with its own year');
  });
  // No original to be had: the reprint headed with this year is not kept on an earlier year.
  await withCountySite({ originals: false }, async now => {
    const run = (await readTaxesDirect(imperialProp() as any, () => {}, async () => false))!;
    assert.deepEqual(run.bills!.map(b => b.taxYear), [`${now}-${now + 1}`]);
  });
});

test('a bill headed with another year is not put on a year', { skip }, async () => {
  const { saveBillPdfs } = await import('../../src/services/propertyTaxLookup');
  const { layoutText } = await import('../../src/services/pdfForms');
  const { LOOKUP_BILL_KEY } = await import('../../src/services/taxBillYears');
  const me = await api.db.user.findFirstOrThrow({ where: { clerkUserId: OWNER.clerkUserId } });
  const p = await api.db.property.create({ data: { userId: me.id, address: '1202 Elm Grove Ln', city: 'Imperial', state: 'CA', zip: '92251', county: 'Imperial', type: 'RESIDENTIAL_SINGLE' } });
  await api.db.taxAssessment.createMany({ data: [{ propertyId: p.id, taxYear: '2026-2027', annualTaxAmount: 500 }, { propertyId: p.id, taxYear: '2025-2026', annualTaxAmount: 500 }, { propertyId: p.id, taxYear: '2024-2025', annualTaxAmount: 500 }] });
  const stored: string[] = [];
  const put = await saveBillPdfs(me.id, p.id, [
    { taxYear: '2026-2027', pdf: await pdfOf(billText(2026, 2026)) },
    { taxYear: '2025-2026', pdf: await pdfOf(billText(2026, 2025)) }, // this year's reprint of 2025-26
    { taxYear: '2024-2025', pdf: await pdfOf('A picture of a page: no words') }, // names no year: the year asked stands
  ], { upload: async key => { stored.push(key); }, text: layoutText });
  assert.equal(put, 2);
  const rows = Object.fromEntries((await api.db.taxAssessment.findMany({ where: { propertyId: p.id } })).map(r => [r.taxYear, r.documentS3Key]));
  assert.match(rows['2026-2027'] ?? '', LOOKUP_BILL_KEY);
  assert.equal(rows['2025-2026'], null, 'the reprint headed 2026 - 2027 is not 2025-26\'s bill');
  assert.match(rows['2024-2025'] ?? '', LOOKUP_BILL_KEY);
  assert.equal(stored.length, 2);
});

test("bills a lookup put on the wrong year come off it; an owner's upload and a demo account's are left", { skip }, async () => {
  const { removeMisfiledLookupBills } = await import('../../src/services/taxBillYears');
  const { layoutText } = await import('../../src/services/pdfForms');
  const me = await api.db.user.findFirstOrThrow({ where: { clerkUserId: OWNER.clerkUserId } });
  const demo = await api.db.user.create({ data: { clerkUserId: 'user_demo_tax', email: 'demo-tax@example.com', fullName: 'Demo Owner', isDemo: true } as any });
  const p = await api.db.property.create({ data: { userId: me.id, address: '1204 Elm Grove Ln', city: 'Imperial', state: 'CA', zip: '92251', county: 'Imperial', type: 'RESIDENTIAL_SINGLE' } });
  const dp = await api.db.property.create({ data: { userId: demo.id, address: '1206 Elm Grove Ln', city: 'Imperial', state: 'CA', zip: '92251', county: 'Imperial', type: 'RESIDENTIAL_SINGLE' } });
  const key = (u: string, pid: string, name: string) => `${u}/taxes/${pid}/1766700000000_${name}`;
  const files: Record<string, Buffer> = {
    [key(me.id, p.id, 'county-bill-2026-2027.pdf')]: await pdfOf(billText(2026, 2026)),
    [key(me.id, p.id, 'county-bill-2025-2026.pdf')]: await pdfOf(billText(2026, 2025)),
    [key(me.id, p.id, 'county-bill-2024-2025.pdf')]: await pdfOf(billText(2024, 2024)),
    [key(me.id, p.id, 'my-scan.pdf')]: await pdfOf(billText(2026, 2023)),
    [key(demo.id, dp.id, 'county-bill-2025-2026.pdf')]: await pdfOf(billText(2026, 2025)),
  };
  await api.db.taxAssessment.createMany({ data: [
    { propertyId: p.id, taxYear: '2026-2027', annualTaxAmount: 500, documentS3Key: key(me.id, p.id, 'county-bill-2026-2027.pdf') },
    { propertyId: p.id, taxYear: '2025-2026', annualTaxAmount: 500, documentS3Key: key(me.id, p.id, 'county-bill-2025-2026.pdf') },
    { propertyId: p.id, taxYear: '2024-2025', annualTaxAmount: 500, documentS3Key: key(me.id, p.id, 'county-bill-2024-2025.pdf') },
    { propertyId: p.id, taxYear: '2023-2024', annualTaxAmount: 500, documentS3Key: key(me.id, p.id, 'my-scan.pdf') },
    { propertyId: p.id, taxYear: '2022-2023', annualTaxAmount: 500, documentS3Key: key(me.id, p.id, 'county-bill-2022-2023.pdf') }, // not in storage
    { propertyId: dp.id, taxYear: '2025-2026', annualTaxAmount: 500, documentS3Key: key(demo.id, dp.id, 'county-bill-2025-2026.pdf') },
  ] });
  const r = await removeMisfiledLookupBills({ download: async k => { if (!files[k]) throw new Error('NoSuchKey'); return files[k]; }, text: layoutText });
  assert.equal(r.removed, 1);
  assert.deepEqual(r.propertyIds, [p.id]);
  const rows = Object.fromEntries((await api.db.taxAssessment.findMany({ where: { propertyId: p.id } })).map(x => [x.taxYear, x.documentS3Key]));
  assert.equal(rows['2025-2026'], null, 'the reprint headed 2026 - 2027 comes off 2025-26');
  assert.ok(rows['2026-2027'] && rows['2024-2025'], 'bills headed with their own year stay');
  assert.ok(rows['2023-2024'], "the owner's own upload is never touched");
  assert.ok(rows['2022-2023'], 'one that cannot be read is left');
  const demoRow = await api.db.taxAssessment.findFirstOrThrow({ where: { propertyId: dp.id } });
  assert.ok(demoRow.documentS3Key, 'a demo account is left alone');
});
