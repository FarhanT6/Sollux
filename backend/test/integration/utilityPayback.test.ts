/**
 * Rent & tenants → Utility reimbursements: a park's one electric bill against what its tenants paid back for it,
 * month by month, and one bill on two tenants' invoices (made-up park, tenants and figures).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';
import { homeToday } from '../../src/lib/rentDueState';
import { addMonth } from '../../src/lib/utilityPayback';

let api: TestApi;
const ids: Record<string, string> = {};
const now = homeToday().slice(0, 7);
const m = (back: number) => addMonth(now, -back);
const d = (month: string, day = 1) => new Date(`${month}-${String(day).padStart(2, '0')}T00:00:00Z`);
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${api.url}/api/reimbursements${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: r.status === 204 ? null : await r.json() as any };
};
const board = async (q = '') => (await call('GET', `/payback?propertyId=${ids.park}${q}`)).body.property;
const monthOf = (p: any, month: string) => p.months.find((x: any) => x.month === month);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
  const property = (nickname: string, userId = me.id) => db.property.create({ data: { userId, nickname, address: '88 Date Palm Rd', city: 'El Centro', state: 'CA', zip: '92243', type: 'RESIDENTIAL_MULTI' } });
  const park = await property('Date Palm Park');
  await property('A quiet house');
  const other = await db.user.create({ data: { clerkUserId: 'user_other', email: 'other@example.com', fullName: 'Someone Else' } });
  ids.theirs = (await property('Not yours', other.id)).id;
  const lease = async (space: string, name: string, rent: number, start = '2024-01-01') => {
    const u = await db.unit.create({ data: { propertyId: park.id, unitLabel: space } });
    const l = await db.lease.create({ data: { unitId: u.id, rentAmount: rent, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', startDate: new Date(`${start}T00:00:00Z`) } as any });
    const t = await db.tenant.create({ data: { userId: me.id, fullName: name } });
    await db.leaseTenant.create({ data: { leaseId: l.id, tenantId: t.id } as any });
    return l.id;
  };
  const one = await lease('Space 1', 'Tenant One', 500), two = await lease('Space 2', 'Tenant Two', 500), ten = await lease('Space 10', 'Tenant Ten', 590);
  const account = (providerName: string, category: string, extra: object = {}) => db.utilityAccount.create({ data: { propertyId: park.id, providerName, providerSlug: 'gmail-fallback', category, ...extra } as any });
  const power = await account('IID', 'ELECTRIC'), water = await account('Sample Water', 'WATER');
  await account('My phone', 'PHONE', { isPersonal: true });
  const bill = (accountId: string, month: string, amount: number, extra: object = {}) => db.statement.create({ data: { utilityAccountId: accountId, statementDate: d(month, 6), billingPeriodStart: d(addMonth(month, -1), 5), billingPeriodEnd: d(month, 4), dueDate: d(month, 25), amountDue: amount, rawDataJson: { source: 'portal' }, ...extra } as any });
  // Two months back 300; last month 315 with a 15 late fee in it, so 300 is the tenants' to pay back.
  ids.b2 = (await bill(power.id, m(2), 300)).id;
  ids.b1 = (await bill(power.id, m(1), 315, { penaltiesFees: 15 })).id;
  await bill(water.id, m(1), 80);
  await db.utilityReimbursement.create({ data: { leaseId: one, enabled: true, rulesJson: [{ category: 'ELECTRIC', mode: 'PERCENT', value: 40 }] } });
  await db.utilityReimbursement.create({ data: { leaseId: two, enabled: true, rulesJson: [{ category: 'ELECTRIC', mode: 'PERCENT', value: 30 }] } });
  // Space 10 pays 90 for electric inside its 590 rent.
  await db.leaseUtilityCharge.create({ data: { leaseId: ten, category: 'ELECTRIC', amount: 90 } as any });
  for (const k of [2, 1]) await db.rentPayment.create({ data: { leaseId: ten, periodDate: d(m(k)), paidDate: d(m(k), 3), amount: 590, method: 'CASH', status: 'RECEIVED' } as any });
  // Two months back everyone paid, matched to nothing; last month Space 2 has not.
  const paid = (leaseId: string, month: string, amount: number) => db.reimbursementPayment.create({ data: { leaseId, amount, paidDate: d(month, 10), method: 'ZELLE' } as any });
  await paid(one, m(2), 120); await paid(two, m(2), 90);
  ids.late = (await paid(one, m(1), 120)).id;
  Object.assign(ids, { me: me.id, park: park.id, power: power.id, water: water.id, one, two, ten });
});
after(async () => { if (!skip) await api.stop(); });

test('each month: the bill, what was paid back for it, and whether it adds up', { skip }, async () => {
  const first = (await call('GET', '/payback')).body;
  assert.equal(first.property.id, ids.park, 'opens on the property whose tenants pay utilities back');
  assert.deepEqual(first.properties.map((p: any) => [p.name, p.paysBack]), [['Date Palm Park', true], ['A quiet house', false]]);
  const p = await board();
  // Only the electric account: that is what the tenants are set up to pay.
  assert.deepEqual(p.accounts.map((a: any) => [a.label, a.compared]), [['IID', true], ['Sample Water', false]]);
  assert.equal(p.months.length, 12);
  const before = monthOf(p, m(2)), last = monthOf(p, m(1));
  assert.deepEqual([before.billed, before.paid, before.difference, before.verdict], [300, 300, 0, 'even']);
  assert.deepEqual([last.billed, last.paid, last.difference, last.verdict], [300, 210, -90, 'short']);
  assert.deepEqual([last.bills[0].charge, last.bills[0].leftOut], [300, 15]);
  assert.deepEqual(last.tenants.map((t: any) => [t.unit, t.asked, t.paid]), [['Space 1', 120, 120], ['Space 2', 90, 0], ['Space 10', 90, 90]]);
  assert.deepEqual(monthOf(p, now).waiting, ['IID'], "this month's bill is said to be still to come");
  assert.equal(monthOf(p, now).verdict, 'nothing');
});

test('the bills compared, the month money pays and one payment\'s month are the owner\'s to set', { skip }, async () => {
  assert.equal((await call('PUT', `/payback/${ids.park}`, { accountIds: [ids.power, ids.water] })).status, 204);
  assert.equal(monthOf(await board(), m(1)).billed, 380);
  assert.equal((await call('PUT', `/payback/${ids.park}`, { accountIds: [ids.power], lag: 1 })).status, 204);
  // Money coming in a month after the bill: last month's 120 and Space 10's share pay the bill before.
  assert.deepEqual(monthOf(await board(), m(2)).tenants.map((t: any) => t.paid), [120, 0, 90]);
  assert.equal((await call('PUT', `/payback/${ids.park}`, { lag: 0 })).status, 204);
  assert.equal((await call('PATCH', `/payments/${ids.late}`, { forMonth: m(2) })).status, 204);
  const p = await board();
  assert.equal(monthOf(p, m(2)).paid, 420);
  assert.equal(monthOf(p, m(2)).tenants[0].payments.find((x: any) => x.id === ids.late).by, 'owner');
  assert.equal((await call('PATCH', `/payments/${ids.late}`, { forMonth: null })).status, 204);
  assert.equal(monthOf(await board(), m(1)).paid, 210);
  assert.equal((await call('PATCH', `/payments/${ids.late}`, { forMonth: '2026-13' })).status, 400);
  assert.equal((await call('PUT', `/payback/${ids.park}`, { accountIds: [] })).status, 400);
});

test("another owner's property and payments are not reachable", { skip }, async () => {
  assert.equal((await call('GET', `/payback?propertyId=${ids.theirs}`)).status, 404);
  assert.equal((await call('PUT', `/payback/${ids.theirs}`, { lag: 1 })).status, 404);
  assert.equal((await call('PATCH', '/payments/00000000-0000-0000-0000-000000000000', { forMonth: null })).status, 404);
});

test('one bill on the invoices of two tenants who share it, once each', { skip }, async () => {
  const range = { from: `${m(3)}-15`, to: `${m(1)}-28` };
  const a = await call('POST', `/lease/${ids.one}/invoices`, range);
  assert.equal(a.status, 201, JSON.stringify(a.body));
  const draft = await call('POST', `/lease/${ids.two}/preview`, range);
  assert.deepEqual(draft.body.lines.map((l: any) => [l.statementId, Number(l.amount)]), [[ids.b2, 90], [ids.b1, 90]], "the neighbor's invoice takes nothing off this one's");
  const b = await call('POST', `/lease/${ids.two}/invoices`, range);
  assert.equal(b.status, 201, JSON.stringify(b.body));
  assert.equal(await api.db.reimbursementInvoiceLine.count({ where: { statementId: ids.b1 } }), 2);
  // The same tenant is not billed for it again.
  assert.equal((await call('POST', `/lease/${ids.two}/preview`, range)).body.lines.length, 0);
  // Paid on the invoice, the money goes to the bills it lists.
  const paid = await call('POST', `/invoices/${b.body.id}/payment`, { amount: 90, paidAt: `${now}-01`, method: 'ZELLE' });
  assert.ok(paid.status < 300, JSON.stringify(paid.body));
  const two = monthOf(await board(), m(2)).tenants.find((t: any) => t.unit === 'Space 2');
  assert.deepEqual(two.payments.map((x: any) => x.by).sort(), ['bill', 'date']);
});

test('two copies of a shared bill made one: each tenant keeps one line for it', { skip }, async () => {
  const { db } = api;
  const { mergeStatements } = await import('../../src/services/statementDuplicates');
  const copy = () => db.statement.create({ data: { utilityAccountId: ids.power, statementDate: d(m(1), 7), dueDate: d(m(1), 25), amountDue: 315, rawDataJson: { source: 'email' } } as any });
  const lineOf = (leaseId: string) => db.reimbursementInvoiceLine.findFirstOrThrow({ where: { statementId: ids.b1, invoice: { reimbursement: { leaseId } } } });
  // Space 2 was billed from the emailed copy, Space 1 from the statement: both lines end on the statement.
  const two = await lineOf(ids.two), first = await copy();
  await db.reimbursementInvoiceLine.update({ where: { id: two.id }, data: { statementId: first.id } });
  assert.equal(await mergeStatements(ids.me, ids.b1, first.id), true);
  assert.equal((await lineOf(ids.two)).id, two.id);
  // Billed from both copies: the one on the statement stays, the other is kept as a line of its own.
  const again = await copy();
  const inv = await db.reimbursementInvoice.create({ data: { reimbursementId: (await db.utilityReimbursement.findUniqueOrThrow({ where: { leaseId: ids.two } })).id, periodStart: d(now), periodEnd: d(now, 2), subtotal: 90, total: 90 } as any });
  const extra = await db.reimbursementInvoiceLine.create({ data: { invoiceId: inv.id, kind: 'STATEMENT', category: 'ELECTRIC', label: 'Electricity', statementId: again.id, baseAmount: 300, sharePercent: 30, amount: 90, sortKey: d(m(1), 4) } as any });
  assert.equal(await mergeStatements(ids.me, ids.b1, again.id), true);
  assert.equal((await db.reimbursementInvoiceLine.findUniqueOrThrow({ where: { id: extra.id } })).statementId, null);
  assert.equal(await db.reimbursementInvoiceLine.count({ where: { statementId: ids.b1 } }), 2);
});
