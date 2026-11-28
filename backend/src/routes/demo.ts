/**
 * The demo portfolio in a hosted account (Settings → Account → Demo data): the team's shared dev
 * login fills itself with the invented operation (src/demo) and can start it over. Only for logins
 * listed in DEMO_LOGINS (comma-separated emails) — loading gives the account an active Portfolio
 * plan, so it must not be open to anyone — and only into an account that is empty or already the
 * demo, never an admin's. Runs in the background; GET reports where it stands and lists the
 * scenarios staged (src/demo/scenarios.ts).
 */
import { Router } from 'express';
import { db } from '../config/db';
import { seedDemo } from '../demo/portfolio';
import { clearDemoAccount } from '../demo/clear';
import { uploadDocument } from '../services/s3Service';
import type { DemoScenario } from '../demo/scenarios';
import { attachDbUser } from '../middleware/requireAuth';

const router = Router();
router.use(attachDbUser);
const statusKey = (userId: string) => `demo-load:${userId}`;
interface LoadStatus { state: 'running' | 'done' | 'failed'; startedAt: string; finishedAt?: string; error?: string; counts?: Record<string, number>; scenarios?: DemoScenario[] }

export function demoLoginAllowed(email: string): boolean {
  return (process.env.DEMO_LOGINS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean).includes(email.toLowerCase());
}

async function readStatus(userId: string): Promise<LoadStatus | null> {
  const row = await db.appSetting.findUnique({ where: { key: statusKey(userId) } });
  try { return row ? JSON.parse(row.value) as LoadStatus : null; } catch { return null; }
}
const writeStatus = (userId: string, s: LoadStatus) =>
  db.appSetting.upsert({ where: { key: statusKey(userId) }, create: { key: statusKey(userId), value: JSON.stringify(s) }, update: { value: JSON.stringify(s) } });

async function isEmpty(userId: string): Promise<boolean> {
  const n = await Promise.all([
    db.property.count({ where: { userId } }), db.bankAccount.count({ where: { userId } }), db.creditCard.count({ where: { userId } }),
    db.loan.count({ where: { userId } }), db.tenant.count({ where: { userId } }), db.expense.count({ where: { userId } }),
  ]);
  return n.every(x => x === 0);
}

router.get('/', async (req, res, next) => {
  try {
    const userId = req.dbUserId!;
    const u = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, isDemo: true } });
    const allowed = demoLoginAllowed(u.email) && !!req.isAccountOwner && !req.isPlatformAdmin;
    const status = await readStatus(userId);
    res.json({ isDemo: u.isDemo, allowed, canLoad: allowed && (u.isDemo || await isEmpty(userId)), status });
  } catch (err) { next(err); }
});

router.post('/load', async (req, res, next) => {
  try {
    const userId = req.dbUserId!;
    const u = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, isDemo: true } });
    if (!req.isAccountOwner) return res.status(403).json({ error: 'Only the account owner can load the demo.' });
    if (req.isPlatformAdmin) return res.status(403).json({ error: 'Not into an admin account: use a separate login for the demo.' });
    if (!demoLoginAllowed(u.email)) return res.status(403).json({ error: 'This login is not a demo login. Add its email to DEMO_LOGINS on the server to use it for the demo.' });
    if (!u.isDemo && !await isEmpty(userId)) return res.status(409).json({ error: 'This account already has records. The demo only goes into an empty account or one that is already the demo.' });
    const now = await readStatus(userId);
    if (now?.state === 'running' && Date.now() - new Date(now.startedAt).getTime() < 15 * 60_000) return res.status(409).json({ error: 'The demo is loading already.' });

    const startedAt = new Date().toISOString();
    await writeStatus(userId, { state: 'running', startedAt });
    res.status(202).json({ started: true });
    void (async () => {
      try {
        if (u.isDemo) await clearDemoAccount(userId);
        // An active Portfolio plan: the team's login never runs out of trial (DEMO_LOGINS only).
        await db.user.update({ where: { id: userId }, data: { isDemo: true, subscriptionTier: 'PORTFOLIO', subscriptionStatus: 'active' } });
        const { count, scenarios } = await seedDemo(db, userId, {
          // On the local dev stack the mock tenant sign-in (scripts/dev/clerkStub.cjs) is unit A's tenant.
          aiUsage: false, tenantClerkUserId: process.env.SOLLUX_DEV_STACK ? 'user_tenant_mock' : null,
          savePdf: async (key, bytes) => { await uploadDocument(key, Buffer.from(bytes), 'application/pdf').catch(() => {}); },
        });
        await writeStatus(userId, { state: 'done', startedAt, finishedAt: new Date().toISOString(), counts: count, scenarios });
      } catch (e) {
        await writeStatus(userId, { state: 'failed', startedAt, finishedAt: new Date().toISOString(), error: (e as Error).message.slice(0, 500) });
      }
    })();
  } catch (err) { next(err); }
});

export default router;
