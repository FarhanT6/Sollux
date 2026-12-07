import { dueDateOf } from './rentDueState';

/**
 * The month's rent split by when it is due. "Rent collected 52%" is the whole month's rent, which reads low on the 7th
 * when half the leases are due the 15th: this says how much of the rent already due is in (`dueSoFar`), and lists each
 * due date with what is in of it — a later one's money is what was paid early.
 */
export interface DueDateGroup {
  /** YYYY-MM-DD. */
  dueOn: string;
  dueDay: number;
  /** On or after its due date. */
  arrived: boolean;
  leases: number;
  expected: number;
  collected: number;
}

export function rentByDueDate(
  rows: { dueDay: number | null | undefined; due: number; paid: number }[],
  month: string,
  today: string,
): { groups: DueDateGroup[]; dueSoFar: { expected: number; collected: number; leases: number }; split: boolean } {
  const byDate = new Map<string, DueDateGroup>();
  for (const r of rows) {
    if (!(r.due > 0)) continue;
    const dueOn = dueDateOf(month, r.dueDay);
    const g = byDate.get(dueOn) ?? { dueOn, dueDay: Number(dueOn.slice(8, 10)), arrived: today >= dueOn, leases: 0, expected: 0, collected: 0 };
    g.leases += 1;
    g.expected += r.due;
    g.collected += Math.min(Math.max(0, r.paid), r.due);
    byDate.set(dueOn, g);
  }
  const groups = [...byDate.values()].sort((a, b) => a.dueOn.localeCompare(b.dueOn))
    .map(g => ({ ...g, expected: round(g.expected), collected: round(g.collected) }));
  const arrived = groups.filter(g => g.arrived);
  const dueSoFar = {
    expected: round(arrived.reduce((s, g) => s + g.expected, 0)),
    collected: round(arrived.reduce((s, g) => s + g.collected, 0)),
    leases: arrived.reduce((s, g) => s + g.leases, 0),
  };
  // Worth saying only while some of the month's rent is not due yet.
  return { groups, dueSoFar, split: groups.some(g => !g.arrived) };
}

const round = (n: number) => Math.round(n * 100) / 100;

/** "the 1st", "the 15th". */
export function ordinalDay(n: number): string {
  const r = n % 100;
  return `the ${n}${r >= 11 && r <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

export const pctOf = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);
