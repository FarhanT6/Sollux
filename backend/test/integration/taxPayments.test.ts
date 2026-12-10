/**
 * One payment to the county logged on each parcel it paid: a year's 1st installment on one parcel, both
 * installments and an unpaid year's plan installment on another. Each installment is marked paid (the year
 * part paid or paid), the plan comes down a year, the payment counts in costs in the month paid — penalty
 * and fee included — and is pending on the account it has not left. Undo puts every parcel back as it
 * was, keeping what was changed since. Another owner's parcel is refused. Made-up details.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  ids.me = me.id;
  const elm = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE', apn: '123-456-78-00' } });
  const oak = await db.property.create({ data: { userId: me.id, address: '77 Oak Hollow Rd', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE', apn: '012-345-678' } });
  ids.elm = elm.id; ids.oak = oak.id;
  ids.elmYear = (await db.taxAssessment.create({ data: { propertyId: elm.id, taxYear: '2026-27', annualTaxAmount: 3000, installment1Amount: 1500, installment2Amount: 1500, installment1Due: d('2026-11-01'), installment2Due: d('2027-02-01') } })).id;
  ids.oakYear = (await db.taxAssessment.create({ data: { propertyId: oak.id, taxYear: '2026-27', annualTaxAmount: 1801, installment1Amount: 900.5, installment2Amount: 900.5, installment1Due: d('2026-11-01'), installment2Due: d('2027-02-01') } })).id;
  ids.oakDefault = (await db.taxDefault.create({ data: {
    propertyId: oak.id, taxYear: '2022-23', status: 'PLAN', defaultNumber: 'D22-0001',
    payPlanJson: { started: '2025-03-01', installment: 600, nextDue: '2027-04-10', remaining: 4, balance: 2400 },
  } })).id;
  ids.oakOldYear = (await db.taxAssessment.create({ data: { propertyId: oak.id, taxYear: '2022-2023', annualTaxAmount: 1650, status: 'DELINQUENT', installment1Due: d('2022-11-01'), installment2Due: d('2023-02-01') } })).id;
  ids.bank = (await db.bankAccount.create({ data: { userId: me.id, name: 'Sample Checking', last4: '1234', accountType: 'CHECKING', isActive: true } as any })).id;

  // Another owner's parcel.
  const them = await db.user.create({ data: { email: 'someone-else@example.com', clerkUserId: 'user_other', fullName: 'Other Owner' } as any });
  ids.theirs = (await db.property.create({ data: { userId: them.id, address: '5 Elsewhere Ct', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } })).id;
  ids.theirYear = (await db.taxAssessment.create({ data: { propertyId: ids.theirs, taxYear: '2026-27', annualTaxAmount: 500 } })).id;
});
after(async () => { if (!skip) await api.stop(); });

test('one payment over two parcels: installments marked paid, the plan brought down, pending on the account', { skip }, async () => {
  const res = await send('POST', '/taxes/payments', {
    date: '2026-12-08', method: 'ECHECK', confirmation: 'TX-55501', bankAccountId: ids.bank, notOutYet: true, fee: 9,
    parts: [
      { propertyId: ids.elm, kind: 'INSTALLMENT', taxAssessmentId: ids.elmYear, installment: 1, amount: 1500 },
      { propertyId: ids.oak, kind: 'INSTALLMENT', taxAssessmentId: ids.oakYear, installment: 1, amount: 900.5 },
      { propertyId: ids.oak, kind: 'INSTALLMENT', taxAssessmentId: ids.oakYear, installment: 2, amount: 900.5 },
      { propertyId: ids.oak, kind: 'PLAN', taxDefaultId: ids.oakDefault, amount: 600 },
    ],
  });
  assert.equal(res.status, 201, await res.clone().text());
  const made = await res.json() as { groupId: string; total: number };
  ids.group = made.groupId;
  assert.equal(made.total, 3910);

  const { db } = api;
  const elm = await db.taxAssessment.findUniqueOrThrow({ where: { id: ids.elmYear } });
  assert.equal(elm.installment1Paid?.toISOString().slice(0, 10), '2026-12-08');
  assert.equal(elm.status, 'PARTIALLY_PAID');
  const oak = await db.taxAssessment.findUniqueOrThrow({ where: { id: ids.oakYear } });
  assert.equal(oak.status, 'PAID', 'both installments paid');
  const def = await db.taxDefault.findUniqueOrThrow({ where: { id: ids.oakDefault } });
  assert.deepEqual(def.payPlanJson, { started: '2025-03-01', installment: 600, nextDue: '2028-04-10', remaining: 3, balance: 1800 });
  assert.equal(def.status, 'PLAN');

  const pending = await db.pendingOutflow.findFirstOrThrow({ where: { sourceRef: `taxpay:${ids.group}` } });
  assert.equal(Number(pending.amount), 3910);
  assert.equal(pending.direction, 'OUT');

  // Each parcel lists its own parts; the fee is spread by amount.
  const list = await (await send('GET', `/taxes/payments?propertyId=${ids.oak}`)).json() as any[];
  assert.equal(list.length, 3);
  assert.ok(list.every(p => p.groupParts === 4 && p.groupTotal === 3910 && p.confirmation === 'TX-55501'));
  assert.ok(list.some(p => p.label === '2022-23 · plan installment (unpaid year)'));
});

test('the payment counts in costs in the month it was paid, fee included, the plan installment too', { skip }, async () => {
  const r = await send('GET', `/costs?from=2026-12&to=2026-12`);
  assert.equal(r.status, 200, await r.clone().text());
  const { lines } = await r.json() as { lines: { key: string; type: string; months: Record<string, { charged: number; paid: number }> }[] };
  const tax = lines.filter(l => l.type === 'PROPERTY_TAX');
  const paid = tax.reduce((t, l) => t + (l.months['2026-12']?.paid ?? 0), 0);
  assert.equal(Math.round(paid * 100) / 100, 3910);
  assert.ok(tax.some(l => l.key === `taxdefault:${ids.oakDefault}`));
});

test("another owner's parcel is refused", { skip }, async () => {
  const r = await send('POST', '/taxes/payments', { date: '2026-12-08', parts: [{ propertyId: ids.theirs, kind: 'INSTALLMENT', taxAssessmentId: ids.theirYear, installment: 1, amount: 250 }] });
  assert.equal(r.status, 404);
  const mixed = await send('POST', '/taxes/payments', { date: '2026-12-08', parts: [{ propertyId: ids.elm, kind: 'INSTALLMENT', taxAssessmentId: ids.theirYear, installment: 1, amount: 250 }] });
  assert.equal(mixed.status, 404, "a year of another owner's parcel under one of mine");
  assert.equal(await api.db.propertyTaxPayment.count({ where: { userId: ids.me, groupId: { not: ids.group } } }), 0, 'nothing half-saved');
});

test('undo puts every parcel back, keeping what changed since', { skip }, async () => {
  const { db } = api;
  // The 2nd installment on Elm Grove marked paid by hand since: it stays, and so does the year's status.
  await db.taxAssessment.update({ where: { id: ids.elmYear }, data: { installment2Paid: d('2027-01-15'), status: 'PAID' } });
  const r = await send('DELETE', `/taxes/payments/${ids.group}`);
  assert.equal(r.status, 200, await r.clone().text());
  const out = await r.json() as { undone: number; left: string[] };
  assert.equal(out.undone, 4);
  assert.equal(out.left.length, 1);

  const elm = await db.taxAssessment.findUniqueOrThrow({ where: { id: ids.elmYear } });
  assert.equal(elm.installment1Paid, null);
  assert.equal(elm.installment2Paid?.toISOString().slice(0, 10), '2027-01-15');
  assert.equal(elm.status, 'PAID', 'changed since: left as it is');
  const oak = await db.taxAssessment.findUniqueOrThrow({ where: { id: ids.oakYear } });
  assert.equal(oak.installment1Paid, null);
  assert.equal(oak.installment2Paid, null);
  assert.equal(oak.status, 'UNPAID');
  const def = await db.taxDefault.findUniqueOrThrow({ where: { id: ids.oakDefault } });
  assert.deepEqual(def.payPlanJson, { started: '2025-03-01', installment: 600, nextDue: '2027-04-10', remaining: 4, balance: 2400 });
  assert.equal(await db.propertyTaxPayment.count({ where: { groupId: ids.group } }), 0);
  assert.equal(await db.pendingOutflow.count({ where: { sourceRef: `taxpay:${ids.group}` } }), 0);
});

test('paying off an unpaid year redeems it, and the year reads paid', { skip }, async () => {
  const r = await send('POST', '/taxes/payments', { date: '2026-12-09', method: 'CARD', parts: [{ propertyId: ids.oak, kind: 'REDEEM', taxDefaultId: ids.oakDefault, amount: 2400 }] });
  assert.equal(r.status, 201, await r.clone().text());
  const { groupId } = await r.json() as { groupId: string };
  const def = await api.db.taxDefault.findUniqueOrThrow({ where: { id: ids.oakDefault } });
  assert.equal(def.status, 'REDEEMED');
  assert.equal(def.redeemedOn?.toISOString().slice(0, 10), '2026-12-09');
  const year = await api.db.taxAssessment.findUniqueOrThrow({ where: { id: ids.oakOldYear } });
  assert.equal(year.status, 'PAID', '"2022-2023" is the unpaid "2022-23"');
  assert.equal(year.installment1Paid, null, 'no installment dates: costs count the redemption once');
  assert.equal(await api.db.pendingOutflow.count({ where: { sourceRef: { startsWith: 'taxpay:' } } }), 0, 'no account given: nothing pending');

  // Undone: the unpaid year and its tax year back as they were.
  assert.equal((await send('DELETE', `/taxes/payments/${groupId}`)).status, 200);
  assert.equal((await api.db.taxDefault.findUniqueOrThrow({ where: { id: ids.oakDefault } })).status, 'PLAN');
  assert.equal((await api.db.taxAssessment.findUniqueOrThrow({ where: { id: ids.oakOldYear } })).status, 'DELINQUENT');
});
