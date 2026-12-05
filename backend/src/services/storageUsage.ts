/**
 * Files each account keeps (bill PDFs, documents, chat attachments), in bytes, for what storage costs
 * (services/costReport.ts). Read from the bucket itself — keys start with the owner's id — at most every
 * six hours; when the bucket cannot be listed, estimated from the files on record at an average size.
 */
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { bytesByTopFolder } from './s3Service';

const AVERAGE_FILE_BYTES = 350_000;
let cached: { at: number; value: Map<string, number> } | null = null;

export async function storageByAccount(): Promise<Map<string, number>> {
  if (cached && Date.now() - cached.at < 6 * 3600_000) return cached.value;
  let value: Map<string, number>;
  try {
    value = await bytesByTopFolder();
  } catch (err) {
    console.warn('[Storage] could not list the bucket, estimating:', err instanceof Error ? err.message : err);
    const rows = await db.$queryRaw<{ userId: string; n: number }[]>(Prisma.sql`
      SELECT p."userId", count(*)::int AS n FROM statements s JOIN utility_accounts a ON a.id = s."utilityAccountId" JOIN properties p ON p.id = a."propertyId"
      WHERE s."pdfS3Key" IS NOT NULL GROUP BY p."userId"`).catch(() => []);
    value = new Map(rows.map(r => [r.userId, Number(r.n) * AVERAGE_FILE_BYTES]));
  }
  cached = { at: Date.now(), value };
  return value;
}
