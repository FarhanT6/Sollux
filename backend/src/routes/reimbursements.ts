/**
 * Tenant utility reimbursement: per-lease rules, previewed and generated
 * invoices, and what the tenant paid against them.
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import * as r from '../services/reimbursement';
import { utilityPayback, savePaybackPicks, setPaymentMonth } from '../services/utilityPayback';

const router = Router();
router.use(attachDbUser);

const fail = (res: import('express').Response, err: unknown) => {
  if (err instanceof r.ReimbursementError) return res.status(err.status).json({ error: err.message });
  console.error('[Reimbursement]', err instanceof Error ? err.message : err);
  return res.status(500).json({ error: 'Something went wrong.' });
};

const RuleSchema = z.object({
  category: z.string().min(1),
  mode: z.enum(['PERCENT', 'FULL', 'FLAT_MONTHLY']),
  value: z.number().min(0),
  label: z.string().optional(),
});

const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

// A property's utility bills by month against what its tenants paid back for them.
router.get('/payback', async (req, res) => {
  const parsed = z.object({ propertyId: z.string().min(1).optional(), count: z.coerce.number().int().min(1).max(36).optional() }).safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid request.' });
  try { res.json(await utilityPayback(req.dbUserId!, parsed.data)); } catch (err) { fail(res, err); }
});

router.put('/payback/:propertyId', async (req, res) => {
  const parsed = z.object({ accountIds: z.array(z.string()).min(1).optional(), lag: z.union([z.literal(0), z.literal(1)]).optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Pick at least one bill to compare with.' });
  try { await savePaybackPicks(req.dbUserId!, req.params.propertyId, parsed.data); res.status(204).send(); } catch (err) { fail(res, err); }
});

router.patch('/payments/:id', async (req, res) => {
  const parsed = z.object({ forMonth: Month.nullable() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Pick a month.' });
  try { await setPaymentMonth(req.dbUserId!, req.params.id, parsed.data.forMonth); res.status(204).send(); } catch (err) { fail(res, err); }
});

router.get('/lease/:leaseId', async (req, res) => {
  try { res.json(await r.getConfig(req.params.leaseId, req.dbUserId!)); } catch (err) { fail(res, err); }
});

router.put('/lease/:leaseId', async (req, res) => {
  const parsed = z.object({
    enabled: z.boolean(),
    rules: z.array(RuleSchema),
    accountIds: z.array(z.string()).optional(),
    notes: z.string().nullable().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid reimbursement rules.' });
  try { res.json(await r.upsertConfig(req.params.leaseId, req.dbUserId!, parsed.data)); } catch (err) { fail(res, err); }
});

const Terms = z.object({
  dueDate: z.string().nullable().optional(),
  payableTo: z.string().nullable().optional(),
  paymentInstructions: z.string().nullable().optional(),
});
const Range = z.object({ from: z.string().min(10), to: z.string().min(10), exclude: z.array(z.string()).optional(), terms: Terms.optional() });

router.post('/lease/:leaseId/preview', async (req, res) => {
  const parsed = Range.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose a date range.' });
  try { res.json(await r.draftInvoice(req.params.leaseId, req.dbUserId!, parsed.data.from, parsed.data.to, parsed.data.exclude ?? [])); } catch (err) { fail(res, err); }
});

router.post('/lease/:leaseId/invoices', async (req, res) => {
  const parsed = Range.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Choose a date range.' });
  try { res.status(201).json(await r.createInvoice(req.params.leaseId, req.dbUserId!, parsed.data.from, parsed.data.to, parsed.data.exclude ?? [], parsed.data.terms)); } catch (err) { fail(res, err); }
});

router.get('/letterhead', async (req, res) => {
  try { res.json(await r.getLetterhead(req.dbUserId!)); } catch (err) { fail(res, err); }
});

router.put('/letterhead', async (req, res) => {
  const parsed = z.object({
    name: z.string().min(1),
    address: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'The letterhead needs a name.' });
  try { res.json(await r.upsertLetterhead(req.dbUserId!, parsed.data)); } catch (err) { fail(res, err); }
});

router.get('/invoices/:id', async (req, res) => {
  try { res.json(await r.getInvoice(req.params.id, req.dbUserId!)); } catch (err) { fail(res, err); }
});

router.post('/invoices/:id/payment', async (req, res) => {
  const parsed = z.object({
    amount: z.number().positive(), paidAt: z.string().optional(),
    method: z.string().optional(), bankAccountId: z.string().nullable().optional(), notes: z.string().nullable().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter an amount greater than zero.' });
  // Logged as a reimbursement payment matched to the invoice's lines, so it shows on the tenant row too.
  try { res.json(await r.payInvoice(req.params.id, req.dbUserId!, parsed.data)); } catch (err) { fail(res, err); }
});

router.get('/invoices/:id/payments', async (req, res) => {
  try { res.json(await r.invoicePayments(req.params.id, req.dbUserId!)); } catch (err) { fail(res, err); }
});

router.patch('/invoices/:id', async (req, res) => {
  const parsed = z.object({ status: z.enum(['DRAFT', 'SENT']), notes: z.string().nullable().optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid update.' });
  try { res.json(await r.setStatus(req.params.id, req.dbUserId!, parsed.data.status, parsed.data.notes)); } catch (err) { fail(res, err); }
});

router.put('/invoices/:id/terms', async (req, res) => {
  const parsed = Terms.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid payment terms.' });
  try { res.json(await r.updateTerms(req.params.id, req.dbUserId!, parsed.data)); } catch (err) { fail(res, err); }
});

router.delete('/invoices/:id', async (req, res) => {
  try { await r.deleteInvoice(req.params.id, req.dbUserId!); res.status(204).send(); } catch (err) { fail(res, err); }
});

// Logging what a tenant paid back, matched to the bills it covers.
router.get('/lease/:leaseId/owed', async (req, res) => {
  try { res.json(await r.reimbursableItems(req.params.leaseId, req.dbUserId!)); } catch (err) { fail(res, err); }
});

router.get('/lease/:leaseId/payments', async (req, res) => {
  try { res.json(await r.listReimbursementPayments(req.params.leaseId, req.dbUserId!)); } catch (err) { fail(res, err); }
});

router.post('/lease/:leaseId/payments', async (req, res) => {
  const parsed = z.object({
    amount: z.number().positive(),
    paidDate: z.string().min(10),
    method: z.enum([
      'CASH','CHECK','ZELLE','ACH','MONEY_ORDER','CARD',
      'VENMO','PAYPAL','CASH_APP','APPLE_CASH','BANK_DEPOSIT','SECTION_8','RENTAL_ASSISTANCE','OTHER',
    ]).default('OTHER'),
    bankAccountId: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    allocations: z.array(z.object({ key: z.string().min(1), amount: z.number().min(0) })).default([]),
    invoiceId: z.string().nullable().optional(),
    forMonth: Month.nullable().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter an amount and a date.' });
  try { res.status(201).json(await r.recordReimbursementPayment(req.params.leaseId, req.dbUserId!, parsed.data)); } catch (err) { fail(res, err); }
});

router.delete('/payments/:id', async (req, res) => {
  try { await r.deleteReimbursementPayment(req.params.id, req.dbUserId!); res.status(204).send(); } catch (err) { fail(res, err); }
});

export default router;
