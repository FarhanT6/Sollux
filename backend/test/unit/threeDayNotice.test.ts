/**
 * The 3-day notice: months owed on the lease's due day, this month only once it is late, nothing over a
 * year old; the premises and file name as the form has them; and both documents filled in with every
 * field. Made-up tenants, address and amounts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { PDFDocument } from 'pdf-lib';
import { noticeLines, premisesOf, noticeFileName, noticeTotal, type NoticeContent } from '../../src/lib/threeDayNotice';
import { noticePdf, noticeDocx } from '../../src/services/noticeDocuments';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

test('back rent by month on the due day, oldest month partly paid; this month left out until it is late', () => {
  const lease = { rentAmount: 2000, startDate: d('2025-01-01'), arrearsBalance: 7500, arrearsCaughtUpThrough: d('2026-11-01'), rentDueDay: 15, lateFeeGraceDays: 0 };
  const r = noticeLines({ lease, thisMonthOwed: 2000, today: '2026-12-04' });
  assert.deepEqual(r.lines, [
    { amount: 1500, dueDate: '2026-08-15' },
    { amount: 2000, dueDate: '2026-09-15' },
    { amount: 2000, dueDate: '2026-10-15' },
    { amount: 2000, dueDate: '2026-11-15' },
  ]);
  assert.equal(noticeTotal(r.lines), 7500);
  // After the 15th (no grace) December is late, and on the notice.
  const later = noticeLines({ lease, thisMonthOwed: 2000, today: '2026-12-16' });
  assert.deepEqual(later.lines.at(-1), { amount: 2000, dueDate: '2026-12-15' });
});

test('rent due more than a year before the notice is left out and counted', () => {
  const lease = { rentAmount: 1000, startDate: d('2024-01-01'), arrearsBalance: 15000, arrearsCaughtUpThrough: d('2026-11-01'), rentDueDay: 1, lateFeeGraceDays: 3 };
  const r = noticeLines({ lease, thisMonthOwed: 0, today: '2026-12-04' });
  // A notice dated December 4 reaches back to December 4 a year before: December 1 is outside it.
  assert.equal(r.lines[0].dueDate, '2026-01-01');
  assert.equal(noticeTotal(r.lines), 11000);
  assert.equal(r.leftOut, 4000);
});

test('premises: the unit only where the property has several; the county spelled out once', () => {
  const p = { address: '1200 Elm Grove Ln', city: 'Carlsbad', state: 'CA', zip: '92008', county: 'San Diego' };
  assert.equal(premisesOf(p, { label: '2', several: false }), '1200 Elm Grove Ln, Carlsbad, CA 92008, San Diego County');
  assert.equal(premisesOf({ ...p, county: 'San Diego County' }, { label: '2', several: true }), '1200 Elm Grove Ln, Unit 2, Carlsbad, CA 92008, San Diego County');
  assert.equal(premisesOf(p, { label: 'Apt B', several: true }), '1200 Elm Grove Ln, Apt B, Carlsbad, CA 92008, San Diego County');
});

const content: NoticeContent = {
  to: 'Jamie Sample, Alex Example', premises: '1200 Elm Grove Ln, Carlsbad, CA 92008, San Diego County',
  lines: [{ amount: 1500, dueDate: '2026-10-15' }, { amount: 2000, dueDate: '2026-11-15' }],
  noticeDate: '2026-12-04', signer: 'Pat Owner',
  payable: { name: 'Pat Owner', phone: '(555) 123-4567', address: '100 Main St, Oceanside, CA 92054', email: 'owner@example.com', hours: 'Monday through Friday from 9:00 AM - 5:00 PM' },
};

test('file name as the form names it', () => {
  assert.equal(noticeFileName(content), 'Sample_3 Day Notice to Pay Rent or Quit_1200ElmGroveLn_12_4_26');
});

test('the PDF is one letter page, its title the form’s file name', async () => {
  const pdf = await PDFDocument.load(await noticePdf(content));
  assert.equal(pdf.getPageCount(), 1);
  assert.deepEqual(pdf.getPage(0).getSize(), { width: 612, height: 792 });
  assert.equal(pdf.getTitle(), 'Sample_3 Day Notice to Pay Rent or Quit_1200ElmGroveLn_12_4_26');
});

test('a notice too long for one page goes on to a second', async () => {
  const lines = Array.from({ length: 36 }, (_, i) => ({ amount: 1000, dueDate: `20${24 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01` }));
  const pdf = await PDFDocument.load(await noticePdf({ ...content, lines }));
  assert.equal(pdf.getPageCount(), 2);
});

test('the Word file is the form with every field filled in, and no Zelle section without an email', async () => {
  const zip = await JSZip.loadAsync(await noticeDocx(content));
  const doc = await zip.file('word/document.xml')!.async('string');
  assert.ok(!doc.includes('{{'), 'no field left unfilled');
  for (const s of ['TO___Jamie Sample, Alex Example___', '1200 Elm Grove Ln, Carlsbad', '1500.00', 'October 15, 2026', '$3,500.00', 'December 4, 2026', '_________________Pat Owner', '(555) 123-4567', 'Monday through Friday', 'Zelle to Pat Owner at ']) {
    assert.ok(doc.includes(s), s);
  }
  assert.ok(zip.file('word/styles.xml') && zip.file('word/footer1.xml') && zip.file('[Content_Types].xml'));
  const rels = await zip.file('word/_rels/document.xml.rels')!.async('string');
  assert.ok(rels.includes('mailto:owner@example.com'));

  const noEmail = await JSZip.loadAsync(await noticeDocx({ ...content, payable: { ...content.payable, email: '' } }));
  const doc2 = await noEmail.file('word/document.xml')!.async('string');
  assert.ok(!doc2.includes('BY ELECTRONIC FUNDS TRANSFER') && doc2.includes('BY MAIL:'));
});
