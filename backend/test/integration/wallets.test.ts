/** Cash and app balances: this month's rent by that method counts in; a transfer email takes money out to the matching bank. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const monthStart = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)); };

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'A' } });
  const lease = await db.lease.create({ data: { unitId: u.id, rentAmount: 1000, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', startDate: new Date('2026-01-01') } as any });
  const thisMonth = monthStart();
  // Venmo rent this month counts; last month's does not (balances start this month).
  await db.rentPayment.create({ data: { leaseId: lease.id, periodDate: thisMonth, amount: 1000, paidDate: new Date(thisMonth.getTime() + 2 * 86_400_000), method: 'VENMO' } });
  await db.rentPayment.create({ data: { leaseId: lease.id, periodDate: new Date(thisMonth.getTime() - 20 * 86_400_000), amount: 900, paidDate: new Date(thisMonth.getTime() - 20 * 86_400_000), method: 'VENMO' } });
  const bank = await db.bankAccount.create({ data: { userId: me.id, name: 'Checking', bank: 'Chase', last4: '1350', accountType: 'CHECKING' } as any });
  ids.bank = bank.id;
  // Two checks and a money order this month: one logged as deposited when it came in, two still on hand.
  const day = (n: number) => new Date(thisMonth.getTime() + n * 86_400_000);
  ids.check1 = (await db.rentPayment.create({ data: { leaseId: lease.id, periodDate: thisMonth, amount: 500, paidDate: day(1), method: 'CHECK', notes: 'Ref 1042' } })).id;
  ids.check2 = (await db.rentPayment.create({ data: { leaseId: lease.id, periodDate: thisMonth, amount: 250, paidDate: day(1), method: 'MONEY_ORDER' } })).id;
  await db.rentPayment.create({ data: { leaseId: lease.id, periodDate: thisMonth, amount: 300, paidDate: day(1), method: 'CHECK', bankAccountId: bank.id } });
});
after(async () => { if (!skip) await api.stop(); });

const send = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

test('balances: rent in this month, a Venmo transfer out to the bank by email, cash moved to Venmo', { skip }, async () => {
  let r = await (await send('GET', '/wallets')).json() as any;
  const venmo = () => r.wallets.find((w: any) => w.kind === 'VENMO');
  assert.equal(venmo().balance, 1000);

  const { parseWithdrawalEmail, recordWithdrawal } = await import('../../src/services/walletEmails');
  const w = parseWithdrawalEmail('venmo@venmo.com', 'Your transfer has been initiated', "You've transferred $600.00 to your bank. Chase ••1350.", new Date())!;
  const out = await recordWithdrawal(ids.user, w, 'msg-1');
  assert.match(out.detail, /Checking ••1350/);
  assert.match((await recordWithdrawal(ids.user, w, 'msg-1')).detail, /already recorded/);
  r = await (await send('GET', '/wallets')).json() as any;
  assert.equal(venmo().balance, 400);
  assert.equal(venmo().entries.find((e: any) => e.kind === 'TO_BANK').bankAccountId, ids.bank);

  const cash = r.wallets.find((x: any) => x.kind === 'CASH');
  await send('PATCH', `/wallets/${cash.id}`, { openingBalance: 500 });
  r = await (await send('POST', `/wallets/${cash.id}/movements`, { date: new Date().toISOString().slice(0, 10), amount: 200, type: 'TO_WALLET', toWalletId: venmo().id })).json() as any;
  assert.equal(r.wallets.find((x: any) => x.kind === 'CASH').balance, 300);
  assert.equal(venmo().balance, 600);
  const moved = r.wallets.find((x: any) => x.kind === 'CASH').entries.find((e: any) => e.kind === 'TO_WALLET');
  r = await (await send('DELETE', `/wallets/movements/${moved.movementId}`)).json() as any;
  assert.equal(venmo().balance, 400, 'deleting one side removes both');
});

test('checks: on hand until deposited (one deposit slip for several), and a deposit can be undone', { skip }, async () => {
  const checks = (r: any) => r.wallets.find((w: any) => w.kind === 'CHECK');
  let r = await (await send('GET', '/wallets')).json() as any;
  // The check logged with its bank account is deposited already; the other two are on hand.
  assert.equal(checks(r).balance, 750);
  assert.deepEqual(checks(r).onHand.map((c: any) => [c.amount, c.checkNumber]), [[500, '1042'], [250, null]]);
  r = await (await send('POST', '/wallets/checks/deposit', { rentPaymentIds: [ids.check1, ids.check2], bankAccountId: ids.bank, date: new Date().toISOString().slice(0, 10) })).json();
  assert.equal(checks(r).balance, 0);
  assert.equal(checks(r).onHand.length, 0);
  assert.equal(checks(r).entries.filter((e: any) => e.kind === 'CHECK_DEPOSIT').length, 3);
  const pay = await api.db.rentPayment.findUnique({ where: { id: ids.check1 } });
  assert.equal(pay!.bankAccountId, ids.bank);
  r = await (await send('POST', `/wallets/checks/${ids.check2}/undeposit`)).json();
  assert.equal(checks(r).balance, 250);
  // Not a check: refused.
  const venmoRent = await api.db.rentPayment.findFirst({ where: { method: 'VENMO' } });
  assert.equal((await send('POST', `/wallets/checks/${venmoRent!.id}/undeposit`)).status, 404);
});

test('pending money: a deposit slip is pending at the bank until it posts; a check written clears when cashed', { skip }, async () => {
  const { db } = api;
  const checks = (r: any) => r.wallets.find((w: any) => w.kind === 'CHECK');
  const today = new Date().toISOString().slice(0, 10);
  // A check recorded by hand on Checks (not logged as rent) is on hand too, and can be deposited.
  let r = await (await send('GET', '/wallets')).json() as any;
  r = await (await send('POST', `/wallets/${checks(r).id}/movements`, { date: today, amount: 980, type: 'OTHER_IN', description: 'Check #2210 — November rent' })).json();
  const manual = checks(r).onHand.find((c: any) => c.manual);
  assert.ok(manual && manual.movementId && manual.amount === 980 && manual.checkNumber === '2210');
  const before = checks(r).balance;
  r = await (await send('POST', '/wallets/checks/deposit', { rentPaymentIds: [ids.check2], movementIds: [manual.movementId], bankAccountId: ids.bank, date: today })).json();
  assert.equal(checks(r).balance, before - 980 - 250);
  assert.ok(!checks(r).onHand.some((c: any) => c.movementId === manual.movementId));
  // One pending deposit for the slip.
  let slip = await db.pendingOutflow.findFirst({ where: { userId: ids.user, direction: 'IN', sourceRef: { startsWith: 'slip:' }, cleared: false }, orderBy: { createdAt: 'desc' } });
  assert.equal(Number(slip!.amount), 1230);
  // The bank list shows it with the $500 check deposited earlier (still pending): after pending = available 4,800 + 1,730.
  await db.bankBalance.create({ data: { bankAccountId: ids.bank, balance: 5000, available: 4800, asOfDate: new Date(`${today}T00:00:00Z`), source: 'plaid' } as any });
  const acct = ((await (await send('GET', '/bank-accounts')).json()) as any[]).find(a => a.id === ids.bank);
  assert.deepEqual([acct.pendingIn, acct.afterPending], [1730, 6530]);
  // The manual check's deposit removed: it is on hand again and off the slip.
  const dep = await db.walletMovement.findFirst({ where: { source: 'check-deposit', sourceRef: manual.movementId } });
  r = await (await send('DELETE', `/wallets/movements/${dep!.id}`)).json();
  assert.ok(checks(r).onHand.some((c: any) => c.movementId === manual.movementId));
  slip = await db.pendingOutflow.findUnique({ where: { id: slip!.id } });
  assert.equal(Number(slip!.amount), 250);

  // The bank sync clears what it sees: the deposit by its amount, a check written by amount and number.
  const { clearPendingByTransaction } = await import('../../src/services/pendingMoney');
  assert.equal(await clearPendingByTransaction(ids.bank, { id: 'tx-dep', amount: -250, date: today, name: 'DEPOSIT' }), slip!.id);
  const out = await send('POST', `/bank-accounts/${ids.bank}/pending`, { amount: 1100, description: 'Check #1205 to Example Trust', kind: 'CHECK' });
  const other = await send('POST', `/bank-accounts/${ids.bank}/pending`, { amount: 1100, description: 'Check #1206 to Sample HOA', kind: 'CHECK' });
  const [a, b] = [await out.json() as any, await other.json() as any];
  assert.equal(a.direction, 'OUT');
  assert.equal(await clearPendingByTransaction(ids.bank, { id: 'tx-1206p', amount: 1100, date: today, name: 'CHECK # 1206' }), b.id);
  // Its posted copy is the same transaction: it does not clear the other check of the same amount.
  assert.equal(await clearPendingByTransaction(ids.bank, { id: 'tx-1206', amount: 1100, date: today, name: 'CHECK # 1206', pendingOf: 'tx-1206p' }), b.id);
  assert.equal((await db.pendingOutflow.findUnique({ where: { id: a.id } }))!.cleared, false);

  // Rent logged as a check deposited into the account: pending until the bank has it; deleting the payment removes it.
  const lease = await db.lease.findFirst({ where: { unit: { property: { userId: ids.user } } } });
  const res = await send('POST', '/rent-payments', { leaseId: lease!.id, periodDate: today, amount: 640, paidDate: today, method: 'CHECK', bankAccountId: ids.bank });
  assert.equal(res.status, 201);
  const pay = await res.json() as any;
  assert.equal(Number((await db.pendingOutflow.findFirst({ where: { sourceRef: `rent:${pay.id}` } }))!.amount), 640);
  assert.equal((await send('DELETE', `/rent-payments/${pay.id}`)).status, 204);
  assert.equal(await db.pendingOutflow.count({ where: { sourceRef: `rent:${pay.id}` } }), 0);
});

test('money in and spending have categories: income makes other income, property spending a property expense', { skip }, async () => {
  const { db } = api;
  const today = new Date().toISOString().slice(0, 10);
  let r = await (await send('GET', '/wallets')).json() as any;
  assert.ok(r.categories.income.some((c: any) => c.id === 'HANDYMAN_SERVICE'));
  const checks = r.wallets.find((w: any) => w.kind === 'CHECK'), cash = r.wallets.find((w: any) => w.kind === 'CASH');
  // A check from the appliance business: other income, method Checks.
  r = await (await send('POST', `/wallets/${checks.id}/movements`, { date: today, amount: 350, type: 'OTHER_IN', category: 'APPLIANCE_SERVICE', description: 'Dryer repair — Sample Customer' })).json();
  let m = await db.walletMovement.findFirst({ where: { category: 'APPLIANCE_SERVICE' } });
  let inc = await db.otherIncome.findUnique({ where: { id: m!.otherIncomeId! } });
  assert.deepEqual([inc!.category, Number(inc!.amount), inc!.method], ['APPLIANCE_SERVICE', 350, 'Checks']);
  // Changed to money that is not income: the other income goes.
  await send('PATCH', `/wallets/movements/${m!.id}`, { category: 'CARRIED_OVER' });
  assert.equal(await db.otherIncome.count({ where: { id: inc!.id } }), 0);
  // Spending on a property: that property's expense, under the category's expense kind.
  const prop = await db.property.findFirst({ where: { userId: ids.user } });
  r = await (await send('POST', `/wallets/${cash.id}/movements`, { date: today, amount: 1600, type: 'SPENT', category: 'HANDYMAN', propertyId: prop!.id, description: 'Paid Sample Handyman' })).json();
  m = await db.walletMovement.findFirst({ where: { category: 'HANDYMAN' } });
  const exp = await db.expense.findUnique({ where: { id: m!.expenseId! } });
  assert.deepEqual([exp!.category, Number(exp!.amount), exp!.propertyId], ['HANDYMAN', 1600, prop!.id]);
  const entry = r.wallets.find((w: any) => w.kind === 'CASH').entries.find((e: any) => e.movementId === m!.id);
  assert.deepEqual([entry.categoryLabel, entry.propertyName], ['Handyman / labor', '1200 Elm Grove Ln']);
  // No property any more: the expense goes; deleting the entry removes what it made.
  await send('PATCH', `/wallets/movements/${m!.id}`, { propertyId: null });
  assert.equal(await db.expense.count({ where: { id: exp!.id } }), 0);
  await send('PATCH', `/wallets/movements/${m!.id}`, { propertyId: prop!.id });
  const again = await db.walletMovement.findUnique({ where: { id: m!.id } });
  await send('DELETE', `/wallets/movements/${m!.id}`);
  assert.equal(await db.expense.count({ where: { id: again!.expenseId! } }), 0);
  // A spending category on money in is refused.
  assert.equal((await send('POST', `/wallets/${cash.id}/movements`, { date: today, amount: 5, type: 'OTHER_IN', category: 'HANDYMAN' })).status, 400);
});

test('a note of what an entry was for: on a movement, edited and cleared; on rent received, its check number kept', { skip }, async () => {
  const { db } = api;
  const today = new Date().toISOString().slice(0, 10);
  let r = await (await send('GET', '/wallets')).json() as any;
  const cash = r.wallets.find((w: any) => w.kind === 'CASH');
  // Cash taken out at the ATM, with what it was for.
  r = await (await send('POST', `/wallets/${cash.id}/movements`, { date: today, amount: 140, type: 'FROM_BANK', bankAccountId: ids.bank, note: '  Cash for the plumber at Unit B  ' })).json();
  let entry = r.wallets.find((w: any) => w.kind === 'CASH').entries.find((e: any) => e.kind === 'FROM_BANK' && e.amount === 140);
  assert.equal(entry.note, 'Cash for the plumber at Unit B');
  r = await (await send('PATCH', `/wallets/movements/${entry.movementId}`, { note: 'Cash for the plumber — Unit B leak' })).json();
  entry = r.wallets.find((w: any) => w.kind === 'CASH').entries.find((e: any) => e.movementId === entry.movementId);
  assert.equal(entry.note, 'Cash for the plumber — Unit B leak');
  // Cleared: no note, nothing else about it changed.
  r = await (await send('PATCH', `/wallets/movements/${entry.movementId}`, { note: '' })).json();
  entry = r.wallets.find((w: any) => w.kind === 'CASH').entries.find((e: any) => e.movementId === entry.movementId);
  assert.deepEqual([entry.note, entry.amount, entry.bankAccountId], [null, 140, ids.bank]);
  // A rent check (Ref 1042): the note goes on the payment and the check number stays on it.
  r = await (await send('PATCH', `/wallets/rent/${ids.check1}/note`, { note: 'For this month and the late fee' })).json();
  assert.equal((await db.rentPayment.findUnique({ where: { id: ids.check1 } }))!.notes, '#1042 — For this month and the late fee');
  const check = r.wallets.find((w: any) => w.kind === 'CHECK').entries.find((e: any) => e.rentPaymentId === ids.check1 && e.kind === 'RENT');
  assert.deepEqual([check.checkNumber, check.note], ['1042', '#1042 — For this month and the late fee']);
  // Cleared: the number alone is left.
  await send('PATCH', `/wallets/rent/${ids.check1}/note`, { note: null });
  assert.equal((await db.rentPayment.findUnique({ where: { id: ids.check1 } }))!.notes, '#1042');
  // Rent on another owner's lease is not found.
  const other = await db.user.create({ data: { clerkUserId: 'user_other_notes', email: 'other-notes@example.com', fullName: 'Sample Other' } });
  const op = await db.property.create({ data: { userId: other.id, address: '9 Sample Way', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const ou = await db.unit.create({ data: { propertyId: op.id, unitLabel: 'A' } });
  const ol = await db.lease.create({ data: { unitId: ou.id, rentAmount: 900, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', startDate: new Date('2026-01-01') } as any });
  const theirs = await db.rentPayment.create({ data: { leaseId: ol.id, periodDate: new Date(), amount: 900, paidDate: new Date(), method: 'CASH', notes: 'theirs' } });
  assert.equal((await send('PATCH', `/wallets/rent/${theirs.id}/note`, { note: 'mine now' })).status, 404);
  assert.equal((await db.rentPayment.findUnique({ where: { id: theirs.id } }))!.notes, 'theirs');
});

test('an entry is edited after it was recorded: amount, date, bank account; a move changes both sides; a deposited check keeps its amount', { skip }, async () => {
  const { db } = api;
  const today = new Date().toISOString().slice(0, 10);
  // The wallets count from the first of this month.
  const first = `${today.slice(0, 7)}-01`;
  let r = await (await send('GET', '/wallets')).json() as any;
  const w = (kind: string) => r.wallets.find((x: any) => x.kind === kind);
  const cashId = w('CASH').id, venmoId = w('VENMO').id, checksId = w('CHECK').id;
  // Spending typed wrong: the amount and date change, it stays money out, and the property expense follows.
  const prop = await db.property.findFirst({ where: { userId: ids.user } });
  r = await (await send('POST', `/wallets/${cashId}/movements`, { date: today, amount: 50, type: 'SPENT', category: 'HANDYMAN', propertyId: prop!.id, description: 'Paid Sample Handyman' })).json();
  let spent = w('CASH').entries.find((e: any) => e.kind === 'SPENT' && e.amount === -50);
  const before = w('CASH').balance;
  r = await (await send('PATCH', `/wallets/movements/${spent.movementId}`, { amount: 500, date: first, description: 'Paid Sample Handyman — fence' })).json();
  spent = w('CASH').entries.find((e: any) => e.movementId === spent.movementId);
  assert.deepEqual([spent.amount, spent.date.slice(0, 10), spent.description], [-500, first, 'Paid Sample Handyman — fence']);
  assert.equal(w('CASH').balance, Math.round((before - 450) * 100) / 100);
  const exp = await db.expense.findUnique({ where: { id: (await db.walletMovement.findUnique({ where: { id: spent.movementId } }))!.expenseId! } });
  assert.equal(Number(exp!.amount), 500);
  // A move from cash to Venmo: both sides take the new amount and date.
  r = await (await send('POST', `/wallets/${cashId}/movements`, { date: today, amount: 100, type: 'TO_WALLET', toWalletId: venmoId })).json();
  const out = w('CASH').entries.find((e: any) => e.kind === 'TO_WALLET' && e.amount === -100);
  r = await (await send('PATCH', `/wallets/movements/${out.movementId}`, { amount: 120, date: first })).json();
  const mOut = await db.walletMovement.findUnique({ where: { id: out.movementId } });
  const mIn = await db.walletMovement.findUnique({ where: { id: mOut!.pairId! } });
  assert.deepEqual([Number(mOut!.amount), Number(mIn!.amount), mIn!.date.toISOString().slice(0, 10)], [-120, 120, first]);
  // A correction keeps the sign typed.
  r = await (await send('POST', `/wallets/${cashId}/movements`, { date: today, amount: 20, type: 'ADJUSTMENT', description: 'Counted the drawer' })).json();
  const adj = w('CASH').entries.find((e: any) => e.kind === 'ADJUSTMENT' && e.amount === 20);
  await send('PATCH', `/wallets/movements/${adj.movementId}`, { amount: -15 });
  assert.equal(Number((await db.walletMovement.findUnique({ where: { id: adj.movementId } }))!.amount), -15);
  // A deposit into the wrong account: the account changes.
  const savings = await db.bankAccount.create({ data: { userId: ids.user, name: 'Savings', bank: 'Chase', last4: '7788', accountType: 'SAVINGS' } as any });
  r = await (await send('POST', `/wallets/${cashId}/movements`, { date: today, amount: 300, type: 'TO_BANK', bankAccountId: ids.bank })).json();
  const dep = w('CASH').entries.find((e: any) => e.kind === 'TO_BANK' && e.amount === -300);
  await send('PATCH', `/wallets/movements/${dep.movementId}`, { bankAccountId: savings.id });
  assert.equal((await db.walletMovement.findUnique({ where: { id: dep.movementId } }))!.bankAccountId, savings.id);
  // Another owner's bank account is not found.
  const other = await db.user.create({ data: { clerkUserId: 'user_other_edit', email: 'other-edit@example.com', fullName: 'Sample Other' } });
  const theirs = await db.bankAccount.create({ data: { userId: other.id, name: 'Theirs', bank: 'Chase', last4: '0001', accountType: 'CHECKING' } as any });
  assert.equal((await send('PATCH', `/wallets/movements/${dep.movementId}`, { bankAccountId: theirs.id })).status, 404);
  // A check recorded by hand and deposited: its amount is held on the deposit slip, so it is refused until undone.
  r = await (await send('POST', `/wallets/${checksId}/movements`, { date: today, amount: 75, type: 'OTHER_IN', description: 'Check from Sample Customer' })).json();
  const chk = w('CHECK').entries.find((e: any) => e.kind === 'OTHER_IN' && e.amount === 75);
  await send('POST', '/wallets/checks/deposit', { movementIds: [chk.movementId], bankAccountId: ids.bank, date: today });
  const res = await send('PATCH', `/wallets/movements/${chk.movementId}`, { amount: 80 });
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as any).error, /deposited already/);
  // Its date can still be put right.
  assert.equal((await send('PATCH', `/wallets/movements/${chk.movementId}`, { date: first })).status, 200);
});
