/**
 * Which bank account or card each bill payment came from (Bills → Payments → Paid from). Pure; services/paidFrom.ts
 * reads and writes.
 *
 * A payment logged without its account is found among the lines of the owner's accounts and cards: the same amount to
 * the cent (its card fee in it or charged apart), within days of it, on a line that names the company. A line that
 * does not name it (a payment processor, a check) is the payment only when its amount is one two bills would not
 * share, and only that one line fits. Payments whose account is known take their own lines first, so a line is never
 * used twice, and one that could be on either of two accounts is left for the owner to say.
 */
import { bestPairs, evidenceOf, type BankLineIn, type Known, type RecordIn } from './bankTrail';
import { isCheckLine, telling } from './lineWords';
import { sameCard } from './cardFeed';
import { categoryOf, subOf } from './spendCategories';

export interface PaidRow {
  id: string;
  splitGroupId: string | null;
  /** YYYY-MM-DD. */
  date: string;
  amount: number;
  fee: number;
  method: string | null;
  confirmation: string | null;
  company: string;
  /** The kind of bill, as Where it went groups it ("Utilities", "Insurance"). */
  group: string;
  utilityAccountId: string;
  accountId: string | null;
  accountBy: string | null;
}

/** One payment as it left the account: the parts split over several bills are one. */
export interface PaidOne extends Omit<PaidRow, 'id' | 'splitGroupId'> { key: string; ids: string[] }

const r2 = (n: number) => Math.round(n * 100) / 100;
const cents = (n: number) => Math.round(n * 100);
const DAY = 86_400_000;
const gap = (later: string, earlier: string) => Math.round((Date.parse(later) - Date.parse(earlier)) / DAY);

export function joinSplits<T extends PaidRow>(rows: T[]): (PaidOne & { rows: T[] })[] {
  const by = new Map<string, T[]>();
  for (const r of rows) { const k = r.splitGroupId ? `paysplit:${r.splitGroupId}` : `payment:${r.id}`; by.set(k, [...(by.get(k) ?? []), r]); }
  return [...by].map(([key, xs]) => {
    const { id: _id, splitGroupId: _g, ...first } = xs[0];
    return { ...first, key, ids: xs.map(x => x.id), rows: xs, amount: r2(xs.reduce((t, x) => t + x.amount, 0)), fee: r2(xs.reduce((t, x) => t + x.fee, 0)), accountId: xs.find(x => x.accountId)?.accountId ?? null };
  });
}

/** Days a line can be from the payment: a check takes weeks to be cashed, anything else a few days. */
function window(l: BankLineIn, p: PaidOne, sure: boolean): [number, number] {
  if (isCheckLine(l) || /check/i.test(p.method ?? '')) return [-3, 60];
  return sure ? [-5, 14] : [-2, 6];
}

/** What giving a payment this line costs (days apart, how it is known), or null when it is not its line. */
function fit(p: PaidOne, l: BankLineIn, amount: number, known: Pick<Known, 'bills' | 'lenders' | 'places'>): number | null {
  if (!l.out || cents(l.amount) !== cents(amount) || l.notRefs?.includes(p.key)) return null;
  if (/^cash$/i.test(p.method ?? '')) return null;
  if (p.accountId && p.accountId !== l.accountId) return null;
  // The owner said what the line was: only a payment of that kind is it.
  if (l.ownerKind && categoryOf(l.ownerKind) !== categoryOf(subOf(p.group, p.company))) return null;
  const rec: RecordIn = { ref: p.key, date: p.date, amount, out: true, accountId: null, group: p.group, kind: 'regular', what: p.company, names: [p.company], method: p.method };
  const ev = evidenceOf(l, rec, known);
  if (!ev) return null;
  const number = !!l.check && !!p.confirmation && l.check.replace(/^0+/, '') === p.confirmation.replace(/\D/g, '').replace(/^0+/, '');
  if (ev !== 'named' && !number && !telling(amount)) return null;
  const g = gap(l.date, p.date), [early, late] = window(l, p, ev === 'named' || number);
  if (g < early || g > late) return null;
  return Math.abs(g) + (ev === 'named' ? 0 : ev === 'kind' ? 2 : 4) - (number ? 20 : 0) + 20;
}

/**
 * The line each payment without an account is, by payment key. `lines`: every line out of the owner's accounts and
 * cards; `payments`: every payment around those days, the ones with an account too.
 */
export function findAccounts(payments: PaidOne[], lines: BankLineIn[], known: Pick<Known, 'bills' | 'lenders' | 'places'>): Map<string, BankLineIn> {
  const out = new Map<string, BankLineIn>(), taken = new Set<string>();
  // The whole of it, card fee included, then the bill's amount with the fee taken as a line of its own.
  for (const whole of [true, false]) {
    const want = (p: PaidOne) => (whole ? r2(p.amount + p.fee) : p.amount);
    const open = payments.filter(p => !out.has(p.key) && (whole || p.fee > 0));
    const amounts = new Map<number, PaidOne[]>();
    for (const p of open) amounts.set(cents(want(p)), [...(amounts.get(cents(want(p))) ?? []), p]);
    for (const [c, ps] of amounts) {
      const ls = lines.filter(l => cents(l.amount) === c && !taken.has(l.id));
      if (!ls.length) continue;
      const cost = ps.map(p => ls.map(l => fit(p, l, want(p), known)));
      const pick = bestPairs(cost);
      pick.forEach((j, i) => {
        if (j < 0) return;
        // Another line nobody took, on another account, as near as this one: which account it was is not known.
        const rival = ls.some((l, k) => k !== j && !pick.includes(k) && l.accountId !== ls[j].accountId && cost[i][k] != null && cost[i][k]! - cost[i][j]! < 3);
        taken.add(ls[j].id);
        if (!rival || ps[i].accountId) out.set(ps[i].key, ls[j]);
      });
    }
  }
  return out;
}

export interface SourceIn { id: string; name: string; nickname: string | null; last4: string | null; bank: string | null; type: string; connected: boolean; used: number }
const isCard = (t: string) => t === 'CREDIT_CARD' || t === 'DEBIT_CARD';

/**
 * One account entered twice (typed in by hand, then connected to its bank) is one to choose: the same last four, both
 * cards or both bank accounts, and no other bank's name. Each entry's id → the one shown: connected, else most used.
 */
export function mergeSources(list: SourceIn[]): Map<string, string> {
  const to = new Map<string, string>();
  const best = [...list].sort((a, b) => Number(b.connected) - Number(a.connected) || b.used - a.used);
  for (const a of best) {
    const twin = best.find(b => b.id !== a.id && to.get(b.id) === b.id && isCard(a.type) === isCard(b.type)
      && sameCard({ last4: a.last4, bank: a.bank, name: a.name }, { id: b.id, name: b.name, issuer: b.bank, last4: b.last4 }));
    to.set(a.id, twin?.id ?? a.id);
  }
  return to;
}
