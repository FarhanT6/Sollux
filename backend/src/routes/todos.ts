/**
 * To-dos for each property (services/todos.ts): list (records' to-dos made and every to-do checked first, at
 * most every 10 minutes), add, edit, the owner's word on one (done, approve, deny, dismiss, reopen), remove.
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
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
  try { res.json(await todoCounts(req.dbUserId!)); } catch (err) { fail(res, next, err); }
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

// POST /api/todos/:id/done | approve | deny | dismiss | reopen
router.post('/:id/:action', async (req, res, next) => {
  try {
    const action = req.params.action;
    if (!['done', 'approve', 'deny', 'dismiss', 'reopen'].includes(action)) return res.status(404).json({ error: 'Not found' });
    const t = await actOnTodo(req.dbUserId!, req.params.id, action as 'done');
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
