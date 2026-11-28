/**
 * Fills the local dev database with the demo portfolio (scripts/dev/demo.ts): an invented landlord's
 * whole operation — properties, tenants and two years of rent, utility bills and payments, loans,
 * insurance, taxes, banks, cards, repairs, legal and more. Nothing in it is anyone's real data.
 * Wipes the database DATABASE_URL points at first, so it refuses anything that is not on this
 * machine; the sample PDFs go to backend/.dev-files, which the local API serves (scripts/dev/s3Stub.cjs).
 *
 *   DATABASE_URL=postgresql://…@localhost:…/… npm run seed:dev
 *   DEMO_SEED=7 npm run seed:dev          # another portfolio of the same shape
 */
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { seedDemo } from './demo';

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
  const owner = await db.user.create({ data: { clerkUserId: 'user_mock', email: 'owner@example.com', fullName: 'Alex Morgan', phone: '+15550102200', subscriptionTier: 'COMP' } });
  const count = await seedDemo(db, owner.id, { filesRoot: FILES, tenantClerkUserId: 'user_tenant_mock', seed: process.env.DEMO_SEED ? Number(process.env.DEMO_SEED) : undefined });
  const width = Math.max(...Object.keys(count).map(k => k.length));
  console.log(`Demo portfolio for owner@example.com (${((Date.now() - t0) / 1000).toFixed(1)} s):`);
  for (const [k, v] of Object.entries(count)) console.log(`  ${k.padEnd(width)}  ${v}`);
}

main().catch(e => { console.error(e); process.exit(1); }).finally(() => db.$disconnect());
