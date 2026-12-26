/**
 * An eviction followed from the tenant (services/evictions.ts): GET a lease's, start one, do its steps, end it another
 * way or take the ending back. Its papers go through the legal matter's documents (routes/legal.ts), tagged by step.
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import { evictionOf, startEviction, setStep, closeEviction, reopenEviction, EvictionError, ENDINGS, type Ending } from '../services/evictions';
import { EVICTION_STEP_KEYS } from '../lib/eviction';

const router = Router();
router.use(attachDbUser);

const fail = (res: any, next: any, err: unknown) => {
  if (err instanceof z.ZodError) return res.status(400).json({ error: 'Give the date (and any amount as a number).' });
  if (err instanceof EvictionError) return res.status(400).json({ error: err.message });
  next(err);
};

router.get('/lease/:leaseId', async (req, res, next) => {
  try {
    const e = await evictionOf(req.dbUserId!, req.params.leaseId);
    if (!e) return res.status(404).json({ error: 'Lease not found' });
    res.json(e);
  } catch (err) { fail(res, next, err); }
});

router.post('/lease/:leaseId/start', async (req, res, next) => {
  try {
    await startEviction(req.dbUserId!, req.params.leaseId);
    res.status(201).json(await evictionOf(req.dbUserId!, req.params.leaseId));
  } catch (err) { fail(res, next, err); }
});

router.post('/:matterId/steps/:step', async (req, res, next) => {
  try {
    const step = z.enum(EVICTION_STEP_KEYS).parse(req.params.step);
    const body = z.object({
      date: z.string().default(''), notes: z.string().max(2000).optional().nullable(), outcome: z.string().max(500).optional().nullable(),
      done: z.boolean().optional(), clear: z.boolean().optional(), amount: z.number().min(0).max(10_000_000).optional().nullable(),
      court: z.string().max(200).optional().nullable(), caseNumber: z.string().max(100).optional().nullable(),
    }).parse(req.body ?? {});
    await setStep(req.dbUserId!, req.params.matterId, step, body);
    res.json({ ok: true });
  } catch (err) { fail(res, next, err); }
});

router.post('/:matterId/close', async (req, res, next) => {
  try {
    const body = z.object({ how: z.enum(Object.keys(ENDINGS) as [Ending, ...Ending[]]), date: z.string(), notes: z.string().max(500).optional().nullable() }).parse(req.body ?? {});
    await closeEviction(req.dbUserId!, req.params.matterId, body.how, body.date, body.notes);
    res.json({ ok: true });
  } catch (err) { fail(res, next, err); }
});

router.post('/:matterId/reopen', async (req, res, next) => {
  try { await reopenEviction(req.dbUserId!, req.params.matterId); res.json({ ok: true }); } catch (err) { fail(res, next, err); }
});

export default router;
