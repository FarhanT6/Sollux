/**
 * Price changes (Money → Price changes): how rent, every bill, insurance and property tax have moved,
 * as series the page draws (services/priceChanges.ts).
 */
import { Router } from 'express';
import { z } from 'zod';
import { attachDbUser } from '../middleware/requireAuth';
import { priceChanges } from '../services/priceChanges';

const router = Router();
router.use(attachDbUser);

// GET /api/price-changes?propertyId=
router.get('/', async (req, res, next) => {
  try {
    const q = z.object({ propertyId: z.string().max(64).optional() }).parse(req.query);
    res.json(await priceChanges(req.dbUserId!, { propertyId: q.propertyId || undefined }));
  } catch (err) { next(err); }
});

export default router;
