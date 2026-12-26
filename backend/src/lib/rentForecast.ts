/**
 * What rent is likely to come in, tenant by tenant, from how each one has paid — not the rent roll, which counts
 * everyone paying in full. Pure, so the rules are tested without a database; services/forecast.ts gathers the facts.
 *
 * A figure is money received in the month (as the overview's "received" is, by the day it was paid), in two parts:
 *   - toward the month's own rent: the share of it the tenant has paid by the end of each of the last six months,
 *     the latest counting most;
 *   - toward back rent: what they have paid on older months in the months they owed something, never more than they owe.
 * Nothing paid for two months or more counts as nothing; an eviction filed counts as nothing until they pay again;
 * the owner's own figure for a tenant beats all of it. A tenant with fewer than three months on record is filled in
 * with how the owner's other tenants pay. In the month under way, what is in is counted as it is, and of what is
 * still expected only the part that has usually come in after this day of the month.
 *
 * `backtest` says what these same rules would have said on the 1st of each of the last months, from only what was
 * known then, against what came in and against the rent roll: how far to trust them.
 */
import { shiftMonth, r2 } from './costTypes';

export interface ForecastPayment {
  /** The month it was for, YYYY-MM. */
  period: string;
  /** The day it was paid, YYYY-MM-DD. */
  paid: string;
  amount: number;
  /** The part put toward back rent. */
  toBack: number;
  /** False for a concession or an overpayment already counted: it settles rent, but no money came in. */
  income: boolean;
}

export interface OwnerFigure { month: string | null; amount: number; note: string | null }

export interface ForecastLease {
  id: string;
  /** The rent owed for each month the lease is the one in force on its unit (rent changes, part months, planned increases). */
  dueBy: Record<string, number>;
  /** Received payments. */
  payments: ForecastPayment[];
  /** Payments on their way, by the month they are expected. */
  pending: { month: string; amount: number }[];
  /** Back rent owed today. */
  arrears: number;
  /** What each ended month still owes, from the back-rent balance (lib/rentDue.ts backRentByMonth). */
  owedOn: Record<string, number>;
  eviction: { filedOn: string | null; lockoutOn: string | null } | null;
  /** The owner marked the back rent a write-off. */
  writtenOff: boolean;
  /** The owner's own figures: for one month, or (null) every month. */
  figures: OwnerFigure[];
}

export type ForecastBasis = 'RECORD' | 'NEW' | 'NO_RECORD' | 'STOPPED' | 'EVICTION' | 'OWNER';
export type ForecastStatus = 'IN' | 'FULL' | 'PART' | 'NONE';

export interface LeaseForecast {
  month: string;
  /** The rent roll's figure. */
  due: number;
  /** Received in the month so far. */
  received: number;
  /** Everything likely to be received in the month: `rent` + `back`. */
  likely: number;
  rent: number;
  back: number;
  /** Back rent owed at the start of the month. */
  owed: number;
  status: ForecastStatus;
  basis: ForecastBasis;
  why: string;
}

/** One month as it went: the rent, and what the tenant paid in it (toward it and toward older months). */
export interface PaidMonth { month: string; due: number; paid: number; state: 'full' | 'part' | 'none' }

/** How the owner's tenants pay taken together: fills in what one tenant's record cannot say. */
export interface Portfolio {
  /** The share of a month's rent paid by its end. */
  rentShare: number;
  /** The share of back rent (up to a month's rent of it) paid within a month. */
  backShare: number;
  /** Of what was still expected on this day of the month, the share that came in by its end. */
  stillShare: number;
  /** False when too few months say, and stillShare is only the share of the month left. */
  stillSeen: boolean;
}

export const WINDOW = 6;
/** Each month back counts this much of the one after it. */
const DECAY = 0.7;
/** Fewer months on record than this are filled in from the owner's other tenants. */
const ENOUGH = 3;
/** From this day the month under way is part of the record for the months ahead. */
const COUNT_CURRENT_FROM = 15;
const FULL = 0.98;

const ym = (day: string) => day.slice(0, 7);
const dayOf = (day: string) => Number(day.slice(8, 10));
export const lastDay = (month: string) => { const [y, m] = month.split('-').map(Number); return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };
const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((s, x) => s + f(x), 0);
const money = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`;
const pct = (v: number) => `${Math.round(v * 100)}%`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (m: string) => MONTHS[Number(m.slice(5, 7)) - 1];
const dayWords = (d: string) => `${monthName(d).slice(0, 3)} ${dayOf(d)}`;
const nth = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

/** One month's facts, as known on `asOf`. */
interface MonthFacts { month: string; due: number; rent: number; back: number; cash: number; prepaid: number; owed: number }

function factsOf(l: ForecastLease, month: string, asOf: string, owed: number): MonthFacts {
  const known = l.payments.filter(p => p.paid <= asOf);
  const end = lastDay(month);
  const settled = sum(known.filter(p => !p.income && p.period === month), p => p.amount - p.toBack);
  const own = known.filter(p => p.income && p.period === month && p.paid <= end);
  const inMonth = known.filter(p => p.income && ym(p.paid) === month);
  return {
    month,
    due: r2(Math.max(0, (l.dueBy[month] ?? 0) - settled)),
    rent: r2(sum(own, p => p.amount - p.toBack)),
    back: r2(sum(inMonth, p => p.toBack + (p.period < month ? p.amount - p.toBack : 0))),
    cash: r2(sum(inMonth, p => p.amount)),
    prepaid: r2(sum(own.filter(p => p.paid < `${month}-01`), p => p.amount - p.toBack)),
    owed,
  };
}

/** The first month a payment on record was for: months before it were not kept, not unpaid. */
const firstRecord = (l: ForecastLease): string | null => l.payments.reduce<string | null>((a, p) => (a == null || p.period < a ? p.period : a), null);

/** A month whose record can be read: rent was owed, and payments were being kept by then or the balance still holds it. */
function known(l: ForecastLease, month: string): boolean {
  if (!((l.dueBy[month] ?? 0) > 0.5)) return false;
  const first = firstRecord(l);
  return (first != null && month >= first) || (l.owedOn[month] ?? 0) > 1;
}

/** Back rent at the start of each month, walked back from today's balance: what each month added and what was paid on it. */
export function owedAtStart(l: ForecastLease, today: string, back = 14): Record<string, number> {
  const cur = ym(today);
  const out: Record<string, number> = { [cur]: r2(Math.max(0, l.arrears + factsOf(l, cur, today, 0).back)) };
  for (let k = 1; k <= back; k++) {
    const m = shiftMonth(cur, -k);
    const f = factsOf(l, m, today, 0);
    const short = known(l, m) ? Math.max(0, f.due - f.rent) : 0;
    out[m] = r2(Math.max(0, out[shiftMonth(m, 1)] - short + f.back));
  }
  return out;
}

/** The record a forecast reads: up to six known months, newest first. */
function windowOf(l: ForecastLease, newest: string, asOf: string, owed: Record<string, number>): MonthFacts[] {
  const out: MonthFacts[] = [];
  for (let k = 0; k < WINDOW; k++) {
    const m = shiftMonth(newest, -k);
    if (known(l, m)) out.push(factsOf(l, m, asOf, owed[m] ?? 0));
  }
  return out.filter(f => f.due > 0.5);
}

const stateOf = (f: MonthFacts): PaidMonth['state'] => {
  const best = Math.max(f.cash, f.rent);
  return best >= f.due * FULL ? 'full' : best <= 0.5 ? 'none' : 'part';
};

/** Newest first, each month back counting less; `fill` stands in for months missing up to ENOUGH. */
function weighted(xs: number[], fill?: number): number {
  let total = 0, weight = 0;
  const n = fill != null ? Math.max(xs.length, ENOUGH) : xs.length;
  for (let i = 0; i < n; i++) { const w = DECAY ** i; total += w * (i < xs.length ? xs[i] : fill!); weight += w; }
  return weight ? total / weight : 0;
}

/** Pays before the month begins: the money that comes in a month is the next one's rent. */
const paysAhead = (w: MonthFacts[]) => w.length >= 2 && w.filter(f => f.prepaid >= f.due * 0.5).length * 2 > w.length;

interface Late { leftNow: number; cameNow: number; leftFirst: number; cameFirst: number; cases: number }

/** Of what was still expected on `day` of each month in the window (the tenant's own average less what was in), how much came by its end. */
function lateMoney(l: ForecastLease, w: MonthFacts[], day: number, asOf: string): Late {
  const out: Late = { leftNow: 0, cameNow: 0, leftFirst: 0, cameFirst: 0, cases: 0 };
  if (!w.length) return out;
  const usual = sum(w, f => f.cash) / w.length, ahead = paysAhead(w);
  for (const f of w) {
    const inMonth = l.payments.filter(p => p.income && ym(p.paid) === f.month && p.paid <= asOf);
    const at = (d: number) => {
      const left = Math.max(0, usual - (ahead ? 0 : f.prepaid) - sum(inMonth.filter(p => dayOf(p.paid) <= d), p => p.amount));
      return { left, came: Math.min(left, sum(inMonth.filter(p => dayOf(p.paid) > d), p => p.amount)) };
    };
    const now = at(day), first = at(0);
    out.leftNow += now.left; out.cameNow += now.came; out.leftFirst += first.left; out.cameFirst += first.came;
    if (now.left > 1) out.cases++;
  }
  return out;
}

/** The share of what is still expected that comes, against how much of it comes when counted from the 1st; null with too few months to say. */
const stillFrom = (x: Late, atLeast: number) =>
  x.cases >= atLeast && x.leftNow > 0 && x.cameFirst > 0 ? Math.min(1, (x.cameNow / x.leftNow) / (x.cameFirst / x.leftFirst)) : null;

export function portfolioOf(leases: ForecastLease[], newest: string, asOf: string, owed: Map<string, Record<string, number>>): Portfolio {
  let due = 0, paid = 0, owing = 0, paidBack = 0;
  const day = dayOf(asOf), late: Late = { leftNow: 0, cameNow: 0, leftFirst: 0, cameFirst: 0, cases: 0 };
  for (const l of leases) {
    const w = windowOf(l, newest, asOf, owed.get(l.id) ?? {});
    for (const f of w) {
      due += f.due; paid += Math.min(f.rent, f.due);
      if (f.owed > 0.5) { owing++; paidBack += Math.min(1, f.back / Math.min(f.owed, f.due)); }
    }
    const x = lateMoney(l, w, day, asOf);
    for (const k of Object.keys(late) as (keyof Late)[]) late[k] += x[k];
  }
  const seen = stillFrom(late, 5);
  return {
    rentShare: due > 0 ? Math.min(1, paid / due) : 1,
    // Half until there is a record of tenants catching up (or not): a few months of one tenant's say little.
    backShare: (paidBack + 0.5 * ENOUGH) / (owing + ENOUGH),
    // Too few have been this late to go by: the share of the month left.
    stillShare: seen ?? 1 - day / dayOf(lastDay(ym(asOf))),
    stillSeen: seen != null,
  };
}

interface Expect { rent: number; back: number; basis: ForecastBasis; why: string }

/** What the tenant's record says of a month owing `due`, with `owed` of back rent at its start. */
function expectFrom(l: ForecastLease, w: MonthFacts[], due: number, owed: number, all: Portfolio, asOf: string, auto: boolean): Expect {
  // The month under way, when it is part of the record, is said to be so far.
  const soFar = w[0]?.month === ym(asOf) && asOf < lastDay(ym(asOf)) ? `, ${monthName(asOf)} so far included` : '';
  const filed = l.eviction?.filedOn;
  if (filed && filed <= asOf && !l.payments.some(p => p.income && p.paid > filed && p.paid <= asOf)) {
    return { rent: 0, back: 0, basis: 'EVICTION', why: `Eviction filed ${dayWords(filed)}: nothing is counted until they pay again.` };
  }
  const others = `counted at how your tenants pay overall (${pct(all.rentShare)} of the rent)`;
  const offBooks = l.writtenOff && !auto;
  if (!w.length) {
    return { rent: due * all.rentShare, back: offBooks || l.arrears <= 0.5 ? 0 : Math.min(owed, due) * all.backShare, basis: 'NO_RECORD', why: `No payments on record to go by, so ${others}.` };
  }
  let quiet = 0;
  while (quiet < w.length && stateOf(w[quiet]) === 'none') quiet++;
  if (quiet >= 2) return { rent: 0, back: 0, basis: 'STOPPED', why: `Nothing paid in the last ${quiet} months${quiet === w.length ? ' on record' : ''}${soFar}, so nothing is counted.` };

  const share = weighted(w.map(f => Math.min(1.5, f.rent / f.due)), Math.min(1, all.rentShare));
  const rent = due * share;
  const owing = w.filter(f => f.owed > 0.5);
  const usualBack = owing.length ? weighted(owing.map(f => f.back)) : Math.min(owed, due) * all.backShare;
  const back = owed <= 0.5 || offBooks ? 0 : Math.min(owed, usualBack);

  const n = w.length, full = w.filter(f => stateOf(f) === 'full').length, none = w.filter(f => stateOf(f) === 'none').length, part = n - full - none;
  const span = `${n === 1 ? 'the last month' : `the last ${n} months`}${soFar}`;
  let why = full === n ? `Paid a full month in ${n === 1 ? 'the one month' : `each of the ${n} months`} on record`
    : part === n ? `Pays part: about ${money(sum(w, f => f.cash) / n)} a month of ${money(due || w[0].due)}`
    : `Of ${span}: ${[full ? `${full} in full` : null, part ? `${part} in part` : null, none ? `${none} with nothing` : null].filter(Boolean).join(', ')}`;
  if (owed > 0.5) {
    why += offBooks ? `; the ${money(owed)} of back rent is marked a write-off`
      : !owing.length ? `; newly behind by ${money(owed)}, with ${back > 0.5 ? `about ${money(back)}` : 'none'} of that counted, going by how your tenants catch up`
      : share < 0.2 && back >= due * 0.8 ? `; pays a month behind, so it goes to older rent`
      : back > 0.5 ? `; pays about ${money(back)} a month toward the ${money(owed)} owed`
      : `; owes ${money(owed)} and has not paid toward it`;
  }
  if (n < ENOUGH) return { rent, back, basis: 'NEW', why: `${why}. Too short a record, so it is filled in with how your tenants pay overall (${pct(all.rentShare)}).` };
  return { rent, back, basis: 'RECORD', why: `${why}.` };
}

const statusOf = (due: number, likely: number, settled: boolean): ForecastStatus =>
  settled ? 'IN' : likely >= due * 0.95 && likely > 0.5 ? 'FULL' : likely <= Math.max(0.5, due * 0.05) ? 'NONE' : 'PART';

/**
 * A lease's likely figure for the month of `asOf` and each month after it, through `through`. `auto` leaves the
 * owner's own figures and marks out (the backtest asks what the record alone would have said).
 */
export function forecastLease(l: ForecastLease, asOf: string, through: string, all: Portfolio, owedBy: Record<string, number>, auto = false): Map<string, LeaseForecast> {
  const out = new Map<string, LeaseForecast>();
  const cur = ym(asOf), over = asOf === lastDay(cur);
  // Possession back: nothing more is owed or paid after the lockout's month.
  const gone = (m: string) => !!l.eviction?.lockoutOn && m > ym(l.eviction.lockoutOn);
  // A figure for every month is for the months they are the tenant: not after a lockout or the lease's end.
  const figureFor = (m: string) => auto ? null : l.figures.find(f => f.month === m)
    ?? (gone(m) || (l.dueBy[m] ?? 0) <= 0.5 ? null : l.figures.find(f => f.month === null) ?? null);
  const byOwner = (f: OwnerFigure, due: number) => ({ rent: Math.min(f.amount, due), back: Math.max(0, f.amount - due), basis: 'OWNER' as const, why: `Your figure${f.month ? ` for ${monthName(f.month)}` : ', every month'}${f.note ? `: ${f.note}` : ''}.` });
  const past = windowOf(l, shiftMonth(cur, -1), asOf, owedBy);
  const now = factsOf(l, cur, asOf, owedBy[cur] ?? 0);
  const early = paysAhead(past);
  // This tenant's own months this late, when there are enough of them; else everyone's.
  const own = stillFrom(lateMoney(l, past, dayOf(asOf), asOf), ENOUGH);
  const still = own ?? all.stillShare;

  // ── The month under way ──
  const due = gone(cur) ? 0 : now.due;
  const mine = figureFor(cur);
  const e: Expect = mine ? byOwner(mine, due) : due <= 0.5 && now.owed <= 0.5 ? { rent: 0, back: 0, basis: 'RECORD', why: 'No rent owed this month.' } : expectFrom(l, past, due, now.owed, all, asOf, auto);
  const pending = auto ? 0 : r2(sum(l.pending.filter(p => p.month <= cur), p => p.amount));
  const settled = now.rent >= due * FULL && due > 0.5;
  let stillRent = Math.max(0, e.rent - now.rent), stillBack = Math.max(0, e.back - now.back);
  const expected = stillRent + stillBack;
  if (mine) { const left = Math.max(0, mine.amount - now.cash); stillBack = Math.min(stillBack, left); stillRent = left - stillBack; }
  else if (over) { stillRent = 0; stillBack = 0; }
  else {
    stillRent *= still; stillBack *= still;
    // Next to nothing is nothing: "$22 likely" on the 26th says less than it seems to.
    if (stillRent + stillBack < due * 0.05) { stillRent = 0; stillBack = 0; }
  }
  // What a tenant who pays ahead sends this month is the next month's rent.
  let ahead = 0;
  if (!mine && early && settled && !over) {
    const next = shiftMonth(cur, 1);
    ahead = still * Math.max(0, expectFrom(l, past, l.dueBy[next] ?? 0, 0, all, asOf, auto).rent - factsOf(l, next, asOf, 0).prepaid);
  }
  // Money already on its way counts whatever the record says.
  if (pending > stillRent + stillBack + ahead) stillRent = pending - stillBack - ahead;
  const likely = r2(now.cash + stillRent + stillBack + ahead);
  const back = r2(Math.min(likely, now.back + stillBack));
  let why = e.why;
  if (!mine) {
    if (settled) why = `${monthName(cur)} is paid.${now.owed > 0.5 ? ` ${e.why}` : ''}`;
    else if (!over && expected > 1 && pending < expected && still < 0.95) {
      const who = own != null ? 'they' : 'your tenants', much = still < 0.05 ? 'almost none' : `about ${pct(still)}`;
      why += ` Not all in by the ${nth(dayOf(asOf))}: ${own != null || all.stillSeen ? `${much} of what ${who} still had out by then has come before the month ended` : `${pct(still)} of the rest is counted, the share of the month left`}.`;
    }
    if (!settled && now.cash > 0.5) why = `${money(now.cash)} in so far. ${why}`;
    if (pending > 0.5) why += ` ${money(pending)} is on its way.`;
  }
  const first: LeaseForecast = { month: cur, due: l.dueBy[cur] ?? 0, received: now.cash, likely, rent: r2(likely - back), back, owed: now.owed, status: statusOf(due, Math.max(likely, now.rent), settled || (due <= 0.5 && now.cash > 0.5)), basis: e.basis, why };
  if (due > 0.5 || now.owed > 0.5 || likely > 0.5) out.set(cur, first);

  // ── Months ahead ── the month under way joins the record once it says something: money in, over, or half gone.
  let record = past;
  if (known(l, cur) && now.due > 0.5 && (over || settled || now.cash > 0.5 || dayOf(asOf) >= COUNT_CURRENT_FROM)) {
    const asItEnds: MonthFacts = over ? now : { ...now, rent: r2(Math.max(now.rent, now.rent + stillRent)), back, cash: Math.max(likely, settled ? now.rent : 0) };
    record = [asItEnds, ...past].slice(0, WINDOW);
  }
  // The balance carried forward: what this month leaves unpaid joins it, what is paid on it comes off.
  let owed = Math.max(0, now.owed - back + Math.max(0, due - (now.rent + stillRent)));
  for (let m = shiftMonth(cur, 1); m <= through; m = shiftMonth(m, 1)) {
    const f = factsOf(l, m, asOf, owed);
    const d = gone(m) ? 0 : f.due;
    const figure = figureFor(m);
    if (d <= 0.5 && !figure && (l.dueBy[m] ?? 0) <= 0.5) continue;
    const x: Expect = figure ? byOwner(figure, d) : gone(m) ? { rent: 0, back: 0, basis: 'EVICTION', why: 'After the lockout.' } : expectFrom(l, record, d, owed, all, asOf, auto);
    // Already paid ahead: that money came in before the month (a tenant who always pays ahead pays the next one in it).
    const already = figure || early ? 0 : Math.min(f.prepaid, x.rent);
    const sent = figure || auto ? 0 : sum(l.pending.filter(p => p.month === m), p => p.amount);
    const rentIn = Math.max(x.rent - already, sent - x.back);
    const total = r2(rentIn + x.back);
    out.set(m, {
      month: m, due: l.dueBy[m] ?? 0, received: 0, likely: total, rent: r2(rentIn), back: r2(x.back), owed: r2(owed),
      status: statusOf(d, total + already, already >= d * FULL && d > 0.5), basis: x.basis,
      why: already > 0.5 ? `${money(already)} of ${monthName(m)} is already paid. ${x.why}` : x.why,
    });
    owed = Math.max(0, owed - x.back + Math.max(0, d - x.rent));
  }
  return out;
}

/** Each lease's last six months as they went, newest last, for the page's dots. */
export function paidMonths(l: ForecastLease, today: string): PaidMonth[] {
  const cur = ym(today);
  return windowOf(l, shiftMonth(cur, -1), today, {}).reverse()
    .map(f => ({ month: f.month, due: f.due, paid: r2(Math.max(f.cash, f.rent)), state: stateOf(f) }));
}

export function forecastAll(leases: ForecastLease[], today: string, through: string): Map<string, Map<string, LeaseForecast>> {
  const owed = new Map(leases.map(l => [l.id, owedAtStart(l, today)]));
  const all = portfolioOf(leases, shiftMonth(ym(today), -1), today, owed);
  return new Map(leases.map(l => [l.id, forecastLease(l, today, through, all, owed.get(l.id)!)]));
}

export interface BacktestRow { month: string; forecast: number; roll: number; actual: number }

/**
 * Each of the last `count` ended months as these rules would have forecast it on its 1st, from the payments made by
 * then, beside the rent roll and what came in. Months with no record before them to go by are left out.
 */
export function backtest(leases: ForecastLease[], today: string, count = WINDOW): { months: string[]; byLease: Map<string, BacktestRow[]> } {
  const owed = new Map(leases.map(l => [l.id, owedAtStart(l, today, count + WINDOW + 2)]));
  const months: string[] = [];
  const byLease = new Map<string, BacktestRow[]>(leases.map(l => [l.id, []]));
  for (let k = count; k >= 1; k--) {
    const m = shiftMonth(ym(today), -k), before = shiftMonth(m, -1), asOf = lastDay(before);
    if (!leases.some(l => l.payments.some(p => p.period <= before) && known(l, before))) continue;
    months.push(m);
    const all = portfolioOf(leases, before, asOf, owed);
    for (const l of leases) {
      const f = forecastLease(l, asOf, m, all, owed.get(l.id)!, true).get(m);
      const actual = r2(sum(l.payments.filter(p => p.income && ym(p.paid) === m), p => p.amount));
      byLease.get(l.id)!.push({ month: m, forecast: f?.likely ?? 0, roll: l.dueBy[m] ?? 0, actual });
    }
  }
  return { months, byLease };
}
