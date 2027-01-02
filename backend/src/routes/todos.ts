/**
 * To-dos for each property (services/todos.ts): list (records' to-dos made and every to-do checked first: at once
 * after anything is saved, else at most every 10 minutes), add, edit, the owner's word on one (done, approve, deny, dismiss, reopen), remove.
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import { db } from '../config/db';
import { uploadDocument, getSignedDocumentUrl } from '../services/s3Service';
import { actOnTodo, createTodo, listTodos, refreshTodos, removeTodo, todoCounts, updateTodo, TodoError } from '../services/todos';

const router = Router();
router.use(attachDbUser);

const Input = z.object({
  title: z.string().max(200),
  detail: z.string().max(2000).nullable().optional(),
  propertyId: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  priority: z.string().optional(),
  category: z.string().optional(),
  check: z.unknown().optional(),
  utilityAccountId: z.string().nullable().optional(),
  leaseId: z.string().nullable().optional(),
  loanId: z.string().nullable().optional(),
  policyId: z.string().nullable().optional(),
  repairId: z.string().nullable().optional(),
  taxAssessmentId: z.string().nullable().optional(),
});

const fail = (res: any, next: any, err: any) => {
  if (err instanceof TodoError) return res.status(err.status).json({ error: err.message });
  if (err instanceof z.ZodError) return res.status(400).json({ error: 'Say what needs doing.' });
  next(err);
};

// GET /api/todos?propertyId=&accountId=&status=open|review|done|all
router.get('/', async (req, res, next) => {
  try {
    const userId = req.dbUserId!;
    await refreshTodos(userId, { force: req.query.refresh === '1' });
    const status = ['open', 'review', 'done', 'all'].includes(String(req.query.status)) ? String(req.query.status) as 'open' | 'review' | 'done' | 'all' : undefined;
    const [todos, counts] = await Promise.all([
      listTodos(userId, { propertyId: req.query.propertyId ? String(req.query.propertyId) : undefined, utilityAccountId: req.query.accountId ? String(req.query.accountId) : undefined, status }),
      todoCounts(userId),
    ]);
    res.json({ todos, counts });
  } catch (err) { fail(res, next, err); }
});

// GET /api/todos/counts — for the menu and Needs you.
router.get('/counts', async (req, res, next) => {
  try { await refreshTodos(req.dbUserId!, { ifChanged: true }); res.json(await todoCounts(req.dbUserId!)); } catch (err) { fail(res, next, err); }
});

router.post('/', async (req, res, next) => {
  try { res.json(await createTodo(req.dbUserId!, Input.parse(req.body))); } catch (err) { fail(res, next, err); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const t = await updateTodo(req.dbUserId!, req.params.id, Input.partial().parse(req.body));
    if (!t) return res.status(404).json({ error: 'To-do not found' });
    res.json(t);
  } catch (err) { fail(res, next, err); }
});

// Papers kept with a to-do (a receipt, a confirmation, the letter that settled it): on the property's Documents tab too.
router.post('/:id/documents', async (req, res, next) => {
  try {
    const b = z.object({ fileData: z.string().min(1), filename: z.string().max(200).optional() }).parse(req.body);
    const t = await db.propertyTask.findFirst({ where: { id: req.params.id, userId: req.dbUserId! } });
    if (!t) return res.status(404).json({ error: 'To-do not found' });
    const buffer = Buffer.from(b.fileData, 'base64');
    if (buffer.length > 15 * 1024 * 1024) return res.status(413).json({ error: 'That file is over 15 MB' });
    const filename = (b.filename || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    const key = `${req.dbUserId}/${t.propertyId ?? 'general'}/todos/${t.id}/${Date.now()}_${filename}`;
    await uploadDocument(key, buffer);
    const doc = await db.document.create({ data: {
      userId: req.dbUserId!, propertyId: t.propertyId, category: 'OTHER', title: b.filename || filename,
      s3Key: key, sourceType: 'UPLOAD', linkedType: 'PropertyTask', linkedId: t.id, notes: t.title.slice(0, 300),
    } });
    res.status(201).json({ id: doc.id, title: doc.title });
  } catch (err) { next(err); }
});
router.get('/:id/documents/:docId/url', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({ where: { id: req.params.docId, userId: req.dbUserId!, linkedType: 'PropertyTask', linkedId: req.params.id } });
    if (!doc) return res.status(404).json({ error: 'Not found' });
    res.json({ url: await getSignedDocumentUrl(doc.s3Key) });
  } catch (err) { next(err); }
});
router.delete('/:id/documents/:docId', async (req, res, next) => {
  try {
    const doc = await db.document.findFirst({ where: { id: req.params.docId, userId: req.dbUserId!, linkedType: 'PropertyTask', linkedId: req.params.id } });
    if (!doc) return res.status(404).json({ error: 'Not found' });
    await db.document.delete({ where: { id: doc.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

// POST /api/todos/:id/done | approve | deny | dismiss | reopen
router.post('/:id/:action', async (req, res, next) => {
  try {
    const action = req.params.action;
    if (!['done', 'approve', 'deny', 'dismiss', 'reopen'].includes(action)) return res.status(404).json({ error: 'Not found' });
    // Done with a note of what showed it ("Paid by check #1042", "Filed from the receipt").
    const note = action === 'done' && typeof req.body?.note === 'string' ? req.body.note : null;
    const t = await actOnTodo(req.dbUserId!, req.params.id, action as 'done', note);
    if (!t) return res.status(404).json({ error: 'To-do not found' });
    res.json(t);
  } catch (err) { fail(res, next, err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    if (!(await removeTodo(req.dbUserId!, req.params.id))) return res.status(404).json({ error: 'To-do not found' });
    res.json({ ok: true });
  } catch (err) { fail(res, next, err); }
});

export default router;
