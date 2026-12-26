import { Router } from 'express';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { getPropertyPnL, getPortfolioPnL, getMonthlyPnL } from '../lib/pnl';
import { pnlStatement, savePicks, pnlPdf, pnlCsv, pnlFileName, PnlError } from '../services/pnlStatement';
import { cleanPicks, type Basis } from '../lib/pnlStatement';

const router = Router();
router.use(attachDbUser);

// GET /api/pnl/portfolio?start=&end=
router.get('/portfolio', async (req, res, next) => {
  try {
    const start = req.query.start ? new Date(req.query.start as string) : new Date(new Date().getFullYear(), 0, 1);
    const end = req.query.end ? new Date(req.query.end as string) : new Date(new Date().getFullYear() + 1, 0, 1);
    const result = await getPortfolioPnL({ start, end }, req.dbUserId!);
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/pnl/property/:id?start=&end=
router.get('/property/:id', async (req, res, next) => {
  try {
    const start = req.query.start ? new Date(req.query.start as string) : new Date(new Date().getFullYear(), 0, 1);
    const end = req.query.end ? new Date(req.query.end as string) : new Date(new Date().getFullYear() + 1, 0, 1);
    const result = await getPropertyPnL(req.params.id, { start, end }, req.dbUserId!);
    res.json(result);
  } catch (err) { next(err); }
});

// GET /api/pnl/monthly?year=&propertyId=
router.get('/monthly', async (req, res, next) => {
  try {
    const year = req.query.year ? Number(req.query.year) : new Date().getFullYear();
    const propertyId = req.query.propertyId as string | undefined;
    if (propertyId) {
      const prop = await db.property.findFirst({ where: { id: propertyId, userId: req.dbUserId! } });
      if (!prop) return res.status(404).json({ error: 'Property not found' });
    }
    const result = await getMonthlyPnL(year, req.dbUserId!, propertyId);
    res.json(result);
  } catch (err) { next(err); }
});

// ─── One property's P&L statement, with what the owner leaves out (services/pnlStatement.ts) ───
// GET /api/pnl/statement/:propertyId?from=YYYY-MM&to=YYYY-MM&basis=paid|billed — with the saved picks;
// PUT …/picks saves them; …/statement/:propertyId.pdf / .csv are the same statement as files.
const MONTH = /^\d{4}-\d{2}$/;
function range(q: any) {
  const now = new Date();
  const thisMonth = now.toISOString().slice(0, 7);
  const from = typeof q.from === 'string' && MONTH.test(q.from) ? q.from : `${now.getUTCFullYear()}-01`;
  const to = typeof q.to === 'string' && MONTH.test(q.to) ? q.to : thisMonth;
  const basis: Basis = q.basis === 'billed' ? 'billed' : 'paid';
  if (to < from) throw new PnlError('The end month is before the start.');
  return { from, to, basis };
}
const pnlFail = (res: any, next: any, err: unknown) => {
  if (err instanceof PnlError) return res.status(err.status).json({ error: err.message });
  next(err);
};

// The files first: ":propertyId" alone would take "<id>.pdf" as the id.
router.get('/statement/:propertyId.:format(pdf|csv)', async (req, res, next) => {
  try {
    const { from, to, basis } = range(req.query);
    const s = await pnlStatement(req.dbUserId!, req.params.propertyId, from, to, basis);
    const name = pnlFileName(s, req.params.format as 'pdf' | 'csv');
    const disposition = `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${name.replace(/[^\x20-\x7e]/g, '')}"`;
    res.setHeader('Content-Disposition', disposition);
    if (req.params.format === 'csv') { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); return res.send(pnlCsv(s)); }
    res.setHeader('Content-Type', 'application/pdf');
    res.send(Buffer.from(await pnlPdf(s)));
  } catch (err) { pnlFail(res, next, err); }
});

router.get('/statement/:propertyId', async (req, res, next) => {
  try {
    const { from, to, basis } = range(req.query);
    res.json(await pnlStatement(req.dbUserId!, req.params.propertyId, from, to, basis));
  } catch (err) { pnlFail(res, next, err); }
});

router.put('/statement/:propertyId/picks', async (req, res, next) => {
  try {
    const prop = await db.property.findFirst({ where: { id: req.params.propertyId, userId: req.dbUserId! }, select: { id: true } });
    if (!prop) return res.status(404).json({ error: 'Property not found' });
    res.json(await savePicks(req.dbUserId!, prop.id, cleanPicks(req.body)));
  } catch (err) { pnlFail(res, next, err); }
});

export default router;
