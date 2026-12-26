/**
 * A tenant's rent ledger: every charge and payment on a lease in date order with the balance after each, the way a
 * property manager's tenant ledger reads (GET /api/leases/:id/ledger, its PDF and the CSV).
 *
 * The balance is the one Sollux keeps: the rows are the same events lib/pastDueLedger.ts walks — each month's rent on
 * its due day (rent changes, the part month), the late fee the day after the grace days, other charges on the day they
 * were charged, payments received, and a past due set by hand just before the payment it was set on — walked back from
 * today's balance, so a payment's row reads what the payment history's "Past due after" reads and the last row is what
 * is owed today. Before the range shown it is one "Balance forward" row.
 *
 * Rows that move nothing (a 3-day notice served, a payment still pending, a security deposit received, a rent change,
 * the lease beginning or ending) are listed for the record with no balance.
 *
 * Records often start partway through a tenancy (the payments from before Sollux were never entered), so the range
 * starts by default where the rent records do — the first payment (its day, or the first of the month it paid), the
 * month of the first charge, the day of the first 3-day notice, not the move-in — and whatever came before is in the
 * balance forward.
 */
import { monthRentDue } from './rentDue';
import { dueDateOf, addDaysIso } from './rentDueState';
import { pastDueAfterPayments, rentForMonth, type LedgerLease, type LedgerPayment, type LedgerChange, type LedgerCharge, type LedgerAdjustment } from './pastDueLedger';
import { chargeLabel } from './rentChargeKinds';
import { CREDIT_REASON, type CreditReason } from './rentCredits';

export type RentLedgerKind =
  | 'RENT' | 'LATE_FEE' | 'CHARGE' | 'PAYMENT' | 'CREDIT' | 'ADJUSTMENT'
  | 'NOTICE' | 'PENDING' | 'DEPOSIT' | 'RENT_CHANGE' | 'LEASE' | 'RETURNED';

export interface RentLedgerRow {
  id: string;
  /** YYYY-MM-DD */
  date: string;
  kind: RentLedgerKind;
  description: string;
  /** What it added to the balance. */
  charge: number | null;
  /** What it took off. */
  payment: number | null;
  /** The balance right after it; null on rows that move nothing. */
  balance: number | null;
  /** Who paid and how, which month it was for, the owner's note. */
  note: string | null;
}

export interface RentLedger {
  from: string;
  to: string;
  /** Where the records on file begin (the default `from`). */
  recordsFrom: string;
  /** Owed going into the range. */
  balanceForward: number;
  /** Owed at the end of the range (today's figure when the range runs to today). */
  closing: number;
  /** Owed today. */
  now: number;
  totals: { charges: number; payments: number };
  rows: RentLedgerRow[];
}

export interface LedgerPaymentIn extends LedgerPayment {
  method?: string | null;
  notes?: string | null;
  creditFor?: string | null;
  expectedDate?: Date | null;
}
export interface LedgerChargeIn extends LedgerCharge { id: string; note?: string | null }
export interface LedgerChangeIn extends LedgerChange { id: string }
export interface LedgerAdjustmentIn extends LedgerAdjustment { setTo: number; note?: string | null }
export interface LedgerNoticeIn { id: string; noticeDate: Date; totalDue: number }
export interface LedgerDepositIn { id: string; amount: number; paidDate: Date; method?: string | null; notes?: string | null }
/** A payment that bounced (services/bouncedRent.ts): shown as paid, then taken back the day it came back. */
export interface LedgerBouncedIn { id: string; amount: number; paidDate: Date; returnedOn: Date; method?: string | null; reason?: string | null; notes?: string | null; periodDate: Date }
export interface LedgerLeaseIn extends LedgerLease { endDate?: Date | null; status?: string | null }

const METHOD_LABEL: Record<string, string> = {
  CASH: 'Cash', CHECK: 'Check', ZELLE: 'Zelle', ACH: 'Bank transfer', MONEY_ORDER: 'Money order', CARD: 'Card',
  VENMO: 'Venmo', PAYPAL: 'PayPal', CASH_APP: 'Cash App', APPLE_CASH: 'Apple Cash', SECTION_8: 'Housing authority',
  RENTAL_ASSISTANCE: 'Rental assistance', BANK_DEPOSIT: 'Bank deposit', CREDIT: 'Credit', OTHER: '',
};
export const methodLabel = (m?: string | null) => (m ? METHOD_LABEL[m] ?? m.replace(/_/g, ' ').toLowerCase() : '');

const r2 = (n: number) => Math.round(n * 100) / 100 || 0;
const ym = (d: Date) => d.toISOString().slice(0, 7);
const day = (d: Date) => d.toISOString().slice(0, 10);
const nextMonth = (m: string) => { const [y, mo] = m.split('-').map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const shortDate = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1].slice(0, 3)} ${Number(iso.slice(8, 10))}, ${iso.slice(0, 4)}`;
const usd = (n: number) => `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** What a payment went to: its month, back rent, or both. */
function paidToward(p: LedgerPaymentIn): string | null {
  if (p.applyTo === 'HISTORY') return `for ${monthName(ym(p.periodDate))} (marked paid to date)`;
  const toBack = r2(Number(p.appliedToArrears) || 0);
  const toMonth = r2(p.amount - toBack);
  if (toBack > 0.005 && toMonth > 0.005) return `${usd(toBack)} toward back rent, ${usd(toMonth)} for ${monthName(ym(p.periodDate))}`;
  if (toBack > 0.005) return 'toward back rent';
  return `for ${monthName(ym(p.periodDate))}`;
}

/**
 * Where the rent records on file begin: the month of the first rent payment, charge or 3-day notice, not before
 * move-in. A security deposit is not one — owners log it at move-in while the rent payments start years later, when
 * they began keeping them in Sollux, and a ledger from move-in then read years of rent as never paid.
 */
export function recordsBegin(input: {
  lease: LedgerLeaseIn; payments: LedgerPaymentIn[]; charges: LedgerChargeIn[];
  notices?: LedgerNoticeIn[]; today: string;
}): string {
  const dates = [
    ...input.payments.map(p => day(p.paidDate)),
    ...input.payments.filter(p => p.status === 'RECEIVED').map(p => `${ym(p.periodDate)}-01`),
    ...input.charges.map(c => `${ym(c.periodDate)}-01`),
    ...(input.notices ?? []).map(n => day(n.noticeDate)),
  ].filter(d => d <= input.today).sort();
  // The day itself: a payment made on Dec 31 for January starts the records on Dec 31, not with a December no
  // payment was logged for; a notice served on the 29th starts them with what it demanded.
  const start = input.lease.startDate ? day(input.lease.startDate) : null;
  const first = dates[0] ?? `${input.today.slice(0, 7)}-01`;
  return start && start > first ? start : first;
}

export function buildRentLedger(input: {
  lease: LedgerLeaseIn;
  payments: LedgerPaymentIn[];
  charges: LedgerChargeIn[];
  changes: LedgerChangeIn[];
  adjustments?: LedgerAdjustmentIn[];
  notices?: LedgerNoticeIn[];
  deposits?: LedgerDepositIn[];
  bounced?: LedgerBouncedIn[];
  today: string;
  from?: string | null;
  to?: string | null;
}): RentLedger {
  const { lease, today } = input;
  const nowMonth = today.slice(0, 7);
  const adjustments = input.adjustments ?? [];
  const { now } = pastDueAfterPayments({ lease, payments: input.payments, charges: input.charges, changes: input.changes, today, adjustments });

  // The rows that move the balance, built as the walk builds its events.
  type Moving = RentLedgerRow & { group: 0 | 1; at: number; adj: boolean; order: number };
  const moving: Moving[] = [];
  const counted = input.payments.filter(p => p.status === 'RECEIVED');
  const isLate = (c: LedgerChargeIn) => !c.kind || c.kind === 'LATE_FEE';
  const firstPaid = counted.reduce<string | null>((min, p) => (!min || day(p.paidDate) < min ? day(p.paidDate) : min), null);
  const start = lease.startDate ? ym(lease.startDate) : firstPaid ? firstPaid.slice(0, 7) : nowMonth;
  for (let m = start, i = 0; m <= nowMonth && i < 240; m = nextMonth(m), i++) {
    const dueOn = dueDateOf(m, lease.rentDueDay);
    if (dueOn > today) continue;
    const rent = rentForMonth(lease, input.changes, m, dueOn);
    const part = lease.startDate && Math.abs(monthRentDue(lease, new Date(`${m}-01T00:00:00.000Z`)) - Number(lease.rentAmount)) > 0.005 && rent > 0;
    if (rent > 0.005) moving.push({ id: `rent:${m}`, date: dueOn, kind: 'RENT', description: `${monthName(m)} rent${part ? ' (part month)' : ''}`, charge: r2(rent), payment: null, balance: null, note: null, group: 0, at: 0, adj: false, order: 0 });
    const feeOn = addDaysIso(dueOn, (lease.lateFeeGraceDays ?? 0) + 1);
    for (const c of input.charges.filter(c => isLate(c) && ym(c.periodDate) === m)) {
      if (feeOn <= today && c.amount > 0) moving.push({ id: `charge:${c.id}`, date: feeOn, kind: 'LATE_FEE', description: `Late fee — ${monthName(m)} rent`, charge: r2(c.amount), payment: null, balance: null, note: c.note?.trim() || null, group: 0, at: 0, adj: false, order: 1 });
    }
  }
  for (const c of input.charges.filter(c => !isLate(c))) {
    const on = c.chargedOn ? day(c.chargedOn) : dueDateOf(ym(c.periodDate), lease.rentDueDay);
    if (on > today || ym(c.periodDate) < start) continue;
    moving.push({ id: `charge:${c.id}`, date: on, kind: 'CHARGE', description: chargeLabel(c.kind ?? 'OTHER', c.note), charge: r2(c.amount), payment: null, balance: null, note: null, group: 0, at: 0, adj: false, order: 2 });
  }
  for (const p of counted) {
    const credit = p.method === 'CREDIT';
    const how = credit ? null : methodLabel(p.method);
    const reason = credit && p.creditFor ? CREDIT_REASON[p.creditFor as CreditReason]?.label ?? null : null;
    moving.push({
      id: `payment:${p.id}`, date: day(p.paidDate), kind: credit ? 'CREDIT' : 'PAYMENT',
      description: credit ? `Credit${reason ? ` — ${reason}` : ''}` : `Payment${how ? ` — ${how}` : ''}`,
      charge: null, payment: r2(p.amount), balance: null,
      note: [paidToward(p), p.notes?.trim()].filter(Boolean).join(' · ') || null,
      group: 1, at: p.createdAt?.getTime() ?? 0, adj: false, order: 0,
    });
  }
  // A payment that bounced: the payment, and the day it came back putting it back on the balance (they net to nothing,
  // as the balance Sollux keeps has neither). The returned-payment fee is a charge of its own.
  const REASON: Record<string, string> = { NSF: 'not enough money in the account', STOP_PAYMENT: 'payment stopped', ACCOUNT_CLOSED: 'account closed', OTHER: 'returned unpaid' };
  for (const b of input.bounced ?? []) {
    const how = methodLabel(b.method);
    const thing = b.method === 'CHECK' || b.method === 'BANK_DEPOSIT' ? 'Check' : b.method === 'MONEY_ORDER' ? 'Money order' : 'Payment';
    if (day(b.paidDate) <= today) moving.push({
      id: `bounced-paid:${b.id}`, date: day(b.paidDate), kind: 'PAYMENT', description: `Payment${how ? ` — ${how}` : ''} (bounced)`,
      charge: null, payment: r2(b.amount), balance: null,
      note: [`for ${monthName(ym(b.periodDate))}`, `came back ${shortDate(day(b.returnedOn))}`, b.notes?.trim()].filter(Boolean).join(' · '),
      group: 1, at: 0, adj: false, order: 0,
    });
    if (day(b.returnedOn) <= today) moving.push({
      id: `bounced:${b.id}`, date: day(b.returnedOn), kind: 'RETURNED', description: `${thing} returned unpaid`,
      charge: r2(b.amount), payment: null, balance: null,
      note: [`${usd(b.amount)} paid ${shortDate(day(b.paidDate))}`, b.reason ? REASON[b.reason] ?? null : null].filter(Boolean).join(' · '),
      group: 1, at: Number.MAX_SAFE_INTEGER, adj: false, order: 1,
    });
  }
  for (const a of adjustments) {
    const amount = r2(a.amount);
    if (Math.abs(amount) < 0.005) continue;
    moving.push({
      id: `adjustment:${a.id}`, date: day(a.onDate), kind: 'ADJUSTMENT', description: 'Balance corrected',
      charge: amount > 0 ? amount : null, payment: amount < 0 ? -amount : null, balance: null,
      note: [`set to ${usd(a.setTo)} after the payment that day`, a.note?.trim()].filter(Boolean).join(' · '),
      group: 1, at: a.afterCreatedAt.getTime(), adj: true, order: 0,
    });
  }
  // The walk's order: by day; on a day, what came due before what was paid; payments in the order logged, a past due
  // set by hand just before the payment it was set on.
  moving.sort((a, b) => a.date.localeCompare(b.date) || a.group - b.group || a.order - b.order || a.at - b.at || Number(b.adj) - Number(a.adj));

  // Walked back from today's balance.
  let after = now;
  for (let i = moving.length - 1; i >= 0; i--) {
    const row = moving[i];
    row.balance = r2(after);
    after = after - (row.charge ?? 0) + (row.payment ?? 0);
  }
  const opening = r2(after);

  // The rows that move nothing.
  const still: RentLedgerRow[] = [];
  for (const p of input.payments.filter(p => p.status !== 'RECEIVED')) {
    const how = methodLabel(p.method);
    still.push({ id: `pending:${p.id}`, date: day(p.paidDate), kind: 'PENDING', description: `Payment pending${how ? ` — ${how}` : ''}`, charge: null, payment: null, balance: null,
      note: [`${usd(p.amount)} not counted until it is received`, p.expectedDate ? `expected ${shortDate(day(p.expectedDate))}` : null, p.notes?.trim()].filter(Boolean).join(' · ') });
  }
  for (const n of input.notices ?? []) {
    still.push({ id: `notice:${n.id}`, date: day(n.noticeDate), kind: 'NOTICE', description: '3-day notice to pay rent or quit served', charge: null, payment: null, balance: null, note: `${usd(n.totalDue)} demanded` });
  }
  for (const d of input.deposits ?? []) {
    const how = methodLabel(d.method);
    still.push({ id: `deposit:${d.id}`, date: day(d.paidDate), kind: 'DEPOSIT', description: `Security deposit received${how ? ` — ${how}` : ''}`, charge: null, payment: null, balance: null,
      note: [`${usd(d.amount)} held as the deposit, not rent`, d.notes?.trim()].filter(Boolean).join(' · ') });
  }
  for (const c of input.changes) {
    still.push({ id: `rent-change:${c.id}`, date: day(c.effectiveDate), kind: 'RENT_CHANGE', description: `Rent changed to ${usd(c.newAmount)} a month`, charge: null, payment: null, balance: null,
      note: c.previousAmount != null ? `from ${usd(c.previousAmount)}` : null });
  }
  if (lease.startDate) still.push({ id: 'lease:start', date: day(lease.startDate), kind: 'LEASE', description: 'Lease began', charge: null, payment: null, balance: null, note: `rent ${usd(Number(lease.rentAmount))} a month` });
  if (lease.endDate && day(lease.endDate) <= today && (lease.status === 'ENDED' || lease.status === 'TERMINATED')) {
    still.push({ id: 'lease:end', date: day(lease.endDate), kind: 'LEASE', description: lease.status === 'TERMINATED' ? 'Lease terminated' : 'Lease ended', charge: null, payment: null, balance: null, note: null });
  }

  const recordsFrom = recordsBegin({ lease, payments: input.payments, charges: input.charges, notices: input.notices, today });
  const from = input.from && /^\d{4}-\d{2}-\d{2}$/.test(input.from) ? input.from : recordsFrom;
  const to = input.to && /^\d{4}-\d{2}-\d{2}$/.test(input.to) && input.to >= from ? input.to : today;

  // Going into the range: the balance after the last row before it.
  let balanceForward = opening;
  for (const row of moving) if (row.date < from) balanceForward = row.balance!;
  const inRange = (r: RentLedgerRow) => r.date >= from && r.date <= to;
  const shownMoving = moving.filter(inRange);
  const closing = shownMoving.length ? shownMoving[shownMoving.length - 1].balance! : balanceForward;

  // The rows that move nothing go after what moved the balance that day, in date order.
  const rows: RentLedgerRow[] = [];
  const stillShown = still.filter(inRange).sort((a, b) => a.date.localeCompare(b.date));
  let s = 0;
  for (const row of shownMoving) {
    while (s < stillShown.length && stillShown[s].date < row.date) rows.push(stillShown[s++]);
    const { group: _g, at: _a, adj: _j, order: _o, ...plain } = row;
    rows.push(plain);
  }
  while (s < stillShown.length) rows.push(stillShown[s++]);

  return {
    from, to, recordsFrom,
    balanceForward: r2(balanceForward), closing: r2(closing), now: r2(now),
    totals: {
      charges: r2(shownMoving.reduce((t, r) => t + (r.charge ?? 0), 0)),
      payments: r2(shownMoving.reduce((t, r) => t + (r.payment ?? 0), 0)),
    },
    rows,
  };
}

/** The ledger as CSV (the owner's spreadsheet's columns: date, what happened, charge, payment, balance, comments). */
export function rentLedgerCsv(l: RentLedger, opts: { notes?: boolean } = {}): string {
  const cell = (v: string | number | null) => {
    const s = v == null ? '' : typeof v === 'number' ? v.toFixed(2) : v;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['Date', 'Description', 'Charge', 'Payment', 'Balance', ...(opts.notes === false ? [] : ['Comments'])];
  const line = (r: (string | number | null)[]) => r.map(cell).join(',');
  const out = [line(head), line([l.from, 'Balance forward', null, null, l.balanceForward, ...(opts.notes === false ? [] : [null])])];
  for (const r of l.rows) out.push(line([r.date, r.description, r.charge, r.payment, r.balance, ...(opts.notes === false ? [] : [r.note])]));
  out.push(line([l.to, 'Totals and ending balance', l.totals.charges, l.totals.payments, l.closing, ...(opts.notes === false ? [] : [null])]));
  return out.join('\n') + '\n';
}
