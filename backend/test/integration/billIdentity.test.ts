/**
 * Bills whose figures do not add up to the total they printed (#278, made-up accounts and figures):
 * the bill before says which figure was misread — unless the bill printed its own breakdown, or
 * printed nothing received against the balance it carried in (a payment Sollux logged before the
 * bill that the city had not received).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00Z`);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const mk = (name: string) => db.utilityAccount.create({ data: { propertyId: p.id, providerName: name, providerSlug: 'gmail-fallback', category: 'WATER' } });
  const st = (acct: string, date: string, amountDue: number, carried: number | null, stated: number) =>
    db.statement.create({ data: { utilityAccountId: acct, statementDate: d(date), amountDue, pastDueCarried: carried, rawDataJson: { source: 'pdf_import', statedTotalDue: stated } } });
  // A: carried over-read. Sep asked $800; $50 paid since; Oct carried $750 + $400 charge = $1,150 printed, read as $780 carried.
  const a = await mk('Sample Water A');
  await st(a.id, '2026-09-06', 400, 400, 800);
  await db.payment.create({ data: { utilityAccountId: a.id, amount: 50, paymentDate: d('2026-09-20'), status: 'PAID' } });
  ids.aOct = (await st(a.id, '2026-10-06', 400, 780, 1_150)).id;
  // B: charge misread. Sep asked $300, paid in full; Oct carried $0... but read: carried 120 (right: Sep 420 − 300 paid), charge 500 vs printed 520.
  const b = await mk('Sample Water B');
  await st(b.id, '2026-09-06', 420, null, 420);
  await db.payment.create({ data: { utilityAccountId: b.id, amount: 300, paymentDate: d('2026-09-20'), status: 'PAID' } });
  ids.bOct = (await st(b.id, '2026-10-06', 500, 120, 520)).id;
  // C: carried counted twice. Sep paid in full; Oct's charge is its whole $283 total, read with $1,385 carried.
  const c = await mk('Sample Insurer C');
  await st(c.id, '2026-09-01', 283, null, 283);
  await db.payment.create({ data: { utilityAccountId: c.id, amount: 283, paymentDate: d('2026-09-10'), status: 'PAID' } });
  ids.cOct = (await st(c.id, '2026-10-01', 283, 1_385, 283)).id;

  // A city's water bills. October asked $600 by the 15th; Sollux has a $600 payment logged against it on
  // Oct 25 that the city had not received when November's went out: "Previous balance $660.00" (10% added)
  // · "Payment received $0.00" · "Total current charges $650.00" · "Total amount due $1,310.00".
  const city = async (name: string, nov: { amountDue: number; carried: number | null; raw: Record<string, unknown>; pdfS3Key?: string }) => {
    const acct = await mk(name);
    const oct = await db.statement.create({ data: { utilityAccountId: acct.id, statementDate: d('2026-10-01'), dueDate: d('2026-10-15'), amountDue: 600, rawDataJson: { source: 'pdf_import', statedTotalDue: 600, paymentsReceived: 540, currentCharges: 600 } } });
    await db.payment.create({ data: { utilityAccountId: acct.id, statementId: oct.id, amount: 600, paymentDate: d('2026-10-25'), status: 'PAID' } });
    const n = await db.statement.create({ data: {
      utilityAccountId: acct.id, statementDate: d('2026-11-01'), dueDate: d('2026-11-15'), amountDue: nov.amountDue, pastDueCarried: nov.carried, pdfS3Key: nov.pdfS3Key ?? null,
      rawDataJson: { source: 'pdf_import', statedTotalDue: 1_310, paymentsReceived: 0, ...nov.raw },
    } });
    return { acct: acct.id, oct: oct.id, nov: n.id };
  };
  // D: the charge read as the whole total, the breakdown read right.
  Object.assign(ids, Object.fromEntries(Object.entries(await city('Sample City Water D', { amountDue: 1_310, carried: 660, raw: { previousBalance: 660, pastDue: 660, currentCharges: 650 } })).map(([k, v]) => [`d_${k}`, v])));
  // E: the charge read as the whole total and no breakdown either.
  Object.assign(ids, Object.fromEntries(Object.entries(await city('Sample City Water E', { amountDue: 1_310, carried: 660, raw: { previousBalance: 660, pastDue: 660, currentCharges: 1_310 } })).map(([k, v]) => [`e_${k}`, v])));
  // F: what the old rule left: the past due dropped as "counted twice".
  Object.assign(ids, Object.fromEntries(Object.entries(await city('Sample City Water F', { amountDue: 1_310, carried: null, pdfS3Key: 'city/nov.pdf', raw: { previousBalance: 0, pastDue: 660, currentCharges: 1_310, identityFixed: 'double-carried' } })).map(([k, v]) => [`f_${k}`, v])));
});
const CITY_NOV = [
  'BILLING DATE 11/01/26',
  'PREVIOUS BALANCE                $660.00              CURRENT CHARGES',
  'DUE BY: 11/15/26',
  'PAYMENT RECEIVED                $0.00',
  'TOTAL CURRENT CHARGES $650.00',
  'TOTAL AMOUNT DUE',
  '$1,310.00',
].join('\n');
after(async () => { if (!skip) await api.stop(); });

test('the bill before says which figure was misread', { skip }, async () => {
  const { reconcileStatement } = await import('../../src/services/billIdentity');
  assert.equal(await reconcileStatement(ids.aOct), 'carried');
  const a = await api.db.statement.findUniqueOrThrow({ where: { id: ids.aOct } });
  assert.equal(Number(a.pastDueCarried), 750);
  assert.equal(await reconcileStatement(ids.bOct), 'charge');
  const b = await api.db.statement.findUniqueOrThrow({ where: { id: ids.bOct } });
  assert.equal(Number(b.amountDue), 400);
  assert.equal(await reconcileStatement(ids.cOct), 'double-carried');
  const c = await api.db.statement.findUniqueOrThrow({ where: { id: ids.cOct } });
  assert.equal(c.pastDueCarried, null);
  // Once right, nothing more.
  assert.equal(await reconcileStatement(ids.aOct), 'ok');
});

test('a bill that printed its breakdown, or nothing received, keeps the past due it carried', { skip }, async () => {
  const { reconcileStatement } = await import('../../src/services/billIdentity');
  const { settleCarriedFees } = await import('../../src/services/carriedFees');
  // D: current charges + previous balance = the printed total: the charge goes back to its own $650.
  assert.equal(await reconcileStatement(ids.d_nov), 'printed');
  const d1 = await api.db.statement.findUniqueOrThrow({ where: { id: ids.d_nov } });
  assert.deepEqual([Number(d1.amountDue), Number(d1.pastDueCarried)], [650, 660]);
  // …and the city's 10% is found on October, which the logged payment had hidden.
  await settleCarriedFees(ids.d_acct);
  const dOct = await api.db.statement.findUniqueOrThrow({ where: { id: ids.d_oct } });
  assert.equal(Number(dOct.carriedFee), 60);
  // E: no breakdown to go by, and nothing received: the past due is not dropped on Sollux's payment's word.
  assert.equal(await reconcileStatement(ids.e_nov), 'unsure');
  const e1 = await api.db.statement.findUniqueOrThrow({ where: { id: ids.e_nov } });
  assert.equal(Number(e1.pastDueCarried), 660);
});

test('bills whose past due was dropped are read again from their PDFs and put back', { skip }, async () => {
  const { repairDoubleCarried } = await import('../../src/services/accountRecheck');
  const r = await repairDoubleCarried({ textOf: async key => (key === 'city/nov.pdf' ? CITY_NOV : '') });
  // F and the insurer's bill above (C), which asked for its premium alone and stays as it is.
  assert.equal(r.found, 2, JSON.stringify(r));
  assert.deepEqual([r.reread, r.left], [1, 1], JSON.stringify(r));
  const f = await api.db.statement.findUniqueOrThrow({ where: { id: ids.f_nov } });
  assert.deepEqual([Number(f.amountDue), Number(f.pastDueCarried), Number(f.balance)], [650, 660, 1_310]);
  assert.equal((f.rawDataJson as any).identityFixed, undefined);
  assert.equal((f.rawDataJson as any).previousBalance, 660);
  const fOct = await api.db.statement.findUniqueOrThrow({ where: { id: ids.f_oct } });
  assert.equal(Number(fOct.carriedFee), 60);
  const c = await api.db.statement.findUniqueOrThrow({ where: { id: ids.cOct } });
  assert.equal(c.pastDueCarried, null);
});
