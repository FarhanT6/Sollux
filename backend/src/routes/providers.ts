/** Provider suggestions as the owner types a company's name (services/providerSuggest.ts). */
import { Router } from 'express';
import { attachDbUser } from '../middleware/requireAuth';
import { suggestProviders } from '../services/providerSuggest';

const router = Router();
router.use(attachDbUser);

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

router.get('/suggest', async (req, res) => {
  try {
    res.json({ suggestions: await suggestProviders(req.dbUserId!, str(req.query.q, 120), str(req.query.propertyId, 64) || undefined) });
  } catch (e) {
    // Typing still works without suggestions.
    res.json({ suggestions: [], error: e instanceof Error ? e.message : 'Provider search failed' });
  }
});

export default router;
