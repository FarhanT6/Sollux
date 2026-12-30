/**
 * Cards that are one account filed more than once. A statement that prints no
 * card number (PayPal Credit, Apple Card) used to make a new card each time it
 * came in, and the same card can be added by hand and from a statement.
 *
 * Grouped when they share a last four, or when none of them has one and their
 * names are the same card (cardNameKey: "PayPal Credit (Synchrony Bank)" and
 * "PayPal Credit" are one). Two cards with different last fours are never one,
 * whatever their names. The card kept is the one with the newest statement.
 * Conflicting same-day statement balances rule out a match.
 */
export const cardNameKey = (n: string) => n.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[•·]+\s*\d{3,4}/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

export interface DupCard {
  id: string; name: string; last4: string | null; status: string; memberId: string | null; createdAt: Date | string;
  statements: { closingDate: Date | string; newBalance: unknown; fromEmail?: boolean }[];
}
export interface DupGroup { keepId: string; cardIds: string[]; reason: string; differentOwners: boolean }

const day = (d: Date | string) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const sameName = (a: string, b: string) => { const x = cardNameKey(a), y = cardNameKey(b); return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x)); };

// Email reminders can contain intermediate balances. Only compare actual statements.
function balances(card: DupCard) {
  const byDate = new Map<string, string>();
  for (const s of card.statements) {
    if (s.fromEmail || s.newBalance == null || !Number.isFinite(Number(s.newBalance))) continue;
    byDate.set(day(s.closingDate), Number(s.newBalance).toFixed(2));
  }
  return byDate;
}

export function conflictingStatements(a: DupCard, b: DupCard) {
  const other = balances(b);
  for (const [date, amount] of balances(a)) {
    if (other.has(date) && other.get(date) !== amount) return true;
  }
  return false;
}

export function duplicateGroups(cards: DupCard[]): DupGroup[] {
  const open = cards.filter(c => c.status !== 'CLOSED');
  const groups: DupCard[][] = [];
  const used = new Set<string>();
  for (const c of open) {
    if (used.has(c.id)) continue;
    const candidates = open.filter(o => !used.has(o.id) && (o.id === c.id || (c.last4 ? o.last4 === c.last4 : !o.last4 && sameName(o.name, c.name))));
    // A third card without history must not bridge two contradictory histories.
    if (candidates.some((a, i) => candidates.slice(i + 1).some(b => conflictingStatements(a, b)))) continue;
    const g = candidates;
    if (g.length > 1) { g.forEach(x => used.add(x.id)); groups.push(g); }
  }
  return groups.flatMap(g => {
    const newest = (c: DupCard) => Math.max(0, ...c.statements.filter(s => !s.fromEmail).map(s => Date.parse(day(s.closingDate))));
    const keep = [...g].sort((a, b) => newest(b) - newest(a) || Date.parse(String(a.createdAt)) - Date.parse(String(b.createdAt)))[0];
    // Evidence: the same statement on two of them.
    const keys = g.map(c => new Set([...balances(c)].map(([date, amount]) => `${date}|${amount}`)));
    const shared = g.length > 1 ? [...keys[0]].find(k => keys.slice(1).some(s => s.has(k))) : undefined;
    const differentOwners = new Set(g.map(c => c.memberId)).size > 1;
    // A shared name alone is never evidence across household members.
    if (differentOwners && !g[0].last4 && !shared) return [];
    const reason = g[0].last4 ? `the same last four digits ••${g[0].last4}`
      : shared ? `the same name and the same statement (${shared.split('|')[0]}, $${shared.split('|')[1]})`
      : 'the same name, and their statements print no card number';
    return { keepId: keep.id, cardIds: [keep.id, ...g.filter(c => c.id !== keep.id).map(c => c.id)], reason, differentOwners };
  });
}
