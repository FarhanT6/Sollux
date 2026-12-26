/**
 * Shut-off, past-due and cancellation notices (services/noticeTracker.ts).
 *
 * GET  /api/service-notices?status=OPEN|RESOLVED|ALL   — newest cut-off first
 * POST /api/service-notices/:id/resolve { reason? }    — the owner says it is handled
 * POST /api/service-notices/:id/reopen
 * PATCH /api/service-notices/:id { utilityAccountId }  — match an unmatched notice to its account
 * GET  /api/service-notices/:id/pdf                    — the notice itself (signed link)
 *
 * Each notice comes with what it is about (lib/noticeFacts.ts): the kind of debt (a mortgage, a student loan,
 * a card, HOA dues, property tax, a policy, a utility), since when the account has been past due, and
 * whether the sender read is the owner's own name or company (`fromYou`) — the addressee read as the sender,
 * or the owner's own paper — so it is said the way that debt works and opens to what it says.
 */
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { clearNoticeAlert, resolveIfPaid, coveringPlan, retireReplaced, REOPENED } from '../services/noticeTracker';
import { downPaymentDue } from '../lib/planDownPayment';
import { noticeAccountKind, pastDueSince, ownSender } from '../lib/noticeFacts';
import { getSignedDocumentUrl } from '../services/s3Service';

const router = Router();
router.use(attachDbUser);

router.get('/', async (req, res, next) => {
  try {
    const status = String(req.query.status ?? 'OPEN').toUpperCase();
    // An account's older notice goes once a newer one has replaced it: only the newest is listed.
    await retireReplaced(req.dbUserId!).catch(() => 0);
    const notices = await db.serviceNotice.findMany({
      where: { userId: req.dbUserId!, ...(status === 'ALL' ? {} : { status }) },
      orderBy: [{ cutoffDate: 'asc' }, { noticeDate: 'desc' }],
      take: 200,
    });
    const ids = [...new Set(notices.map(n => n.utilityAccountId).filter((x): x is string => !!x))];
    const accounts = await db.utilityAccount.findMany({
      where: { id: { in: ids }, property: { userId: req.dbUserId! } },
      select: {
        id: true, providerName: true, propertyId: true, category: true, serviceLabel: true, property: { select: { address: true, nickname: true } },
        loan: { select: { loanType: true } },
        statements: { orderBy: { statementDate: 'desc' }, take: 24, select: { dueDate: true, amountDue: true, trueUpDeferred: true, pastDueCarried: true } },
      },
    });
    const byId = new Map(accounts.map(a => [a.id, a]));
    // The owner's own names, for a sender read that is really them.
    const [me, props] = await Promise.all([
      db.user.findUnique({ where: { id: req.dbUserId! }, select: { fullName: true, rentPayableToJson: true } }),
      db.property.findMany({ where: { userId: req.dbUserId! }, select: { id: true, address: true, nickname: true, ownerEntity: true } }),
    ]);
    const owner = {
      fullName: me?.fullName ?? null, payableTo: (me?.rentPayableToJson as { name?: string } | null)?.name ?? null,
      properties: props.map(p => ({ id: p.id, label: p.nickname || p.address, address: p.address, ownerEntity: p.ownerEntity })),
    };
    // An open notice answered by an arrangement whose down payment is still due: paying that keeps service on.
    const arrangement = new Map<string, { madeOn: Date; downPayment: { amount: number; due: string } | null }>();
    for (const n of notices) {
      if (n.status !== 'OPEN') continue;
      const plan = await coveringPlan(n);
      if (plan) arrangement.set(n.id, { madeOn: plan.startDate, downPayment: downPaymentDue(plan) });
    }
    res.json(notices.map(n => {
      const a = n.utilityAccountId ? byId.get(n.utilityAccountId) : null;
      const since = a ? pastDueSince(a.statements.map(s => ({ dueDate: s.dueDate, amountDue: s.amountDue == null ? null : Number(s.amountDue), trueUpDeferred: s.trueUpDeferred == null ? null : Number(s.trueUpDeferred), pastDueCarried: s.pastDueCarried == null ? null : Number(s.pastDueCarried) }))) : null;
      return {
        accountKind: noticeAccountKind(a ? { category: a.category, providerName: a.providerName, serviceLabel: a.serviceLabel, loanType: a.loan?.loanType ?? null } : null),
        pastDueSince: since ? since.toISOString().slice(0, 10) : null,
        // The sender read is the owner: on a notice not matched to an account (a matched one is named by its account).
        fromYou: a ? null : ownSender(n.provider, owner),
        hasPdf: !!n.pdfS3Key, source: n.source,
        arrangement: arrangement.get(n.id) ?? null,
        id: n.id, kind: n.kind, status: n.status, provider: a?.providerName ?? n.provider, accountLast4: n.accountLast4,
        utilityAccountId: a ? n.utilityAccountId : null, propertyId: a?.propertyId ?? null, property: a ? (a.property.nickname || a.property.address) : null,
        noticeDate: n.noticeDate, cutoffDate: n.cutoffDate, amountDemanded: n.amountDemanded == null ? null : Number(n.amountDemanded),
        summary: n.summary, resolvedAt: n.resolvedAt, resolvedReason: n.resolvedReason,
      };
    }));
  } catch (err) { next(err); }
});

async function owned(id: string, userId: string) {
  return db.serviceNotice.findFirst({ where: { id, userId } });
}

router.get('/:id/pdf', async (req, res, next) => {
  try {
    const n = await owned(req.params.id, req.dbUserId!);
    if (!n?.pdfS3Key) return res.status(404).json({ error: 'No copy of this notice was kept.' });
    res.json({ url: await getSignedDocumentUrl(n.pdfS3Key) });
  } catch (err) { next(err); }
});

router.post('/:id/resolve', async (req, res, next) => {
  try {
    const n = await owned(req.params.id, req.dbUserId!);
    if (!n) return res.status(404).json({ error: 'Not found' });
    const { reason } = z.object({ reason: z.string().max(200).optional() }).parse(req.body ?? {});
    await db.serviceNotice.update({ where: { id: n.id }, data: { status: 'RESOLVED', resolvedAt: new Date(), resolvedReason: reason || 'Marked resolved' } });
    await clearNoticeAlert(n.id);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.post('/:id/reopen', async (req, res, next) => {
  try {
    const n = await owned(req.params.id, req.dbUserId!);
    if (!n) return res.status(404).json({ error: 'Not found' });
    await db.serviceNotice.update({ where: { id: n.id }, data: { status: 'OPEN', resolvedAt: null, resolvedReason: REOPENED } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const n = await owned(req.params.id, req.dbUserId!);
    if (!n) return res.status(404).json({ error: 'Not found' });
    const { utilityAccountId } = z.object({ utilityAccountId: z.string() }).parse(req.body);
    const acct = await db.utilityAccount.findFirst({ where: { id: utilityAccountId, property: { userId: req.dbUserId! } }, select: { id: true } });
    if (!acct) return res.status(404).json({ error: 'Account not found' });
    await db.serviceNotice.update({ where: { id: n.id }, data: { utilityAccountId } });
    await resolveIfPaid(n.id);
    await retireReplaced(req.dbUserId!);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

export default router;
