/**
 * Fills the local dev database with the demo portfolio (src/demo/portfolio.ts): an invented landlord's
 * whole operation — properties, tenants and two years of rent, utility bills and payments, loans,
 * insurance, taxes, banks, cards, repairs, legal and more. Nothing in it is anyone's real data.
 * Wipes the database DATABASE_URL points at first, so it refuses anything that is not on this
 * machine; the sample PDFs go to backend/.dev-files, which the local API serves (scripts/dev/s3Stub.cjs).
 *
 *   DATABASE_URL=postgresql://…@localhost:…/… npm run seed:dev
 *   DEMO_SEED=7 npm run seed:dev          # another portfolio of the same shape
 */
import * as fs from 'fs';
import * as path from 'path';
// Saved logins in the demo are encrypted with this machine's key (the one dev:local runs with).
const KEY_FILE = path.resolve(__dirname, '../../.dev-encryption-key');
if (!process.env.ENCRYPTION_KEY && fs.existsSync(KEY_FILE)) process.env.ENCRYPTION_KEY = fs.readFileSync(KEY_FILE, 'utf8').trim();
import { PrismaClient } from '@prisma/client';
import { seedDemo } from '../../src/demo/portfolio';

const url = process.env.DATABASE_URL ?? '';
if (!/@(localhost|127\.0\.0\.1)[:/]|^postgres(ql)?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('seed.ts only runs against a local database (DATABASE_URL must point at localhost).');
  process.exit(1);
}
const db = new PrismaClient();
const FILES = path.resolve(__dirname, '../../.dev-files');

async function wipe() {
  const tables = await db.$queryRawUnsafe<{ tablename: string }[]>(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`);
  if (tables.length) await db.$executeRawUnsafe(`TRUNCATE ${tables.map(t => `"${t.tablename}"`).join(', ')} CASCADE`);
  fs.rmSync(FILES, { recursive: true, force: true });
}

async function main() {
  const t0 = Date.now();
  await wipe();
  // The owner the local API signs every request in as (scripts/dev/clerkStub.cjs).
  const owner = await db.user.create({ data: { clerkUserId: 'user_mock', email: 'owner@example.com', fullName: 'Alex Morgan', phone: '+15550102200', subscriptionTier: 'COMP', isDemo: true } });
  const savePdf = async (key: string, bytes: Uint8Array) => {
    const file = path.join(FILES, key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  };
  const { count, scenarios } = await seedDemo(db, owner.id, { savePdf, tenantClerkUserId: 'user_tenant_mock', seed: process.env.DEMO_SEED ? Number(process.env.DEMO_SEED) : undefined });
  // What Settings → Account → Demo data lists (routes/demo.ts).
  const now = new Date().toISOString();
  await db.appSetting.create({ data: { key: `demo-load:${owner.id}`, value: JSON.stringify({ state: 'done', startedAt: now, finishedAt: now, counts: count, scenarios }) } });
  const width = Math.max(...Object.keys(count).map(k => k.length));
  console.log(`Demo portfolio for owner@example.com (${((Date.now() - t0) / 1000).toFixed(1)} s):`);
  for (const [k, v] of Object.entries(count)) console.log(`  ${k.padEnd(width)}  ${v}`);
  console.log(`\n${scenarios.length} scenarios (docs/DEMO.md):`);
  for (const s of scenarios) console.log(`  • ${s.title}`);
}

// The app's services keep connections open; end when the seed is done.
main().then(() => db.$disconnect()).then(() => process.exit(0), e => { console.error(e); process.exit(1); });
