import { Router } from 'express';
import { repairStoredFile } from '../services/repairUploads';
import { z } from 'zod';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { arrearsAsOf, arrearsFromTotal, thisMonthOwed } from '../lib/arrearsAsOf';
import { pastDueAfterPayments } from '../lib/pastDueLedger';
import { homeToday } from '../lib/rentDueState';
import { uploadDocument, getSignedDocumentUrl } from '../services/s3Service';
import { extractLeaseTerms } from '../services/leaseExtract';
import { assessLateFees, waiveCharge } from '../services/rentCharges';
import { rerollChangedMonths } from '../services/rentPaymentService';
import { splitFacts } from '../services/paymentSplit';
import { rentLedgerOf, rentLedgerPdf, rentLedgerFileName } from '../services/rentLedger';
import { rentLedgerCsv } from '../lib/rentLedger';
import { quickPlaces, addTenantQuick, updateLeaseTenants, QuickLeaseError } from '../services/quickLease';

const router = Router();

/** The utilities a lease bills on top of rent each month. */
export async function utilitiesOf(leaseId: string): Promise<number> {
  const r = await db.leaseUtilityCharge.aggregate({ where: { leaseId }, _sum: { amount: true } });
  return Number(r._sum.amount ?? 0);
}
router.use(attachDbUser);

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

const LeaseSchema = z.object({
  unitId: z.string(),
  // Absent = leave alone; empty or null = clear; a string = set.
  startDate: z.union([z.string(), z.null()]).optional().transform(v => (v === undefined ? undefined : v ? new Date(v) : null)),
  endDate: z.union([z.string(), z.null()]).optional().transform(v => (v === undefined ? undefined : v ? new Date(v) : null)),
  rentAmount: z.number().positive(),
  section8Amount: z.number().optional().nullable(),
  securityDeposit: z.number().optional().nullable(),
  leaseType: z.enum(['FIXED_TERM', 'MONTH_TO_MONTH']).default('MONTH_TO_MONTH'),
  status: z.enum(['ACTIVE', 'ENDED', 'PENDING', 'TERMINATED']).default('ACTIVE'),
  documentUrl: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  arrearsBalance: z.number().min(0).optional(),
  rentDueDay: z.number().int().min(1).max(31).optional().nullable(),
  tenantIds: z.array(z.string()).optional(),
  manualLikelihood: z.enum(['high', 'medium', 'low', 'none']).optional().nullable(),
  manualLikelihoodNote: z.string().optional().nullable(),
  // Next scheduled rent increase — any combination of date/amount/percent/note.
  nextIncreaseDate: z.string().transform(s => (s ? new Date(s) : null)).optional().nullable(),
  nextIncreaseAmount: z.number().optional().nullable(),
  nextIncreasePercent: z.number().optional().nullable(),
  nextIncreaseNote: z.string().optional().nullable(),
  // When rentAmount changes via PATCH, the effective date to stamp on the
  // auto-logged rent-change history row (defaults to today).
  rentEffectiveDate: z.string().transform(s => (s ? new Date(s) : null)).optional().nullable(),
  // Late fee: flat amount or percent of rent, with an optional grace period.
  lateFeeAmount: z.number().optional().nullable(),
  lateFeePercent: z.number().optional().nullable(),
  lateFeeGraceDays: z.number().int().optional().nullable(),
  // Charge that fee by itself when the month is late.
  autoLateFee: z.boolean().optional(),
  // Where a payment goes first when the owner does not choose on the payment.
  paymentsApplyTo: z.enum(['CURRENT', 'ARREARS']).optional(),
  // Rent for the start month when the lease starts partway through it; null = prorated by days.
  firstMonthRent: z.number().min(0).optional().nullable(),
  // The move-in month is charged in full and the part month is the month after it.
  proratedNextMonth: z.boolean().optional(),
  // Commercial: business/entity on the lease.
  businessName: z.string().optional().nullable(),
  // The lease summary read from the agreement (leaseExtract LeaseDetails).
  termsJson: z.record(z.any()).optional(),
});

const RentChangeSchema = z.object({
  effectiveDate: z.string().transform(s => new Date(s)),
  previousAmount: z.number().optional().nullable(),
  newAmount: z.number().positive(),
  note: z.string().optional().nullable(),
});

router.get('/', async (req, res, next) => {
  try {
    const { propertyId, status, view } = req.query;
    // view=rent: what the Overview's "rent this month" reads — the lease, its unit and tenants, and its
    // recent charges. The full list fetches ten kinds of related records, one database trip each.
    if (view === 'rent') {
      const leases = await db.lease.findMany({
        where: {
          unit: { property: { userId: req.dbUserId! }, ...(propertyId ? { propertyId: propertyId as string } : {}) },
          ...(status ? { status: status as any } : {}),
        },
        include: {
          unit: { include: { property: { select: { id: true, address: true, nickname: true } } } },
          leaseTenants: { include: { tenant: { select: { id: true, fullName: true, email: true, phone: true } } } },
          rentCharges: { orderBy: { periodDate: 'desc' }, take: 12 },
        },
        orderBy: { startDate: 'desc' },
      });
      return res.json(leases);
    }
    const leases = await db.lease.findMany({
      where: {
        unit: {
          property: { userId: req.dbUserId! },
          ...(propertyId ? { propertyId: propertyId as string } : {}),
        },
        ...(status ? { status: status as any } : {}),
      },
      include: {
        unit: { include: { property: { select: { id: true, address: true, nickname: true } } } },
        leaseTenants: { include: { tenant: true } },
        rentPayments: { orderBy: { paidDate: 'desc' }, take: 6, include: { bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } } } },
        deposits: { orderBy: { paidDate: 'desc' }, include: { bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } } } },
        rentChanges: { orderBy: { effectiveDate: 'desc' } },
        scheduledIncreases: { where: { applied: false }, orderBy: { effectiveDate: 'asc' } },
        utilityCharges: { orderBy: { createdAt: 'asc' } },
        paymentAliases: { orderBy: { createdAt: 'asc' } },
        rentCharges: { orderBy: { periodDate: 'desc' }, take: 12 },
      },
      orderBy: { startDate: 'desc' },
    });
    res.json(leases);
  } catch (err) { next(err); }
});

// A tenant added where their payment turned up (Read a bank deposit → + New tenant): the properties and units to pick
// from, and the people, unit and lease made in one step (services/quickLease.ts).
router.get('/quick/places', async (req, res, next) => {
  try { res.json(await quickPlaces(req.dbUserId!)); } catch (err) { next(err); }
});
router.post('/quick', async (req, res, next) => {
  try {
    const body = z.object({
      propertyId: z.string(),
      unitId: z.string().optional().nullable(),
      unitLabel: z.string().max(80).optional().nullable(),
      names: z.array(z.string().max(120)).min(1).max(4),
      rentAmount: z.number().positive().max(1_000_000),
      rentDueDay: z.number().int().min(1).max(31).optional().nullable(),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
    }).parse(req.body ?? {});
    res.status(201).json(await addTenantQuick(req.dbUserId!, body));
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: 'Give the tenant’s name, the unit and the rent a month.' });
    if (err instanceof QuickLeaseError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// The lease's people corrected where a check showed the real names: renamed, and others on the check added.
router.post('/:id/tenant-names', async (req, res, next) => {
  try {
    const body = z.object({
      rename: z.array(z.object({ tenantId: z.string(), fullName: z.string().max(120) })).max(6).optional(),
      add: z.array(z.string().max(120)).max(3).optional(),
    }).parse(req.body ?? {});
    res.json(await updateLeaseTenants(req.dbUserId!, req.params.id, body));
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: 'Give each name.' });
    if (err instanceof QuickLeaseError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({
      where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } },
      include: {
        unit: { include: { property: true } },
        leaseTenants: { include: { tenant: true } },
        rentPayments: { orderBy: { paidDate: 'desc' }, include: { bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } } } },
        deposits: { orderBy: { paidDate: 'desc' }, include: { bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } } } },
        rentNotices: { orderBy: { noticeDate: 'desc' } },
        rentChanges: { orderBy: { effectiveDate: 'desc' } },
        scheduledIncreases: { where: { applied: false }, orderBy: { effectiveDate: 'asc' } },
        utilityCharges: { orderBy: { createdAt: 'asc' } },
        paymentAliases: { orderBy: { createdAt: 'asc' } },
        rentCharges: { orderBy: { periodDate: 'desc' }, take: 12 },
      },
    });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    res.json(lease);
  } catch (err) { next(err); }
});

router.post('/', async (req, res, next) => {
  try {
    const { tenantIds, ...rest } = LeaseSchema.parse(req.body);
    const unit = await db.unit.findFirst({ where: { id: rest.unitId, property: { userId: req.dbUserId! } } });
    if (!unit) return res.status(404).json({ error: 'Unit not found' });
    const lease = await db.lease.create({
      data: {
        ...rest,
        leaseTenants: tenantIds?.length
          ? { create: tenantIds.map((tid, i) => ({ tenantId: tid, isPrimary: i === 0 })) }
          : undefined,
      },
      include: { leaseTenants: { include: { tenant: true } } },
    });
    res.status(201).json(lease);
  } catch (err) { next(err); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const { tenantIds, rentEffectiveDate, ...rest } = LeaseSchema.partial().parse(req.body);
    const existing = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!existing) return res.status(404).json({ error: 'Lease not found' });

    // Auto-log a rent change when the rent amount actually changes.
    if (rest.rentAmount != null && Number(rest.rentAmount) !== Number(existing.rentAmount)) {
      await db.rentChange.create({
        data: {
          leaseId: existing.id,
          effectiveDate: rentEffectiveDate ?? new Date(),
          previousAmount: existing.rentAmount,
          newAmount: rest.rentAmount,
          note: 'Updated via edit',
        },
      });
    }

    // Sync co-tenants if a tenant list was provided (replace the set).
    if (tenantIds) {
      await db.leaseTenant.deleteMany({ where: { leaseId: existing.id } });
      if (tenantIds.length) {
        await db.leaseTenant.createMany({
          data: tenantIds.map((tid, i) => ({ leaseId: existing.id, tenantId: tid, isPrimary: i === 0 })),
          skipDuplicates: true,
        });
      }
    }

    const lease = await db.lease.update({
      where: { id: req.params.id },
      data: rest,
      include: {
        leaseTenants: { include: { tenant: true } },
        rentChanges: { orderBy: { effectiveDate: 'desc' } },
      },
    });
    // The part month moved or changed: months already rolled into back rent were rolled at the old figure.
    if (rest.firstMonthRent !== undefined || rest.startDate !== undefined || rest.proratedNextMonth !== undefined) {
      const moved = await rerollChangedMonths(existing.id, existing);
      if (moved) (lease as { arrearsBalance: unknown }).arrearsBalance = Math.round(Math.max(0, Number(lease.arrearsBalance) + moved) * 100) / 100;
    }
    // Turned on mid-month for a tenant who is already late: this month's fee now.
    if (lease.autoLateFee) await assessLateFees(new Date(), lease.id);
    res.json(lease);
  } catch (err) { next(err); }
});

// DELETE /api/leases/:id/charges/:chargeId — waive a late fee
router.delete('/:id/charges/:chargeId', async (req, res, next) => {
  try {
    const charge = await db.rentCharge.findFirst({ where: { id: req.params.chargeId, leaseId: req.params.id, lease: { unit: { property: { userId: req.dbUserId! } } } } });
    if (!charge) return res.status(404).json({ error: 'Charge not found' });
    await waiveCharge(charge.id);
    res.status(204).send();
  } catch (err) { next(err); }
});

// GET /api/leases/:id/rent-changes — rent change history for a lease
router.get('/:id/rent-changes', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const changes = await db.rentChange.findMany({ where: { leaseId: lease.id }, orderBy: { effectiveDate: 'desc' } });
    res.json(changes);
  } catch (err) { next(err); }
});

// GET /api/leases/:id/past-due-history — what the tenant owed right after each payment, for the payment
// history's Past due column (lib/pastDueLedger.ts): walked back from today's balance.
router.get('/:id/past-due-history', async (req, res, next) => {
  try {
    const h = await pastDueHistoryOf(req.params.id, req.dbUserId!);
    if (!h) return res.status(404).json({ error: 'Lease not found' });
    res.json({
      now: h.r.now, byPayment: Object.fromEntries(h.r.byPayment),
      adjustments: h.lease.backRentAdjustments.map(a => ({ id: a.id, amount: Number(a.amount), setTo: Number(a.setTo), afterPaymentId: a.afterPaymentId, onDate: a.onDate.toISOString().slice(0, 10), createdAt: a.createdAt })),
    });
  } catch (err) { next(err); }
});

// GET /api/leases/:id/ledger?from=YYYY-MM-DD&to=YYYY-MM-DD — the tenant's rent ledger: every charge and payment with
// the balance after each (services/rentLedger.ts). The range starts where the records do unless given.
// /ledger.pdf and /ledger.csv are the same ledger as files (`notes=0` leaves the comments out).
const isoDay = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
router.get('/:id/ledger', async (req, res, next) => {
  try {
    const r = await rentLedgerOf(req.params.id, req.dbUserId!, { from: isoDay(req.query.from), to: isoDay(req.query.to) });
    if (!r) return res.status(404).json({ error: 'Lease not found' });
    res.json(r);
  } catch (err) { next(err); }
});
router.get('/:id/ledger.:format(pdf|csv)', async (req, res, next) => {
  try {
    const r = await rentLedgerOf(req.params.id, req.dbUserId!, { from: isoDay(req.query.from), to: isoDay(req.query.to) });
    if (!r) return res.status(404).json({ error: 'Lease not found' });
    const notes = req.query.notes !== '0';
    const name = rentLedgerFileName(r.heading, req.params.format as 'pdf' | 'csv');
    const disposition = `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${name.replace(/[^\x20-\x7e]/g, '')}"`;
    if (req.params.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', disposition);
      return res.send(rentLedgerCsv(r.ledger, { notes }));
    }
    const pdf = await rentLedgerPdf(r.heading, r.ledger, { notes });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', disposition);
    res.send(Buffer.from(pdf));
  } catch (err) { next(err); }
});

/** The lease (the owner's) with what the walk needs, and the past due after each payment. */
async function pastDueHistoryOf(leaseId: string, userId: string) {
  const lease = await db.lease.findFirst({
    where: { id: leaseId, unit: { property: { userId } } },
    include: { rentPayments: true, rentCharges: true, rentChanges: true, backRentAdjustments: { orderBy: { createdAt: 'asc' } } },
  });
  if (!lease) return null;
  const r = pastDueAfterPayments({
    lease, today: homeToday(),
    payments: lease.rentPayments.map(p => ({ id: p.id, amount: Number(p.amount), appliedToArrears: Number(p.appliedToArrears), periodDate: p.periodDate, paidDate: p.paidDate, status: p.status, applyTo: p.applyTo, createdAt: p.createdAt })),
    charges: lease.rentCharges.map(c => ({ amount: Number(c.amount), periodDate: c.periodDate, kind: c.kind, chargedOn: c.chargedOn })),
    changes: lease.rentChanges.map(c => ({ effectiveDate: c.effectiveDate, previousAmount: c.previousAmount == null ? null : Number(c.previousAmount), newAmount: Number(c.newAmount) })),
    adjustments: lease.backRentAdjustments.map(a => ({ id: a.id, amount: Number(a.amount), onDate: a.onDate, afterCreatedAt: a.afterCreatedAt })),
  });
  return { lease, r };
}

// GET /:id/split-facts?month=YYYY-MM — what the lease owes for each part of a split payment (rent, late fee, deposit,
// utilities), to fill the parts in (services/paymentSplit.ts).
router.get('/:id/split-facts', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } }, select: { id: true } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const month = typeof req.query.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month) ? req.query.month : homeToday().slice(0, 7);
    res.json(await splitFacts(lease.id, month));
  } catch (err) { next(err); }
});

// POST /:id/past-due-after — the past due right after one payment, as the owner knows it (Payment history → Set
// past due here…): the back-rent balance moves by the difference, so that payment reads the owner's figure, the
// ones after follow from it and the ones before stay. `save: false` previews.
router.post('/:id/past-due-after', async (req, res, next) => {
  try {
    const body = z.object({ paymentId: z.string(), amount: z.number().min(0), save: z.boolean().default(false), note: z.string().max(300).optional().nullable() }).parse(req.body);
    const h = await pastDueHistoryOf(req.params.id, req.dbUserId!);
    if (!h) return res.status(404).json({ error: 'Lease not found' });
    const pay = h.lease.rentPayments.find(p => p.id === body.paymentId);
    const current = pay ? h.r.byPayment.get(pay.id) : null;
    if (!pay || current == null) return res.status(400).json({ error: 'Pick a received payment to set the past due after.' });
    const delta = Math.round((body.amount - current) * 100) / 100;
    const balance = Math.round((Number(h.lease.arrearsBalance) + delta) * 100) / 100;
    if (balance < -0.005) return res.status(400).json({ error: `That leaves back rent below zero today (${balance.toFixed(2)}): the payments since cover more than that.` });
    if (body.save && Math.abs(delta) >= 0.005) {
      await db.$transaction([
        db.backRentAdjustment.create({ data: {
          leaseId: h.lease.id, amount: delta, setTo: body.amount, afterPaymentId: pay.id,
          onDate: new Date(`${pay.paidDate.toISOString().slice(0, 10)}T00:00:00.000Z`), afterCreatedAt: pay.createdAt, note: body.note ?? null,
        } }),
        db.lease.update({ where: { id: h.lease.id }, data: { arrearsBalance: Math.max(0, balance) } }),
      ]);
    }
    res.json({ current, setTo: body.amount, delta, balanceNow: Math.max(0, balance), saved: body.save && Math.abs(delta) >= 0.005 });
  } catch (err) { next(err); }
});

// DELETE /:id/past-due-after/:adjId — undo a past due set by hand: the balance moves back by what it moved.
router.delete('/:id/past-due-after/:adjId', async (req, res, next) => {
  try {
    const a = await db.backRentAdjustment.findFirst({ where: { id: req.params.adjId, leaseId: req.params.id, lease: { unit: { property: { userId: req.dbUserId! } } } } });
    if (!a) return res.status(404).json({ error: 'Not found' });
    const lease = await db.lease.findUnique({ where: { id: a.leaseId }, select: { arrearsBalance: true } });
    await db.$transaction([
      db.backRentAdjustment.delete({ where: { id: a.id } }),
      db.lease.update({ where: { id: a.leaseId }, data: { arrearsBalance: Math.max(0, Math.round((Number(lease?.arrearsBalance ?? 0) - Number(a.amount)) * 100) / 100) } }),
    ]);
    res.status(204).send();
  } catch (err) { next(err); }
});

// POST /api/leases/:id/rent-changes — manually add a past rent change
// POST /:id/arrears-as-of — back rent from a figure the owner knows (a 3-day
// notice: "$22,550 owed through September, as of October 5"), carried forward
// with the payments and months since (lib/arrearsAsOf.ts). `save: false`
// previews; `save: true` sets the balance.
router.post('/:id/arrears-as-of', async (req, res, next) => {
  try {
    const body = z.object({
      amount: z.number().min(0),
      // What he owes in all today, this month included (lib/arrearsAsOf.ts arrearsFromTotal); else a figure as of a date.
      total: z.boolean().default(false),
      through: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
      asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      save: z.boolean().default(false),
    }).refine(b => b.total || (b.through && b.asOf), { message: 'Give the month the figure covers and its date.' }).parse(req.body);
    const lease = await db.lease.findFirst({
      where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } },
      include: { rentPayments: true, rentCharges: true },
    });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const today = homeToday();
    if (!body.total && body.through! >= today.slice(0, 7)) return res.status(400).json({ error: 'Choose a month that has ended: this month\'s rent is counted on its own, not in back rent.' });
    const payments = lease.rentPayments.map(p => ({ id: p.id, amount: Number(p.amount), appliedToArrears: Number(p.appliedToArrears), periodDate: p.periodDate, paidDate: p.paidDate, status: p.status, applyTo: p.applyTo }));
    const charges = lease.rentCharges.map(c => ({ amount: Number(c.amount), periodDate: c.periodDate }));
    const result = body.total
      ? arrearsFromTotal({ lease, amount: body.amount, today, payments, charges })
      : { ...arrearsAsOf({ lease, amount: body.amount, through: body.through!, asOf: body.asOf!, today, payments, charges }), thisMonth: thisMonthOwed({ lease, today, payments, charges }).owed };
    if (body.save) {
      await db.lease.update({
        where: { id: lease.id },
        data: { arrearsBalance: result.balance, arrearsCaughtUpThrough: new Date(`${result.lastRolled ?? body.through}-01T00:00:00.000Z`) },
      });
      // A figure for today replaces any past due set by hand on a payment: the history reads from this one now.
      await db.backRentAdjustment.deleteMany({ where: { leaseId: lease.id } });
    }
    res.json({ ...result, current: Number(lease.arrearsBalance), saved: body.save });
  } catch (err) { next(err); }
});

router.post('/:id/rent-changes', async (req, res, next) => {
  try {
    const data = RentChangeSchema.parse(req.body);
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const change = await db.rentChange.create({ data: { ...data, leaseId: lease.id } });
    res.status(201).json(change);
  } catch (err) { next(err); }
});

// DELETE /api/leases/:id/rent-changes/:changeId — remove a rent change entry
router.delete('/:id/rent-changes/:changeId', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    await db.rentChange.deleteMany({ where: { id: req.params.changeId, leaseId: lease.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

// ── Lease utility charges (portion of payment that reimburses a utility) ────
const UtilityChargeSchema = z.object({
  category: z.string().min(1),
  amount: z.number(),
  note: z.string().optional().nullable(),
});

// POST /api/leases/:id/utility-charges — add a utility contribution line
router.post('/:id/utility-charges', async (req, res, next) => {
  try {
    const data = UtilityChargeSchema.parse(req.body);
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    // Utilities are billed on top of rent: the total the tenant pays goes up with them.
    const [created] = await db.$transaction([
      db.leaseUtilityCharge.create({ data: { ...data, leaseId: lease.id } }),
      db.lease.update({ where: { id: lease.id }, data: { rentAmount: { increment: data.amount } } }),
    ]);
    res.status(201).json(created);
  } catch (err) { next(err); }
});

// DELETE /api/leases/:id/utility-charges/:chargeId — remove a line
router.delete('/:id/utility-charges/:chargeId', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const charge = await db.leaseUtilityCharge.findFirst({ where: { id: req.params.chargeId, leaseId: lease.id } });
    if (charge) {
      // And down again when one is removed; the rent itself stays.
      await db.$transaction([
        db.leaseUtilityCharge.delete({ where: { id: charge.id } }),
        db.lease.update({ where: { id: lease.id }, data: { rentAmount: { decrement: charge.amount } } }),
      ]);
    }
    res.status(204).send();
  } catch (err) { next(err); }
});

// ── Expected payer names (payment aliases) ──────────────────────────────────
// Bank descriptors carry whoever sent the money, which is often not the tenant.
const PaymentAliasSchema = z.object({
  name: z.string().min(1),
  note: z.string().optional().nullable(),
});

// POST /api/leases/:id/payment-aliases — add a name rent may arrive under
router.post('/:id/payment-aliases', async (req, res, next) => {
  try {
    const data = PaymentAliasSchema.parse(req.body);
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const created = await db.leasePaymentAlias.create({ data: { ...data, leaseId: lease.id } });
    res.status(201).json(created);
  } catch (err) { next(err); }
});

// DELETE /api/leases/:id/payment-aliases/:aliasId
router.delete('/:id/payment-aliases/:aliasId', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    await db.leasePaymentAlias.deleteMany({ where: { id: req.params.aliasId, leaseId: lease.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

// ── Scheduled (future) rent increases ───────────────────────────────────────
const ScheduledIncreaseSchema = z.object({
  effectiveDate: z.string().transform(s => new Date(s)),
  newAmount: z.number().optional().nullable(),
  percent: z.number().optional().nullable(),
  percentMax: z.number().optional().nullable(),
  note: z.string().optional().nullable(),
});

// POST /api/leases/:id/scheduled-increases — add a planned increase
router.post('/:id/scheduled-increases', async (req, res, next) => {
  try {
    const data = ScheduledIncreaseSchema.parse(req.body);
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const created = await db.scheduledRentIncrease.create({ data: { ...data, leaseId: lease.id } });
    res.status(201).json(created);
  } catch (err) { next(err); }
});

// POST /api/leases/:id/scheduled-increases/:sid/apply — apply a planned increase:
// set it as the current rent, log a rent-change history row, mark it applied.
router.post('/:id/scheduled-increases/:sid/apply', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const sched = await db.scheduledRentIncrease.findFirst({ where: { id: req.params.sid, leaseId: lease.id } });
    if (!sched) return res.status(404).json({ error: 'Scheduled increase not found' });

    // Optional override at apply time — needed for a range (the user picks the
    // actual percent/amount within the planned range).
    const override = z.object({ percent: z.number().optional(), amount: z.number().optional() }).parse(req.body || {});

    // An increase is to the rent; utilities billed with it stay as they are.
    const prev = Number(lease.rentAmount);
    const utilities = await utilitiesOf(lease.id);
    const base = prev - utilities;
    const newBase = override.amount != null
      ? override.amount
      : override.percent != null
        ? Math.round(base * (1 + override.percent / 100) * 100) / 100
        : sched.newAmount != null
          ? Number(sched.newAmount)
          : sched.percent != null
            ? Math.round(base * (1 + Number(sched.percent) / 100) * 100) / 100
            : base;
    const newAmount = Math.round((newBase + utilities) * 100) / 100;

    await db.rentChange.create({
      data: { leaseId: lease.id, effectiveDate: sched.effectiveDate, previousAmount: prev, newAmount, note: sched.note || 'Scheduled increase applied' },
    });
    await db.lease.update({ where: { id: lease.id }, data: { rentAmount: newAmount } });
    const updated = await db.scheduledRentIncrease.update({ where: { id: sched.id }, data: { applied: true } });
    res.json(updated);
  } catch (err) { next(err); }
});

// DELETE /api/leases/:id/scheduled-increases/:sid — remove a planned increase
router.delete('/:id/scheduled-increases/:sid', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    await db.scheduledRentIncrease.deleteMany({ where: { id: req.params.sid, leaseId: lease.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

// ── Security deposits ─────────────────────────────────────────────────────
// Deposit money is the tenant's, held in trust: it is recorded on its own
// table so nothing that sums rent (P&L, cash flow, rent roll, paid state)
// ever sees it. See LeaseDeposit in the schema.
const LeaseDepositSchema = z.object({
  amount: z.number().positive(),
  paidDate: z.string().transform(s => new Date(s)),
  method: z.enum([
    'CASH','CHECK','ZELLE','ACH','MONEY_ORDER','CARD',
    'VENMO','PAYPAL','CASH_APP','APPLE_CASH','BANK_DEPOSIT','SECTION_8','RENTAL_ASSISTANCE','OTHER',
  ]).default('OTHER'),
  bankAccountId: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
});

const depositInclude = {
  bankAccount: { select: { id: true, name: true, bank: true, last4: true, accountType: true, ownerLabel: true, cardNetwork: true } },
} as const;

// POST /api/leases/:id/deposits — log deposit money received
router.post('/:id/deposits', async (req, res, next) => {
  try {
    const data = LeaseDepositSchema.parse(req.body);
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    // Never take a bank account id on trust — see rentPayments.
    if (data.bankAccountId) {
      const acct = await db.bankAccount.findFirst({ where: { id: data.bankAccountId, userId: req.dbUserId! } });
      if (!acct) return res.status(404).json({ error: 'Bank account not found' });
    }
    const created = await db.leaseDeposit.create({
      data: {
        leaseId: lease.id,
        amount: data.amount,
        paidDate: data.paidDate,
        method: data.method,
        bankAccountId: data.bankAccountId ?? null,
        notes: data.notes ?? null,
      },
      include: depositInclude,
    });
    res.status(201).json(created);
  } catch (err) { next(err); }
});

// DELETE /api/leases/:id/deposits/:did — remove a mistaken deposit entry
router.delete('/:id/deposits/:did', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    await db.leaseDeposit.deleteMany({ where: { id: req.params.did, leaseId: lease.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

// POST /api/leases/:id/document — upload a lease agreement PDF (base64 body)
router.post('/:id/document', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({
      where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } },
      include: { unit: { select: { propertyId: true } } },
    });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });

    const { fileData, filename } = req.body as { fileData?: string; filename?: string };
    if (!fileData) return res.status(400).json({ error: 'fileData (base64) is required' });

    const buffer = Buffer.from(fileData, 'base64');
    const key = `${req.dbUserId}/${lease.unit.propertyId}/leases/${lease.id}/${sanitizeFilename(filename || 'lease.pdf')}`;
    const documentUrl = await uploadDocument(key, buffer);

    const updated = await db.lease.update({ where: { id: lease.id }, data: { documentUrl } });
    res.json(updated);
  } catch (err) { next(err); }
});

// GET /api/leases/:id/document — signed S3 URL for the lease agreement PDF
router.get('/:id/document', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({
      where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } },
    });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    if (!lease.documentUrl) return res.status(404).json({ error: 'No document available' });

    await repairStoredFile(lease.documentUrl);
    const url = await getSignedDocumentUrl(lease.documentUrl);
    res.json({ url, expiresIn: 3600 });
  } catch (err) { next(err); }
});

// ── Tenant/lease attachments (application, ID, screening, etc.) ──────────────
// Stored as generic Documents linked to the lease (linkedType='Lease'), so
// they show alongside other property documents but scoped to this lease.
const LeaseDocSchema = z.object({
  fileData: z.string(),
  filename: z.string().optional(),
  category: z.enum(['LEASE', 'APPLICATION', 'IDENTITY', 'SCREENING', 'OTHER']).default('OTHER'),
  title: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
});

// GET /api/leases/:id/documents — list attachments for a lease
router.get('/:id/documents', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const docs = await db.document.findMany({
      where: { userId: req.dbUserId!, linkedType: 'Lease', linkedId: lease.id },
      orderBy: { createdAt: 'desc' },
    });
    res.json(docs);
  } catch (err) { next(err); }
});

// POST /api/leases/:id/documents — attach a categorized document to a lease
router.post('/:id/documents', async (req, res, next) => {
  try {
    const data = LeaseDocSchema.parse(req.body);
    const lease = await db.lease.findFirst({
      where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } },
      include: { unit: { select: { propertyId: true } } },
    });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });

    const buffer = Buffer.from(data.fileData, 'base64');
    const filename = data.filename || `${data.category.toLowerCase()}.pdf`;
    const key = `${req.dbUserId}/${lease.unit.propertyId}/leases/${lease.id}/${data.category}_${Date.now()}_${sanitizeFilename(filename)}`;
    const s3Url = await uploadDocument(key, buffer);

    const doc = await db.document.create({
      data: {
        userId: req.dbUserId!,
        propertyId: lease.unit.propertyId,
        category: data.category as any,
        title: data.title || filename,
        s3Key: key,
        s3Url,
        sourceType: 'UPLOAD',
        linkedType: 'Lease',
        linkedId: lease.id,
        notes: data.notes || null,
      },
    });
    res.status(201).json(doc);
  } catch (err) { next(err); }
});

// POST /api/leases/extract-terms — read a lease agreement before the lease
// exists (the New lease form fills itself in from it). A suggestion only.
router.post('/extract-terms', async (req, res, next) => {
  try {
    const { fileData, filename } = req.body as { fileData?: string; filename?: string };
    if (!fileData) return res.status(400).json({ error: 'fileData (base64) is required' });
    const b64 = fileData.includes(',') ? fileData.slice(fileData.indexOf(',') + 1) : fileData;
    res.json(await extractLeaseTerms(Buffer.from(b64, 'base64'), filename || 'lease.pdf'));
  } catch (err: any) {
    if (err?.message?.includes('ANTHROPIC_API_KEY')) return res.status(503).json({ error: 'AI extraction is not configured on the server.' });
    next(err);
  }
});

// POST /api/leases/:id/extract-terms — read lease dates/terms out of a lease
// PDF using AI. Returns a SUGGESTION only; the user confirms before saving.
router.post('/:id/extract-terms', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });

    const { fileData, filename } = req.body as { fileData?: string; filename?: string };
    if (!fileData) return res.status(400).json({ error: 'fileData (base64) is required' });

    const terms = await extractLeaseTerms(Buffer.from(fileData, 'base64'), filename || 'lease.pdf');
    res.json(terms);
  } catch (err: any) {
    if (err?.message?.includes('ANTHROPIC_API_KEY')) {
      return res.status(503).json({ error: 'AI extraction is not configured on the server.' });
    }
    next(err);
  }
});

// GET /api/leases/:id/documents/:docId/url — signed URL to view an attachment
router.get('/:id/documents/:docId/url', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({
      where: { id: req.params.docId, userId: req.dbUserId!, linkedType: 'Lease', linkedId: req.params.id },
    });
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    // An upload stored with its data-URL label decoded in would not open: restored first.
    await repairStoredFile(doc.s3Key);
    const url = await getSignedDocumentUrl(doc.s3Key);
    res.json({ url });
  } catch (err) { next(err); }
});

// DELETE /api/leases/:id/documents/:docId — remove an attachment
router.delete('/:id/documents/:docId', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({
      where: { id: req.params.docId, userId: req.dbUserId!, linkedType: 'Lease', linkedId: req.params.id },
    });
    if (!doc) return res.status(204).send();
    await db.document.delete({ where: { id: doc.id } });
    // The lease also keeps a single "agreement" link from before attachments
    // were categorised, and uploads of a LEASE document refresh it. Deleting
    // the agreement must take that link with it, or the tenant page goes on
    // offering a document the owner has removed.
    if (doc.category === 'LEASE') {
      const remaining = await db.document.count({ where: { linkedType: 'Lease', linkedId: req.params.id, category: 'LEASE' } });
      if (remaining === 0) {
        await db.lease.updateMany({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } }, data: { documentUrl: null } });
      }
    }
    res.status(204).send();
  } catch (err) { next(err); }
});

// DELETE /api/leases/:id/document — drop the legacy agreement link itself
router.delete('/:id/document', async (req, res, next) => {
  try {
    await db.lease.updateMany({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } }, data: { documentUrl: null } });
    res.status(204).send();
  } catch (err) { next(err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const existing = await db.lease.findFirst({ where: { id: req.params.id, unit: { property: { userId: req.dbUserId! } } } });
    if (!existing) return res.status(404).json({ error: 'Lease not found' });
    await db.lease.delete({ where: { id: req.params.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

export default router;
