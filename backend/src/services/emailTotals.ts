/**
 * A bill known only from its email: "Your statement is ready — amount due $4,000.00". The email
 * gives the total asked, not what this bill added; read as this bill's own charge, an HOA's
 * monthly assessment showed as a $4,000 bill because the balance before it was unpaid.
 *
 * What was carried in is the bill before's total less what was paid since; the rest is this
 * bill's charge. Only when the bill before printed its total, something of it is still unpaid,
 * and the email states no carried balance or separate charge of its own. The statement itself
 * replaces these figures when it comes.
 */
import { db } from '../config/db';
import type { ExtractedBillData } from './pdfImportService';

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const asNum = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** The bill before `date` on the account, its printed total, and what was paid between the two. */
export async function carriedInto(utilityAccountId: string, date: Date, excludeId?: string): Promise<{ carried: number; prevTotal: number; paid: number } | null> {
  const prev = await db.statement.findFirst({
    where: { utilityAccountId, isDownPayment: false, isScheduled: false, statementDate: { lt: date, gte: new Date(date.getTime() - 75 * DAY) }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    orderBy: { statementDate: 'desc' },
    select: { statementDate: true, amountDue: true, pastDueCarried: true, rawDataJson: true },
  });
  if (!prev) return null;
  const raw = (prev.rawDataJson && typeof prev.rawDataJson === 'object' ? prev.rawDataJson : {}) as Record<string, unknown>;
  const prevTotal = asNum(raw.statedTotalDue) ?? (prev.amountDue != null ? r2(Number(prev.amountDue) + Number(prev.pastDueCarried ?? 0)) : null);
  if (prevTotal == null || prevTotal <= 0) return null;
  const pays = await db.payment.aggregate({
    where: { utilityAccountId, status: { in: ['PAID', 'PARTIAL'] }, paymentDate: { gt: prev.statementDate, lte: date } },
    _sum: { amount: true },
  });
  const paid = Number(pays._sum.amount ?? 0);
  return { carried: r2(prevTotal - paid), prevTotal, paid };
}

/** Before an email's bill is saved: split its total into what was carried and this bill's charge. */
export async function splitEmailTotal(utilityAccountId: string, ex: ExtractedBillData): Promise<void> {
  if (!ex.fromEmailBody) return;
  if (ex.previousBalance != null && Math.abs(ex.previousBalance) > 0.005) return;
  const total = ex.statedTotalDue ?? ex.amountDue;
  if (total == null || total <= 0.5) return;
  if (ex.currentCharges != null && Math.abs(ex.currentCharges - total) > 0.01) return;
  const date = ex.statementDate ? new Date(`${ex.statementDate.slice(0, 10)}T00:00:00Z`) : new Date();
  const c = await carriedInto(utilityAccountId, date);
  if (!c || c.carried <= 0.5) return;
  const charge = r2(total - c.carried);
  if (charge <= 0.5) return;
  ex.previousBalance = c.carried;
  ex.currentCharges = charge;
  ex.amountDue = charge;
  ex.statedTotalDue = total;
}

/**
 * Email bills saved as their whole total, split the same way (oldest first, so each reads the one before
 * as fixed) — and ones already split, again, when the bill before has changed since (read again from its
 * PDF, a missing bill added): a hauler's November email was split against a September bill misread as
 * $210.50 due, so it went in as $6.00 charged and $210.50 carried; with September read right ($105.25)
 * it is $111.25 charged and $105.25 carried. A split that no longer finds anything carried is undone.
 */
export async function repairEmailTotals(accountIds?: string[]): Promise<number> {
  const rows = await db.statement.findMany({
    where: {
      isDownPayment: false, isScheduled: false, pdfS3Key: null, rawDataJson: { path: ['emailNotice'], equals: true },
      OR: [{ pastDueCarried: null }, { rawDataJson: { path: ['splitFromEmailTotal'], equals: true } }],
      ...(accountIds ? { utilityAccountId: { in: accountIds } } : {}),
    },
    orderBy: { statementDate: 'asc' },
    select: { id: true, utilityAccountId: true, statementDate: true, amountDue: true, pastDueCarried: true, rawDataJson: true },
  });
  let fixed = 0;
  for (const s of rows) {
    const raw = (s.rawDataJson ?? {}) as Record<string, unknown>;
    if (raw.ownerEditedAt) continue;
    const split = raw.splitFromEmailTotal === true;
    const total = asNum(raw.statedTotalDue) ?? (split ? null : asNum(s.amountDue));
    if (total == null || total <= 0.5) continue;
    if (!split) {
      if (Math.abs(Number(s.amountDue ?? 0) - total) > 0.01) continue;
      if (asNum(raw.previousBalance) != null && Math.abs(asNum(raw.previousBalance)!) > 0.005) continue;
    }
    const c = await carriedInto(s.utilityAccountId, s.statementDate, s.id);
    const carried = c && c.carried > 0.5 && total - c.carried > 0.5 ? c.carried : null;
    if (carried == null) {
      if (!split) continue;
      // Nothing carried any more: the email's total is this bill's own.
      await db.statement.update({
        where: { id: s.id },
        data: {
          amountDue: total, chargesExcludingFees: total, pastDueCarried: null, balance: total,
          rawDataJson: { ...raw, statedTotalDue: total, previousBalance: null, currentCharges: total, pastDue: undefined, totalDue: total, splitFromEmailTotal: undefined },
        },
      });
      fixed++;
      continue;
    }
    const charge = r2(total - carried);
    if (split && Math.abs(Number(s.pastDueCarried ?? 0) - carried) < 0.01 && Math.abs(Number(s.amountDue ?? 0) - charge) < 0.01) continue;
    await db.statement.update({
      where: { id: s.id },
      data: {
        amountDue: charge, chargesExcludingFees: charge, pastDueCarried: carried, balance: total,
        rawDataJson: { ...raw, statedTotalDue: total, previousBalance: carried, currentCharges: charge, pastDue: carried, totalDue: total, splitFromEmailTotal: true },
      },
    });
    fixed++;
  }
  return fixed;
}
