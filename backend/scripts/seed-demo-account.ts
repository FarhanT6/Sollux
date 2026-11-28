/**
 * Puts the demo portfolio (scripts/dev/demo.ts) into ONE account of a hosted Sollux, so someone
 * helping on the product can sign in to a deployed copy and use every page without seeing a real
 * account. Everything in it is invented. Other accounts in the database are never read or touched.
 *
 *   cd backend
 *   DATABASE_URL=<that database> DEMO_EMAIL=helper@example.com \
 *     npx tsx scripts/seed-demo-account.ts --confirm helper@example.com
 *
 * - The person signs in to that Sollux once first (the account is made on first sign-in).
 * - The account must be empty, or a demo this script filled before (app_settings demo-account:<id>);
 *   a demo is cleared and filled again. Anything else is refused — this never overwrites real data.
 * - The account is set to an active Portfolio plan, not COMP, so it is never a platform admin
 *   (lib/plans.ts isPlatformAdmin) and sees nothing outside itself. An email in ADMIN_EMAILS is refused.
 * - Sample PDFs are uploaded when AWS_S3_BUCKET (the bucket that deployment uses) and AWS_* are set;
 *   otherwise skipped.
 * - No made-up AI usage (it would count against the account's allowance), no tenant sign-in.
 */
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { seedDemo } from './dev/demo';

const db = new PrismaClient();
const email = (process.env.DEMO_EMAIL ?? '').trim().toLowerCase();
const confirm = (process.argv[process.argv.indexOf('--confirm') + 1] ?? '').trim().toLowerCase();
const marker = (userId: string) => `demo-account:${userId}`;

/** Every table holding the account's rows by userId / ownerUserId, cleared in passes until foreign keys allow it. */
async function clearAccount(userId: string) {
  const cols = await db.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('userId', 'ownerUserId') AND table_name <> 'users'`);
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
}

async function main() {
  if (!email || confirm !== email) {
    console.error('Set DEMO_EMAIL to the demo account\'s email and repeat it after --confirm.');
    process.exit(1);
  }
  const admins = (process.env.ADMIN_EMAILS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (admins.includes(email)) { console.error(`${email} is in ADMIN_EMAILS: a demo account must not be a platform admin.`); process.exit(1); }
  const user = await db.user.findUnique({ where: { email } });
  if (!user) { console.error(`No account for ${email}: sign in to this Sollux with it once, then run this again.`); process.exit(1); }
  if (user.subscriptionTier === 'COMP' && !admins.length) { console.error(`${email} is a COMP account, which is a platform admin here. Refused.`); process.exit(1); }

  const wasDemo = !!(await db.appSetting.findUnique({ where: { key: marker(user.id) } }));
  const [properties, banks, cards, loans, tenants] = await Promise.all([
    db.property.count({ where: { userId: user.id } }), db.bankAccount.count({ where: { userId: user.id } }),
    db.creditCard.count({ where: { userId: user.id } }), db.loan.count({ where: { userId: user.id } }), db.tenant.count({ where: { userId: user.id } }),
  ]);
  const empty = properties + banks + cards + loans + tenants === 0;
  if (!empty && !wasDemo) {
    console.error(`${email} already has records (${properties} properties, ${banks} bank accounts, ${cards} cards, ${loans} loans, ${tenants} tenants) and is not a demo this script made. Refused.`);
    process.exit(1);
  }
  if (wasDemo) { console.log(`Clearing the earlier demo in ${email}…`); await clearAccount(user.id); }
  // Marked before it is filled, so a run that stops partway can be cleared and run again.
  await db.appSetting.upsert({ where: { key: marker(user.id) }, create: { key: marker(user.id), value: JSON.stringify({ startedAt: new Date().toISOString() }) }, update: {} });

  await db.user.update({ where: { id: user.id }, data: { subscriptionTier: 'PORTFOLIO', subscriptionStatus: 'active', fullName: user.fullName || 'Alex Morgan' } });
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'sollux-demo-'));
  // Only into a bucket named on purpose: never the default (the API's own) by accident.
  const uploading = !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY && process.env.AWS_S3_BUCKET);
  const count = await seedDemo(db, user.id, { filesRoot: uploading ? files : null, aiUsage: false, tenantClerkUserId: null, seed: process.env.DEMO_SEED ? Number(process.env.DEMO_SEED) : undefined });
  if (uploading) {
    const { uploadDocument } = await import('../src/services/s3Service');
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
    try {
      for (const f of walk(files)) await uploadDocument(path.relative(files, f).split(path.sep).join('/'), fs.readFileSync(f), 'application/pdf');
    } catch (e) { console.warn(`The demo is in place, but its sample PDFs did not upload: ${(e as Error).message}`); }
  }
  fs.rmSync(files, { recursive: true, force: true });
  await db.appSetting.upsert({ where: { key: marker(user.id) }, create: { key: marker(user.id), value: JSON.stringify({ seededAt: new Date().toISOString() }) }, update: { value: JSON.stringify({ seededAt: new Date().toISOString() }) } });
  console.log(`Demo portfolio in ${email}: ${Object.entries(count).map(([k, v]) => `${v} ${k}`).join(', ')}${uploading ? '' : ' (no PDFs: set AWS_S3_BUCKET and AWS_* to upload them)'}`);
}

main().catch(e => { console.error(e); process.exit(1); }).finally(() => db.$disconnect());
