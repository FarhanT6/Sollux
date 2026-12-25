/**
 * Where it went (services/moneyFlow.ts): what came in over a period or since a sum of money came in, what the regular
 * costs took and the one-time costs, and the one-time costs still to pay (planned, paid into the record they are).
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import { moneyFlow, addPlanned, updatePlanned, deletePlanned, payPlanned, FlowError } from '../services/moneyFlow';

const router = Router();
router.use(attachDbUser);

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fail = (res: any, next: any, err: unknown) => {
  if (err instanceof z.ZodError) return res.status(400).json({ error: 'Give the amount, the date and what it is for.' });
  if (err instanceof FlowError) return res.status(err.status).json({ error: err.message });
  next(err);
};

router.get('/', async (req, res, next) => {
  try {
    const from = day.parse(req.query.from);
    const to = day.parse(req.query.to);
    if (to < from) return res.status(400).json({ error: 'The end is before the start.' });
    res.json(await moneyFlow(req.dbUserId!, from, to, typeof req.query.start === 'string' ? req.query.start : null));
  } catch (err) { fail(res, next, err); }
});

const Planned = z.object({
  amount: z.number().positive(), dueDate: day, description: z.string().trim().min(1).max(300),
  category: z.string().max(40).nullable().optional(), propertyId: z.string().nullable().optional(), projectId: z.string().nullable().optional(),
  personal: z.boolean().optional(), payee: z.string().max(200).nullable().optional(),
});
router.post('/planned', async (req, res, next) => {
  try { res.status(201).json(await addPlanned(req.dbUserId!, Planned.parse(req.body))); } catch (err) { fail(res, next, err); }
});
router.patch('/planned/:id', async (req, res, next) => {
  try { res.json(await updatePlanned(req.dbUserId!, req.params.id, Planned.partial().parse(req.body))); } catch (err) { fail(res, next, err); }
});
router.delete('/planned/:id', async (req, res, next) => {
  try { await deletePlanned(req.dbUserId!, req.params.id); res.status(204).send(); } catch (err) { fail(res, next, err); }
});
router.post('/planned/:id/paid', async (req, res, next) => {
  try {
    const d = z.object({ date: day, amount: z.number().positive().optional(), method: z.string().max(60).nullable().optional() }).parse(req.body);
    res.json(await payPlanned(req.dbUserId!, req.params.id, d));
  } catch (err) { fail(res, next, err); }
});

export default router;
