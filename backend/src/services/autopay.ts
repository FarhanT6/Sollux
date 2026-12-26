/**
 * Accounts on the provider's autopay.
 *
 * The provider takes each bill on its own — on the due date, or a few days before (T-Mobile takes it two
 * days early) — and nobody logs it, so every bill read overdue and "Owed now" added them all up. An
 * account on autopay (`utility_accounts.autopay`, set in the account's More… → Autopay…) has each bill
 * due on or after `autopaySince` recorded paid on its autopay date: a payment of the bill's own charge,
 * less what is already filed against it or paid since it was printed, method AUTOPAY, from the account
 * autopay draws on, marked `[autopay:<statement id>]`. It goes through what a logged payment does
 * (the bill's paid figure, an arrangement or billed loan, notices, late fees folded into the next bill).
 *
 * Recorded once per bill: one the owner deletes is remembered (`app_settings`
 * `autopay-removed:<account id>`) and not recorded again, and one marked as came back (FAILED) stays
 * as it is. When the real payment is logged as well (by hand, by the next bill's "payments received",
 * a portal's history), the record steps aside for it: the same amount within $1 and 5 days — a payment that
 * pays the bill, never one still pending (it deleted the record for a pending one, which pays nothing, and
 * the bill read overdue for good). A record set aside is remembered apart (`autopay-replaced:<account id>`):
 * if that payment stops paying the bill, the bill is listed as such, not as one the owner deleted.
 *
 * Run on the hour by the workers (`settleAllAutopay`), when the account page loads, and when autopay
 * is turned on or changed (with `dryRun`, to show the owner what will be recorded first).
 */
import { db } from '../config/db';
import { syncStatementPaid } from '../routes/payments';
import { applyPaymentToPlan, applyPaymentToLoan, unapplyPaymentFromPlan, unapplyPaymentFromLoan } from './planApplication';
import { resolveAccountNotices } from './noticeTracker';
import { settleCarriedFees } from './carriedFees';
import { dropStatementTwins } from './statementPaymentTwins';

import { autopayReview, autopayMarker, AUTOPAY_MARKED as MARKED, type AutopayLine, type AutopaySkip } from '../lib/autopay';

const DAY = 86_400_000;
const removedKey = (accountId: string) => `autopay-removed:${accountId}`;
const replacedKey = (accountId: string) => `autopay-replaced:${accountId}`;

async function idsAt(key: string): Promise<Set<string>> {
  const row = await db.appSetting.findUnique({ where: { key } }).catch(() => null);
  try { return new Set(row ? (JSON.parse(row.value) as string[]) : []); } catch { return new Set(); }
}
async function keepIds(key: string, ids: Set<string>): Promise<void> {
  const value = JSON.stringify([...ids].slice(-200));
  await db.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}
const removedFor = (accountId: string) => idsAt(removedKey(accountId));

/** A recorded autopay payment the owner deleted: not recorded again for that bill. */
export async function rememberAutopayRemoved(accountId: string, notes: string | null): Promise<void> {
  const id = MARKED.exec(notes ?? '')?.[1];
  if (!id) return;
  const set = await removedFor(accountId);
  if (set.has(id)) return;
  set.add(id);
  await keepIds(removedKey(accountId), set);
}

/**
 * Record autopay's payments on one account (or, with `dryRun`, only say what would be recorded). Gives
 * the payments recorded, and drops records the real payment has since been logged for. `force`: bills
 * the owner says autopay did pay although they marked them unpaid or deleted the record — the mark and
 * the deletion are set aside for them (a bill the provider's next bill carries stays: log the payment).
 */
export async function settleAutopay(utilityAccountId: string, opts: { today?: Date; dryRun?: boolean; override?: { since: Date; daysBefore: number }; force?: string[] } = {}): Promise<AutopayLine[]> {
  return (await reviewAutopay(utilityAccountId, opts)).lines;
}

/** settleAutopay, with the bills from the start it leaves and why (shown in Autopay…). */
export async function reviewAutopay(utilityAccountId: string, opts: { today?: Date; dryRun?: boolean; override?: { since: Date; daysBefore: number }; force?: string[] } = {}): Promise<{ lines: AutopayLine[]; skipped: AutopaySkip[] }> {
  const a = await db.utilityAccount.findUnique({
    where: { id: utilityAccountId },
    select: { id: true, autopay: true, autopaySince: true, autopayDaysBefore: true, autopayBankAccountId: true, escrowLoanId: true, isActive: true },
  });
  if (!a || a.escrowLoanId || (!opts.override && (!a.autopay || !a.isActive))) return { lines: [], skipped: [] };
  const today = opts.today ?? new Date();
  const since = opts.override?.since ?? a.autopaySince ?? today;
  const daysBefore = opts.override?.daysBefore ?? a.autopayDaysBefore;
  const floor = new Date(Math.max(since.getTime(), today.getTime() - 400 * DAY));
  const [bills, payments, removed, replaced] = await Promise.all([
    db.statement.findMany({
      where: { utilityAccountId, dueDate: { gte: floor } },
      select: { id: true, statementDate: true, dueDate: true, amountDue: true, trueUpDeferred: true, paidOverride: true, isDownPayment: true, pastDueCarried: true },
    }),
    db.payment.findMany({
      where: { utilityAccountId, paymentDate: { gte: new Date(floor.getTime() - 60 * DAY) } },
      select: { id: true, statementId: true, amount: true, paymentDate: true, status: true, notes: true, paymentMethod: true },
    }),
    removedFor(utilityAccountId),
    idsAt(replacedKey(utilityAccountId)),
  ]);
  const pays = payments.map(p => ({ ...p, amount: Number(p.amount) }));
  // The owner says these were paid by autopay after all: their own mark and deletion step aside.
  const force = new Set((opts.force ?? []).filter(id => bills.some(b => b.id === id)));
  if (force.size) {
    for (const id of force) { removed.delete(id); replaced.delete(id); }
    for (const b of bills) if (force.has(b.id) && b.paidOverride === 'UNPAID') b.paidOverride = null;
    if (!opts.dryRun) {
      await db.statement.updateMany({ where: { id: { in: [...force] }, utilityAccountId, paidOverride: 'UNPAID' }, data: { paidOverride: null } });
      await keepIds(removedKey(utilityAccountId), new Set([...(await removedFor(utilityAccountId))].filter(id => !force.has(id))));
      await keepIds(replacedKey(utilityAccountId), new Set([...(await idsAt(replacedKey(utilityAccountId)))].filter(id => !force.has(id))));
    }
  }

  if (!opts.dryRun) {
    // The real payment logged as well: the record steps aside for it — a payment that pays the bill, not one
    // still pending or that came back.
    const records = pays.filter(p => MARKED.test(p.notes ?? '') && p.status !== 'FAILED');
    const paysTheBill = (p: { status: string }) => p.status !== 'FAILED' && p.status !== 'PENDING';
    for (const rec of records) {
      const real = pays.find(p => p.id !== rec.id && !MARKED.test(p.notes ?? '') && paysTheBill(p)
        && Math.abs(p.amount - rec.amount) <= 1 && Math.abs(p.paymentDate.getTime() - rec.paymentDate.getTime()) <= 5 * DAY
        && (!p.statementId || p.statementId === rec.statementId));
      if (!real) continue;
      await unapplyPaymentFromPlan(rec.id).catch(() => {});
      await unapplyPaymentFromLoan(rec.id).catch(() => {});
      await db.payment.delete({ where: { id: rec.id } });
      const billId = MARKED.exec(rec.notes ?? '')?.[1];
      if (billId && !replaced.has(billId)) { replaced.add(billId); await keepIds(replacedKey(utilityAccountId), replaced); }
      // The bill autopay paid is the one the real payment paid.
      if (!real.statementId && rec.statementId) await db.payment.update({ where: { id: real.id }, data: { statementId: rec.statementId } });
      await syncStatementPaid(rec.statementId);
    }
  }

  const live = opts.dryRun ? pays : await db.payment.findMany({
    where: { utilityAccountId, paymentDate: { gte: new Date(floor.getTime() - 60 * DAY) } },
    select: { statementId: true, amount: true, paymentDate: true, status: true, notes: true },
  }).then(r => r.map(p => ({ ...p, amount: Number(p.amount) })));
  const review = autopayReview({
    bills: bills.map(b => ({ ...b, amountDue: b.amountDue == null ? null : Number(b.amountDue), trueUpDeferred: b.trueUpDeferred == null ? null : Number(b.trueUpDeferred), pastDueCarried: b.pastDueCarried == null ? null : Number(b.pastDueCarried) })),
    payments: live, since, daysBefore, today, removed, replaced,
  });
  const plan = review.lines;
  if (opts.dryRun || !plan.length) return review;

  for (const line of plan) {
    const p = await db.payment.create({
      data: {
        utilityAccountId, statementId: line.statementId, amount: line.amount, paymentDate: new Date(`${line.date}T12:00:00Z`),
        paymentMethod: 'AUTOPAY', bankAccountId: a.autopayBankAccountId, status: 'PAID',
        notes: `Autopay — recorded by Sollux on its date (this account is on autopay). ${autopayMarker(line.statementId)}`,
      },
    });
    await syncStatementPaid(line.statementId);
    await applyPaymentToPlan(p.id).catch(() => 0);
    await applyPaymentToLoan(p.id).catch(() => 0);
  }
  await resolveAccountNotices(utilityAccountId).catch(() => {});
  await settleCarriedFees(utilityAccountId).catch(() => null);
  await dropStatementTwins(utilityAccountId).catch(() => {});
  return review;
}

/** Every account on autopay, on the hour. */
export async function settleAllAutopay(): Promise<number> {
  const accounts = await db.utilityAccount.findMany({ where: { autopay: true, isActive: true }, select: { id: true } });
  let recorded = 0;
  for (const a of accounts) recorded += (await settleAutopay(a.id).catch(err => { console.warn('[Autopay]', err instanceof Error ? err.message : err); return []; })).length;
  return recorded;
}
