import { Router } from 'express';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';

const router = Router();
router.use(attachDbUser);

export async function fetchSummary(userId: string) {
  // One database round trip, including the rows behind the due-soon count.
  const now = new Date();
  const end = new Date(now);
  end.setDate(end.getDate() + 7);
  const [row] = await db.$queryRaw<Array<{
    totalProperties:number; totalUtilityAccounts:number; monthlyTotal:number;
    unreadInsights:number; alertInsights:number; billsDueSoonList:unknown[];
  }>>`
    WITH owned AS (
      SELECT id, COALESCE(NULLIF(nickname,''),address) AS label FROM properties WHERE "userId"=${userId}
    ), accounts AS (
      SELECT a.id,a."providerName",a.category,a."propertyId",p.label
      FROM utility_accounts a JOIN owned p ON p.id=a."propertyId"
    ), latest AS (
      SELECT DISTINCT ON (s."utilityAccountId") s."amountDue"
      FROM statements s JOIN accounts a ON a.id=s."utilityAccountId"
      ORDER BY s."utilityAccountId",s."statementDate" DESC
    ), due AS (
      SELECT s.id,s."dueDate" AT TIME ZONE 'UTC' AS "dueDate",s."amountDue",s."pastDueCarried",
        COALESCE(s."billingPeriodEnd",s."statementDate") AT TIME ZONE 'UTC' AS "periodEnd",
        a.id AS "accountId",a."providerName",a.category,a."propertyId",a.label AS "propertyLabel"
      FROM statements s JOIN accounts a ON a.id=s."utilityAccountId"
      WHERE s."amountPaid" IS NULL AND s."dueDate" BETWEEN ${now} AND ${end}
    )
    SELECT (SELECT count(*)::int FROM owned) AS "totalProperties",
      (SELECT count(*)::int FROM accounts) AS "totalUtilityAccounts",
      (SELECT COALESCE(sum("amountDue"),0)::float8 FROM latest) AS "monthlyTotal",
      count(*)::int AS "unreadInsights", (count(*) FILTER (WHERE severity='ALERT'))::int AS "alertInsights",
      (SELECT COALESCE(json_agg(d ORDER BY d."dueDate"),'[]'::json) FROM due d) AS "billsDueSoonList"
    FROM ai_insights i JOIN owned p ON p.id=i."propertyId"
    WHERE NOT i."isRead" AND NOT i."isDismissed"`;
  return { ...row, billsDueSoon: row.billsDueSoonList.length };
}

// Coalesce simultaneous dashboard reads across tabs, never across owners.
// No completed response survives here after the request settles.
const summaries = new Map<string, ReturnType<typeof fetchSummary>>();
router.get('/summary', async (req, res, next) => {
  try {
    const userId = req.dbUserId!;
    const start = performance.now();
    let task = summaries.get(userId);
    if (!task) {
      task = fetchSummary(userId).finally(() => summaries.delete(userId));
      summaries.set(userId, task);
    }
    const summary = await task;
    res.set('Server-Timing', 'overview;dur=' + Math.round(performance.now() - start));
    res.set('Cache-Control', 'private, no-store').json(summary);
  } catch (err) {
    next(err);
  }
});

// GET /api/dashboard/recent-activity
router.get('/recent-activity', async (req, res, next) => {
  try {
    const userId = req.dbUserId!;

    // Both at once, with only the fields the Overview shows (whole statement rows, raw bill data included, came back).
    const [recentPayments, accountsWithBills] = await Promise.all([
      db.payment.findMany({
        where: { utilityAccount: { property: { userId } } },
        orderBy: { paymentDate: 'desc' },
        take: 10,
        include: {
          utilityAccount: {
            select: { providerName: true, category: true, property: { select: { address: true, nickname: true } } },
          },
        },
      }),
      // One upcoming bill per utility account — latest unpaid statement per account
      db.utilityAccount.findMany({
        where: { property: { userId }, syncEnabled: true },
        select: {
          id: true, providerName: true, category: true,
          property: { select: { id: true, address: true, nickname: true } },
          statements: {
            // Not paid: by the owner's mark, else nothing printed as paid on it.
            where: { dueDate: { gte: new Date() }, OR: [{ paidOverride: 'UNPAID' }, { paidOverride: null, amountPaid: null }] },
            orderBy: { statementDate: 'desc' },
            take: 1,
            select: {
              id: true, utilityAccountId: true, statementDate: true, dueDate: true, billingPeriodStart: true, billingPeriodEnd: true,
              amountDue: true, amountPaid: true, pastDueCarried: true, paidOverride: true, isScheduled: true, usageValue: true, usageUnit: true,
            },
          },
        },
      }),
    ]);

    const upcomingBills = accountsWithBills
      .filter(a => a.statements.length > 0)
      .map(a => ({
        ...a.statements[0],
        utilityAccount: {
          id: a.id,
          providerName: a.providerName,
          category: a.category,
          property: a.property,
        },
      }))
      .sort((a, b) => new Date(a.dueDate!).getTime() - new Date(b.dueDate!).getTime());

    res.json({ recentPayments, upcomingBills });
  } catch (err) {
    next(err);
  }
});

// GET /api/dashboard/setup — the setup checklist, read live (services/setupChecklist.ts).
router.get('/setup', async (req, res, next) => {
  try {
    const { setupChecklist } = await import('../services/setupChecklist');
    res.json(await setupChecklist(req.dbUserId!));
  } catch (err) { next(err); }
});

// GET /api/dashboard/needs-you — everything waiting on the owner, in one list (services/needsYou.ts).
router.get('/needs-you', async (req, res, next) => {
  try {
    const { needsYou } = await import('../services/needsYou');
    res.json(await needsYou(req.dbUserId!));
  } catch (err) { next(err); }
});

export default router;
