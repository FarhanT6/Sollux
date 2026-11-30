/**
 * Late notices filed as bills, put back as the notices they are.
 *
 * Vista Irrigation District's late notice demands the last bill's unpaid balance plus a $20 late
 * payment penalty by a cut-off date, when "your water service will be discontinued". The penalty was
 * read as new charges, so the notice was filed as a bill (services/pdfImportService.ts
 * applyLateNoticeFromText now reads it as a notice). Each one on file became a month of its own: due
 * on the shut-off day ("Pay by Dec 2 to avoid a penalty"), its $20 compared with the last bill ("down
 * 96.6%"), its past due laid back onto bills already paid, and no shut-off alert.
 *
 * Each statement with no service period whose PDF reads as such a notice is taken off: anything filed
 * against it moves to the bill before, the late fees folded into the next bill are worked out again
 * without it, and the notice is tracked as a notice (services/noticeTracker.ts) — one whose cut-off
 * is still ahead alerts the owner as it should have; one long past is kept as history, closed. Bills
 * the owner edited are left. Run once over every account (`late-notices:v1`).
 */
import { db } from '../config/db';
import { downloadDocument } from './s3Service';
import pdfParse from '../lib/pdfParse';
import { applyLateNoticeFromText, applyPastDueNotice, type ExtractedBillData } from './pdfImportService';
import { recordNotice } from './noticeTracker';
import { settleCarriedFees } from './carriedFees';

const DAY = 86_400_000;

export interface NoticeRepairLine { statementId: string; utilityAccountId: string; statementDate: string; demanded: number; cutoff: string | null; open: boolean }

export async function repairNoticesFiledAsBills(opts: { userId?: string; textOf?: (pdfKey: string) => Promise<string>; today?: Date; quiet?: boolean } = {}): Promise<{ checked: number; converted: number; lines: NoticeRepairLine[] }> {
  const today = opts.today ?? new Date();
  const all = await db.statement.findMany({
    where: {
      pdfS3Key: { not: null }, isScheduled: false, isDownPayment: false,
      statementDate: { gte: new Date(today.getTime() - 800 * DAY) },
      ...(opts.userId ? { utilityAccount: { property: { userId: opts.userId } } } : {}),
    },
    orderBy: { statementDate: 'asc' },
    select: { id: true, utilityAccountId: true, statementDate: true, pdfS3Key: true, rawDataJson: true, billingPeriodStart: true, billingPeriodEnd: true, utilityAccount: { select: { property: { select: { userId: true, user: { select: { isDemo: true } } } } } } },
  });
  // Only what could be a notice is read: no service period, or a notice's own lines ("Ending Balance on Last
  // Bill", "Late Payment Penalty") or wording among its charges and alerts — the reader decides from the PDF.
  const looksLikeNotice = (raw: Record<string, unknown>) =>
    Object.keys((raw.chargeBreakdown as Record<string, unknown> | null) ?? {}).some(k => /ending\s+balance\s+on\s+last\s+bill|late\s+payment\s+penalty/i.test(k))
    || (Array.isArray(raw.alerts) && raw.alerts.some(a => typeof a === 'string' && /discontinu|late\s+notice/i.test(a)));
  const rows = all.filter(s => (!s.billingPeriodStart && !s.billingPeriodEnd)
    || looksLikeNotice((s.rawDataJson && typeof s.rawDataJson === 'object' && !Array.isArray(s.rawDataJson) ? s.rawDataJson : {}) as Record<string, unknown>));
  let checked = 0;
  const lines: NoticeRepairLine[] = [];
  const touched = new Set<string>();
  for (const s of rows) {
    const raw = (s.rawDataJson && typeof s.rawDataJson === 'object' && !Array.isArray(s.rawDataJson) ? s.rawDataJson : {}) as Record<string, unknown>;
    if (raw.ownerEditedAt) continue;
    let text = '';
    try { text = opts.textOf ? await opts.textOf(s.pdfS3Key!) : (await pdfParse(await downloadDocument(s.pdfS3Key!))).text ?? ''; } catch { continue; }
    checked++;
    const ex = {} as ExtractedBillData;
    applyLateNoticeFromText(ex, text);
    if (ex.documentKind !== 'past_due_notice' || ex.statedTotalDue == null) continue;
    if (!ex.statementDate) ex.statementDate = s.statementDate.toISOString().slice(0, 10);

    const before = await db.statement.findFirst({
      where: { utilityAccountId: s.utilityAccountId, id: { not: s.id }, statementDate: { lte: s.statementDate }, isScheduled: false },
      orderBy: { statementDate: 'desc' }, select: { id: true },
    });
    const to = before?.id ?? null;
    await db.$transaction([
      db.payment.updateMany({ where: { statementId: s.id }, data: { statementId: to } }),
      db.outgoingTransaction.updateMany({ where: { statementId: s.id }, data: { statementId: to } }),
      db.reimbursementAllocation.updateMany({ where: { statementId: s.id }, data: { statementId: to } }),
      db.reimbursementInvoiceLine.updateMany({ where: { statementId: s.id }, data: { statementId: null } }),
      db.statement.delete({ where: { id: s.id } }),
    ]);
    touched.add(s.utilityAccountId);

    // Tracked as the notice it is. A cut-off still ahead alerts the owner; one past is history.
    const cutoff = ex.penaltyDate ? new Date(`${ex.penaltyDate}T00:00:00Z`) : null;
    const open = !cutoff || cutoff.getTime() >= today.getTime() - DAY;
    // No email or text for history, for the demo, or when asked not to.
    const quiet = !open || !!opts.quiet || s.utilityAccount.property.user.isDemo;
    const notice = await recordNotice(s.utilityAccount.property.userId, s.utilityAccountId, ex, { pdfS3Key: s.pdfS3Key, source: 'reread', quiet }).catch(() => null);
    if (notice && !open && notice.status === 'OPEN') {
      await db.serviceNotice.update({ where: { id: notice.id }, data: { status: 'RESOLVED', resolvedAt: new Date(), resolvedReason: 'An earlier notice, filed as a bill before; its cut-off has passed' } });
    }
    if (open) await applyPastDueNotice(s.utilityAccountId, ex).catch(() => false);
    lines.push({ statementId: s.id, utilityAccountId: s.utilityAccountId, statementDate: s.statementDate.toISOString().slice(0, 10), demanded: ex.statedTotalDue, cutoff: ex.penaltyDate ?? null, open });
  }
  // The late fees folded into the next bill, worked out again without the notice in between.
  for (const id of touched) await settleCarriedFees(id).catch(() => null);
  return { checked, converted: lines.length, lines };
}
