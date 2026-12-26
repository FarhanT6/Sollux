/**
 * GET /api/finance/overview?year=&propertyId= — lib/financeOverview.ts.
 * GET /api/finance/forecast?from=YYYY-MM&count=&propertyId=&report=1, PUT /api/finance/forecast/rent/:leaseId
 *   { month: YYYY-MM | null (every month), amount | null (clear), note } — services/forecast.ts.
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import { buildOverview } from '../lib/financeOverview';
import { buildForecast, setRentFigure } from '../services/forecast';

const router = Router();
router.use(attachDbUser);

const MONTH = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/);

router.get('/overview', async (req, res, next) => {
  try {
    const q = z.object({ year: z.coerce.number().int().min(2000).max(2100), propertyId: z.string().optional() }).safeParse(req.query);
    if (!q.success) return res.status(400).json({ error: 'Give the year.' });
    res.json(await buildOverview(req.dbUserId!, q.data.year, q.data.propertyId));
  } catch (err) { next(err); }
});

router.get('/forecast', async (req, res, next) => {
  try {
    const q = z.object({ from: MONTH, count: z.coerce.number().int().min(1).max(3).default(1), propertyId: z.string().optional(), report: z.string().optional() }).safeParse(req.query);
    if (!q.success) return res.status(400).json({ error: 'Give the month as YYYY-MM.' });
    res.json(await buildForecast(req.dbUserId!, { ...q.data, report: q.data.report === '1' }));
  } catch (err) { next(err); }
});

router.put('/forecast/rent/:leaseId', async (req, res, next) => {
  try {
    const b = z.object({ month: MONTH.nullable(), amount: z.number().min(0).max(1_000_000).nullable(), note: z.string().max(300).nullable().optional() }).safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: 'Give the amount you expect, and the month (or every month).' });
    if (!await setRentFigure(req.dbUserId!, req.params.leaseId, b.data)) return res.status(404).json({ error: 'Lease not found' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

export default router;
