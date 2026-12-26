/**
 * Refinances (services/refinance.ts): what the dialog starts from for a loan, record one, take one back, and the
 * refinances a loan was part of. A loan's collateral by hand is on routes/loans.ts.
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import { refinanceOptions, createRefinance, undoRefinance, refinancesOf, RefinanceError } from '../services/refinance';
import { USE_KINDS } from '../lib/refinance';

const router = Router();
router.use(attachDbUser);

const fail = (res: any, next: any, err: unknown) => {
  if (err instanceof z.ZodError) return res.status(400).json({ error: 'Some of the figures are missing or not numbers.' });
  if (err instanceof RefinanceError) return res.status(err.status).json({ error: err.message });
  if ((err as any)?.status && (err as any)?.message) return res.status((err as any).status).json({ error: (err as any).message });
  next(err);
};

const money = z.coerce.number().min(0).max(1e9);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const TaxPart = z.object({
  propertyId: z.string(), kind: z.enum(['INSTALLMENT', 'PLAN', 'REDEEM', 'OTHER']), taxYear: z.string().max(40).nullish(),
  taxAssessmentId: z.string().nullish(), installment: z.union([z.literal(1), z.literal(2)]).nullish(), taxDefaultId: z.string().nullish(), amount: money,
});
const Input = z.object({
  date, amount: money,
  payoffs: z.array(z.object({ loanId: z.string(), amount: money })).min(1).max(10),
  newLoan: z.object({
    mode: z.enum(['create', 'existing']), loanId: z.string().nullish(), lenderFrom: z.string().nullish(), lender: z.string().max(200).nullish(),
    loanType: z.string().max(40).nullish(), interestRate: z.coerce.number().min(0).max(100).nullish(),
    paymentType: z.enum(['INTEREST_ONLY', 'PRINCIPAL_AND_INTEREST']).nullish(), monthlyPayment: money.nullish(),
    maturityDate: date.nullish(), firstPaymentDate: date.nullish(), dueDay: z.coerce.number().int().min(1).max(31).nullish(),
    gracePeriodDays: z.coerce.number().int().min(0).max(60).nullish(), accountLast4: z.string().max(20).nullish(),
    balloonPaymentAmount: money.nullish(), escrowAmount: money.nullish(),
  }),
  keep: z.array(z.string()).min(1).max(20),
  oldAlso: z.array(z.string()).max(20).optional(),
  escrow: z.enum(['move', 'drop']).optional(),
  uses: z.array(z.object({
    kind: z.enum(USE_KINDS), amount: money, label: z.string().max(200).nullish(), propertyId: z.string().nullish(),
    bankAccountId: z.string().nullish(), inAccount: z.boolean().optional(), category: z.string().max(40).nullish(),
    taxParts: z.array(TaxPart).max(20).nullish(),
  })).max(30),
  notes: z.string().max(2000).nullish(),
});

router.get('/options/:loanId', async (req, res, next) => {
  try { res.json(await refinanceOptions(req.dbUserId!, req.params.loanId)); } catch (err) { fail(res, next, err); }
});

router.get('/loan/:loanId', async (req, res, next) => {
  try { res.json(await refinancesOf(req.dbUserId!, req.params.loanId)); } catch (err) { fail(res, next, err); }
});

router.post('/', async (req, res, next) => {
  try { res.status(201).json(await createRefinance(req.dbUserId!, Input.parse(req.body) as any)); } catch (err) { fail(res, next, err); }
});

router.post('/:id/undo', async (req, res, next) => {
  try { res.json(await undoRefinance(req.dbUserId!, req.params.id)); } catch (err) { fail(res, next, err); }
});

export default router;
