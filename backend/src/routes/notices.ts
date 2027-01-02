/**
 * 3-day notices to pay rent or quit, in the owner's own form (services/noticeDocuments.ts): a draft from
 * the lease (each month owed on its due day, lib/threeDayNotice.ts), a live preview while it is edited,
 * saved as served, and downloaded as the PDF to print or the Word file to change by hand.
 */
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { monthRentDue } from '../lib/rentDue';
import { homeToday } from '../lib/rentDueState';
import { DEFAULT_HOURS, noticeFileName, noticeLines, noticeTotal, premisesOf, totalText, type NoticeContent, type NoticePayable } from '../lib/threeDayNotice';
import { noticeDocx, noticePdf } from '../services/noticeDocuments';
import { addPreset, changePreset, listPresets, presetFor, rememberFor, removePreset } from '../services/payablePresets';

const router = Router();
router.use(attachDbUser);

const leaseInclude = {
  unit: { include: { property: { include: { _count: { select: { units: true } } } } } },
  leaseTenants: { include: { tenant: true }, orderBy: { isPrimary: 'desc' as const } },
};

// GET /api/notices?leaseId=&propertyId=
router.get('/', async (req, res, next) => {
  try {
    const { leaseId, propertyId } = req.query;
    const notices = await db.rentNotice.findMany({
      where: {
        lease: {
          // The property filter goes inside the owner check: spread beside it, it replaced it.
          unit: { property: { userId: req.dbUserId! }, ...(propertyId ? { propertyId: propertyId as string } : {}) },
          ...(leaseId ? { id: leaseId as string } : {}),
        },
      },
      include: { lease: { include: { unit: { include: { property: { select: { id: true, address: true, nickname: true } } } }, leaseTenants: { include: { tenant: true } } } } },
      orderBy: { noticeDate: 'desc' },
    });
    res.json(notices);
  } catch (err) { next(err); }
});

const Payable = z.object({
  name: z.string().trim().max(120), phone: z.string().trim().max(40).default(''), address: z.string().trim().max(240),
  email: z.string().trim().max(120).default(''), hours: z.string().trim().max(200).default(DEFAULT_HOURS),
});
const Line = z.object({ amount: z.number().min(0).max(10_000_000), dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
const Content = z.object({
  to: z.string().trim().max(300), premises: z.string().trim().max(300),
  lines: z.array(Line).max(36), noticeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  signer: z.string().trim().max(120), payable: Payable,
});
/** A notice ready to serve: everything filled in, at least one month owed. */
const Complete = Content.extend({
  to: z.string().trim().min(1, 'Who the notice is to').max(300),
  premises: z.string().trim().min(1, 'The premises').max(300),
  lines: z.array(Line.extend({ amount: z.number().positive().max(10_000_000) })).min(1, 'At least one month owed').max(36),
  signer: z.string().trim().min(1, 'Who signs it').max(120),
  payable: Payable.extend({ name: z.string().trim().min(1, 'Who the rent is paid to').max(120), address: z.string().trim().min(1, 'Where the rent is paid').max(240) }),
});

/** The account's saved payable-to details and signer, with the form's hours when none were saved. */
async function savedPayable(userId: string): Promise<{ payable: NoticePayable; signer: string }> {
  const u = await db.user.findUnique({ where: { id: userId }, select: { rentPayableToJson: true } });
  const j = (u?.rentPayableToJson ?? {}) as Partial<NoticePayable & { signer: string }>;
  return {
    payable: { name: j.name ?? '', phone: j.phone ?? '', address: j.address ?? '', email: j.email ?? '', hours: j.hours || DEFAULT_HOURS },
    signer: j.signer ?? '',
  };
}

// ── Presets: who signs, and who the rent is paid to (services/payablePresets.ts) ──
const Preset = z.object({ label: z.string().trim().min(1).max(60), signer: z.string().trim().max(120).default(''), payable: Payable });
const TAKEN = 'You already have a preset with that name.';
router.get('/presets', async (req, res, next) => {
  try { res.json(await listPresets(req.dbUserId!)); } catch (err) { next(err); }
});
router.post('/presets', async (req, res, next) => {
  try {
    const { label, ...d } = Preset.parse(req.body);
    const made = await addPreset(req.dbUserId!, label, d);
    if (made === 'taken') return res.status(409).json({ error: TAKEN });
    res.status(201).json(made);
  } catch (err) { next(err); }
});
// A new name, new details, or both.
router.patch('/presets/:pid', async (req, res, next) => {
  try {
    const b = z.object({ label: Preset.shape.label.optional(), details: Preset.omit({ label: true }).optional() }).parse(req.body);
    const saved = await changePreset(req.dbUserId!, req.params.pid, b.label, b.details);
    if (saved === 'taken') return res.status(409).json({ error: TAKEN });
    if (!saved) return res.status(404).json({ error: 'Preset not found' });
    res.json(saved);
  } catch (err) { next(err); }
});
router.delete('/presets/:pid', async (req, res, next) => {
  try {
    if (!(await removePreset(req.dbUserId!, req.params.pid))) return res.status(404).json({ error: 'Preset not found' });
    res.status(204).send();
  } catch (err) { next(err); }
});

// GET /api/notices/draft/:leaseId — the notice Sollux would serve today: who it is to, the premises, each
// month owed on its due day, the payable-to details; with anything the owner should know first.
router.get('/draft/:leaseId', async (req, res, next) => {
  try {
    const lease = await db.lease.findFirst({
      where: { id: req.params.leaseId, unit: { property: { userId: req.dbUserId! } } },
      include: { ...leaseInclude, rentPayments: true },
    });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const today = homeToday();
    const month = today.slice(0, 7);
    const period = new Date(`${month}-01T00:00:00.000Z`);
    const credited = lease.rentPayments
      .filter(p => p.status === 'RECEIVED' && p.applyTo !== 'HISTORY' && p.periodDate.toISOString().slice(0, 7) === month)
      .reduce((s, p) => s + Number(p.amount) - Number(p.appliedToArrears), 0);
    const thisMonthOwed = Math.max(0, Math.round((monthRentDue(lease, period) - credited) * 100) / 100);
    const { lines, leftOut } = noticeLines({ lease, thisMonthOwed, today });
    const saved = await savedPayable(req.dbUserId!);
    const lastSigner = saved.signer || (await db.rentNotice.findFirst({ where: { lease: { unit: { property: { userId: req.dbUserId! } } } }, orderBy: { createdAt: 'desc' }, select: { signedByName: true } }))?.signedByName || '';
    const p = lease.unit.property;
    // The preset this property's last notice used, else the account's last details.
    const preset = await presetFor(req.dbUserId!, p.id);
    const content: NoticeContent = {
      to: lease.leaseTenants.map(lt => lt.tenant.fullName).filter(Boolean).join(', '),
      premises: premisesOf(p, { label: lease.unit.unitLabel, several: p._count.units > 1 }),
      lines, noticeDate: today, signer: preset ? preset.signer : lastSigner, payable: preset ? { ...preset.payable, hours: preset.payable.hours || DEFAULT_HOURS } : saved.payable,
    };
    const warnings: string[] = [];
    if (p.state && !/^(ca|california)$/i.test(p.state.trim())) warnings.push(`This is California's 3-day notice; ${p.state} has its own notice rules. Check them before serving it.`);
    if (leftOut > 0) warnings.push(`${totalText(leftOut)} of rent due more than a year ago is left out: a California 3-day notice can demand only the last year's rent.`);
    if (!lines.length) warnings.push(thisMonthOwed > 0 ? 'Nothing is late yet: this month is not past its due day and grace days.' : 'Nothing is owed: no back rent and this month is paid.');
    const backRent = Number(lease.arrearsBalance);
    res.json({ content, total: noticeTotal(lines), backRent, thisMonthOwed, leftOut, warnings });
  } catch (err) { next(err); }
});

// POST /api/notices/preview — the PDF of a notice as it is being written (nothing saved).
router.post('/preview', async (req, res, next) => {
  try {
    const content = Content.parse(req.body);
    const pdf = await noticePdf(content);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(pdf));
  } catch (err) { next(err); }
});

/** A saved notice's content: as served, or for a notice from before that was kept, from its lease and the account. */
async function contentOf(userId: string, id: string): Promise<{ content: NoticeContent } | null> {
  const n = await db.rentNotice.findFirst({
    where: { id, lease: { unit: { property: { userId } } } },
    include: { lease: { include: leaseInclude } },
  });
  if (!n) return null;
  const d = (n.detailsJson ?? {}) as Partial<NoticeContent>;
  const saved = d.payable ? null : await savedPayable(userId);
  const p = n.lease.unit.property;
  return {
    content: {
      to: d.to ?? n.lease.leaseTenants.map(lt => lt.tenant.fullName).join(', '),
      premises: d.premises ?? premisesOf(p, { label: n.lease.unit.unitLabel, several: p._count.units > 1 }),
      // A line saved without its due date (an early notice) is dated the notice's own day.
      lines: (Array.isArray(n.lineItems) ? n.lineItems as { amount?: unknown; dueDate?: unknown }[] : []).map(l => ({
        amount: Number(l.amount) || 0,
        dueDate: typeof l.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(l.dueDate) ? l.dueDate.slice(0, 10) : n.noticeDate.toISOString().slice(0, 10),
      })),
      noticeDate: n.noticeDate.toISOString().slice(0, 10),
      signer: n.signedByName,
      payable: d.payable ?? saved!.payable,
    },
  };
}

router.get('/:id', async (req, res, next) => {
  try {
    const notice = await db.rentNotice.findFirst({
      where: { id: req.params.id, lease: { unit: { property: { userId: req.dbUserId! } } } },
      include: { lease: { include: { unit: { include: { property: true } }, leaseTenants: { include: { tenant: true } } } } },
    });
    if (!notice) return res.status(404).json({ error: 'Notice not found' });
    const c = await contentOf(req.dbUserId!, notice.id);
    res.json({ ...notice, content: c?.content ?? null, fileName: c ? noticeFileName(c.content) : null });
  } catch (err) { next(err); }
});

// GET /api/notices/:id/pdf (?inline=1 to view) and /:id/docx — the notice in the owner's form.
router.get('/:id/:format(pdf|docx)', async (req, res, next) => {
  try {
    const c = await contentOf(req.dbUserId!, req.params.id);
    if (!c) return res.status(404).json({ error: 'Notice not found' });
    const name = noticeFileName(c.content);
    const isPdf = req.params.format === 'pdf';
    const body = isPdf ? Buffer.from(await noticePdf(c.content)) : await noticeDocx(c.content);
    res.setHeader('Content-Type', isPdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `${isPdf && req.query.inline ? 'inline' : 'attachment'}; filename="${name.replace(/"/g, '')}.${req.params.format}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(body);
  } catch (err) { next(err); }
});

// POST /api/notices — save a notice as served. The payable-to details and signer are kept for the next one.
router.post('/', async (req, res, next) => {
  try {
    const body = z.object({ leaseId: z.string(), content: Complete }).parse(req.body);
    const lease = await db.lease.findFirst({ where: { id: body.leaseId, unit: { property: { userId: req.dbUserId! } } }, include: { unit: { select: { propertyId: true } } } });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });
    const c = body.content;
    const notice = await db.rentNotice.create({
      data: {
        leaseId: lease.id, noticeDate: new Date(`${c.noticeDate}T12:00:00.000Z`),
        lineItems: c.lines, totalDue: noticeTotal(c.lines), signedByName: c.signer,
        signedByPhone: c.payable.phone || null, signedByEmail: c.payable.email || null, signedByAddress: c.payable.address || null,
        detailsJson: { to: c.to, premises: c.premises, payable: c.payable },
      },
    });
    await db.user.update({ where: { id: req.dbUserId! }, data: { rentPayableToJson: { ...c.payable, signer: c.signer } } });
    await rememberFor(req.dbUserId!, lease.unit.propertyId, { signer: c.signer, payable: c.payable });
    res.status(201).json(notice);
  } catch (err) { next(err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const existing = await db.rentNotice.findFirst({ where: { id: req.params.id, lease: { unit: { property: { userId: req.dbUserId! } } } } });
    if (!existing) return res.status(404).json({ error: 'Notice not found' });
    await db.rentNotice.delete({ where: { id: req.params.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

export default router;
