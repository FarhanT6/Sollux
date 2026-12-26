import type { BankCategoryT, BankTrailLine } from '../api/client';

/**
 * The Bank check's list: lines put in their main categories and subcategories, in the server's order, each with its
 * total, how much of it is in Sollux, its share of the whole, and who most of it went to. Pure.
 */

export interface PayeeSum { name: string; total: number; count: number }
export interface SubSum { name: string; total: number; count: number; notIn: number; payees: PayeeSum[]; lines: BankTrailLine[] }
export interface CategorySum { name: string; total: number; count: number; notIn: number; share: number; payees: PayeeSum[]; subs: SubSum[] }

const r2 = (n: number) => Math.round(n * 100) / 100;
export const sumOf = (ls: { amount: number }[]) => r2(ls.reduce((t, l) => t + l.amount, 0));
/** A line goes by its record's name or the account it is; one the owner named, by who the bank says was paid (their note beneath). */
export const nameOf = (l: BankTrailLine) => (l.how === 'you' && !l.recorded ? l.payee : l.what) || l.name;

function payeesOf(ls: BankTrailLine[]): PayeeSum[] {
  const by = new Map<string, PayeeSum>();
  for (const l of ls) {
    const name = nameOf(l).replace(/^Check #.*$/, 'Checks');
    const key = name.toLowerCase();
    const p = by.get(key) ?? { name, total: 0, count: 0 };
    p.total = r2(p.total + l.amount); p.count++;
    by.set(key, p);
  }
  return [...by.values()].sort((a, b) => b.total - a.total);
}

export function categorize(lines: BankTrailLine[], order: BankCategoryT[]): CategorySum[] {
  const whole = sumOf(lines);
  const cats = new Map<string, Map<string, BankTrailLine[]>>();
  for (const l of lines) {
    const subs = cats.get(l.main) ?? new Map<string, BankTrailLine[]>();
    subs.set(l.group, [...(subs.get(l.group) ?? []), l]);
    cats.set(l.main, subs);
  }
  const rank = (n: string) => { const i = order.findIndex(c => c.name === n); return i < 0 ? order.length : i; };
  return [...cats.entries()].sort((a, b) => rank(a[0]) - rank(b[0])).map(([name, subs]) => {
    const all = [...subs.values()].flat();
    const total = sumOf(all);
    return {
      name, total, count: all.length, notIn: sumOf(all.filter(l => !l.recorded)), share: whole > 0 ? total / whole : 0, payees: payeesOf(all),
      subs: [...subs.entries()].map(([sub, ls]) => ({ name: sub, total: sumOf(ls), count: ls.length, notIn: sumOf(ls.filter(l => !l.recorded)), payees: payeesOf(ls), lines: ls })).sort((a, b) => b.total - a.total),
    };
  });
}
