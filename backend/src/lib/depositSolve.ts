/**
 * A bank deposit of several checks, known only by its total ("DEPOSIT ID NUMBER 100245 $4,218.40"): which tenants'
 * checks make it up. Each tenant who might be in it offers the amounts they could have paid — the month's rent still
 * owed, that plus their open utility invoices, the amount of their last check — and the deposit is the set of tenants,
 * one amount each, that adds up to the total to the cent. Only a set that is the one and only way to make the total
 * is an answer: two ways (two tenants with the same rent, round amounts) is no answer, and the checks are read instead.
 *
 * Counted over cents with the number of ways capped at two, so a deposit of a few thousand dollars over a few dozen
 * tenants is a few megabytes of work; past `maxCells` it is not tried.
 */

export type OptionKind = 'OWED' | 'OWED_WITH_UTILITIES' | 'SAME_AS_LAST';

export interface DepositOption {
  amount: number;
  /** What of it is rent and what utilities, as it would be recorded. */
  rent: number;
  utilities: number;
  /** The month its rent is for, YYYY-MM. */
  month: string;
  kind: OptionKind;
}

export interface DepositCandidate { leaseId: string; options: DepositOption[] }

export interface DepositPick extends DepositOption { leaseId: string }

export interface DepositSolution {
  /** ONE: exactly one set of tenants makes the total; SEVERAL: more than one; NONE: none; TOO_BIG: not tried. */
  status: 'ONE' | 'SEVERAL' | 'NONE' | 'TOO_BIG';
  picks: DepositPick[];
}

const cents = (n: number) => Math.round(n * 100);

export function solveDeposit(total: number, candidates: DepositCandidate[], opts: { maxCells?: number } = {}): DepositSolution {
  const T = cents(total);
  if (!(T > 0)) return { status: 'NONE', picks: [] };
  // Each tenant's amounts, one of each (two ways to the same amount by one tenant are one way), none over the total.
  const items = candidates.map(c => {
    const seen = new Set<number>();
    const options = c.options.filter(o => {
      const a = cents(o.amount);
      if (a <= 0 || a > T || seen.has(a)) return false;
      seen.add(a);
      return true;
    });
    return { leaseId: c.leaseId, options, amounts: options.map(o => cents(o.amount)) };
  }).filter(i => i.options.length);
  if (!items.length) return { status: 'NONE', picks: [] };
  if (items.length * (T + 1) > (opts.maxCells ?? 40_000_000)) return { status: 'TOO_BIG', picks: [] };

  // ways[s]: how many ways (0, 1, or 2 = more than one) the tenants so far make s; choice[i][s]: what tenant i paid on
  // the first way to s (0 = not in the deposit, k = option k-1).
  let ways = new Uint8Array(T + 1);
  ways[0] = 1;
  const choice: Uint8Array[] = [];
  for (const item of items) {
    const next = new Uint8Array(T + 1);
    const ch = new Uint8Array(T + 1);
    for (let s = 0; s <= T; s++) if (ways[s]) next[s] = ways[s];
    item.amounts.forEach((a, k) => {
      for (let s = a; s <= T; s++) {
        const w = ways[s - a];
        if (!w) continue;
        if (!next[s]) ch[s] = k + 1;
        next[s] = Math.min(2, next[s] + w);
      }
    });
    choice.push(ch);
    ways = next;
  }
  if (ways[T] === 0) return { status: 'NONE', picks: [] };
  if (ways[T] > 1) return { status: 'SEVERAL', picks: [] };
  // One way: walk it back. On a unique way every step it passes through was reached one way only.
  const picks: DepositPick[] = [];
  let s = T;
  for (let i = items.length - 1; i >= 0; i--) {
    const k = choice[i][s];
    if (!k) continue;
    const o = items[i].options[k - 1];
    picks.push({ leaseId: items[i].leaseId, ...o });
    s -= items[i].amounts[k - 1];
  }
  return s === 0 ? { status: 'ONE', picks: picks.reverse() } : { status: 'NONE', picks: [] };
}

/** Logged without asking only when every check is an amount the tenant owed (not a repeat of their last check). */
export const sureEnough = (sol: DepositSolution) => sol.status === 'ONE' && sol.picks.length > 0 && sol.picks.every(p => p.kind !== 'SAME_AS_LAST');
