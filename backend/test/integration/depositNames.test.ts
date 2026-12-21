/**
 * Names on a deposit's checks that fit no tenant exactly (made-up park, names and amounts): a tenant entered by first
 * name only beats one elsewhere whose surname the check does not carry; a misspelled name finds its tenant; both are
 * offered as "closest name", never logged on their own; recording the deposit teaches Sollux the names on the check,
 * so the next one matches by name, and undoing it forgets them.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
let svc: typeof import('../../src/services/bankDeposit');

const read = (postDate: string, checks: { amount: number; payer: string; memo?: string }[]) => ({
  bank: 'Example Bank', accountLast4: '2222', postDate, total: checks.reduce((s, c) => s + c.amount, 0), checkCount: checks.length,
  checks: checks.map((c, i) => ({ index: i + 1, amount: c.amount, payer: c.payer, payTo: null, checkNumber: String(100 + i), memo: c.memo ?? null, checkDate: null })),
});

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  svc = await import('../../src/services/bankDeposit');
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  ids.bank = (await db.bankAccount.create({ data: { userId: me.id, name: 'TOTAL CHECKING', bank: 'Example Bank', last4: '2222', accountType: 'CHECKING' } as any })).id;
  const park = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Brawley', state: 'CA', zip: '92227', type: 'RESIDENTIAL_MULTI' } });
  const house = await db.property.create({ data: { userId: me.id, address: '48 Harbor View Rd', city: 'Oceanside', state: 'CA', zip: '92054', type: 'RENTAL' } });
  const lease = async (propertyId: string, unitLabel: string, name: string, rent: number) => {
    const unit = await db.unit.create({ data: { propertyId, unitLabel } });
    const t = await db.tenant.create({ data: { userId: me.id, fullName: name } });
    return (await db.lease.create({ data: { unitId: unit.id, rentAmount: rent, rentDueDay: 1, status: 'ACTIVE', startDate: new Date('2025-01-01T00:00:00Z'), leaseTenants: { create: [{ tenantId: t.id, isPrimary: true }] } } as any })).id;
  };
  ids.tomas = await lease(park.id, 'Trailer 6', 'Tomas', 550);
  ids.marco = await lease(park.id, 'Trailer 7', 'Marco', 550);
  ids.leonardo = await lease(park.id, 'Trailer 2', 'Leonardo', 550);
  ids.ortega = await lease(house.id, 'House', 'Marco Ortiz', 2100);
});
after(async () => { if (!skip) await api.stop(); });

test('first name only beats a namesake elsewhere; a misspelling finds its tenant; both are "closest name"', { skip }, async () => {
  const d = await svc.draftDeposit(ids.user, read('2026-11-10', [
    { amount: 812.40, payer: 'Tomas Ibarra Solis', memo: 'Rent Octubre' },
    { amount: 640.15, payer: 'Marco T Vela / Lucia R Vela', memo: 'Rent Octubre' },
    { amount: 655.80, payer: 'Leondo Arce' },
  ]));
  const [a, b, c] = d.checks;
  assert.deepEqual([a.leaseId, a.matchedBy], [ids.tomas, 'name']);
  assert.deepEqual([b.leaseId, b.matchedBy], [ids.marco, 'close']);
  assert.deepEqual([c.leaseId, c.matchedBy], [ids.leonardo, 'close']);
});

test('a weak name match is never logged on its own', { skip }, async () => {
  const { sureOfSender, sureOfTenant } = await import('../../src/services/p2pPaymentEmails');
  const weak = { viaAlias: false, exact: false, weak: 'close' as const };
  assert.equal(sureOfSender(weak, null), false);
  assert.equal(sureOfTenant(weak, { rentAmount: 550, arrearsBalance: 0 }, 550, null), false);
  assert.equal(sureOfSender({ viaAlias: false, exact: true }, null), true);
});

test('recording teaches the names on the check; the next deposit matches by name; undo forgets them', { skip }, async () => {
  const r = await svc.recordDeposit(ids.user, {
    bankAccountId: ids.bank, postDate: '2026-11-10', total: 640.15,
    checks: [{ leaseId: ids.marco, amount: 640.15, month: '2026-11', rent: 550, utilities: 90.15, payer: 'Marco T Vela / Lucia R Vela', checkNumber: '4017', memo: null }],
  });
  const aliases = await api.db.leasePaymentAlias.findMany({ where: { leaseId: ids.marco }, select: { name: true } });
  assert.deepEqual(aliases.map(a => a.name).sort(), ['Lucia R Vela', 'Marco T Vela']);
  const next = await svc.draftDeposit(ids.user, read('2026-12-10', [{ amount: 600, payer: 'Lucia R Vela' }]));
  assert.deepEqual([next.checks[0].leaseId, next.checks[0].matchedBy], [ids.marco, 'name']);
  await svc.undoDeposit(ids.user, r.key);
  assert.equal(await api.db.leasePaymentAlias.count({ where: { leaseId: ids.marco } }), 0);
});
