/**
 * Bank deposits of several checks, read from the bank's deposit details page
 * (services/bankDeposit.ts): read → review → record, and undo.
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import { detectContentType } from '../services/s3Service';
import { readDepositPages, draftDeposit, recordDeposit, undoDeposit } from '../services/bankDeposit';
import { waitingDeposits, recordWaitingDeposit, scanRecentDepositsSoon } from '../services/checkDeposits';
import { db } from '../config/db';
import { returnedDeposits, matchReturnedDeposit, ignoreReturnedDeposit, BounceError } from '../services/bouncedRent';

const router = Router();
router.use(attachDbUser);

// POST /api/deposits/read { files: [{ fileData (base64), filename }] } — the deposit read and matched; nothing saved.
router.post('/read', async (req, res, next) => {
  try {
    const { files } = z.object({ files: z.array(z.object({ fileData: z.string().min(1), filename: z.string().max(200).default('deposit.png') })).min(1).max(10) }).parse(req.body);
    const bufs = files.map(f => ({ buf: Buffer.from(f.fileData, 'base64'), name: f.filename }));
    if (bufs.reduce((s, f) => s + f.buf.length, 0) > 20 * 1024 * 1024) return res.status(400).json({ error: 'Those files are over 20 MB together — send fewer or smaller screenshots.' });
    for (const f of bufs) {
      if (!/^(application\/pdf|image\/)/.test(detectContentType(f.buf, f.name))) return res.status(400).json({ error: `${f.name}: send screenshots or a PDF of the deposit details.` });
    }
    const read = await readDepositPages(bufs);
    if (!read.checks.length) return res.status(422).json({ error: 'No checks could be read from those pages. Open each check on the bank\'s page so its amount shows, and try again.' });
    res.json(await draftDeposit(req.dbUserId!, read));
  } catch (err: any) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

const RecordSchema = z.object({
  bankAccountId: z.string().min(1), postDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), total: z.number(),
  checks: z.array(z.object({
    leaseId: z.string().min(1), amount: z.number().positive(), month: z.string(), rent: z.number(), utilities: z.number(),
    payer: z.string().nullable().optional(), checkNumber: z.string().nullable().optional(), memo: z.string().nullable().optional(),
  })).min(1).max(60),
});

// POST /api/deposits/record — the checks the owner kept, as rent and utility payments.
router.post('/record', async (req, res, next) => {
  try {
    res.json(await recordDeposit(req.dbUserId!, RecordSchema.parse(req.body)));
  } catch (err: any) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// POST /api/deposits/undo { key } — a recorded deposit's payments removed.
router.post('/undo', async (req, res, next) => {
  try {
    const { key } = z.object({ key: z.string().min(1) }).parse(req.body);
    res.json({ removed: await undoDeposit(req.dbUserId!, key) });
  } catch (err: any) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// GET /api/deposits/waiting — check deposits the bank feed showed, each with the tenants whose checks make its total
// (services/checkDeposits.ts), and the ones logged on their own lately. The last 60 days are read once a day.
router.get('/waiting', async (req, res, next) => {
  try {
    await scanRecentDepositsSoon(req.dbUserId!).catch(err => console.warn('[CheckDeposits] scan:', err instanceof Error ? err.message : err));
    res.json(await waitingDeposits(req.dbUserId!));
  } catch (err) { next(err); }
});

// POST /api/deposits/waiting/scan — look at the bank's last 60 days again now.
router.post('/waiting/scan', async (req, res, next) => {
  try {
    const found = await scanRecentDepositsSoon(req.dbUserId!, true);
    res.json({ found, ...(await waitingDeposits(req.dbUserId!)) });
  } catch (err) { next(err); }
});

// POST /api/deposits/waiting/:id/record { checks } — record it as these tenants' checks (Sollux's answer, or changed).
router.post('/waiting/:id/record', async (req, res, next) => {
  try {
    const { checks } = z.object({ checks: z.array(z.object({ leaseId: z.string().min(1), amount: z.number().positive(), month: z.string().regex(/^\d{4}-\d{2}$/), rent: z.number().min(0), utilities: z.number().min(0) })).min(1).max(60) }).parse(req.body);
    res.json(await recordWaitingDeposit(req.dbUserId!, req.params.id, checks));
  } catch (err: any) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// POST /api/deposits/waiting/:id/ignore — not tenants' rent (or already logged by hand): off the list.
router.post('/waiting/:id/ignore', async (req, res, next) => {
  try {
    const row = await db.incomingTransaction.findFirst({ where: { id: req.params.id, userId: req.dbUserId!, channel: 'DEPOSIT', status: 'DEPOSIT' } });
    if (!row) return res.status(404).json({ error: 'Deposit not found' });
    await db.incomingTransaction.update({ where: { id: row.id }, data: { status: 'IGNORED', reviewNote: 'Not tenants\' rent, or logged by hand' } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Checks the bank says came back (its returned-item email or line, services/bouncedRent.ts): those waiting for the owner
// to say whose payment each was, with what each could be, and the ones tied lately.
router.get('/returned', async (req, res, next) => {
  try { res.json(await returnedDeposits(req.dbUserId!)); } catch (err) { next(err); }
});
router.post('/returned/:id/match', async (req, res, next) => {
  try {
    const body = z.object({ paymentIds: z.array(z.string()).min(1).max(12), tenantFee: z.number().min(0).max(1000).optional().nullable() }).parse(req.body ?? {});
    const b = await matchReturnedDeposit(req.dbUserId!, req.params.id, body.paymentIds, { tenantFee: body.tenantFee ?? null });
    res.status(201).json({ id: b.id });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: 'Pick the payment it was.' });
    if (err instanceof BounceError) return res.status(400).json({ error: err.message });
    next(err);
  }
});
router.post('/returned/:id/ignore', async (req, res, next) => {
  try {
    if (!(await ignoreReturnedDeposit(req.dbUserId!, req.params.id))) return res.status(404).json({ error: 'Not found' });
    res.status(204).send();
  } catch (err) { next(err); }
});

export default router;
