/**
 * Tax bill PDFs a lookup put on a year they are not for. Imperial County's lookup (MPTS) asked for each earlier year's
 * bill without its roll year, and for a year left unpaid the county sent this year's reprint of it, headed "2026 - 2027
 * PROPERTY TAX BILL": every earlier year's Bill opened a bill headed 2026 - 2027, not the statement mailed that year.
 * Lookups now ask for each year's original and keep only a bill headed with its year (saveBillPdfs, readTaxesDirect);
 * this takes the ones already kept off their years, so the next lookup puts the originals there.
 *
 * Only bills a lookup saved (saveBillPdfs' file name), never one the owner uploaded; a bill whose heading names no
 * year, or that cannot be read, is left. The file stays in storage, off the year.
 */
import { db } from '../config/db';
import { downloadDocument } from './s3Service';
import { billYearOf, sameTaxYear } from '../lib/taxLookupReport';

/** A file name saveBillPdfs gives: `<userId>/taxes/<propertyId>/<ms>_county-bill-<year>.pdf`. */
export const LOOKUP_BILL_KEY = /\/taxes\/[^/]+\/\d{10,}_county-bill-[0-9A-Za-z_-]+\.pdf$/;

export interface BillYearRepair { checked: number; removed: number; unreadable: number; propertyIds: string[] }

export async function removeMisfiledLookupBills(io: { download: (key: string) => Promise<Buffer>; text: (pdf: Buffer) => Promise<string> } = {
  download: downloadDocument,
  text: async pdf => (await import('./pdfForms')).layoutText(pdf),
}): Promise<BillYearRepair> {
  const rows = await db.taxAssessment.findMany({
    where: { documentS3Key: { contains: '_county-bill-' }, property: { user: { isDemo: false } } },
    select: { id: true, propertyId: true, taxYear: true, documentS3Key: true },
  });
  const out: BillYearRepair = { checked: 0, removed: 0, unreadable: 0, propertyIds: [] };
  for (const r of rows) {
    if (!r.documentS3Key || !LOOKUP_BILL_KEY.test(r.documentS3Key)) continue;
    out.checked++;
    const text = await io.download(r.documentS3Key).then(io.text).catch(() => null);
    if (text == null) { out.unreadable++; continue; }
    const named = billYearOf(text);
    if (!named || sameTaxYear(named, r.taxYear)) continue;
    await db.taxAssessment.update({ where: { id: r.id }, data: { documentS3Key: null } });
    console.log(`[TaxBills] ${r.propertyId}: the ${r.taxYear} bill was headed ${named} — taken off the year`);
    out.removed++;
    if (!out.propertyIds.includes(r.propertyId)) out.propertyIds.push(r.propertyId);
  }
  return out;
}
