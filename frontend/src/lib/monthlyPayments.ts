type Money = number | string;
export interface MonthCard {
  id: string;
  name: string;
  last4: string | null;
  memberId: string | null;
  status: string;
  statements: { dueDate: string; minimumPayment: Money | null; closingDate: string; fromEmail: boolean }[];
  receipts?: {amount:number;day:string;state:string}[];
  notice?: {date:string;due:string;amount:number}|null;
  payments: { proof?:string; corroborated?:boolean; repeat?:boolean; date: string; pending?: boolean; amount: Money }[];
}

export function shiftMonth(month: string, delta: number) {
  const d = new Date(month + '-01T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + delta);
  return d.toISOString().slice(0, 7);
}

const cents = (v: Money) => Math.round(Number(v) * 100);

// Emails can repeat or precede a complete statement. Resolve on each card
// independently. Conflicting equally authoritative values require review.
export function cycles<T extends {dueDate: string | null; minimumPayment: Money | null; fromEmail: boolean}>(items: T[]) {
  const groups = new Map<string, T[]>();
  items.forEach((s, i) => {
    const key = s.dueDate?.slice(0, 10) ?? String(i);
    groups.set(key, [...(groups.get(key) ?? []), s]);
  });
  return Array.from(groups.values(), group => {
    const full = group.filter(s => !s.fromEmail);
    const candidates = full.length ? full : group;
    const amounts = new Set(candidates.flatMap(s => s.minimumPayment == null ? [] : [cents(s.minimumPayment)]));
    const best = candidates.find(s => s.minimumPayment != null) ?? candidates[0];
    return { ...best, minimumPayment: amounts.size > 1 ? null : best.minimumPayment,
      conflict: amounts.size > 1, copies: group.length };
  });
}

export function summarize(cards: MonthCard[], chosen: string[] | null, today: string) {
  let minimum = 0, gross = 0, reversed = 0, count = 0, unknown = 0, future = 0, pending = 0;
  const rows = cards.filter(c => chosen === null || chosen.includes(c.id)).map(source => {
    const card = { ...source, statements: cycles(source.statements) };
    let paid = 0;
    for (const p of card.payments) {
      if (p.pending) { pending++; continue; }
      if (p.date.slice(0, 10) > today) { future++; continue; }
      const amount = cents(p.amount);
      if (amount < 0) reversed -= amount;
      if (amount > 0) { gross += amount; count++; }
      paid += amount;
    }
    const known = card.statements.flatMap(s => s.minimumPayment == null ? [] : [cents(s.minimumPayment)]);
    const due = known.reduce((a, b) => a + b, 0);
    const incomplete = !known.length || known.length !== card.statements.length;
    if (incomplete) unknown++;
    minimum += due;
    return { card, paid, due: known.length ? due : null, incomplete };
  });
  rows.sort((a, b) => (a.card.statements[0]?.dueDate ?? '9999').localeCompare(b.card.statements[0]?.dueDate ?? '9999'));
  return { rows, minimum, gross, reversed, net: gross - reversed, count, unknown, future, pending };
}
