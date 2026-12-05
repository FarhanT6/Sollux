/**
 * The 3-day notice to pay rent or quit, as its content: who it is to, the premises, each month's rent
 * owed on the day it was due, the date, who signs, and who the rent is paid to and how. The documents
 * (services/noticeDocuments.ts) put this into the owner's own form — the same words, fonts, sizes and
 * margins — so only these fields ever change.
 *
 * Months owed come from the back-rent balance, oldest month paid first (lib/rentDue.ts backRentByMonth:
 * what is left unpaid is the newest months in full and part of the oldest), each due on the lease's due
 * day; this month is added once it is late (past its due day and grace days, lib/rentDueState.ts). A
 * California notice may demand no more than a year's rent (CCP 1161(2)), so rent due over a year before
 * the notice is left out and said so.
 */
import { backRentByMonth, monthRentDue, type LeaseRent } from './rentDue';
import { addDaysIso, dueDateOf, rentDueState } from './rentDueState';

export interface NoticePayable { name: string; phone: string; address: string; email: string; hours: string }
export interface NoticeLine { amount: number; dueDate: string }
export interface NoticeContent {
  /** Everyone on the lease, "First Last, First Last". */
  to: string;
  /** Street, city, state ZIP, county — as it is printed. */
  premises: string;
  lines: NoticeLine[];
  /** YYYY-MM-DD */
  noticeDate: string;
  signer: string;
  payable: NoticePayable;
}

export const DEFAULT_HOURS = 'Monday through Sunday from 12:00 AM - 11:59 PM';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "May 15, 2026", as the form prints dates. */
export function longDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}
/** A line's amount as the form prints it: "1350.00", no dollar sign or comma. */
export const amountText = (n: number) => n.toFixed(2);
/** The total as the form prints it: "$23,650.00". */
export const totalText = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const noticeTotal = (lines: NoticeLine[]) => Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;

export interface NoticeLease extends LeaseRent {
  arrearsBalance: unknown;
  arrearsCaughtUpThrough: Date | null;
  rentDueDay: number | null;
  lateFeeGraceDays: number | null;
}

/** Each month's rent owed, on the day it was due, oldest first; and what was left out as over a year old. */
export function noticeLines(i: { lease: NoticeLease; thisMonthOwed: number; today: string; noticeDate?: string }): { lines: NoticeLine[]; leftOut: number } {
  const { lease, today } = i;
  const nowMonth = today.slice(0, 7);
  const [y, m] = nowMonth.split('-').map(Number);
  const lastMonth = new Date(Date.UTC(y, m - 2, 1));
  const lines: NoticeLine[] = [];
  for (const [month, owed] of backRentByMonth({ ...lease, arrearsCaughtUpThrough: lease.arrearsCaughtUpThrough ?? lastMonth })) {
    if (owed > 0.005 && month < nowMonth) lines.push({ amount: owed, dueDate: dueDateOf(month, lease.rentDueDay) });
  }
  const now = rentDueState({ month: nowMonth, dueDay: lease.rentDueDay, graceDays: lease.lateFeeGraceDays, today, owed: i.thisMonthOwed });
  if (now.state === 'late') lines.push({ amount: Math.round(Math.min(i.thisMonthOwed, monthRentDue(lease, new Date(`${nowMonth}-01T00:00:00.000Z`)) || i.thisMonthOwed) * 100) / 100, dueDate: now.dueOn });
  lines.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const yearAgo = addDaysIso(i.noticeDate ?? today, -365);
  const kept = lines.filter(l => l.dueDate >= yearAgo);
  const leftOut = Math.round(lines.filter(l => l.dueDate < yearAgo).reduce((s, l) => s + l.amount, 0) * 100) / 100;
  return { lines: kept, leftOut };
}

/** The premises as the form prints them: street (and unit, on a property with several), city, state ZIP, county. */
export function premisesOf(p: { address: string; city?: string | null; state?: string | null; zip?: string | null; county?: string | null }, unit: { label: string | null; several: boolean }): string {
  const unitPart = unit.several && unit.label ? (/^(unit|apt|apartment|suite|ste|#)/i.test(unit.label.trim()) ? unit.label.trim() : `Unit ${unit.label.trim()}`) : null;
  const county = p.county?.trim() ? (/county$/i.test(p.county.trim()) ? p.county.trim() : `${p.county.trim()} County`) : null;
  const stateZip = [p.state?.trim(), p.zip?.trim()].filter(Boolean).join(' ');
  return [p.address.trim(), unitPart, p.city?.trim(), stateZip || null, county].filter(Boolean).join(', ');
}

/** "Lastname_3 Day Notice to Pay Rent or Quit_1200ElmGroveLn_12_4_26", the form's own file name. */
export function noticeFileName(c: Pick<NoticeContent, 'to' | 'premises' | 'noticeDate'>): string {
  const first = c.to.split(',')[0].trim().split(/\s+/);
  const last = (first[first.length - 1] || 'Tenant').replace(/[^A-Za-z0-9'-]/g, '');
  const street = c.premises.split(',')[0].replace(/[^A-Za-z0-9]/g, '');
  const [y, m, d] = c.noticeDate.split('-').map(Number);
  return `${last}_3 Day Notice to Pay Rent or Quit_${street}_${m}_${d}_${String(y).slice(2)}`;
}
