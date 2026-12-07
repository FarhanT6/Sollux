/**
 * One payment split across rent, a late fee, the security deposit and utilities, as the owner types it: from a
 * transfer on Incoming payments and from Log payment. The parts must add up; Undo takes all of them back, a late fee
 * the split charged included. Made-up tenants, addresses and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const json = { 'content-type': 'application/json' };
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const call = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: json, ...(body ? { body: JSON.stringify(body) } : {}) });
const balance = async (leaseId: string) => Number((await api.db.lease.findUnique({ where: { id: leaseId } }))!.arrearsBalance);

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_MULTI' } });
  const lease = async (unit: string, data: Record<string, unknown>) => {
    const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: unit } });
    const t = await db.tenant.create({ data: { userId: me.id, fullName: `Tenant ${unit}` } as any });
    return (await db.lease.create({ data: { unitId: u.id, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', rentDueDay: 1, rentAmount: 1400, leaseTenants: { create: { tenantId: t.id } }, ...data } as any })).id;
  };
  // A new tenant: $1,400 rent and a $1,450 deposit, paid $1,000 at move-in.
  ids.newbie = await lease('A', { startDate: d('2026-12-01'), securityDeposit: 1450, arrearsCaughtUpThrough: d('2026-11-01') });
  ids.tx = (await db.incomingTransaction.create({ data: { userId: me.id, plaidTransactionId: 'email:split-1', amount: 1000, date: d('2026-12-02'), name: 'NEW TENANT', source: 'email', channel: 'ZELLE', status: 'SUGGESTED', matchedLeaseId: ids.newbie } })).id;
  // November unpaid, rolled into back rent; no late fee charged for it.
  ids.late = await lease('B', { startDate: d('2025-01-01'), arrearsBalance: 1400, arrearsCaughtUpThrough: d('2026-11-01'), lateFeeAmount: 75 });
  ids.tx2 = (await db.incomingTransaction.create({ data: { userId: me.id, plaidTransactionId: 'email:split-2', amount: 1475, date: d('2026-12-03'), name: 'LATE TENANT', source: 'email', channel: 'ZELLE', status: 'SUGGESTED', matchedLeaseId: ids.late } })).id;
});
after(async () => { if (!skip) await api.stop(); });

test('what each part owes, to fill the split in', { skip }, async () => {
  const f = await (await call('GET', `/leases/${ids.newbie}/split-facts?month=2026-12`)).json() as any;
  assert.deepEqual([f.rent, f.rentOwed, f.deposit, f.depositOwed], [1400, 1400, 1450, 1450]);
  const g = await (await call('GET', `/leases/${ids.late}/split-facts?month=2026-11`)).json() as any;
  assert.deepEqual([g.rentOwed, g.feeOwed, g.leaseFee, g.arrears], [1400, 0, 75, 1400]);
});

test('a move-in transfer split as the owner typed: $400 rent and $600 deposit; Undo takes both back', { skip }, async () => {
  const { db } = api;
  const bad = await call('POST', `/transactions/${ids.tx}/apply`, { as: 'split', parts: { rent: { amount: 400, month: '2026-12' }, deposit: { amount: 500 } } });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as any).error, /add up to \$900\.00, not the \$1,000\.00/);
  assert.equal(await db.rentPayment.count({ where: { leaseId: ids.newbie } }), 0, 'nothing recorded when the parts do not add up');

  const r = await call('POST', `/transactions/${ids.tx}/apply`, { as: 'split', parts: { rent: { amount: 400, month: '2026-12' }, deposit: { amount: 600 } } });
  assert.equal(r.status, 200, await r.clone().text());
  const tx = await r.json() as any;
  assert.equal(tx.status, 'APPLIED');
  assert.match(tx.reviewNote, /\$400\.00 rent for December 2026 · \$600\.00 security deposit/);
  const rent = await db.rentPayment.findMany({ where: { leaseId: ids.newbie } });
  assert.deepEqual(rent.map(p => Number(p.amount)), [400]);
  assert.deepEqual((await db.leaseDeposit.findMany({ where: { leaseId: ids.newbie } })).map(x => Number(x.amount)), [600]);
  const f = await (await call('GET', `/leases/${ids.newbie}/split-facts?month=2026-12`)).json() as any;
  assert.deepEqual([f.rentOwed, f.depositOwed], [1000, 850]);

  assert.equal((await call('POST', `/transactions/${ids.tx}/undo`)).status, 200);
  assert.equal(await db.rentPayment.count({ where: { leaseId: ids.newbie } }), 0);
  assert.equal(await db.leaseDeposit.count({ where: { leaseId: ids.newbie } }), 0);
});

test('rent and the late fee for a month already in back rent: the fee is charged and paid; Undo puts it all back', { skip }, async () => {
  const { db } = api;
  const r = await call('POST', `/transactions/${ids.tx2}/apply`, { as: 'split', parts: { rent: { amount: 1400, month: '2026-11' }, lateFee: { amount: 75, month: '2026-11' } } });
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal(await balance(ids.late), 0, 'November and its fee paid');
  assert.equal(await db.rentCharge.count({ where: { leaseId: ids.late, kind: 'LATE_FEE' } }), 1);
  assert.equal((await call('POST', `/transactions/${ids.tx2}/undo`)).status, 200);
  assert.equal(await balance(ids.late), 1400, 'back to November owed, no fee');
  assert.equal(await db.rentCharge.count({ where: { leaseId: ids.late } }), 0);
});

test('Log payment split by hand: rent and utilities, the utilities on the lease with no invoice', { skip }, async () => {
  const { db } = api;
  const r = await call('POST', '/rent-payments/split', {
    leaseId: ids.late, amount: 1520, paidDate: '2026-12-04', method: 'CHECK',
    parts: { rent: { amount: 1400, month: '2026-12' }, utilities: { amount: 120 } },
  });
  assert.equal(r.status, 201, await r.clone().text());
  assert.equal(await db.rentPayment.count({ where: { leaseId: ids.late, periodDate: d('2026-12-01') } }), 1);
  assert.deepEqual((await db.reimbursementPayment.findMany({ where: { leaseId: ids.late } })).map(x => Number(x.amount)), [120]);
});

test('the extra over the rent: back rent, next month, and something else (charged and paid, back rent as it was)', { skip }, async () => {
  const { db } = api;
  // The late lease owes $1,400 back rent; December's rent is logged in the test above.
  const before = await balance(ids.late);
  const r = await call('POST', '/rent-payments/split', {
    leaseId: ids.late, amount: 760, paidDate: '2026-12-05', method: 'ZELLE',
    parts: { backRent: { amount: 300, month: '2026-12' }, nextMonth: { amount: 400, month: '2026-12' }, others: [{ kind: 'PET', amount: 40, note: null, month: '2026-12' }, { kind: 'OTHER', amount: 20, note: 'gate remote', month: '2026-12' }] },
  });
  assert.equal(r.status, 201, await r.clone().text());
  assert.equal(await balance(ids.late), before - 300, 'only the back rent part paid back rent');
  assert.equal(await db.rentPayment.count({ where: { leaseId: ids.late, periodDate: d('2027-01-01') } }), 1, "next month's rent");
  const charges = await db.rentCharge.findMany({ where: { leaseId: ids.late, periodDate: d('2026-12-01') }, orderBy: { amount: 'asc' } });
  assert.deepEqual(charges.map(c => [c.kind, Number(c.amount), c.note]), [['OTHER', 20, 'gate remote'], ['PET', 40, null]]);
  const f = await (await call('GET', `/leases/${ids.late}/split-facts?month=2026-12`)).json() as any;
  assert.equal(f.feeOwed, 0, 'the charges are paid');
});

test('a transfer with an extra for something else: charged and paid; Undo takes the charge back too', { skip }, async () => {
  const { db } = api;
  const tx = await db.incomingTransaction.create({ data: { userId: ids.user, plaidTransactionId: 'email:split-3', amount: 55, date: d('2026-12-06'), name: 'LATE TENANT', source: 'email', channel: 'ZELLE', status: 'SUGGESTED', matchedLeaseId: ids.late } });
  const r = await call('POST', `/transactions/${tx.id}/apply`, { as: 'split', parts: { others: [{ kind: 'KEYS', amount: 55, note: 'replacement key', month: '2026-12' }] } });
  assert.equal(r.status, 200, await r.clone().text());
  assert.match(((await r.json()) as any).reviewNote, /\$55\.00 keys or locks: replacement key/);
  assert.equal(await db.rentCharge.count({ where: { leaseId: ids.late, kind: 'KEYS' } }), 1);
  assert.equal((await call('POST', `/transactions/${tx.id}/undo`)).status, 200);
  assert.equal(await db.rentCharge.count({ where: { leaseId: ids.late, kind: 'KEYS' } }), 0);
});
