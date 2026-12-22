import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import { buildPayPlan } from '../lib/payPlan';
import { settlePending } from '../services/pendingMoney';

const router = Router();
router.use(attachDbUser);

// GET /api/pay-plan?days=14&cushion=500&utilities=1
router.get('/', async (req, res, next) => {
  try {
    const days = req.query.days != null ? Number(req.query.days) : undefined;
    const cushion = req.query.cushion != null ? Number(req.query.cushion) : undefined;
    const utilities = req.query.utilities == null ? true : req.query.utilities !== '0';
    // Payments the bank has surely taken by now are not held out of the balances.
    await settlePending(req.dbUserId!);
    const plan = await buildPayPlan(req.dbUserId!, {
      horizonDays: Number.isFinite(days) ? days : undefined,
      cushion: Number.isFinite(cushion) ? cushion : undefined,
      includeUtilities: utilities,
    });
    res.json(plan);
  } catch (err) { next(err); }
});

// POST /api/pay-plan/loans { loans: [{ loanId, amount, dueDate }], choices?: [{ payment, account }], cushion? }
// (no loans: just the accounts, when every payment picked is paid from cash or an app)
// Where to pay exactly these loan payments from (Loans → select several → Review and pay): each from one
// account, deposits of cash and checks on hand or a transfer where an account comes up short.
router.post('/loans', async (req, res, next) => {
  try {
    const d = z.object({
      loans: z.array(z.object({ loanId: z.string(), amount: z.number().min(0), dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}/) })).max(100),
      choices: z.array(z.object({ payment: z.string().max(200), account: z.string().max(200) })).max(100).optional(),
      cushion: z.number().min(0).optional(),
      fundsHeld: z.record(z.string().max(40), z.number().min(0)).optional(),
    }).parse(req.body);
    await settlePending(req.dbUserId!);
    res.json(await buildPayPlan(req.dbUserId!, { loans: d.loans, choices: d.choices, cushion: d.cushion, fundsHeld: d.fundsHeld }));
  } catch (err) { next(err); }
});

// POST /api/pay-plan/bills { bills: [{ accountId, amount, dueDate }], loans?: [{ loanId, amount, dueDate }], choices?, fundsHeld? }
// Where to pay exactly the bills and loan months picked on the Bills page from: each account's picked bills (and
// each loan's months) as one payment, from one account, with deposits or a transfer where an account comes up short.
router.post('/bills', async (req, res, next) => {
  try {
    const d = z.object({
      bills: z.array(z.object({ accountId: z.string(), amount: z.number().min(0), dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}/) })).max(200),
      loans: z.array(z.object({ loanId: z.string(), amount: z.number().min(0), dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}/) })).max(100).optional(),
      choices: z.array(z.object({ payment: z.string().max(200), account: z.string().max(200) })).max(300).optional(),
      cushion: z.number().min(0).optional(),
      fundsHeld: z.record(z.string().max(40), z.number().min(0)).optional(),
    }).parse(req.body);
    await settlePending(req.dbUserId!);
    res.json(await buildPayPlan(req.dbUserId!, { bills: d.bills, loans: d.loans ?? [], choices: d.choices, cushion: d.cushion, fundsHeld: d.fundsHeld }));
  } catch (err) { next(err); }
});

export default router;
