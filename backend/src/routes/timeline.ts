/**
 * /api/timeline — what happened, for the whole portfolio, a property, a lease or a tenant (services/timeline.ts), and
 * the owner's own entries: add, change, delete, with photos and screenshots kept as documents linked to the entry
 * (signed links only).
 */
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { uploadDocument, getSignedDocumentUrl } from '../services/s3Service';
import { timelineItems, timelinePdf, timelineScope, type TimelineFilter } from '../services/timeline';
import { GROUP_KEYS, NOTE_KIND_KEYS, WHO_KEYS, timelineCsv, type TimelineGroup } from '../lib/timeline';
import { homeToday } from '../lib/rentDueState';

const router = Router();
router.use(attachDbUser);

function filterOf(q: Record<string, unknown>): TimelineFilter {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const groups = (str(q.groups) ?? '').split(',').filter((g): g is TimelineGroup => (GROUP_KEYS as readonly string[]).includes(g));
  return {
    propertyId: str(q.propertyId), leaseId: str(q.leaseId), tenantId: str(q.tenantId),
    groups: groups.length ? groups : null, from: str(q.from), to: str(q.to), q: str(q.q),
  };
}

router.get('/', async (req, res, next) => {
  try {
    const r = await timelineItems(req.dbUserId!, filterOf(req.query as Record<string, unknown>));
    if (!r) return res.status(404).json({ error: 'Not found' });
    res.json(r);
  } catch (err) { next(err); }
});

// GET /export.pdf | /export.csv — the same list as a file (the PDF oldest first, as a record is read).
router.get('/export.:format(pdf|csv)', async (req, res, next) => {
  try {
    const f = filterOf(req.query as Record<string, unknown>);
    const r = await timelineItems(req.dbUserId!, f);
    if (!r) return res.status(404).json({ error: 'Not found' });
    const s = await timelineScope(req.dbUserId!, f);
    const today = homeToday();
    const name = `${s.title.replace(/\s*·\s*/g, ' - ')} - ${today}.${req.params.format}`.replace(/[\\/:*?"<>|]+/g, '').replace(/[^\x20-\x7e]/g, '');
    res.setHeader('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${name}"`);
    if (req.params.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      return res.send(timelineCsv(r.items));
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.send(Buffer.from(await timelinePdf(r.items, { title: s.title, scope: s.scope, from: r.from, to: r.to, today })));
  } catch (err) { next(err); }
});

const EntrySchema = z.object({
  /** YYYY-MM-DD, or a full ISO time when the time of day is known. */
  occurredAt: z.string().min(10),
  hasTime: z.boolean().default(false),
  propertyId: z.string().nullable().optional(),
  leaseId: z.string().nullable().optional(),
  tenantId: z.string().nullable().optional(),
  kind: z.enum(NOTE_KIND_KEYS).default('NOTE'),
  who: z.enum(WHO_KEYS).nullable().optional(),
  whoName: z.string().max(120).nullable().optional(),
  title: z.string().trim().min(1).max(300),
  detail: z.string().max(10000).nullable().optional(),
});

/** The entry's property, lease and tenant, checked to be the owner's; the lease's property and tenant fill in. */
async function scopeOf(userId: string, b: { propertyId?: string | null; leaseId?: string | null; tenantId?: string | null }) {
  let propertyId = b.propertyId ?? null;
  let tenantId = b.tenantId ?? null;
  const leaseId = b.leaseId ?? null;
  if (leaseId) {
    const l = await db.lease.findFirst({ where: { id: leaseId, unit: { property: { userId } } }, select: { unit: { select: { propertyId: true } }, leaseTenants: { select: { tenantId: true, isPrimary: true } } } });
    if (!l) return null;
    propertyId = l.unit.propertyId;
    if (tenantId && !l.leaseTenants.some(t => t.tenantId === tenantId)) tenantId = null;
    tenantId ??= (l.leaseTenants.find(t => t.isPrimary) ?? l.leaseTenants[0])?.tenantId ?? null;
  }
  if (propertyId && !(await db.property.findFirst({ where: { id: propertyId, userId }, select: { id: true } }))) return null;
  if (tenantId && !(await db.tenant.findFirst({ where: { id: tenantId, userId }, select: { id: true } }))) return null;
  return { propertyId, leaseId, tenantId };
}

function whenOf(occurredAt: string, hasTime: boolean): Date | null {
  const d = hasTime ? new Date(occurredAt) : new Date(`${occurredAt.slice(0, 10)}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

router.post('/', async (req, res, next) => {
  try {
    const b = EntrySchema.parse(req.body);
    const scope = await scopeOf(req.dbUserId!, b);
    if (!scope) return res.status(404).json({ error: 'Property, lease or tenant not found' });
    const at = whenOf(b.occurredAt, b.hasTime);
    if (!at) return res.status(400).json({ error: 'When did it happen?' });
    const e = await db.timelineEntry.create({ data: {
      userId: req.dbUserId!, ...scope, occurredAt: at, hasTime: b.hasTime, kind: b.kind,
      who: b.who ?? null, whoName: b.whoName?.trim() || null, title: b.title, detail: b.detail?.trim() || null,
    } });
    res.status(201).json(e);
  } catch (err) { next(err); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const existing = await db.timelineEntry.findFirst({ where: { id: req.params.id, userId: req.dbUserId! } });
    if (!existing) return res.status(404).json({ error: 'Not found' });
    const b = EntrySchema.partial().parse(req.body);
    const touchesScope = b.propertyId !== undefined || b.leaseId !== undefined || b.tenantId !== undefined;
    const scope = touchesScope ? await scopeOf(req.dbUserId!, {
      propertyId: b.propertyId !== undefined ? b.propertyId : existing.propertyId,
      leaseId: b.leaseId !== undefined ? b.leaseId : existing.leaseId,
      tenantId: b.tenantId !== undefined ? b.tenantId : b.leaseId !== undefined ? null : existing.tenantId,
    }) : {};
    if (!scope) return res.status(404).json({ error: 'Property, lease or tenant not found' });
    let at: Date | undefined;
    if (b.occurredAt !== undefined) {
      const d = whenOf(b.occurredAt, b.hasTime ?? existing.hasTime);
      if (!d) return res.status(400).json({ error: 'When did it happen?' });
      at = d;
    }
    const e = await db.timelineEntry.update({ where: { id: existing.id }, data: {
      ...scope,
      ...(at ? { occurredAt: at } : {}),
      ...(b.hasTime !== undefined ? { hasTime: b.hasTime } : {}),
      ...(b.kind !== undefined ? { kind: b.kind } : {}),
      ...(b.who !== undefined ? { who: b.who } : {}),
      ...(b.whoName !== undefined ? { whoName: b.whoName?.trim() || null } : {}),
      ...(b.title !== undefined ? { title: b.title } : {}),
      ...(b.detail !== undefined ? { detail: b.detail?.trim() || null } : {}),
    } });
    res.json(e);
  } catch (err) { next(err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const e = await db.timelineEntry.findFirst({ where: { id: req.params.id, userId: req.dbUserId! } });
    if (!e) return res.status(404).json({ error: 'Not found' });
    await db.$transaction([
      db.document.deleteMany({ where: { userId: req.dbUserId!, linkedType: 'TimelineEntry', linkedId: e.id } }),
      db.timelineEntry.delete({ where: { id: e.id } }),
    ]);
    res.status(204).send();
  } catch (err) { next(err); }
});

// Files on an entry: a photo of the damage, a screenshot of the tenant's text.
router.post('/:id/files', async (req, res, next) => {
  try {
    const b = z.object({ fileData: z.string().min(1), filename: z.string().max(200).optional() }).parse(req.body);
    const e = await db.timelineEntry.findFirst({ where: { id: req.params.id, userId: req.dbUserId! } });
    if (!e) return res.status(404).json({ error: 'Not found' });
    const buffer = Buffer.from(b.fileData, 'base64');
    if (buffer.length > 15 * 1024 * 1024) return res.status(413).json({ error: 'That file is over 15 MB' });
    const filename = (b.filename || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    const key = `${req.dbUserId}/${e.propertyId ?? 'general'}/timeline/${e.id}/${Date.now()}_${filename}`;
    await uploadDocument(key, buffer);
    const doc = await db.document.create({ data: {
      userId: req.dbUserId!, propertyId: e.propertyId, category: 'CORRESPONDENCE', title: b.filename || filename,
      s3Key: key, sourceType: 'UPLOAD', linkedType: 'TimelineEntry', linkedId: e.id, notes: e.title.slice(0, 300),
    } });
    res.status(201).json({ id: doc.id, title: doc.title });
  } catch (err) { next(err); }
});

router.get('/:id/files/:docId/url', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({ where: { id: req.params.docId, userId: req.dbUserId!, linkedType: 'TimelineEntry', linkedId: req.params.id } });
    if (!doc) return res.status(404).json({ error: 'Not found' });
    res.json({ url: await getSignedDocumentUrl(doc.s3Key) });
  } catch (err) { next(err); }
});

router.delete('/:id/files/:docId', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({ where: { id: req.params.docId, userId: req.dbUserId!, linkedType: 'TimelineEntry', linkedId: req.params.id } });
    if (!doc) return res.status(404).json({ error: 'Not found' });
    await db.document.delete({ where: { id: doc.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

export default router;
