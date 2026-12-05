/**
 * Clears one account's records — every table that holds them by userId or ownerUserId (family logins
 * included), in passes until foreign keys allow it — and the files the demo stored for it. Used only
 * to start the demo portfolio over (routes/demo.ts, scripts/seed-demo-account.ts), and only on an
 * account that is a demo (users.isDemo); the user row itself is kept.
 */
import { db } from '../config/db';

export async function clearDemoAccount(userId: string): Promise<void> {
  const u = await db.user.findUnique({ where: { id: userId }, select: { isDemo: true } });
  if (!u?.isDemo) throw new Error('Only a demo account is cleared.');
  // Saved routes to a statement are kept by account, not by user: the demo's own go with it.
  const routes = (await db.utilityAccount.findMany({ where: { property: { userId } }, select: { id: true } })).map(a => `acct:${a.id}`);
  if (routes.length) await db.portalRecipe.deleteMany({ where: { key: { in: routes } } });
  const cols = await db.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('userId', 'ownerUserId') AND NOT (table_name = 'users' AND column_name = 'userId')`);
  let left = cols.map(c => ({ table: c.table_name, column: c.column_name }));
  for (let pass = 0; pass < 8 && left.length; pass++) {
    const failed: typeof left = [];
    for (const t of left) {
      try { await db.$executeRawUnsafe(`DELETE FROM "${t.table}" WHERE "${t.column}" = $1`, userId); }
      catch { failed.push(t); }
    }
    left = failed;
  }
  if (left.length) throw new Error(`Could not clear: ${left.map(t => t.table).join(', ')}`);
  await db.appSetting.deleteMany({ where: { key: { in: [`statement-audit:${userId}`, `catch-up:${userId}`, `rent-catch-up:${userId}`] } } });
}
