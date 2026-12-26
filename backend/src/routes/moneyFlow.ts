/**
 * Where it went (services/moneyFlow.ts): what came in over a period or since a sum of money came in, what the regular
 * costs took and the one-time costs, and the one-time costs still to pay (planned, paid into the record they are).
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import { moneyFlow, moneyByMonth, addPlanned, updatePlanned, deletePlanned, payPlanned, FlowError } from '../services/moneyFlow';
import { bankTrail, isThisRecord, labelBankLines, notThisRecord, setLeftOut, BankCheckError } from '../services/bankTrail';

const router = Router();
router.use(attachDbUser);

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fail = (res: any, next: any, err: unknown) => {
  if (err instanceof z.ZodError) return res.status(400).json({ error: 'Give the amount, the date and what it is for.' });
  if (err instanceof FlowError || err instanceof BankCheckError) return res.status(err.status).json({ error: err.message });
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

// The bank check: each connected account's balance at the start and end, and every line placed (services/bankTrail.ts).
router.get('/bank', async (req, res, next) => {
  try {
    const from = day.parse(req.query.from);
    const to = day.parse(req.query.to);
    if (to < from) return res.status(400).json({ error: 'The end is before the start.' });
    res.json(await bankTrail(req.dbUserId!, from, to, { refresh: req.query.refresh === '1' }));
  } catch (err) { fail(res, next, err); }
});

// What the owner says a bank line was — one, or several ticked together.
const Label = z.object({ kind: z.string().max(60).nullable().optional(), note: z.string().max(300).nullable().optional(), all: z.boolean().nullable().optional(), projectId: z.string().nullable().optional() });
router.patch('/bank-lines/:id', async (req, res, next) => {
  try {
    const n = await labelBankLines(req.dbUserId!, [req.params.id], Label.parse(req.body));
    if (!n) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true });
  } catch (err) { fail(res, next, err); }
});
router.post('/bank-lines/label', async (req, res, next) => {
  try {
    const { ids, ...d } = Label.extend({ ids: z.array(z.string()).min(1).max(500) }).parse(req.body);
    res.json({ labelled: await labelBankLines(req.dbUserId!, ids, d) });
  } catch (err) { fail(res, next, err); }
});
// A line matched to a record it is not; takeOff also removes the loan payment Sollux logged from it, and keep says it is that payment after all.
router.post('/bank-lines/:id/not-record', async (req, res, next) => {
  try {
    const d = z.object({ ref: z.string().min(3).max(120), takeOff: z.boolean().optional(), keep: z.boolean().optional() }).parse(req.body);
    const r = d.keep ? await isThisRecord(req.dbUserId!, req.params.id, d.ref) : await notThisRecord(req.dbUserId!, req.params.id, d.ref, d.takeOff);
    if (!r) return res.status(404).json({ error: 'Not found.' });
    res.json(r);
  } catch (err) { fail(res, next, err); }
});
// Leave an account out of the bank check, or put it back.
router.put('/bank-accounts/:id/left-out', async (req, res, next) => {
  try {
    const { leftOut } = z.object({ leftOut: z.boolean() }).parse(req.body);
    const r = await setLeftOut(req.dbUserId!, req.params.id, leftOut);
    if (!r) return res.status(404).json({ error: 'Account not found.' });
    res.json(r);
  } catch (err) { fail(res, next, err); }
});

// Paid each month: utilities, insurance, card payments, loans… by month, from the records and the bank.
router.get('/months', async (req, res, next) => {
  try {
    const count = Math.round(Number(req.query.months ?? 6)) || 6;
    res.json(await moneyByMonth(req.dbUserId!, count, typeof req.query.through === 'string' ? req.query.through : null));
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
