/**
 * Things financed through a bill account — a phone on the carrier's installment plan — where they stand today
 * (pure; services/financed.ts, and the account page through the API). What was entered or read was true on
 * `asOf`; each month since is one more payment taken with the bill, so the count and what is left move on by
 * themselves and the item is paid off in the month its last payment falls.
 */
const r2 = (n: number) => Math.round(n * 100) / 100;

export interface FinancedInput {
  monthly: number; paymentsMade: number; paymentsTotal: number; remaining: number | null; totalAmount: number | null;
  asOf: string; paidOffAt: string | null;
}
export interface FinancedNow {
  made: number; left: number; remaining: number; done: boolean;
  /** The month the last payment falls (YYYY-MM), or when it was paid off. */
  payoffMonth: string;
}

/** Whole months from one day to another (a payment a month, on the same day of the month). */
export function monthsBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.slice(0, 10).split('-').map(Number);
  const [ty, tm, td] = to.slice(0, 10).split('-').map(Number);
  return Math.max(0, (ty - fy) * 12 + (tm - fm) - (td < fd ? 1 : 0));
}
const addMonths = (ym: string, n: number) => {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};

export function financedNow(i: FinancedInput, today: string): FinancedNow {
  if (i.paidOffAt) return { made: i.paymentsTotal, left: 0, remaining: 0, done: true, payoffMonth: i.paidOffAt.slice(0, 7) };
  const since = monthsBetween(i.asOf, today);
  const made = Math.min(i.paymentsTotal, i.paymentsMade + since);
  const left = Math.max(0, i.paymentsTotal - made);
  // What is left: as read, less the payments since (a carrier's balance need not be the payments left times the
  // monthly — the last one often differs), else what the payments left come to.
  const base = i.remaining != null ? i.remaining - i.monthly * (made - i.paymentsMade) : i.monthly * left;
  const remaining = left === 0 ? 0 : r2(Math.max(0, base));
  const payoffMonth = addMonths(i.asOf.slice(0, 7), Math.max(0, i.paymentsTotal - i.paymentsMade));
  return { made, left, remaining, done: left === 0, payoffMonth };
}

/** Everything financed on one account, today: how many, the monthly part of the bill, what is left, the last payoff. */
export function financedSummary(items: FinancedInput[], today: string): { count: number; monthly: number; remaining: number; lastPayoff: string | null } {
  const live = items.map(i => ({ i, now: financedNow(i, today) })).filter(x => !x.now.done);
  return {
    count: live.length,
    monthly: r2(live.reduce((t, x) => t + x.i.monthly, 0)),
    remaining: r2(live.reduce((t, x) => t + x.now.remaining, 0)),
    lastPayoff: live.map(x => x.now.payoffMonth).sort().pop() ?? null,
  };
}

export interface ReadFinanced { label: string; lineLast4: string | null; monthly: number; paymentsMade: number; paymentsTotal: number; remaining: number | null; totalAmount: number | null }

const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? r2(n) : null;
};

/** The model's read of an equipment page or a bill, checked: a monthly payment and "n of N" each, a line's last 4 only. */
export function cleanFinanced(raw: any): ReadFinanced[] {
  const out: ReadFinanced[] = [];
  for (const x of Array.isArray(raw?.items) ? raw.items : []) {
    const monthly = num(x?.monthly);
    const total = Math.round(Number(x?.paymentsTotal));
    let made = Math.round(Number(x?.paymentsMade));
    // "12 payments remaining" of 24: made is what is not remaining.
    if (!Number.isFinite(made) && Number.isFinite(Number(x?.paymentsRemaining)) && Number.isFinite(total)) made = total - Math.round(Number(x.paymentsRemaining));
    if (monthly == null || monthly <= 0 || !Number.isFinite(total) || total <= 0 || total > 120 || !Number.isFinite(made) || made < 0 || made > total) continue;
    const line = String(x?.line ?? x?.lineLast4 ?? '').replace(/\D/g, '').slice(-4) || null;
    const label = String(x?.label ?? x?.device ?? '').trim().slice(0, 120) || (line ? `Line ending ${line}` : 'Financed item');
    out.push({ label, lineLast4: line, monthly, paymentsMade: made, paymentsTotal: total, remaining: num(x?.remaining), totalAmount: num(x?.totalAmount) });
  }
  return out;
}
