/**
 * Puts the demo portfolio (src/demo/portfolio.ts) into ONE account of a hosted Sollux, so someone
 * helping on the product can sign in to a deployed copy and use every page without seeing a real
 * account. Everything in it is invented. Other accounts in the database are never read or touched.
 *
 *   cd backend
 *   DATABASE_URL=<that database> DEMO_EMAIL=helper@example.com \
 *     npx tsx scripts/seed-demo-account.ts --confirm helper@example.com
 *
 * - The person signs in to that Sollux once first (the account is made on first sign-in).
 * - The account must be empty, or a demo filled before (users.isDemo); a demo is cleared and filled
 *   again. Anything else is refused — this never overwrites real data. The same as Settings → Account
 *   → Demo data does in the app for a login listed in DEMO_LOGINS (routes/demo.ts).
 * - The account is set to an active Portfolio plan, not COMP, so it is never a platform admin
 *   (lib/plans.ts isPlatformAdmin) and sees nothing outside itself. An email in ADMIN_EMAILS is refused.
 * - Sample PDFs are uploaded when AWS_S3_BUCKET (the bucket that deployment uses) and AWS_* are set;
 *   otherwise skipped.
 * - No made-up AI usage (it would count against the account's allowance), no tenant sign-in.
 */
import { PrismaClient } from '@prisma/client';
import { seedDemo } from '../src/demo/portfolio';
import { clearDemoAccount } from '../src/demo/clear';

const db = new PrismaClient();
const email = (process.env.DEMO_EMAIL ?? '').trim().toLowerCase();
const confirm = (process.argv[process.argv.indexOf('--confirm') + 1] ?? '').trim().toLowerCase();
const marker = (userId: string) => `demo-account:${userId}`;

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

  const wasDemo = user.isDemo || !!(await db.appSetting.findUnique({ where: { key: marker(user.id) } }));
  const [properties, banks, cards, loans, tenants] = await Promise.all([
    db.property.count({ where: { userId: user.id } }), db.bankAccount.count({ where: { userId: user.id } }),
    db.creditCard.count({ where: { userId: user.id } }), db.loan.count({ where: { userId: user.id } }), db.tenant.count({ where: { userId: user.id } }),
  ]);
  const empty = properties + banks + cards + loans + tenants === 0;
  if (!empty && !wasDemo) {
    console.error(`${email} already has records (${properties} properties, ${banks} bank accounts, ${cards} cards, ${loans} loans, ${tenants} tenants) and is not a demo this script made. Refused.`);
    process.exit(1);
  }
  // Marked before it is filled (users.isDemo), so a run that stops partway can be cleared and run again;
  // a demo account is left out of fetching and the nightly AI passes.
  await db.user.update({ where: { id: user.id }, data: { isDemo: true, subscriptionTier: 'PORTFOLIO', subscriptionStatus: 'active', fullName: user.fullName || 'Alex Morgan' } });
  if (wasDemo) { console.log(`Clearing the earlier demo in ${email}…`); await clearDemoAccount(user.id); }
  // Only into a bucket named on purpose: never the default (the API's own) by accident.
  const uploading = !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY && process.env.AWS_S3_BUCKET);
  let uploadFailed: string | null = null;
  const savePdf = uploading ? async (key: string, bytes: Uint8Array) => {
    if (uploadFailed) return;
    const { uploadDocument } = await import('../src/services/s3Service');
    await uploadDocument(key, Buffer.from(bytes), 'application/pdf').catch(e => { uploadFailed = (e as Error).message; });
  } : null;
  const { count, scenarios } = await seedDemo(db, user.id, { savePdf, aiUsage: false, tenantClerkUserId: null, seed: process.env.DEMO_SEED ? Number(process.env.DEMO_SEED) : undefined });
  if (uploadFailed) console.warn(`The demo is in place, but its sample PDFs did not upload: ${uploadFailed}`);
  const now = new Date().toISOString();
  const status = JSON.stringify({ state: 'done', startedAt: now, finishedAt: now, counts: count, scenarios });
  await db.appSetting.upsert({ where: { key: `demo-load:${user.id}` }, create: { key: `demo-load:${user.id}`, value: status }, update: { value: status } });
  console.log(`Demo portfolio in ${email}: ${Object.entries(count).map(([k, v]) => `${v} ${k}`).join(', ')}; ${scenarios.length} scenarios${uploading ? '' : ' (no PDFs: set AWS_S3_BUCKET and AWS_* to upload them)'}`);
}

// The app's services keep connections open; end when the seed is done.
main().then(() => db.$disconnect()).then(() => process.exit(0), e => { console.error(e); process.exit(1); });
