/**
 * An insurance premium paid for a whole term, spread over the term's months. A policy document files what the term
 * costs as one bill, due when the term starts (services/pdfImportService.ts applyPolicyDocument): that is what is
 * owed while it is unpaid. Once it is paid — a payment covers it, it was marked paid, or the term began long enough
 * ago that the policy going on says so — it becomes a bill a month, each with its share of the premium, taxes and fees
 * (lib/policyPremium.ts termShares), so the statement list, the costs and a profit and loss of any year show what the
 * cover cost each month. Its payment is split the same way, one payment in parts, on the day it was made.
 */
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { termShares, type PremiumLine } from '../lib/policyPremium';

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);
type Raw = Record<string, any>;
const rawOf = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? v as Raw : {});

/** A month's share of a term's premium (not the term's one bill). */
export const isTermShare = (raw: unknown) => Number(rawOf(rawOf(raw).termPremium).of) > 0;

/** The one bill of a term's premium made its months' shares, once it is paid. Returns how many bills it is now (0: left as it was). */
export async function spreadTermPremium(statementId: string, now = new Date()): Promise<number> {
  const s = await db.statement.findUnique({ where: { id: statementId }, include: { payments: { where: { status: { notIn: ['FAILED', 'PENDING'] } }, orderBy: { paymentDate: 'asc' } } } });
  if (!s || !s.isScheduled) return 0;
  const raw = rawOf(s.rawDataJson);
  const term = rawOf(raw.termPremium);
  if (!raw.termPremium || term.of) return 0;
  const start: string = term.start ?? iso(s.dueDate ?? s.statementDate);
  const cost = r2(Number(s.amountDue ?? 0));
  const paid = r2(s.payments.reduce((t, p) => t + Number(p.amount), 0));
  if (!(cost > 0) || s.paidOverride === 'UNPAID') return 0;
  // Shares of this term from an earlier read of the document: brought up to date, not doubled.
  const before = (await db.statement.findMany({ where: { utilityAccountId: s.utilityAccountId, isScheduled: true, id: { not: s.id } }, select: { id: true, rawDataJson: true } }))
    .map(x => ({ id: x.id, term: rawOf(rawOf(x.rawDataJson).termPremium) })).filter(x => x.term.of && x.term.start === start);
  const longAgo = Date.parse(start) < now.getTime() - 45 * DAY;
  const settled = before.length > 0 || s.paidOverride === 'PAID' || Number(s.amountPaid ?? 0) >= cost - 0.01 || paid >= cost - 0.01 || (longAgo && !paid);
  if (!settled) return 0;

  const printed = Object.entries(rawOf(raw.chargeBreakdown)).map(([label, amount]) => ({ label, amount: Number(amount) })).filter(l => l.amount);
  const lines: PremiumLine[] = Math.abs(printed.reduce((t, l) => t + l.amount, 0) - cost) < 0.02 ? printed : [{ label: 'Premium', amount: cost }];
  const shares = termShares(lines, start, term.end ?? null);
  if (shares.length < 2) return 0;

  // A month the insurer billed itself keeps its own bill.
  const real = await db.statement.findMany({ where: { utilityAccountId: s.utilityAccountId, isScheduled: false, isDownPayment: false, dueDate: { not: null } }, select: { dueDate: true } });
  const billed = (day: string) => real.some(x => Math.abs(x.dueDate!.getTime() - Date.parse(day)) <= 5 * DAY);

  return db.$transaction(async tx => {
    const ids: { id: string; left: number }[] = [];
    for (const [i, sh] of shares.entries()) {
      if (i > 0 && billed(sh.from)) continue;
      const data = {
        statementDate: new Date(sh.from), dueDate: new Date(sh.from), billingPeriodStart: new Date(sh.from), billingPeriodEnd: new Date(sh.to),
        amountDue: sh.amount, balance: sh.amount, chargesExcludingFees: sh.amount, amountPaid: sh.amount, penaltiesFees: null, pastDueCarried: null,
        paidOverride: s.paidOverride, isScheduled: true, sourceType: s.sourceType, pdfS3Key: s.pdfS3Key,
        notes: `Month ${i + 1} of ${shares.length} of the premium for ${start} to ${shares[shares.length - 1].to} (${cost.toFixed(2)} in all), paid for the term at once.`,
        rawDataJson: { ...raw, chargeBreakdown: Object.fromEntries(sh.lines.map(l => [l.label, l.amount])), termPremium: { start, end: term.end ?? null, share: i + 1, of: shares.length, total: cost } } as Prisma.InputJsonValue,
      };
      const had = i === 0 ? s.id : before.find(x => Number(x.term.share) === i + 1)?.id;
      const row = had ? await tx.statement.update({ where: { id: had }, data, select: { id: true } }) : await tx.statement.create({ data: { utilityAccountId: s.utilityAccountId, ...data }, select: { id: true } });
      ids.push({ id: row.id, left: sh.amount });
    }
    // The payment, in parts over the months it paid: one payment still, by its group (a pending item names it by the first part's id).
    for (const p of s.payments) {
      let left = r2(Number(p.amount));
      let first = true;
      for (const row of ids) {
        if (left <= 0.004) break;
        const part = r2(Math.min(left, row.left));
        if (part <= 0.004) continue;
        const last = row === ids[ids.length - 1];
        const amount = last ? left : part;
        if (first) await tx.payment.update({ where: { id: p.id }, data: { amount, statementId: row.id, ...(amount < Number(p.amount) - 0.004 ? { splitGroupId: p.splitGroupId ?? p.id } : {}) } });
        else {
          await tx.payment.create({ data: {
            utilityAccountId: p.utilityAccountId, statementId: row.id, amount, splitGroupId: p.splitGroupId ?? p.id, paymentDate: p.paymentDate, paymentMethod: p.paymentMethod,
            confirmationNumber: p.confirmationNumber, bankAccountId: p.bankAccountId, status: p.status, notes: p.notes,
          } });
        }
        first = false; left = r2(left - amount); row.left = r2(row.left - part);
      }
    }
    return ids.length;
  }, { timeout: 30_000 });
}

/** Every term bill that has been paid since, spread (hourly; one account's when a payment is logged or a bill marked paid). */
export async function spreadPaidTerms(where: { utilityAccountId?: string } = {}): Promise<number> {
  const rows = await db.statement.findMany({ where: { ...where, isScheduled: true, rawDataJson: { path: ['termPremium'], not: Prisma.AnyNull } }, select: { id: true, rawDataJson: true } });
  let n = 0;
  for (const r of rows) {
    if (isTermShare(r.rawDataJson)) continue;
    if (await spreadTermPremium(r.id).catch(err => { console.warn('[TermPremium]', r.id, err instanceof Error ? err.message : err); return 0; })) n++;
  }
  return n;
}

/**
 * The insurer's own bill for a whole term came after its shares were made: it is the term's bill now, so the shares
 * go, their payment moved onto it.
 */
export async function dropSharesFor(statementId: string): Promise<number> {
  const s = await db.statement.findUnique({ where: { id: statementId }, select: { id: true, utilityAccountId: true, isScheduled: true, statementDate: true, amountDue: true } });
  if (!s || s.isScheduled || !(Number(s.amountDue) > 0)) return 0;
  const shares = (await db.statement.findMany({ where: { utilityAccountId: s.utilityAccountId, isScheduled: true, rawDataJson: { path: ['termPremium', 'of'], gte: 1 } }, select: { id: true, rawDataJson: true } }))
    .map(x => ({ id: x.id, term: rawOf(rawOf(x.rawDataJson).termPremium) }))
    .filter(x => Math.abs(Date.parse(x.term.start) - s.statementDate.getTime()) <= 60 * DAY && Number(s.amountDue) >= Number(x.term.total) * 0.9);
  if (!shares.length) return 0;
  const ids = shares.map(x => x.id);
  await db.payment.updateMany({ where: { statementId: { in: ids } }, data: { statementId: s.id } });
  await db.statement.deleteMany({ where: { id: { in: ids } } });
  return ids.length;
}
