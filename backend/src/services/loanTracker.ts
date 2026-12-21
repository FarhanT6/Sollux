/**
 * The monthly loan-payment tracker — the loans' side of the rent tracker.
 * For a month, every active loan shows what is owed (P&I plus escrow), what
 * was paid toward that month, when it is due and whether it is paid,
 * partly paid, not due yet, inside its grace period, or late.
 *
 * A payment counts toward the month in its periodDate; one logged without a
 * periodDate counts toward the month it was paid in. Months are compared as
 * YYYY-MM strings on the UTC date, the way date-only values are stored.
 */
import { db } from '../config/db';
import { dueBy } from '../lib/loanStart';
import { returnedBetween } from './returnedPayments';
import { inMonth, paidOffIn } from '../lib/refinance';

/**
 * `closing`: the month the loan funded — its first month is paid at closing (prepaid interest, escrow), nothing owed.
 * `payoff`: the month it was paid off (a refinance, paid in full) — the payoff settled what that month owed.
 */
export type TrackerStatus = 'paid' | 'partial' | 'upcoming' | 'due' | 'late' | 'none' | 'closing' | 'payoff';

const ym = (d: Date) => d.toISOString().slice(0, 7);
const monthOf = (p: { periodDate: Date | null; date: Date }) => ym(p.periodDate ?? p.date);
const n = (v: unknown) => (v == null ? 0 : Number(v));
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const pad = (x: number) => String(x).padStart(2, '0');

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function dueDateFor(month: string, dueDay: number | null): string {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${pad(Math.min(dueDay ?? 1, daysIn(y, m)))}`;
}

/** Where a loan stands for one month. `today` is YYYY-MM-DD. */
export function statusFor(expected: number, paid: number, dueDate: string, graceEnds: string, today: string): TrackerStatus {
  if (expected <= 0) return paid > 0 ? 'paid' : 'none';
  if (paid >= expected - 0.5) return 'paid';
  if (paid > 0) return 'partial';
  if (today < dueDate) return 'upcoming';
  if (today <= graceEnds) return 'due';
  return 'late';
}

const LOAN_SELECT = {
  id: true, lender: true, loanType: true, isPersonal: true, monthlyPayment: true, escrowAmount: true, dueDay: true, gracePeriodDays: true,
  originationDate: true, firstPaymentDate: true, createdAt: true, paymentMethods: true, paymentInstructions: true, mailingAddress: true, paymentUrl: true,
  propertyId: true, utilityAccountId: true, property: { select: { nickname: true, address: true } },
  isActive: true, paidOffAt: true, endReason: true,
  payFromBankAccount: { select: { id: true, name: true, last4: true } },
} as const;

/** The loans in the tracker from a month on: active ones, and those paid off in that month or later (shown through their payoff month). */
async function activeLoans(userId: string, from?: string) {
  return db.loan.findMany({
    where: { userId, OR: [{ isActive: true }, ...(from ? [{ paidOffAt: { gte: new Date(`${from}-01T00:00:00.000Z`) } }] : [])] },
    select: LOAN_SELECT, orderBy: { lender: 'asc' },
  });
}

/** Payments touching [from, to] months either by periodDate or, without one, by date. */
async function paymentsBetween(loanIds: string[], from: string, to: string) {
  const start = new Date(`${from}-01T00:00:00.000Z`);
  const [ty, tm] = to.split('-').map(Number);
  const end = new Date(Date.UTC(ty, tm, 1)); // first of the month after
  // A wide net on either date, then filtered by the month each one covers.
  const rows = await db.loanPayment.findMany({
    where: { loanId: { in: loanIds }, OR: [{ periodDate: { gte: start, lt: end } }, { periodDate: null, date: { gte: start, lt: end } }] },
    orderBy: { date: 'asc' },
  });
  // A payment logged before it came out of the account: its pending item there (services/pendingMoney.ts).
  const held = rows.length ? await db.pendingOutflow.findMany({
    where: { sourceRef: { in: rows.map(p => `loanpay:${p.id}`) } }, select: { sourceRef: true, bankAccountId: true, cleared: true },
  }) : [];
  const heldBy = new Map(held.map(h => [h.sourceRef!.slice(8), { bankAccountId: h.bankAccountId, cleared: h.cleared }]));
  return rows.map(p => ({
    id: p.id, loanId: p.loanId, date: p.date.toISOString().slice(0, 10), month: monthOf(p),
    amount: n(p.amount), lateFee: p.lateFee != null ? n(p.lateFee) : null, method: p.method, confirmationNumber: p.confirmationNumber, notes: p.notes,
    pending: heldBy.get(p.id) ?? null,
  }));
}

type Loan = Awaited<ReturnType<typeof activeLoans>>[number];

function base(l: Loan) {
  return {
    loanId: l.id, lender: l.lender, loanType: l.loanType, isPersonal: l.isPersonal,
    property: l.property?.nickname || l.property?.address || (l.isPersonal ? 'Personal' : 'General'), propertyId: l.propertyId,
    // Set when the loan is billed like a utility (an installment contract): its bills are that account's.
    utilityAccountId: l.utilityAccountId,
    expected: Number((n(l.monthlyPayment) + n(l.escrowAmount)).toFixed(2)),
    dueDay: l.dueDay, gracePeriodDays: l.gracePeriodDays,
    paymentMethods: l.paymentMethods, paymentInstructions: l.paymentInstructions, mailingAddress: l.mailingAddress, paymentUrl: l.paymentUrl,
    paidOff: l.paidOffAt ? { date: l.paidOffAt.toISOString().slice(0, 10), reason: l.endReason } : null,
    payFrom: l.payFromBankAccount ? [l.payFromBankAccount.name, l.payFromBankAccount.last4 ? `••${l.payFromBankAccount.last4}` : null].filter(Boolean).join(' ') : null,
    payFromBankAccountId: l.payFromBankAccount?.id ?? null,
  };
}

/** A loan owes nothing before its first payment month (the month after it funds, lib/loanStart.ts). */
const startedBy = (l: Loan, month: string) => dueBy(l, month);

export async function trackerMonth(userId: string, month: string, today: string) {
  const loans = (await activeLoans(userId, month)).filter(l => startedBy(l, month) && inMonth(l, month));
  const payments = await paymentsBetween(loans.map(l => l.id), month, month);
  // Payments that came back (a bounced check): not paid; any fee the lender charged for it is owed with the month.
  const returned = await returnedBetween(loans.map(l => l.id), month, month);
  // The last payment on record, whatever month it covered.
  const last = await db.loanPayment.findMany({
    where: { loanId: { in: loans.map(l => l.id) } }, orderBy: { date: 'desc' }, distinct: ['loanId'],
    select: { loanId: true, date: true, amount: true },
  });
  const lastBy = new Map(last.map(p => [p.loanId, { date: p.date.toISOString().slice(0, 10), amount: n(p.amount) }]));

  const rows = loans.map(l => {
    const b0 = base(l);
    const back = returned.filter(x => x.loanId === l.id && x.month === month);
    const b = { ...b0, expected: Number((b0.expected + back.reduce((t, x) => t + (x.lenderFee ?? 0), 0)).toFixed(2)) };
    const mine = payments.filter(p => p.loanId === l.id && p.month === month);
    const paid = Number(mine.reduce((s, p) => s + p.amount, 0).toFixed(2));
    const dueDate = dueDateFor(month, l.dueDay);
    const graceEnds = addDays(dueDate, l.gracePeriodDays ?? 0);
    // Paid off this month: the payoff settled what the month owed, unless a payment for it was logged as well.
    const settled = paidOffIn(l, month) && paid < b.expected - 0.5;
    return {
      ...b, ...(settled ? { expected: paid } : {}), dueDate, graceEnds, paid,
      remaining: settled ? 0 : Math.max(0, Number((b.expected - paid).toFixed(2))),
      lateFees: Number(mine.reduce((s, p) => s + (p.lateFee ?? 0), 0).toFixed(2)),
      status: settled ? 'payoff' as TrackerStatus : statusFor(b.expected, paid, dueDate, graceEnds, today),
      payments: mine, returned: back, lastPayment: lastBy.get(l.id) ?? null,
    };
  });
  const sum = (f: (r: typeof rows[number]) => number) => Number(rows.reduce((s, r) => s + f(r), 0).toFixed(2));
  return {
    month, rows,
    totals: { expected: sum(r => r.expected), paid: sum(r => r.paid), remaining: sum(r => r.remaining), late: sum(r => (r.status === 'late' ? r.remaining : 0)) },
  };
}

/** Twelve months side by side, one row per loan. */
export async function trackerYear(userId: string, year: number, today: string) {
  const loans = await activeLoans(userId, `${year}-01`);
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${pad(i + 1)}`);
  const payments = await paymentsBetween(loans.map(l => l.id), months[0], months[11]);
  const returned = await returnedBetween(loans.map(l => l.id), months[0], months[11]);
  const rows = loans.map(l => {
    const b = base(l);
    const cells = months.map(month => {
      const back = returned.filter(x => x.loanId === l.id && x.month === month);
      const owedFee = back.reduce((t, x) => t + (x.lenderFee ?? 0), 0);
      const paid = Number(payments.filter(p => p.loanId === l.id && p.month === month).reduce((s, p) => s + p.amount, 0).toFixed(2));
      if (!startedBy(l, month)) {
        // Before the first payment nothing is owed. The funding month reads as paid at closing; anything logged still shows.
        const funding = !!l.originationDate && ym(l.originationDate) === month;
        return { month, expected: 0, paid, status: (funding ? 'closing' : paid > 0 ? 'paid' : 'none') as TrackerStatus };
      }
      // Paid off: the payoff month settled by it, nothing owed after.
      if (!inMonth(l, month)) return { month, expected: 0, paid, status: (paid > 0 ? 'paid' : 'none') as TrackerStatus };
      if (paidOffIn(l, month) && paid < b.expected - 0.5) return { month, expected: 0, paid, status: 'payoff' as TrackerStatus };
      const dueDate = dueDateFor(month, l.dueDay);
      const expected = Number((b.expected + owedFee).toFixed(2));
      return { month, expected, paid, status: statusFor(expected, paid, dueDate, addDays(dueDate, l.gracePeriodDays ?? 0), today), ...(back.length ? { returned: back.length } : {}) };
    });
    return { ...b, cells, paidYear: Number(cells.reduce((s, c) => s + c.paid, 0).toFixed(2)), lateMonths: cells.filter(c => c.status === 'late').length };
  });
  return { year, months, rows };
}
