/**
 * A property's P&L statement from its records (made-up park and figures): rent by space collected, utilities paid back
 * by tenants, a hauler whose bills carry a contamination charge and a late fee, a water bill with a penalty, a repair;
 * the owner's picks (the contamination charge left out, every late fee and penalty left out, a space left out, the
 * paid-back utilities taken off the utilities) saved and read back; the billed basis from the rent roll; the PDF and the
 * CSV, which name units and never what was left out; rent counted from one month's rent roll, a figure set by hand, a
 * line of the owner's own, a lender's adjustments, the paid-back utilities left out with the bill they pay; another
 * owner refused.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const json = { 'content-type': 'application/json' };
const get = (path: string) => fetch(`${api.url}/api${path}`).then(r => r.json() as Promise<any>);
const at = (iso: string) => new Date(`${iso}T12:00:00Z`);
// Two finished months, so the billed basis has them (it never counts a month ahead of today).
const y = new Date().getUTCFullYear() - 1;
const M1 = `${y}-03`, M2 = `${y}-04`;
const q = `from=${M1}&to=${M2}`;

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, nickname: 'Cactus Flats Park', address: '1200 Elm Grove Ln', city: 'Brawley', state: 'CA', zip: '92227', type: 'RESIDENTIAL_MULTI' } as any });
  ids.p = p.id;
  const lease = async (label: string, name: string, rent: number) => {
    const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: label } });
    const t = await db.tenant.create({ data: { userId: me.id, fullName: name } });
    return db.lease.create({ data: { unitId: u.id, rentAmount: rent, rentDueDay: 1, status: 'ACTIVE', startDate: at(`${y - 1}-01-01`), leaseTenants: { create: [{ tenantId: t.id, isPrimary: true }] } } as any });
  };
  const a = await lease('Space 1', 'Jordan Rivera', 800), b = await lease('Space 2', 'Tomas Vela', 750);
  ids.a = a.id; ids.b = b.id;
  for (const [l, amt, d] of [[a, 800, `${M1}-02`], [a, 800, `${M2}-03`], [b, 750, `${M1}-05`], [b, 750, `${M2}-06`]] as const) {
    await db.rentPayment.create({ data: { leaseId: l.id, periodDate: at(`${d.slice(0, 7)}-01`), amount: amt, paidDate: at(d), method: 'CHECK', status: 'RECEIVED' } as any });
  }
  await db.reimbursementPayment.create({ data: { leaseId: a.id, amount: 60, paidDate: at(`${M1}-10`), method: 'CHECK' } as any });
  const trash = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Valley Disposal', providerSlug: 'gmail-fallback', category: 'TRASH', accountNumber: '55-120934' } as any });
  ids.trash = trash.id;
  const water = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'City Water', providerSlug: 'gmail-fallback', category: 'WATER' } as any });
  ids.water = water.id;
  const bill = (acct: string, day: string, amount: number, fees: number, breakdown: Record<string, number>) => db.statement.create({ data: {
    utilityAccountId: acct, statementDate: at(day), dueDate: at(day), amountDue: amount, penaltiesFees: fees || null, rawDataJson: { chargeBreakdown: breakdown },
  } as any });
  await bill(trash.id, `${M1}-01`, 450, 0, { 'Commercial Service': 400, 'Contamination Charge': 50 });
  await bill(trash.id, `${M2}-01`, 430, 20, { 'Commercial Service': 410, 'Late Fee': 20 });
  await bill(water.id, `${M1}-03`, 315, 15, { 'Water Service': 300, 'Late Payment Penalty': 15 });
  for (const [acct, amt, d] of [[trash.id, 450, `${M1}-15`], [trash.id, 430, `${M2}-15`], [water.id, 315, `${M1}-20`]] as const) {
    await db.payment.create({ data: { utilityAccountId: acct, amount: amt, paymentDate: at(d), status: 'PAID' } as any });
  }
  await db.expense.create({ data: { userId: me.id, propertyId: p.id, category: 'REPAIRS_MAINTENANCE', amount: 200, date: at(`${M2}-12`), vendor: 'Handyman' } as any });
  ids.other = (await db.user.create({ data: { clerkUserId: 'user_other_pnl', email: 'other-pnl@example.com', fullName: 'Other Owner' } as any })).id;
});
after(async () => { if (!skip) await api.stop(); });

const line = (s: any, key: string) => s.sections.flatMap((x: any) => x.lines).find((l: any) => l.key === key);

test('as it comes: rent by space, utilities paid back, each bill account with its charges and fees', { skip }, async () => {
  const s = await get(`/pnl/statement/${ids.p}?${q}&basis=billed`);
  assert.deepEqual(s.months, [M1, M2]);
  assert.equal(line(s, `rent:${ids.a}`).amount, 1600);
  assert.equal(line(s, `rent:${ids.b}`).amount, 1500);
  const trash = line(s, `account:${ids.trash}`);
  assert.equal(trash.amount, 880);
  assert.deepEqual(trash.charges.map((c: any) => [c.label, c.total, !!c.fee]), [['Late fees and penalties', 20, true], ['Contamination Charge', 50, true], ['Commercial Service', 810, false]]);
  assert.deepEqual(trash.charges[2].times.map((t: any) => [t.date, t.month, t.label, t.amount]), [[`${M2}-01`, M2, 'Commercial Service', 410], [`${M1}-01`, M1, 'Commercial Service', 400]], 'each time it was charged, newest first');
  assert.deepEqual(trash.charges[0].times.map((t: any) => t.label), ['Late Fee'], 'a late fee in the words the bill used');
  assert.deepEqual(line(s, `account:${ids.water}`).charges.map((c: any) => [c.key, c.total]), [['late-fees-penalties', 15], ['kind:water service', 300]]);
  assert.equal(s.totals.operating, 880 + 315 + 200);
});

test('picks: the contamination charge, every late fee and penalty, a space; saved and read back', { skip }, async () => {
  const r = await fetch(`${api.url}/api/pnl/statement/${ids.p}/picks`, { method: 'PUT', headers: json, body: JSON.stringify({ off: [`rent:${ids.b}`], charges: { [`account:${ids.trash}`]: ['contamination charge'] }, noFees: true, reimbursements: 'offset' }) });
  assert.equal(r.status, 200);
  const s = await get(`/pnl/statement/${ids.p}?${q}&basis=paid`);
  assert.equal(s.picks.noFees, true);
  assert.equal(line(s, `rent:${ids.b}`).leftOutBy, 'owner');
  assert.equal(s.totals.income, 1600, 'the space left out; the paid-back utilities taken off the utilities instead');
  const trash = line(s, `account:${ids.trash}`);
  assert.equal(trash.amount, 880 - 50 - 20, 'what was paid, less the contamination charge and the late fee');
  assert.equal(line(s, `account:${ids.water}`).amount, 300);
  const util = s.sections.find((x: any) => x.key === 'UTILITIES');
  assert.equal(util.total, 810 + 300 - 60);
  assert.equal(s.totals.operating, 1050 + 200);
});

test('a contamination charge in the bill’s penalties and fees is counted once, and comes off once', { skip }, async () => {
  const { db } = api;
  const park = await db.property.create({ data: { userId: ids.user, nickname: 'Sagebrush Park', address: '1300 Elm Grove Ln', city: 'Brawley', state: 'CA', zip: '92227', type: 'RESIDENTIAL_MULTI' } as any });
  const acct = await db.utilityAccount.create({ data: { propertyId: park.id, providerName: 'Valley Disposal', providerSlug: 'gmail-fallback', category: 'TRASH' } as any });
  // As the statements trigger leaves it: penaltiesFees holds the late fee and the contamination both.
  for (const [day, label] of [[`${M1}-01`, '1 Fl Waste Container 3 Yd, 1 Lift Per Week Pickup Service 06/01-06/30'], [`${M2}-01`, 'Waste Container 3 Cu Yd']] as const) {
    await db.statement.create({ data: { utilityAccountId: acct.id, statementDate: at(day), dueDate: at(day), amountDue: 167, penaltiesFees: 67, rawDataJson: { chargeBreakdown: { [label]: 100, 'Contaminated Materials 05/12': 60, 'Late Fee': 7 } } } as any });
  }
  const get2 = (picks?: object) => (picks ? fetch(`${api.url}/api/pnl/statement/${park.id}/picks`, { method: 'PUT', headers: json, body: JSON.stringify(picks) }) : Promise.resolve()).then(() => get(`/pnl/statement/${park.id}?${q}&basis=billed`));
  const l = line(await get2(), `account:${acct.id}`);
  assert.deepEqual(l.charges.map((c: any) => [c.label, c.total, c.bills]), [['Late fees and penalties', 14, 2], ['Contaminated Materials', 120, 2], ['Waste Container 3 Yd', 200, 2]]);
  // Left out by the keys kept before the wordings were one kind.
  assert.equal(line(await get2({ charges: { [`account:${acct.id}`]: ['late-fees-penalties', 'contaminated materials'] } }), `account:${acct.id}`).amount, 200);
  assert.equal(line(await get2({ noFees: true }), `account:${acct.id}`).amount, 200);
});

test('a balance carried in, printed beside the charges, is not a charge: leaving it out never takes it off the bill', { skip }, async () => {
  const { db } = api;
  const park = await db.property.create({ data: { userId: ids.user, nickname: 'Ocotillo Park', address: '1400 Elm Grove Ln', city: 'Brawley', state: 'CA', zip: '92227', type: 'RESIDENTIAL_MULTI' } as any });
  const acct = await db.utilityAccount.create({ data: { propertyId: park.id, providerName: 'Desert Electric', providerSlug: 'gmail-fallback', category: 'ELECTRIC' } as any });
  const own = { 'Customer Charge': 10, 'Usage (6,000 kWh @ $0.20/kWh)': 1200, 'Energy Cost Adjustment': -340, 'Public Benefits Charge': 28, 'Energy Surcharge': 2 };
  const add = (day: string, amountDue: number, chargeBreakdown: object, penaltiesFees: number | null = null) => db.statement.create({ data: { utilityAccountId: acct.id, statementDate: at(day), dueDate: at(day), amountDue, penaltiesFees, rawDataJson: { chargeBreakdown } } as any });
  await add(`${M1}-28`, 1400, { 'Customer Charge': 10, Usage: 1390 });
  await add(`${M2}-28`, 900, { 'Previous Balance': 2600, 'Payments Received': -1200, 'Past Balance Due': 1400, ...own });
  const picks = (p: object) => fetch(`${api.url}/api/pnl/statement/${park.id}/picks`, { method: 'PUT', headers: json, body: JSON.stringify(p) });
  const elec = async () => line(await get(`/pnl/statement/${park.id}?${q}&basis=billed`), `account:${acct.id}`);
  const l = await elec();
  assert.deepEqual(l.charges.map((c: any) => c.label).filter((x: string) => /balance|payment/i.test(x)), []);
  // Left out while it was still listed as a charge: the bill is whole again.
  await picks({ charges: { [`account:${acct.id}`]: ['past balance due', 'kind:past balance due', 'kind:past balance'] } });
  assert.deepEqual([(await elec()).counted[M1], (await elec()).counted[M2]], [1400, 900]);
  // The account page's charge history has the charges alone.
  const history = await get(`/analytics/charges/${acct.id}`);
  assert.deepEqual(history.lines.map((x: any) => x.label).filter((x: string) => /balance|payment/i.test(x)), []);
  // A "late" figure larger than all the bill charged is not in it either.
  await db.statement.updateMany({ where: { utilityAccountId: acct.id, statementDate: at(`${M2}-28`) }, data: { penaltiesFees: 1400 } });
  await picks({ noFees: true });
  assert.equal((await elec()).counted[M2], 900);
});

test('the PDF and the CSV are the same statement', { skip }, async () => {
  const pdf = await fetch(`${api.url}/api/pnl/statement/${ids.p}.pdf?${q}&basis=paid`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.ok((await pdf.arrayBuffer()).byteLength > 1000);
  const csv = await (await fetch(`${api.url}/api/pnl/statement/${ids.p}.csv?${q}&basis=paid`)).text();
  assert.match(csv, /,Net operating income,[-\d.]+,[-\d.]+,350\.00/);
  // For a lender or buyer: the unit, never the tenant; nothing about what was left out.
  assert.match(csv, /Rent,Space 1,800\.00,800\.00,1600\.00/);
  assert.doesNotMatch(csv, /Jordan|Rivera|Tomas|Vela|Space 2|Contamination|[Ll]ate fee|left out/);
  const json = await get(`/pnl/statement/${ids.p}?${q}&basis=paid`);
  assert.deepEqual([line(json, `rent:${ids.a}`).label, line(json, `rent:${ids.a}`).who], ['Space 1', 'Jordan Rivera'], 'the page keeps who is on the lease');
});

test('counted from one month, a figure set by hand, a line of the owner’s own, a lender’s adjustments; the letterhead and a T-12', { skip }, async () => {
  const { db } = api;
  // City Water is paid back by Space 1's tenant.
  await db.utilityReimbursement.create({ data: { leaseId: ids.a, rulesJson: [{ category: 'WATER', mode: 'FULL', value: 100 }] } as any });
  const put = (body: object) => fetch(`${api.url}/api/pnl/statement/${ids.p}/picks`, { method: 'PUT', headers: json, body: JSON.stringify(body) });
  assert.equal((await put({
    count: { RENT: 'month', REIMBURSEMENTS: 'month' }, countMonth: M2, set: { [`account:${ids.water}`]: { amount: 100, per: 'month' } },
    added: [{ id: 'land1', section: 'MAINTENANCE', label: 'Landscaping', amount: 150, per: 'month' }],
    adjust: { vacancyPct: 5, reservesPerUnit: 240 }, style: 'branded', columns: 'months', detail: 'summary',
  })).status, 200);
  let s = await get(`/pnl/statement/${ids.p}?${q}&basis=paid`);
  assert.equal(s.sections.find((x: any) => x.key === 'RENT').total, 3100, 'both spaces from the rent roll, two months');
  assert.equal(line(s, `account:${ids.water}`).amount, 200);
  assert.equal(line(s, `account:${ids.water}`).billedBack, true);
  assert.equal(s.sections.find((x: any) => x.key === 'MAINTENANCE').total, 200 + 300);
  assert.equal(s.sections.find((x: any) => x.key === 'VACANCY').total, -155);
  assert.equal(s.sections.find((x: any) => x.key === 'RESERVES').total, 80, '$240 a unit a year, 2 units, 2 months');
  const pdf = await fetch(`${api.url}/api/pnl/statement/${ids.p}.pdf?${q}&basis=paid`);
  assert.equal(pdf.status, 200);
  assert.ok((await pdf.arrayBuffer()).byteLength > 1000);
  const csv = await (await fetch(`${api.url}/api/pnl/statement/${ids.p}.csv?${q}&basis=paid`)).text();
  assert.match(csv, /^Projected operating statement\n/);
  assert.match(csv, /\n,Rent,1550\.00,1550\.00,3100\.00,1550\.00\n/);
  assert.match(csv, /Utilities,Water,100\.00,100\.00,200\.00/);
  assert.doesNotMatch(csv, /Note,/);
  // Paid back, left out with the bills it pays.
  await put({ reimbursements: 'neither' });
  s = await get(`/pnl/statement/${ids.p}?${q}&basis=paid`);
  assert.equal(line(s, `account:${ids.water}`).leftOutBy, 'reimbursements');
  assert.equal(line(s, `reimb:${ids.a}`).included, false);
  assert.equal(s.totals.operating, 880 + 200, 'the trash bills as paid (the picks were replaced) and the handyman');
  // The owner summary, and the letterhead's month-by-month table, are PDFs too; plain stays plain.
  for (const picks of [{ style: 'summary' }, { style: 'branded', columns: 'months', debtService: true }, { style: 'plain', columns: 'monthly' }]) {
    assert.equal((await put(picks)).status, 200);
    assert.equal((await get(`/pnl/statement/${ids.p}?${q}&basis=paid`)).picks.style, picks.style);
    const file = await fetch(`${api.url}/api/pnl/statement/${ids.p}.pdf?${q}&basis=paid`);
    assert.equal(file.status, 200, JSON.stringify(picks));
    assert.match(Buffer.from(await file.arrayBuffer()).subarray(0, 5).toString(), /^%PDF-/);
  }
});

test('self-managed at $0, and a utility tenants reimburse, on the page, the CSV and every PDF', { skip }, async () => {
  const put = (body: object) => fetch(`${api.url}/api/pnl/statement/${ids.p}/picks`, { method: 'PUT', headers: json, body: JSON.stringify(body) });
  const mine = { adjust: { vacancyPct: 0, managementPct: 0, reservesPerUnit: null }, repaid: { [`account:${ids.water}`]: 100 } };
  await put({});
  const before = await get(`/pnl/statement/${ids.p}?${q}&basis=billed`);
  assert.equal((await put(mine)).status, 200);
  const s = await get(`/pnl/statement/${ids.p}?${q}&basis=billed`);
  assert.deepEqual([s.picks.adjust, s.picks.repaid], [mine.adjust, mine.repaid], 'kept');
  assert.equal(line(s, `account:${ids.water}`).amount, 315);
  assert.equal(line(s, `account:${ids.water}`).repaid.amount, 315);
  assert.equal(s.totals.operating, before.totals.operating - 315);
  const csv = await (await fetch(`${api.url}/api/pnl/statement/${ids.p}.csv?${q}&basis=billed`)).text();
  assert.match(csv, /\nUtilities,Water,315\.00,0\.00,315\.00,157\.50\nUtilities,Less: water reimbursed by tenants,-315\.00,0\.00,-315\.00,-157\.50\n/);
  assert.match(csv, /\n,Property management \(self-managed\),0\.00,0\.00,0\.00,0\.00\n/);
  assert.match(csv, /\n,Vacancy and credit loss \(0% of rent\),0\.00,0\.00,0\.00,0\.00\n/);
  for (const style of ['plain', 'branded', 'summary']) for (const columns of ['total', 'monthly', 'months', 'both']) {
    await put({ ...mine, style, columns });
    const file = await fetch(`${api.url}/api/pnl/statement/${ids.p}.pdf?${q}&basis=billed`);
    assert.equal(file.status, 200, `${style} ${columns}`);
  }
});

test('another owner is refused', { skip }, async () => {
  const svc = await import('../../src/services/pnlStatement');
  await assert.rejects(svc.pnlStatement(ids.other, ids.p, M1, M2, 'paid'), /not found/i);
});
