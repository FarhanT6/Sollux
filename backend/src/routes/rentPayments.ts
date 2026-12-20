import { Router } from 'express';
import { pendingForRentCheck, dropFromPendingDeposit } from '../services/pendingMoney';
import { z } from 'zod';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { recordRentPayment, repriceRentPayment, deleteRentPayment } from '../services/rentPaymentService';
import { learnSender, forgetSender } from '../services/payerNames';
import { CREDIT_REASONS, CREDIT_REASON, type CreditReason } from '../lib/rentCredits';
import { logSplitPayment, SplitError, SplitPartsSchema } from '../services/paymentSplit';
import { markRentBounced, undoRentBounced, bouncedFor, serializeBounced, BounceError } from '../services/bouncedRent';

const router = Router();
router.use(attachDbUser);

const RentPaymentSchema = z.object({
  leaseId: z.string(),
  periodDate: z.string().transform(s => new Date(s)),
  amount: z.number().positive(),
  // Omit to let the server split the payment: this period's rent first, then
  // any excess against the outstanding balance. Pass a number to override.
  appliedToArrears: z.number().optional(),
  paidDate: z.string().transform(s => new Date(s)),
  method: z.enum([
    'CASH','CHECK','ZELLE','ACH','MONEY_ORDER','CARD',
    'VENMO','PAYPAL','CASH_APP','APPLE_CASH','BANK_DEPOSIT','SECTION_8','RENTAL_ASSISTANCE','CREDIT','OTHER',
  ]).default('OTHER'),
  // A credit toward rent (method CREDIT): what it was for, and whether to record the
  // property expense the tenant paid (on by default for repairs, materials, bills).
  creditFor: z.enum(CREDIT_REASONS).optional().nullable(),
  recordExpense: z.boolean().optional(),
  // PENDING = approved/committed but not yet disbursed. Assistance programs
  // routinely sit here for weeks.
  status: z.enum(['PENDING','RECEIVED']).default('RECEIVED'),
  expectedDate: z.union([z.string(), z.null()])
    .transform(v => (v == null || v === '' ? null : new Date(v))).optional(),
  // Which of the owner's accounts received it. Required in practice for
  // BANK_DEPOSIT, optional for anything else.
  bankAccountId: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  // Where this payment goes first: this month's rent, or the balance owed
  // from earlier months. null = the tenant's setting. HISTORY: kept as a
  // record only — the back-rent balance is not touched, now or at month end.
  applyTo: z.enum(['CURRENT', 'ARREARS', 'HISTORY']).optional().nullable(),
});

router.get('/', async (req, res, next) => {
  try {
    const { leaseId, propertyId, since } = req.query;
    // since=YYYY-MM-DD: payments for that month and later (by the month they pay), for the Overview's
    // "rent this month" — the whole history with its leases was most of what the Overview downloaded.
    const from = typeof since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(since) ? new Date(`${since}T00:00:00.000Z`) : null;
    const payments = await db.rentPayment.findMany({
      where: {
        lease: {
          // The property filter goes inside the owner check: spread beside it, it replaced it (any property id read its rent).
          unit: { property: { userId: req.dbUserId! }, ...(propertyId ? { propertyId: propertyId as string } : {}) },
          ...(leaseId ? { id: leaseId as string } : {}),
        },
        ...(from ? { periodDate: { gte: from } } : {}),
      },
      include: {
        lease: { include: { unit: { include: { property: { select: { id: true, address: true, nickname: true } } } } } },
        bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } },
      },
      orderBy: { paidDate: 'desc' },
    });
    res.json(payments);
  } catch (err) { next(err); }
});

// POST /split — one payment split across rent, a late fee, the security deposit and utilities as the owner typed
// (Log payment → Split; services/paymentSplit.ts). The parts must add up to the amount.
router.post('/split', async (req, res, next) => {
  try {
    const body = z.object({
      leaseId: z.string(), amount: z.number().positive(),
      paidDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      method: RentPaymentSchema.shape.method,
      bankAccountId: z.string().optional().nullable(),
      notes: z.string().max(500).optional().nullable(),
      parts: SplitPartsSchema,
    }).parse(req.body);
    if (body.bankAccountId && !(await db.bankAccount.findFirst({ where: { id: body.bankAccountId, userId: req.dbUserId! } }))) {
      return res.status(404).json({ error: 'Bank account not found' });
    }
    try {
      const r = await logSplitPayment({ ...body, userId: req.dbUserId!, date: new Date(`${body.paidDate}T00:00:00.000Z`) });
      // A check deposited: its rent parts wait as pending money until the bank has them, as any rent check.
      for (const id of r.refs.rent) {
        const p = await db.rentPayment.findUnique({ where: { id } });
        if (p) await pendingForRentCheck(req.dbUserId!, { id: p.id, method: p.method, bankAccountId: p.bankAccountId, paidDate: p.paidDate, depositedAt: p.depositedAt, amount: Number(p.amount) }).catch(() => null);
      }
      res.status(201).json({ note: r.note, refs: r.refs });
    } catch (e) { if (e instanceof SplitError) return res.status(400).json({ error: e.message }); throw e; }
  } catch (err) { next(err); }
});

router.post('/', async (req, res, next) => {
  try {
    const data = RentPaymentSchema.parse(req.body);
    const lease = await db.lease.findFirst({ where: { id: data.leaseId, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });

    // Never take a bank account id on trust — it would let one account attach
    // a payment to another account's bank record.
    if (data.bankAccountId) {
      const acct = await db.bankAccount.findFirst({ where: { id: data.bankAccountId, userId: req.dbUserId! } });
      if (!acct) return res.status(404).json({ error: 'Bank account not found' });
    }
    // A credit: no money received. What it was for decides whether it is income and
    // whether the tenant paid a property cost, recorded as that property's expense.
    let credit: { creditFor: string; expenseId: string | null; notIncome: boolean } | null = null;
    if (data.method === 'CREDIT') {
      if (!data.creditFor) return res.status(400).json({ error: 'Say what the credit was for.' });
      if (!data.notes?.trim()) return res.status(400).json({ error: 'Describe what the credit was for (e.g. "replaced the water heater").' });
      const reason = CREDIT_REASON[data.creditFor as CreditReason];
      let expenseId: string | null = null;
      if (reason.expense && data.recordExpense !== false) {
        const full = await db.lease.findUnique({ where: { id: lease.id }, select: { unit: { select: { propertyId: true, unitLabel: true } }, leaseTenants: { select: { tenant: { select: { fullName: true } } }, take: 1 } } });
        const who = full?.leaseTenants[0]?.tenant.fullName ?? 'the tenant';
        const expense = await db.expense.create({
          data: {
            userId: req.dbUserId!, propertyId: full!.unit.propertyId, category: reason.expense, amount: data.amount, date: data.paidDate,
            vendor: `Paid by tenant (${who})`, description: `${data.notes.trim()} — paid by ${who}${full?.unit.unitLabel ? `, ${full.unit.unitLabel}` : ''}, credited against rent`,
          },
        });
        expenseId = expense.id;
      }
      credit = { creditFor: data.creditFor, expenseId, notIncome: !reason.income };
    }
    const payment = await recordRentPayment({
      ...(credit ?? {}),
      leaseId: data.leaseId,
      periodDate: data.periodDate,
      amount: data.amount,
      paidDate: data.paidDate,
      method: data.method,
      // A credit settles rent now; there is no money to wait for.
      status: data.method === 'CREDIT' ? 'RECEIVED' : data.status,
      expectedDate: data.expectedDate,
      bankAccountId: data.bankAccountId,
      notes: data.notes,
      appliedToArrears: data.appliedToArrears,
      applyTo: data.applyTo ?? null,
    });
    // A check logged as deposited: money on its way into that account until the bank has it.
    if (payment.status === 'RECEIVED') await pendingForRentCheck(req.dbUserId!, { id: payment.id, method: payment.method, bankAccountId: payment.bankAccountId, paidDate: payment.paidDate, amount: Number(payment.amount) }).catch(() => null);
    res.status(201).json(payment);
  } catch (err) { next(err); }
});

// PATCH /:id — correct a logged payment, or mark pending money received.
// Any change to amount, period or status changes how much of it should pay down
// arrears, so the balance is re-derived rather than left as it was.
router.patch('/:id', async (req, res, next) => {
  try {
    const data = RentPaymentSchema.partial().parse(req.body);
    const existing = await db.rentPayment.findFirst({
      where: { id: req.params.id, lease: { unit: { property: { userId: req.dbUserId! } } } },
    });
    if (!existing) return res.status(404).json({ error: 'Payment not found' });

    // Moving a payment to another lease is only allowed onto a lease the
    // requester owns.
    if (data.leaseId && data.leaseId !== existing.leaseId) {
      const lease = await db.lease.findFirst({
        where: { id: data.leaseId, unit: { property: { userId: req.dbUserId! } } },
      });
      if (!lease) return res.status(404).json({ error: 'Lease not found' });
    }
    if (data.bankAccountId) {
      const acct = await db.bankAccount.findFirst({ where: { id: data.bankAccountId, userId: req.dbUserId! } });
      if (!acct) return res.status(404).json({ error: 'Bank account not found' });
    }

    const leaseId = data.leaseId ?? existing.leaseId;
    const periodDate = data.periodDate ?? existing.periodDate;
    const amount = data.amount ?? Number(existing.amount);
    const status = data.status ?? (existing.status as 'PENDING' | 'RECEIVED');

    const split = await repriceRentPayment(existing.id, {
      leaseId, periodDate, amount, status, appliedToArrears: data.appliedToArrears, applyTo: data.applyTo,
    });

    // Money that just arrived should carry a real receipt date, not the date it
    // was first expected.
    const paidDate = data.paidDate
      ?? (existing.status === 'PENDING' && status === 'RECEIVED' ? new Date() : existing.paidDate);

    const payment = await db.rentPayment.update({
      where: { id: existing.id },
      data: {
        leaseId, periodDate, amount, status, paidDate, appliedToArrears: split.toArrears, settledRolledRent: split.settledRolled,
        ...(data.method !== undefined ? { method: data.method } : {}),
        ...(data.expectedDate !== undefined ? { expectedDate: data.expectedDate } : {}),
        ...(data.bankAccountId !== undefined ? { bankAccountId: data.bankAccountId } : {}),
        ...(data.notes !== undefined ? { notes: data.notes } : {}),
        ...(data.applyTo !== undefined ? { applyTo: data.applyTo } : {}),
        ...(data.creditFor !== undefined && existing.method === 'CREDIT' ? { creditFor: data.creditFor, notIncome: data.creditFor ? !CREDIT_REASON[data.creditFor as CreditReason].income : existing.notIncome } : {}),
      },
      include: { bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } } },
    });
    // A check's pending deposit follows the payment: its account, amount or method changed, it is made again.
    if (data.bankAccountId !== undefined || data.method !== undefined || data.amount !== undefined) {
      await db.pendingOutflow.deleteMany({ where: { userId: req.dbUserId!, cleared: false, sourceRef: `rent:${existing.id}` } });
      // Deposited from Cash, checks & apps with other checks (a slip): moved to another account, or back on hand, it leaves that slip.
      if (data.bankAccountId !== undefined && data.bankAccountId !== existing.bankAccountId) {
        await dropFromPendingDeposit(req.dbUserId!, `r:${existing.id}`, Number(existing.amount)).catch(() => {});
        // Back on hand: not deposited any more. Moved to another account: same deposit day.
        if (!data.bankAccountId && existing.depositedAt) await db.rentPayment.update({ where: { id: existing.id }, data: { depositedAt: null } });
      }
      if (payment.status === 'RECEIVED') await pendingForRentCheck(req.dbUserId!, { id: payment.id, method: payment.method, bankAccountId: payment.bankAccountId, paidDate: payment.paidDate, depositedAt: payment.depositedAt, amount: Number(payment.amount) }).catch(() => null);
    }
    // Moved to another tenant (logged on the wrong one): the transfer it came from follows it, and the sender's name
    // Sollux learned for the first tenant goes to the right one — or their next payment would be logged there again.
    if (leaseId !== existing.leaseId) {
      const txs = await db.incomingTransaction.findMany({ where: { rentPaymentId: existing.id, userId: req.dbUserId! }, select: { id: true, name: true, source: true } });
      for (const t of txs) {
        await db.incomingTransaction.update({ where: { id: t.id }, data: { matchedLeaseId: leaseId } });
        await forgetSender(existing.leaseId, t.name, t.source);
        await learnSender(leaseId, t.name, t.source);
      }
    }
    // The expense recorded with a credit follows its amount and date.
    if (existing.expenseId && (amount !== Number(existing.amount) || data.paidDate)) {
      await db.expense.updateMany({ where: { id: existing.expenseId, userId: req.dbUserId! }, data: { amount, ...(data.paidDate ? { date: data.paidDate } : {}) } });
    }
    res.json(payment);
  } catch (err) { next(err); }
});

// POST /:id/utilities — the payment was the tenant paying utilities back, not rent: it comes off
// the rent and is recorded as a utility payment on the lease (rentPaymentToUtilities).
router.post('/:id/utilities', async (req, res, next) => {
  try {
    const { rentPaymentToUtilities } = await import('../services/incomingRent');
    const r = await rentPaymentToUtilities(req.dbUserId!, req.params.id);
    if (!r) return res.status(404).json({ error: 'Payment not found (a credit toward rent cannot be moved)' });
    res.json(r);
  } catch (err) { next(err); }
});

// A payment that bounced (a check returned unpaid, a transfer reversed): moved out of the payments, so what it paid is
// owed again; the owner's bank's fee is an expense, a returned-payment fee charged to the tenant a rent charge
// (services/bouncedRent.ts). GET lists a lease's bounced payments; Undo puts them back as they were.
router.get('/bounced', async (req, res, next) => {
  try {
    const leaseId = typeof req.query.leaseId === 'string' ? req.query.leaseId : null;
    res.json(await bouncedFor(req.dbUserId!, leaseId));
  } catch (err) { next(err); }
});
router.post('/:id/bounced', async (req, res, next) => {
  try {
    const body = z.object({
      returnedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      reason: z.enum(['NSF', 'STOP_PAYMENT', 'ACCOUNT_CLOSED', 'OTHER']).optional().nullable(),
      bankFee: z.number().min(0).max(1000).optional().nullable(),
      tenantFee: z.number().min(0).max(1000).optional().nullable(),
      // The same check logged as more than one payment (this month and next): they bounce together.
      alsoIds: z.array(z.string()).max(12).optional(),
    }).parse(req.body ?? {});
    const b = await markRentBounced(req.dbUserId!, [req.params.id, ...(body.alsoIds ?? [])], { ...body, source: 'OWNER' });
    res.status(201).json(serializeBounced(b));
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: 'Give the day it came back (and any fees as amounts).' });
    if (err instanceof BounceError) return res.status(400).json({ error: err.message });
    next(err);
  }
});
router.post('/bounced/:id/undo', async (req, res, next) => {
  try {
    const r = await undoRentBounced(req.dbUserId!, req.params.id);
    if (!r) return res.status(404).json({ error: 'Not found' });
    res.json(r);
  } catch (err) { next(err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    if (!(await deleteRentPayment(req.dbUserId!, req.params.id))) return res.status(404).json({ error: 'Payment not found' });
    res.status(204).send();
  } catch (err) { next(err); }
});

export default router;
