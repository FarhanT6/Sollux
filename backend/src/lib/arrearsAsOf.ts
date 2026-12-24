/**
 * Back rent from a figure the owner knows — a 3-day notice, a ledger, a
 * statement: "$22,550 owed for rent through September, as of October 5".
 * From there Sollux carries it forward with what it has on record:
 *   − payments on or after that date toward those months (all of each) or
 *     toward the balance (the part that went to arrears);
 *   + each month after it that has ended, less what was paid toward it.
 * The month in progress is not in arrears (it is this month's rent), the
 * same as the month-end roll (workers/rentIncreaseWorker.ts).
 */
import { monthRentDue, type LeaseRent } from './rentDue';
import { dueDateOf } from './rentDueState';

export interface AsOfPayment { id: string; amount: number; appliedToArrears: number; periodDate: Date; paidDate: Date; status: string; applyTo?: string | null }
export interface AsOfCharge { amount: number; periodDate: Date }
export interface AsOfLine { kind: 'payment' | 'month'; label: string; date: string; amount: number }

const ym = (d: Date) => d.toISOString().slice(0, 7);
const r2 = (n: number) => Math.round(n * 100) / 100;

export function arrearsAsOf(input: {
  lease: LeaseRent; amount: number; through: string; asOf: string; today: string;
  payments: AsOfPayment[]; charges: AsOfCharge[];
}): { balance: number; lastRolled: string | null; lines: AsOfLine[] } {
  const { lease, through, asOf, today } = input;
  const lines: AsOfLine[] = [];
  let balance = input.amount;

  // A record-only payment is not counted against the balance.
  const payments = input.payments.filter(p => p.applyTo !== 'HISTORY');
  for (const p of payments) {
    if (p.status !== 'RECEIVED' || p.paidDate.toISOString().slice(0, 10) < asOf) continue;
    const off = ym(p.periodDate) <= through ? p.amount : p.appliedToArrears;
    if (off <= 0.005) continue;
    balance -= off;
    lines.push({ kind: 'payment', label: ym(p.periodDate) <= through ? `Paid toward ${ym(p.periodDate)}` : 'Paid toward the balance', date: p.paidDate.toISOString().slice(0, 10), amount: -r2(off) });
  }

  // Each month after `through` that has ended, with what is still unpaid on it.
  const current = today.slice(0, 7);
  let [y, m] = through.split('-').map(Number);
  let lastRolled: string | null = null;
  for (let i = 0; i < 120; i++) {
    if (++m > 12) { m = 1; y++; }
    const month = `${y}-${String(m).padStart(2, '0')}`;
    if (month >= current) break;
    const period = new Date(`${month}-01T00:00:00.000Z`);
    const credited = payments.filter(p => p.status === 'RECEIVED' && ym(p.periodDate) === month).reduce((s, p) => s + p.amount - p.appliedToArrears, 0);
    const charged = input.charges.filter(c => ym(c.periodDate) === month).reduce((s, c) => s + c.amount, 0);
    const owed = Math.max(0, r2(monthRentDue(input.lease, period) + charged - credited));
    lastRolled = month;
    if (owed > 0) { balance += owed; lines.push({ kind: 'month', label: `${month} rent not paid`, date: `${month}-01`, amount: owed }); }
  }
  lines.sort((a, b) => a.date.localeCompare(b.date));
  return { balance: r2(Math.max(0, balance)), lastRolled, lines };
}

/**
 * This month's rent still owed today, once it is due (before the due day it is owed by no one yet): what the rent row
 * shows beside back rent. Back rent never holds it — the month-end roll moves what is left of it in.
 */
export function thisMonthOwed(input: { lease: LeaseRent & { rentDueDay?: number | null }; today: string; payments: AsOfPayment[]; charges: AsOfCharge[] }): { month: string; owed: number; due: boolean } {
  const month = input.today.slice(0, 7);
  const rent = monthRentDue(input.lease, new Date(`${month}-01T00:00:00.000Z`));
  const charged = input.charges.filter(c => ym(c.periodDate) === month).reduce((s, c) => s + c.amount, 0);
  const credited = input.payments.filter(p => p.applyTo !== 'HISTORY' && p.status === 'RECEIVED' && ym(p.periodDate) === month).reduce((s, p) => s + p.amount - p.appliedToArrears, 0);
  const due = input.today >= dueDateOf(month, input.lease.rentDueDay);
  return { month, owed: due ? Math.max(0, r2(rent + charged - credited)) : 0, due };
}

/**
 * Back rent from what the tenant owes in all today — the figure an owner keeps ("he owes $2,300 right now", this
 * month included): this month's rent still owed is counted on its own, so back rent is the rest. Carrying an older
 * figure forward needs the payments since to be on record; this does not.
 */
export function arrearsFromTotal(input: { lease: LeaseRent & { rentDueDay?: number | null }; amount: number; today: string; payments: AsOfPayment[]; charges: AsOfCharge[] }): { balance: number; lastRolled: string; lines: AsOfLine[]; thisMonth: number } {
  const t = thisMonthOwed(input);
  const lines: AsOfLine[] = t.owed > 0 ? [{ kind: 'month', label: `${t.month} rent still owed — counted on its own, not in back rent`, date: input.today, amount: -t.owed }] : [];
  const [y, m] = t.month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
  return { balance: r2(Math.max(0, input.amount - t.owed)), lastRolled: last, lines, thisMonth: t.owed };
}
