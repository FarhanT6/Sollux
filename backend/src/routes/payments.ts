import { Router } from 'express';
import { spreadPaidTerms } from '../services/termPremium';
import { liftMarksSettledBy } from '../services/paidMarks';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { applyFees, feesOf, feesTotal, mergeFees, FEE_KIND_IDS, type LoggedFee } from '../services/lateFees';
import { resolveAccountNotices, recheckAccountNotices } from '../services/noticeTracker';
import { settleCarriedFees } from '../services/carriedFees';
import { attachDbUser } from '../middleware/requireAuth';
import { allocateAccountPayments } from '../lib/paymentAllocation';
import { applyPaymentToPlan, unapplyPaymentFromPlan, applyPaymentToLoan, unapplyPaymentFromLoan } from '../services/planApplication';
import { dropStatementTwins } from '../services/statementPaymentTwins';
import { rememberAutopayRemoved } from '../services/autopay';
import { pendingForBillPayment, dropBillPaymentPending } from '../services/pendingMoney';
import { BY_OWNER, fillPaidFrom, fillPaidFromQuietly, paidFrom, setPaidFrom } from '../services/paidFrom';
import { refreshBankLines } from '../services/bankLines';

const router = Router();
router.use(attachDbUser);

// GET /api/payments?propertyId=xxx&utilityAccountId=xxx
router.get('/', async (req, res, next) => {
  try {
    const { propertyId, utilityAccountId } = req.query;
    const where: any = {};

    if (utilityAccountId) {
      const account = await db.utilityAccount.findFirst({
        where: { id: String(utilityAccountId), property: { userId: req.dbUserId! } },
      });
      if (!account) return res.status(404).json({ error: 'Not found' });
      where.utilityAccountId = String(utilityAccountId);
    } else if (propertyId) {
      const property = await db.property.findFirst({
        where: { id: String(propertyId), userId: req.dbUserId! },
      });
      if (!property) return res.status(404).json({ error: 'Not found' });
      where.utilityAccount = { propertyId: String(propertyId) };
    } else {
      const userProperties = await db.property.findMany({
        where: { userId: req.dbUserId! },
        select: { id: true },
      });
      where.utilityAccount = { propertyId: { in: userProperties.map(p => p.id) } };
    }

    const payments = await db.payment.findMany({
      where,
      orderBy: { paymentDate: 'desc' },
      take: 200,
      include: {
        utilityAccount: {
          select: {
            propertyId: true,
            providerName: true,
            category: true,
            property: { select: { id: true, address: true, nickname: true } },
          },
        },
        statement: { select: { statementDate: true, amountDue: true, dueDate: true, billingPeriodEnd: true } },
        bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } },
      },
    });

    // Where each payment landed — fee, past due, installment, current — worked
    // out per account from every statement and payment on it.
    const accountIds = [...new Set(payments.map(p => p.utilityAccountId))];
    const [stmts, allPayments] = await Promise.all([
      db.statement.findMany({
        where: { utilityAccountId: { in: accountIds }, isDownPayment: false },
        select: { id: true, utilityAccountId: true, statementDate: true, billingPeriodEnd: true, amountDue: true, pastDueCarried: true, penaltiesFees: true, paymentPlanAmount: true },
      }),
      db.payment.findMany({
        where: { utilityAccountId: { in: accountIds } },
        select: { id: true, utilityAccountId: true, paymentDate: true, amount: true, feeAmount: true, status: true, statementId: true, lateFeeAdded: true, feesAddedJson: true },
      }),
    ]);
    const breakdowns = new Map<string, ReturnType<typeof allocateAccountPayments> extends Map<string, infer B> ? B : never>();
    for (const accountId of accountIds) {
      const m = allocateAccountPayments(stmts.filter(s => s.utilityAccountId === accountId), allPayments.filter(p => p.utilityAccountId === accountId));
      for (const [k, v] of m) breakdowns.set(k, v);
    }

    res.json(payments.map(p => ({ ...p, breakdown: breakdowns.get(p.id) ?? null })));
  } catch (err) {
    next(err);
  }
});

// ── Paid from: which bank account or card the bills were paid from (services/paidFrom.ts) ──
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
router.get('/paid-from', async (req, res, next) => {
  try {
    const q = z.object({ from: Day, to: Day }).safeParse(req.query);
    if (!q.success || q.data.to < q.data.from) return res.status(400).json({ error: 'Give the first and last day.' });
    res.json(await paidFrom(req.dbUserId!, q.data.from, q.data.to));
  } catch (err) { next(err); }
});

// The account some payments came from, one or several at once. Nothing else about them changes.
router.post('/paid-from', async (req, res, next) => {
  try {
    const { items } = z.object({ items: z.array(z.object({ ids: z.array(z.string()).min(1).max(500), accountId: z.string().nullable() })).min(1).max(500) }).parse(req.body);
    const set = await setPaidFrom(req.dbUserId!, items);
    if (set == null) return res.status(404).json({ error: 'Bank account not found' });
    if (!set) return res.status(404).json({ error: 'Payment not found' });
    res.json({ set });
  } catch (err) { next(err); }
});

// Look for the accounts at the bank now: its lines since the first day, then every payment with none.
router.post('/paid-from/find', async (req, res, next) => {
  try {
    const { from } = z.object({ from: Day }).parse(req.body);
    const feed = await refreshBankLines(req.dbUserId!, new Date(Date.parse(from) - 7 * 86_400_000).toISOString().slice(0, 10), { force: true });
    res.json({ found: await fillPaidFrom(req.dbUserId!), notes: feed.filter(f => !f.ok).map(f => `${f.bank}: ${f.message}`) });
  } catch (err) { next(err); }
});

/** The fees a request adds: its list by kind, else its single late fee. */
function requestedFees(data: { fees?: { kind: LoggedFee['kind']; amount: number }[] | null; lateFee?: number | null }): LoggedFee[] {
  if (data.fees) return mergeFees(data.fees);
  return data.lateFee ? [{ kind: 'late', amount: data.lateFee }] : [];
}

const PaymentSchema = z.object({
  utilityAccountId: z.string(),
  statementId: z.string().optional().nullable(),
  amount: z.number().positive(),
  feeAmount: z.number().min(0).optional().nullable(),
  // A late fee to add to the bill this payment is for (see applyLateFee).
  lateFee: z.number().min(0).max(100000).optional().nullable(),
  // Or several fees by kind (a late fee and a contamination charge, …); when
  // given, these are what goes on the bill and lateFee is ignored.
  fees: z.array(z.object({ kind: z.enum(FEE_KIND_IDS), amount: z.number().min(0).max(100000) })).max(20).optional().nullable(),
  // Accepts a plain date ("2026-08-17") as well as a full ISO timestamp — the
  // old .datetime() rule rejected what a <input type="date"> sends.
  paymentDate: z.string(),
  confirmationNumber: z.string().optional().nullable(),
  paymentMethod: z.string().optional().nullable(),
  // PENDING covers a payment that is scheduled or in flight; it is money
  // committed but not yet out of the account.
  status: z.enum(['PAID', 'PENDING', 'FAILED', 'PARTIAL']).default('PAID'),
  bankAccountId: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  // Toward the account's payment arrangement (applyPaymentToPlan).
  towardPlan: z.boolean().optional(),
});

/**
 * Keep Statement.amountPaid in step with the payments recorded against it.
 * A statement is "paid" because payments exist, so that column is derived from
 * them rather than maintained by hand in two places. FAILED payments don't
 * count; PENDING ones don't either, since the money hasn't moved.
 *
 * Note this overrides an amountPaid that came from a scraper or PDF import
 * once you log a payment against that statement — the payment record is the
 * more specific claim.
 */
export async function syncStatementPaid(statementId: string | null | undefined) {
  if (!statementId) return;
  const agg = await db.payment.aggregate({
    where: { statementId, status: { in: ['PAID', 'PARTIAL'] } },
    _sum: { amount: true },
  });
  const total = agg._sum.amount;
  await db.statement.update({
    where: { id: statementId },
    // A payment logged against a bill the owner had pinned open lifts the
    // pin: the newer, more specific claim wins.
    data: { amountPaid: total ?? null },
  });
  await liftMarksSettledBy(statementId);
}

// Ownership check shared by every write path.
async function ownAccount(userId: string, utilityAccountId: string) {
  return db.utilityAccount.findFirst({
    where: { id: utilityAccountId, property: { userId } }, select: { id: true },
  });
}

// POST /api/payments/split — one real payment covering several bills. Stored
// as one row per bill (so each bill's paid state, plan and loan application
// keep working per statement), all sharing a splitGroupId so the parts read
// as one payment. The allocations must add up to the amount.
// A part may be the account's payment arrangement instead of a bill (towardPlan, no statement): a
// payment that is this month's bill plus the arrangement's installment, logged as one.
const SplitPaymentSchema = PaymentSchema.omit({ statementId: true }).extend({
  allocations: z.array(z.object({ statementId: z.string().optional().nullable(), amount: z.number().positive(), towardPlan: z.boolean().optional() }))
    .min(2)
    .refine(a => a.every(x => !!x.statementId || !!x.towardPlan), 'Each part is a bill or the payment arrangement.')
    .refine(a => a.filter(x => x.towardPlan).length <= 1, 'The payment arrangement can be one part.'),
});

router.post('/split', async (req, res, next) => {
  try {
    const data = SplitPaymentSchema.parse(req.body);
    const account = await ownAccount(req.dbUserId!, data.utilityAccountId);
    if (!account) return res.status(404).json({ error: 'Utility account not found' });

    const allocated = Number(data.allocations.reduce((a, x) => a + x.amount, 0).toFixed(2));
    if (Math.abs(allocated - data.amount) > 0.01) {
      return res.status(400).json({ error: `The amounts per bill add up to ${allocated.toFixed(2)}, not the ${data.amount.toFixed(2)} paid.` });
    }
    const ids = data.allocations.map(a => a.statementId).filter((x): x is string => !!x);
    if (new Set(ids).size !== ids.length) return res.status(400).json({ error: 'Each bill can appear once.' });
    const stmts = await db.statement.findMany({ where: { id: { in: ids }, utilityAccountId: data.utilityAccountId }, select: { id: true } });
    if (stmts.length !== ids.length) return res.status(404).json({ error: 'Statement not found on this account' });
    if (data.bankAccountId) {
      const bank = await db.bankAccount.findFirst({ where: { id: data.bankAccountId, userId: req.dbUserId! } });
      if (!bank) return res.status(404).json({ error: 'Bank account not found' });
    }

    const { allocations, amount: _total, feeAmount, lateFee, fees: _fees, ...shared } = data;
    const fees = requestedFees(data);
    const splitGroupId = `split_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const created: any[] = [];
    // A late fee goes on the first bill paid (not the arrangement part, which has none).
    const feeAt = Math.max(0, allocations.findIndex(a => !!a.statementId));
    for (const [i, alloc] of allocations.entries()) {
      const payment = await db.payment.create({
        data: {
          ...shared,
          statementId: alloc.statementId ?? null,
          towardPlan: !!alloc.towardPlan,
          amount: alloc.amount,
          // The fee was paid once; it sits on the first part so totals stay right.
          feeAmount: i === 0 ? feeAmount ?? null : null,
          lateFeeAdded: i === feeAt && fees.length ? feesTotal(fees) : null,
          feesAddedJson: i === feeAt && fees.length ? (fees as any) : undefined,
          splitGroupId,
          paymentDate: new Date(shared.paymentDate),
        },
        include: { bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } } },
      });
      if (i === feeAt && fees.length && alloc.statementId) await applyFees(alloc.statementId, fees);
      await syncStatementPaid(alloc.statementId);
      const planApplied = await applyPaymentToPlan(payment.id);
      const loanApplied = await applyPaymentToLoan(payment.id);
      created.push({ ...payment, planApplied: planApplied > 0 ? planApplied : null, loanApplied: loanApplied > 0 ? loanApplied : null });
    }
    await resolveAccountNotices(data.utilityAccountId).catch(() => {});
    await settleCarriedFees(data.utilityAccountId).catch(() => null);
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

// POST /api/payments — record a payment against a utility account, optionally
// against one specific statement.
router.post('/', async (req, res, next) => {
  try {
    const data = PaymentSchema.parse(req.body);

    const account = await ownAccount(req.dbUserId!, data.utilityAccountId);
    if (!account) return res.status(404).json({ error: 'Utility account not found' });

    // A statement can only be paid through its own account.
    if (data.statementId) {
      const stmt = await db.statement.findFirst({
        where: { id: data.statementId, utilityAccountId: data.utilityAccountId },
        select: { id: true },
      });
      if (!stmt) return res.status(404).json({ error: 'Statement not found on this account' });
    }
    if (data.bankAccountId) {
      const bank = await db.bankAccount.findFirst({ where: { id: data.bankAccountId, userId: req.dbUserId! } });
      if (!bank) return res.status(404).json({ error: 'Bank account not found' });
    }

    const { lateFee: _lateFee, fees: _fees, ...fields } = data;
    const fees = requestedFees(data);
    const payment = await db.payment.create({
      data: { ...fields, lateFeeAdded: fees.length ? feesTotal(fees) : null, feesAddedJson: fees.length ? (fees as any) : undefined, paymentDate: new Date(fields.paymentDate) },
      include: { bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } } },
    });
    if (fees.length) await applyFees(fields.statementId, fees);
    await syncStatementPaid(fields.statementId);
    const planApplied = await applyPaymentToPlan(payment.id);
    const loanApplied = await applyPaymentToLoan(payment.id);

    // A payment can settle a shut-off notice on the account.
    await resolveAccountNotices(fields.utilityAccountId).catch(() => {});
    await settleCarriedFees(fields.utilityAccountId).catch(() => null);
    await dropStatementTwins(payment.utilityAccountId).catch(() => {});
    // A term's insurance premium it paid becomes a bill a month of the term.
    if (fields.statementId) await spreadPaidTerms({ utilityAccountId: fields.utilityAccountId }).catch(() => 0);
    // Logged without its account: the bank may show it already.
    if (!fields.bankAccountId) void fillPaidFromQuietly(req.dbUserId!);
    res.status(201).json({ ...payment, planApplied: planApplied > 0 ? planApplied : null, loanApplied: loanApplied > 0 ? loanApplied : null });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/payments/:id — correct a recorded payment, or mark a pending one paid.
router.patch('/:id', async (req, res, next) => {
  try {
    const data = PaymentSchema.partial().parse(req.body);
    const existing = await db.payment.findFirst({
      where: { id: req.params.id, utilityAccount: { property: { userId: req.dbUserId! } } },
    });
    if (!existing) return res.status(404).json({ error: 'Payment not found' });

    if (data.utilityAccountId && data.utilityAccountId !== existing.utilityAccountId) {
      const account = await ownAccount(req.dbUserId!, data.utilityAccountId);
      if (!account) return res.status(404).json({ error: 'Utility account not found' });
    }
    if (data.bankAccountId) {
      const bank = await db.bankAccount.findFirst({ where: { id: data.bankAccountId, userId: req.dbUserId! } });
      if (!bank) return res.status(404).json({ error: 'Bank account not found' });
    }
    const utilityAccountId = data.utilityAccountId ?? existing.utilityAccountId;
    if (data.statementId) {
      const stmt = await db.statement.findFirst({
        where: { id: data.statementId, utilityAccountId }, select: { id: true },
      });
      if (!stmt) return res.status(404).json({ error: 'Statement not found on this account' });
    }

    // The fees move with the payment: off the bill it was on, onto the
    // bill (and at the amount) the payment now names.
    const { lateFee, fees: feeList, ...fields } = data;
    const oldFees = feesOf(existing);
    const newFees = feeList !== undefined || lateFee !== undefined ? requestedFees(data) : oldFees;
    const newStatementId = fields.statementId !== undefined ? fields.statementId : existing.statementId;
    const same = JSON.stringify(mergeFees(oldFees)) === JSON.stringify(mergeFees(newFees));
    if (!same || newStatementId !== existing.statementId) {
      await applyFees(existing.statementId, oldFees, -1);
      await applyFees(newStatementId, newFees);
    }

    const payment = await db.payment.update({
      where: { id: existing.id },
      data: {
        ...fields,
        lateFeeAdded: newFees.length ? feesTotal(newFees) : null,
        feesAddedJson: newFees.length ? (newFees as any) : Prisma.DbNull,
        ...(fields.paymentDate ? { paymentDate: new Date(fields.paymentDate) } : {}),
        // The account set or cleared here is the owner's word: never found at the bank over it.
        ...(data.bankAccountId !== undefined && (data.bankAccountId || null) !== existing.bankAccountId ? { accountBy: BY_OWNER, bankLineId: null } : {}),
      },
      include: { bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } } },
    });

    // Both statements need recomputing when a payment moves between them.
    await syncStatementPaid(existing.statementId);
    if (data.statementId !== undefined && data.statementId !== existing.statementId) {
      await syncStatementPaid(data.statementId);
    }
    // Re-derive what this payment takes off the plan and the loan from its new figures.
    const planApplied = await applyPaymentToPlan(payment.id);
    const loanApplied = await applyPaymentToLoan(payment.id);

    await recheckAccountNotices(payment.utilityAccountId).catch(() => {});
    await settleCarriedFees(payment.utilityAccountId).catch(() => null);
    res.json({ ...payment, planApplied: planApplied > 0 ? planApplied : null, loanApplied: loanApplied > 0 ? loanApplied : null });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const existing = await db.payment.findFirst({
      where: { id: req.params.id, utilityAccount: { property: { userId: req.dbUserId! } } },
    });
    if (!existing) return res.status(404).json({ error: 'Payment not found' });
    // Whatever it took off the plan or the loan goes back on it.
    await unapplyPaymentFromPlan(existing.id);
    await unapplyPaymentFromLoan(existing.id);
    // So do fees it added to the bill.
    await applyFees(existing.statementId, feesOf(existing), -1);
    await db.payment.delete({ where: { id: existing.id } });
    // Logged as not out of the account yet: its pending item there goes with it.
    await dropBillPaymentPending(req.dbUserId!, { id: existing.id, splitGroupId: existing.splitGroupId ?? null, amount: Number(existing.amount) }).catch(() => {});
    // A payment autopay was recorded for, deleted by the owner, is not recorded again (services/autopay.ts).
    await rememberAutopayRemoved(existing.utilityAccountId, existing.notes).catch(() => {});
    // Removing the last payment leaves the statement unpaid again.
    await syncStatementPaid(existing.statementId);
    // A shut-off notice that payment had closed opens again.
    await recheckAccountNotices(existing.utilityAccountId).catch(() => {});
    // A notice's balance less the payments up to it is a checkpoint for fees charged since the last bill.
    await settleCarriedFees(existing.utilityAccountId).catch(() => null);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// POST /api/payments/batch { items: [{ utilityAccountId, parts: [{ statementId, amount }], paymentDate, paymentMethod?,
// bankAccountId?, confirmationNumber?, notes?, pendingFrom? }] } — several accounts' bills paid at once (Bills → pick
// bills → Log as paid). Each account is one payment: on one bill, else split over its bills (one row a bill sharing a
// splitGroupId, as POST /split). One already on record — a payment of the same total on the account within three
// days — is skipped and said so; the rest go in. pendingFrom: not out of that bank account yet (a pending item there).
const BatchItemSchema = z.object({
  utilityAccountId: z.string(),
  parts: z.array(z.object({ statementId: z.string(), amount: z.number().positive() })).min(1).max(24),
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  paymentMethod: z.string().max(40).optional().nullable(),
  bankAccountId: z.string().optional().nullable(),
  confirmationNumber: z.string().max(100).optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
  pendingFrom: z.string().optional().nullable(),
});
router.post('/batch', async (req, res, next) => {
  try {
    const items = z.array(BatchItemSchema).min(1).max(100).parse(req.body?.items);
    const userId = req.dbUserId!;
    // Every account, bill and bank account is the owner's, checked before anything is written.
    const accounts = await db.utilityAccount.findMany({ where: { id: { in: items.map(i => i.utilityAccountId) }, property: { userId } }, select: { id: true, providerName: true } });
    if (accounts.length !== new Set(items.map(i => i.utilityAccountId)).size) return res.status(404).json({ error: 'Utility account not found' });
    for (const i of items) {
      const ids = i.parts.map(p => p.statementId);
      if (new Set(ids).size !== ids.length) return res.status(400).json({ error: 'Each bill can appear once.' });
      const n = await db.statement.count({ where: { id: { in: ids }, utilityAccountId: i.utilityAccountId } });
      if (n !== ids.length) return res.status(404).json({ error: 'Statement not found on this account' });
    }
    const banks = [...new Set(items.flatMap(i => [i.bankAccountId, i.pendingFrom]).filter((x): x is string => !!x))];
    if (banks.length && (await db.bankAccount.count({ where: { id: { in: banks }, userId } })) !== banks.length) return res.status(404).json({ error: 'Bank account not found' });

    const logged: { utilityAccountId: string; ids: string[]; amount: number }[] = [];
    const skipped: { utilityAccountId: string; provider: string; why: string }[] = [];
    for (const i of items) {
      const acct = accounts.find(a => a.id === i.utilityAccountId)!;
      const amount = Number(i.parts.reduce((t, p) => t + p.amount, 0).toFixed(2));
      const date = new Date(i.paymentDate.slice(0, 10) + 'T12:00:00.000Z');
      // The same total on this account within three days: already on record (a split counts as its parts together).
      const near = await db.payment.findMany({
        where: { utilityAccountId: acct.id, status: { not: 'FAILED' }, paymentDate: { gte: new Date(date.getTime() - 3 * 86_400_000), lte: new Date(date.getTime() + 3 * 86_400_000) } },
        select: { amount: true, paymentDate: true, splitGroupId: true },
      });
      const totals = new Map<string, { amount: number; date: Date }>();
      near.forEach((p, k) => { const key = p.splitGroupId ?? `one:${k}`; const t = totals.get(key) ?? { amount: 0, date: p.paymentDate }; t.amount += Number(p.amount); totals.set(key, t); });
      const twin = [...totals.values()].find(t => Math.abs(t.amount - amount) < 0.01);
      if (twin) { skipped.push({ utilityAccountId: acct.id, provider: acct.providerName, why: `a $${amount.toFixed(2)} payment on ${twin.date.toISOString().slice(0, 10)} is already logged` }); continue; }

      const splitGroupId = i.parts.length > 1 ? `split_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}` : null;
      const ids: string[] = [];
      for (const part of i.parts) {
        const payment = await db.payment.create({
          data: {
            utilityAccountId: acct.id, statementId: part.statementId, amount: part.amount, paymentDate: date, status: 'PAID',
            paymentMethod: i.paymentMethod ?? null, bankAccountId: i.bankAccountId ?? null, confirmationNumber: i.confirmationNumber ?? null,
            notes: i.notes ?? 'Paid from Bills.', splitGroupId,
          },
        });
        ids.push(payment.id);
        await syncStatementPaid(part.statementId);
        await applyPaymentToPlan(payment.id);
        await applyPaymentToLoan(payment.id);
      }
      await resolveAccountNotices(acct.id).catch(() => {});
      await settleCarriedFees(acct.id).catch(() => null);
      await dropStatementTwins(acct.id).catch(() => {});
      if (i.pendingFrom) {
        await pendingForBillPayment(userId, i.pendingFrom, { ref: splitGroupId ?? ids[0], amount, date, method: i.paymentMethod ?? null, provider: acct.providerName })
          .catch(err => console.warn('[Payments] pending bill payment:', err instanceof Error ? err.message : err));
      }
      logged.push({ utilityAccountId: acct.id, ids, amount });
    }
    res.status(201).json({ logged, skipped });
  } catch (err) {
    next(err);
  }
});

export default router;
