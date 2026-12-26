/**
 * Check deposits seen in the bank feed. The bank connection gives a deposit's total and nothing else — not who
 * deposited it (a park manager at the branch looks like the owner) nor the checks in it ("DEPOSIT ID NUMBER 100245
 * $4,218.40" for seven tenants' checks) — so such a line matched no one's rent and was dropped. Now it is kept (an
 * incoming line with status DEPOSIT, Money → Income → Incoming payments → Check deposits) and worked out:
 *
 * - Which tenants' checks make the total (lib/depositSolve.ts): each tenant who pays by check offers the month's rent
 *   still owed, that with their open utility invoices, and their last check's amount; the one set, one amount each,
 *   that adds up to the total to the cent. Found once among the tenants who pay by check, every amount one they
 *   owe, no other set of any tenants making the same total, and none of them already logged for it, the deposit is
 *   recorded on its own (bankDeposit.recordDeposit: rent
 *   first, then utility invoices, CHECK deposited into the account) with Undo; found otherwise (a repeat of a last
 *   check, or among tenants not known to pay by check) it is offered to record with one tap.
 * - Otherwise the checks are read from the bank's deposit details (Read a bank deposit…), which records them check by
 *   check and marks the line; or the owner says it is not rent.
 *
 * The bank sync keeps each new one (transactionMatchService); `scanRecentDeposits` reads the last 60 days once, for
 * deposits that came before this.
 */
import { db } from '../config/db';
import { solveDeposit, sureEnough, type DepositCandidate, type DepositOption, type DepositSolution } from '../lib/depositSolve';
import { owedOn, recordDeposit, recordKey, splitCheck } from './bankDeposit';
import { rentMonthFor } from './p2pPaymentEmails';

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d: Date) => d.toISOString().slice(0, 10);
const CHECK_METHODS = ['CHECK', 'MONEY_ORDER', 'BANK_DEPOSIT'] as const;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthWord = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]}`;

export interface SolvedPick extends DepositOption { leaseId: string; tenant: string | null; place: string | null }
export interface DepositAnswer {
  status: DepositSolution['status'];
  /** Among the tenants who pay by check, or among every tenant with something owed. */
  among: 'check-payers' | 'all' | null;
  /** The check payers' answer is not the only one: tenants who have not paid by check before could make it too. */
  alsoFits: boolean;
  /** Safe to record without asking. */
  sure: boolean;
  picks: SolvedPick[];
  /** Picks already on record as check payments near the deposit. */
  alreadyLogged: string[];
}

/** What each tenant might have paid by check on `date`: the month's rent owed, with open utility invoices, their last check. */
async function candidatesFor(userId: string, date: Date, leaseIds: string[]): Promise<DepositCandidate[]> {
  const out: DepositCandidate[] = [];
  for (const leaseId of leaseIds) {
    const period = await rentMonthFor(leaseId, date, null);
    const month = period.toISOString().slice(0, 7);
    const o = await owedOn(leaseId, userId, period);
    const options: DepositOption[] = [];
    if (o.rentDue > 0.005) options.push({ amount: r2(o.rentDue), rent: r2(o.rentDue), utilities: 0, month, kind: 'OWED' });
    let utilities = 0;
    for (const inv of o.invoices.slice(0, 3)) {
      utilities = r2(utilities + inv.outstanding);
      options.push({ amount: r2(Math.max(0, o.rentDue) + utilities), rent: r2(Math.max(0, o.rentDue)), utilities, month, kind: 'OWED_WITH_UTILITIES' });
    }
    // Their last check, whole: its rent and any utilities paid with it the same day.
    const last = await db.rentPayment.findFirst({ where: { leaseId, method: { in: [...CHECK_METHODS] }, status: 'RECEIVED' }, orderBy: { paidDate: 'desc' }, select: { paidDate: true } });
    if (last && o.rentDue > 0.005) {
      const sameDay = { gte: last.paidDate, lt: new Date(last.paidDate.getTime() + DAY) };
      const [rent, reimb] = await Promise.all([
        db.rentPayment.aggregate({ where: { leaseId, method: { in: [...CHECK_METHODS] }, paidDate: sameDay }, _sum: { amount: true } }),
        db.reimbursementPayment.aggregate({ where: { leaseId, method: { in: [...CHECK_METHODS] }, paidDate: sameDay }, _sum: { amount: true } }),
      ]);
      const amount = r2(Number(rent._sum.amount ?? 0) + Number(reimb._sum.amount ?? 0));
      if (amount > 0.005) {
        const split = splitCheck(amount, o.rentDue, o.utilitiesOwed, null);
        options.push({ amount, rent: split.rent, utilities: split.utilities, month, kind: 'SAME_AS_LAST' });
      }
    }
    if (options.length) out.push({ leaseId, options });
  }
  return out;
}

/** The tenants whose checks make up a deposit of `total` into `bankAccountId` on `date`, if one set does. */
export async function solveCheckDeposit(userId: string, input: { bankAccountId: string; date: Date; total: number }): Promise<DepositAnswer> {
  const leases = await db.lease.findMany({
    where: { status: { in: ['ACTIVE', 'PENDING'] }, unit: { property: { userId } } },
    select: { id: true, unit: { select: { unitLabel: true, property: { select: { address: true, nickname: true } } } }, leaseTenants: { select: { tenant: { select: { fullName: true } } } } },
  });
  if (!leases.length) return { status: 'NONE', among: null, alsoFits: false, sure: false, picks: [], alreadyLogged: [] };
  const since = new Date(input.date.getTime() - 400 * DAY);
  const payers = new Set((await db.rentPayment.findMany({
    where: { leaseId: { in: leases.map(l => l.id) }, method: { in: [...CHECK_METHODS] }, paidDate: { gte: since } },
    select: { leaseId: true }, distinct: ['leaseId'],
  })).map(p => p.leaseId));

  // Among the tenants who pay by check, and among every tenant with something owed: logged on its own only when the
  // check payers' answer is also the only one among everyone (a tenant who paid by Zelle until now could have mailed
  // a check this month for the same amount).
  const byCheck = payers.size ? solveDeposit(input.total, await candidatesFor(userId, input.date, [...payers])) : null;
  const byAll = solveDeposit(input.total, await candidatesFor(userId, input.date, leases.map(l => l.id)));
  let among: DepositAnswer['among'] = null;
  let sol: DepositSolution = { status: 'NONE', picks: [] };
  if (byCheck?.status === 'ONE') { sol = byCheck; among = 'check-payers'; }
  else if (byCheck?.status === 'SEVERAL') sol = byCheck;
  else { sol = byAll; among = byAll.status === 'ONE' ? 'all' : null; }
  const alsoFits = among === 'check-payers' && byAll.status !== 'ONE';
  const label = (id: string) => {
    const l = leases.find(x => x.id === id)!;
    return { tenant: l.leaseTenants.map(t => t.tenant.fullName).join(', ') || null, place: `${l.unit.property.nickname || l.unit.property.address}${l.unit.unitLabel ? ` · ${l.unit.unitLabel}` : ''}` };
  };
  const picks = sol.picks.map(p => ({ ...p, ...label(p.leaseId) }));
  // A check payment already on record for one of them near the deposit: maybe logged by hand — ask.
  const alreadyLogged: string[] = [];
  for (const p of picks) {
    const near = await db.rentPayment.findFirst({
      where: {
        leaseId: p.leaseId, method: { in: [...CHECK_METHODS] },
        paidDate: { gte: new Date(input.date.getTime() - 21 * DAY), lte: new Date(input.date.getTime() + 3 * DAY) },
        OR: [{ amount: { gte: p.amount - 0.5, lte: p.amount + 0.5 } }, ...(p.rent > 0 ? [{ amount: { gte: p.rent - 0.5, lte: p.rent + 0.5 } }] : [])],
      },
      select: { id: true },
    });
    if (near) alreadyLogged.push(p.leaseId);
  }
  const sure = among === 'check-payers' && !alsoFits && sureEnough(sol) && alreadyLogged.length === 0;
  return { status: sol.status, among, alsoFits, sure, picks, alreadyLogged };
}

const describe = (a: DepositAnswer) => a.picks.map(p => `${p.tenant ?? 'a tenant'}${p.place ? ` (${p.place})` : ''} ${usd(p.amount)}`).join('; ');

/** Recorded already, check by check (read before the bank's line came): the key of that record. */
async function recordedKeyNear(userId: string, bankAccountId: string, date: Date, total: number): Promise<string | null> {
  for (let d = -4; d <= 4; d++) {
    const key = recordKey(userId, bankAccountId, day(new Date(date.getTime() + d * DAY)), total);
    if (await db.appSetting.findUnique({ where: { key }, select: { key: true } })) return key;
  }
  return null;
}

/**
 * A check deposit from the bank feed: kept to be worked out, and recorded on its own when one set of check-paying
 * tenants makes its total exactly. Returns the line's status.
 */
export async function keepCheckDeposit(userId: string, line: { bankAccountId: string; plaidTransactionId: string; amount: number; date: Date; name: string }): Promise<string> {
  const known = await db.incomingTransaction.findUnique({ where: { plaidTransactionId: line.plaidTransactionId }, select: { status: true } });
  if (known) return known.status;
  const recorded = await recordedKeyNear(userId, line.bankAccountId, line.date, line.amount);
  const row = await db.incomingTransaction.create({ data: {
    userId, bankAccountId: line.bankAccountId, plaidTransactionId: line.plaidTransactionId, amount: line.amount, date: line.date,
    name: line.name, source: 'bank', channel: 'DEPOSIT', status: recorded ? 'APPLIED' : 'DEPOSIT',
    reviewNote: recorded ? 'Recorded check by check from the deposit details' : null,
    ...(recorded ? { appliedRefsJson: { depositKey: recorded } } : {}),
  } });
  if (recorded) return 'APPLIED';
  try {
    const answer = await solveCheckDeposit(userId, { bankAccountId: line.bankAccountId, date: line.date, total: line.amount });
    if (!answer.sure) return 'DEPOSIT';
    const r = await recordDeposit(userId, {
      bankAccountId: line.bankAccountId, postDate: day(line.date), total: line.amount, how: 'total',
      checks: answer.picks.map(p => ({ leaseId: p.leaseId, amount: p.amount, month: p.month, rent: p.rent, utilities: p.utilities, payer: p.tenant })),
    });
    await db.incomingTransaction.update({ where: { id: row.id }, data: {
      status: 'APPLIED', appliedRefsJson: { depositKey: r.key, auto: true },
      reviewNote: `Logged on its own: ${answer.picks.length} check${answer.picks.length === 1 ? '' : 's'} — ${describe(answer)} — add up to the ${usd(line.amount)} total, and no other tenants' payments do. Undo if that's wrong.`.slice(0, 1000),
    } });
    return 'APPLIED';
  } catch (err) {
    console.warn('[CheckDeposits] not worked out:', err instanceof Error ? err.message : err);
    return 'DEPOSIT';
  }
}

/** The last 60 days' check deposits on accounts watched for rent, for those the bank sync dropped before this. */
export async function scanRecentDeposits(userId: string, now = new Date()): Promise<number> {
  const items = await db.plaidItem.findMany({
    where: { userId },
    select: { id: true, accessTokenEnc: true, accounts: { where: { isActive: true, watchForRentPayments: true, accountType: { not: 'CREDIT_CARD' } }, select: { id: true, plaidAccountId: true } } },
  });
  if (!items.some(i => i.accounts.length)) return 0;
  const { plaidClient } = await import('../config/plaid');
  const { decrypt } = await import('../crypto/encrypt');
  const { detectChannel } = await import('./transactionMatchService');
  const { walletLineOf } = await import('../lib/walletLines');
  let kept = 0;
  for (const item of items) {
    const byPlaid = new Map(item.accounts.filter(a => a.plaidAccountId).map(a => [a.plaidAccountId!, a.id]));
    if (!byPlaid.size) continue;
    let lines: { transaction_id: string; account_id: string; amount: number; date: string; name: string; merchant_name?: string | null; pending: boolean; personal_finance_category?: { detailed?: string } | null }[] = [];
    try {
      const resp = await plaidClient.transactionsGet({
        access_token: decrypt(item.accessTokenEnc),
        start_date: day(new Date(now.getTime() - 60 * DAY)), end_date: day(now),
        options: { account_ids: [...byPlaid.keys()], count: 500 },
      });
      lines = resp.data.transactions as typeof lines;
    } catch (err) {
      console.warn('[CheckDeposits] bank lines:', err instanceof Error ? err.message : err);
      continue;
    }
    const { returnedItemLine } = await import('../lib/returnedItem');
    const { noteReturnedLine } = await import('./bouncedRent');
    const returnedOf = (t: (typeof lines)[number]) => (t.amount > 0 ? returnedItemLine(`${t.name ?? ''} ${t.merchant_name ?? ''}`) : null);
    // Returns before fees, so a fee finds the return it is for.
    lines.sort((a, b) => Number(returnedOf(a) === 'FEE') - Number(returnedOf(b) === 'FEE'));
    for (const t of lines) {
      const bankAccountId = byPlaid.get(t.account_id);
      if (!bankAccountId || t.pending) continue;
      // A check deposited that came back, and the bank's fee for it (services/bouncedRent.ts) — seen once however often read.
      const returned = returnedOf(t);
      if (returned) {
        await noteReturnedLine(userId, bankAccountId, { id: t.transaction_id, amount: t.amount, date: t.date, name: t.name || t.merchant_name || '' }, returned)
          .catch(err => console.warn('[Bounced] bank line not kept:', err instanceof Error ? err.message : err));
        continue;
      }
      if (t.amount >= 0) continue;
      const name = t.merchant_name || t.name || '';
      if (detectChannel(name) !== 'DEPOSIT') continue;
      if (walletLineOf({ name: `${t.name ?? ''} ${t.merchant_name ?? ''}`.trim(), amount: t.amount, category: t.personal_finance_category?.detailed ?? null })) continue;
      if (await db.incomingTransaction.findUnique({ where: { plaidTransactionId: t.transaction_id }, select: { id: true } })) continue;
      await keepCheckDeposit(userId, { bankAccountId, plaidTransactionId: t.transaction_id, amount: Math.abs(t.amount), date: new Date(`${t.date}T00:00:00.000Z`), name });
      kept++;
    }
  }
  return kept;
}

/** Read once a day at most when the list is opened (and on Look again). */
export async function scanRecentDepositsSoon(userId: string, force = false): Promise<number> {
  const key = `check-deposits:scanned:${userId}`;
  const row = await db.appSetting.findUnique({ where: { key } });
  if (!force && row && Date.now() - new Date(row.value).getTime() < DAY) return 0;
  await db.appSetting.upsert({ where: { key }, create: { key, value: new Date().toISOString() }, update: { value: new Date().toISOString() } });
  return scanRecentDeposits(userId);
}

export interface WaitingDeposit {
  id: string; date: string; total: number; name: string;
  bankAccountId: string | null; account: string | null;
  answer: DepositAnswer;
  note: string | null;
}

/** The check deposits waiting on the owner, each with what Sollux makes of it; and those it logged on its own lately. */
export async function waitingDeposits(userId: string): Promise<{ waiting: WaitingDeposit[]; logged: { id: string; date: string; total: number; account: string | null; note: string | null; key: string | null }[] }> {
  const rows = await db.incomingTransaction.findMany({
    where: { userId, channel: 'DEPOSIT', OR: [{ status: 'DEPOSIT' }, { status: 'APPLIED', date: { gte: new Date(Date.now() - 45 * DAY) } }] },
    include: { bankAccount: { select: { name: true, last4: true } } },
    orderBy: { date: 'desc' },
  });
  const account = (r: (typeof rows)[number]) => (r.bankAccount ? `${r.bankAccount.name}${r.bankAccount.last4 && !r.bankAccount.name.includes(r.bankAccount.last4) ? ` ··${r.bankAccount.last4}` : ''}` : null);
  const waiting: WaitingDeposit[] = [];
  for (const r of rows.filter(r => r.status === 'DEPOSIT')) {
    const answer = r.bankAccountId
      ? await solveCheckDeposit(userId, { bankAccountId: r.bankAccountId, date: r.date, total: Number(r.amount) })
      : { status: 'NONE' as const, among: null, alsoFits: false, sure: false, picks: [], alreadyLogged: [] };
    waiting.push({ id: r.id, date: day(r.date), total: Number(r.amount), name: r.name, bankAccountId: r.bankAccountId, account: account(r), answer, note: r.reviewNote });
  }
  const logged = rows.filter(r => r.status === 'APPLIED').map(r => ({
    id: r.id, date: day(r.date), total: Number(r.amount), account: account(r), note: r.reviewNote,
    key: ((r.appliedRefsJson ?? {}) as { depositKey?: string }).depositKey ?? null,
  }));
  return { waiting, logged };
}

/** Record a waiting deposit as the tenants offered (or as the owner changed them). */
export async function recordWaitingDeposit(userId: string, id: string, checks: { leaseId: string; amount: number; month: string; rent: number; utilities: number }[]) {
  const row = await db.incomingTransaction.findFirst({ where: { id, userId, channel: 'DEPOSIT', status: 'DEPOSIT' } });
  if (!row || !row.bankAccountId) throw Object.assign(new Error('Deposit not found'), { status: 404 });
  const sum = r2(checks.reduce((s, c) => s + c.amount, 0));
  if (Math.abs(sum - Number(row.amount)) > 0.005) throw Object.assign(new Error(`Those checks add up to ${usd(sum)}, not the deposit's ${usd(Number(row.amount))}.`), { status: 400 });
  const leases = await db.lease.findMany({ where: { id: { in: checks.map(c => c.leaseId) } }, select: { id: true, leaseTenants: { select: { tenant: { select: { fullName: true } } } } } });
  const who = (leaseId: string) => leases.find(l => l.id === leaseId)?.leaseTenants.map(t => t.tenant.fullName).join(', ') || null;
  const r = await recordDeposit(userId, {
    bankAccountId: row.bankAccountId, postDate: day(row.date), total: Number(row.amount), how: 'total',
    checks: checks.map(c => ({ ...c, payer: who(c.leaseId) })),
  });
  await db.incomingTransaction.update({ where: { id: row.id }, data: {
    status: 'APPLIED', appliedRefsJson: { depositKey: r.key },
    reviewNote: `Recorded as ${checks.length} check${checks.length === 1 ? '' : 's'}: ${checks.map(c => `${who(c.leaseId) ?? 'a tenant'} ${usd(c.amount)} (${monthWord(c.month)}${c.utilities > 0.005 ? ` + utilities` : ''})`).join('; ')}`.slice(0, 1000),
  } });
  return r;
}
