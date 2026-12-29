type Money = number | string;
export interface MonthCard {
  id: string;
  name: string;
  last4: string | null;
  memberId: string | null;
  status: string;
  statements: { dueDate: string; minimumPayment: Money | null; closingDate: string; fromEmail: boolean }[];
  payments: { date: string; amount: Money }[];
}

export function shiftMonth(month: string, delta: number) {
  const d = new Date(month + '-01T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + delta);
  return d.toISOString().slice(0, 7);
}

const cents = (v: Money) => Math.round(Number(v) * 100);

export function summarize(cards: MonthCard[], chosen: string[] | null, today: string) {
  let minimum = 0, gross = 0, reversed = 0, count = 0, unknown = 0, future = 0;
  const rows = cards.filter(c => chosen === null || chosen.includes(c.id)).map(card => {
    let paid = 0;
    for (const p of card.payments) {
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
  rows.sort((a, b) => (a.card.statements[0]?.dueDate ?? '~').localeCompare(b.card.statements[0]?.dueDate ?? '~'));
  return { rows, minimum, gross, reversed, net: gross - reversed, count, unknown, future };
}
