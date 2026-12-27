/** Personal's Overview: what the household owes, what is late and what is due next (services/personalOverview.ts). */
import { Router } from 'express';
import { attachDbUser } from '../middleware/requireAuth';
import { personalOverview } from '../services/personalOverview';

const router = Router();
router.use(attachDbUser);

// GET /api/personal?today=YYYY-MM-DD — everyone's; the page shows one person's by picking theirs out.
router.get('/', async (req, res, next) => {
  try {
    const q = String(req.query.today ?? '');
    const today = /^\d{4}-\d{2}-\d{2}$/.test(q) && !Number.isNaN(Date.parse(q)) ? q : new Date().toISOString().slice(0, 10);
    res.json(await personalOverview(req.dbUserId!, today));
  } catch (err) { next(err); }
});

export default router;
