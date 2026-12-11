/**
 * Things financed through a bill account (lib/financed.ts): a phone on the carrier's installment plan, paid with
 * the bill. On the account page as "Financed on this bill".
 *
 * GET    /api/financed?accountId=           — the account's items, each with where it stands today, and a summary
 * POST   /api/financed                      — add one { accountId, label, lineLast4?, monthly, paymentsMade, paymentsTotal, remaining?, totalAmount?, asOf? }
 * PATCH  /api/financed/:id                  — change one, or { paidOff: true } when it was paid off early
 * DELETE /api/financed/:id
 * POST   /api/financed/read { accountId, files } — the carrier's equipment page or a bill read into items; nothing saved
 */
import { Router } from 'express';
import { z } from 'zod';
import Anthropic from '@anthropic-ai/sdk';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { financedNow, financedSummary, cleanFinanced, type FinancedInput } from '../lib/financed';

const router = Router();
router.use(attachDbUser);

const today = () => new Date().toISOString().slice(0, 10);
const atNoon = (day: string) => new Date(`${day.slice(0, 10)}T12:00:00Z`);
const num = (v: unknown) => (v == null ? null : Number(v));

async function ownAccount(userId: string, id: string) {
  return db.utilityAccount.findFirst({ where: { id, property: { userId } }, select: { id: true, providerName: true } });
}
const asInput = (r: { monthly: unknown; paymentsMade: number; paymentsTotal: number; remaining: unknown; totalAmount: unknown; asOf: Date; paidOffAt: Date | null }): FinancedInput => ({
  monthly: Number(r.monthly), paymentsMade: r.paymentsMade, paymentsTotal: r.paymentsTotal, remaining: num(r.remaining), totalAmount: num(r.totalAmount),
  asOf: r.asOf.toISOString().slice(0, 10), paidOffAt: r.paidOffAt ? r.paidOffAt.toISOString().slice(0, 10) : null,
});

router.get('/', async (req, res, next) => {
  try {
    const accountId = String(req.query.accountId ?? '');
    if (!(await ownAccount(req.dbUserId!, accountId))) return res.status(404).json({ error: 'Account not found' });
    const rows = await db.financedItem.findMany({ where: { utilityAccountId: accountId, userId: req.dbUserId! }, orderBy: [{ paidOffAt: 'asc' }, { createdAt: 'asc' }] });
    const t = today();
    const items = rows.map(r => ({
      id: r.id, label: r.label, lineLast4: r.lineLast4, monthly: Number(r.monthly), totalAmount: num(r.totalAmount), paymentsMade: r.paymentsMade, paymentsTotal: r.paymentsTotal,
      remaining: num(r.remaining), asOf: r.asOf.toISOString().slice(0, 10), paidOffAt: r.paidOffAt ? r.paidOffAt.toISOString().slice(0, 10) : null, notes: r.notes,
      now: financedNow(asInput(r), t),
    }));
    res.json({ items, summary: financedSummary(rows.map(asInput), t) });
  } catch (err) { next(err); }
});

const Fields = z.object({
  label: z.string().trim().min(1).max(120),
  lineLast4: z.string().regex(/^\d{4}$/).nullable().optional(),
  monthly: z.number().positive().max(100_000),
  paymentsMade: z.number().int().min(0).max(120),
  paymentsTotal: z.number().int().min(1).max(120),
  remaining: z.number().nonnegative().max(1_000_000).nullable().optional(),
  totalAmount: z.number().nonnegative().max(1_000_000).nullable().optional(),
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().max(500).nullable().optional(),
}).refine(f => f.paymentsMade <= f.paymentsTotal, { message: 'Payments made cannot be more than the payments in all.' });

router.post('/', async (req, res, next) => {
  try {
    const body = z.object({ accountId: z.string() }).and(Fields).parse(req.body);
    if (!(await ownAccount(req.dbUserId!, body.accountId))) return res.status(404).json({ error: 'Account not found' });
    const { accountId, asOf, ...f } = body;
    const row = await db.financedItem.create({ data: { ...f, userId: req.dbUserId!, utilityAccountId: accountId, asOf: atNoon(asOf ?? today()) } });
    res.status(201).json({ id: row.id });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0]?.message ?? 'Check the figures.' });
    next(err);
  }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const row = await db.financedItem.findFirst({ where: { id: req.params.id, userId: req.dbUserId! } });
    if (!row) return res.status(404).json({ error: 'Not found' });
    const { paidOff, ...rest } = z.object({ paidOff: z.boolean().optional() }).passthrough().parse(req.body ?? {});
    if (paidOff !== undefined && !Object.keys(rest).length) {
      await db.financedItem.update({ where: { id: row.id }, data: { paidOffAt: paidOff ? atNoon(today()) : null } });
      return res.json({ ok: true });
    }
    // Figures changed: true as of today unless a day is given.
    const f = Fields.parse({ label: row.label, lineLast4: row.lineLast4, monthly: Number(row.monthly), paymentsMade: row.paymentsMade, paymentsTotal: row.paymentsTotal, remaining: num(row.remaining), totalAmount: num(row.totalAmount), notes: row.notes, ...rest });
    const { asOf, ...data } = f;
    await db.financedItem.update({ where: { id: row.id }, data: { ...data, asOf: atNoon(asOf ?? today()), ...(paidOff !== undefined ? { paidOffAt: paidOff ? atNoon(today()) : null } : {}) } });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0]?.message ?? 'Check the figures.' });
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const { count } = await db.financedItem.deleteMany({ where: { id: req.params.id, userId: req.dbUserId! } });
    if (!count) return res.status(404).json({ error: 'Not found' });
    res.status(204).send();
  } catch (err) { next(err); }
});

const READ_PROMPT = `These pages are a carrier's or provider's equipment / device installment plan page (T-Mobile's "Equipment" tab with "Active EIPs", Verizon's device payments, AT&T Installment), or a bill with such plans on it. List every item being paid off in installments. Answer with JSON only:
{ "asOf": "YYYY-MM-DD the page or bill is dated, else null",
  "items": [ { "label": "the device or item as named (e.g. \\"iPhone 16 Pro\\"), else null",
    "line": "the phone line it is on — ONLY its last 4 digits",
    "monthly": monthly payment as a number,
    "paymentsMade": how many payments are made (\\"12 of 24\\" → 12), or null,
    "paymentsRemaining": payments remaining as a number, or null,
    "paymentsTotal": payments in all (\\"12 of 24\\" → 24),
    "remaining": the balance left to pay as a number, or null,
    "totalAmount": the full price financed as a number (\\"$584.59 / $1,199.99\\" → 1199.99), or null } ] }
Never invent a figure: null when it is not on the page. One item per device or line.`;

let client: Anthropic | null = null;
function anthropic(): Anthropic {
  if (!client) {
    if (!process.env.ANTHROPIC_API_KEY) throw Object.assign(new Error('Reading needs the AI key (ANTHROPIC_API_KEY).'), { status: 503 });
    client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return client;
}

router.post('/read', async (req, res, next) => {
  try {
    const { accountId, files } = z.object({ accountId: z.string(), files: z.array(z.object({ name: z.string().max(200), data: z.string().min(1) })).min(1).max(6) }).parse(req.body);
    if (!(await ownAccount(req.dbUserId!, accountId))) return res.status(404).json({ error: 'Account not found' });
    const bufs = files.map(f => ({ buf: Buffer.from(f.data, 'base64'), name: f.name }));
    if (bufs.reduce((s, f) => s + f.buf.length, 0) > 20 * 1024 * 1024) return res.status(400).json({ error: 'Those files are over 20 MB together — send fewer or smaller screenshots.' });
    const { detectContentType } = await import('../services/s3Service');
    for (const f of bufs) if (!/^(application\/pdf|image\/)/.test(detectContentType(f.buf, f.name))) return res.status(400).json({ error: `${f.name}: send a screenshot or a PDF.` });
    const { askClaude, jsonIn, needsJson } = await import('../ai/models');
    const { fileBlockForClaude } = await import('../services/pdfImportService');
    const blocks = await Promise.all(bufs.map(f => fileBlockForClaude(f.buf, f.name)));
    const { text } = await askClaude(anthropic(), {
      label: bufs.map(f => f.name).join(', ').slice(0, 80), feature: 'financed-read', maxTokens: 2500, check: needsJson,
      messages: [{ role: 'user', content: [...blocks, { type: 'text', text: READ_PROMPT }] }],
    });
    const raw = jsonIn(text);
    const items = cleanFinanced(raw);
    if (!items.length) return res.status(422).json({ error: 'No installment plans were found on those pages.' });
    const asOf = typeof raw?.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.asOf) ? raw.asOf : today();
    res.json({ asOf, items });
  } catch (err: any) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    if (err instanceof z.ZodError) return res.status(400).json({ error: 'Send the files to read.' });
    next(err);
  }
});

export default router;
