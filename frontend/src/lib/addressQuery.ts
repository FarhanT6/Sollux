/**
 * The address search behind AddressInput, made to find what the owner means:
 * - searched near the city, state and ZIP the form already holds, unless the
 *   owner typed a place — "1200 Elm Grove Ln" alone matched that street in every state
 *   (a Massachusetts address came first for a California property);
 * - a building over several house numbers ("1200-1210 Elm Grove Ln") is
 *   searched at its first number, and the address picked keeps the range;
 * - a street the map knows without house numbers keeps the number typed.
 * Pure.
 */

export interface Near { city?: string | null; state?: string | null; zip?: string | null }

/** The house number, or range of numbers, a typed street starts with: "1200-1210 Elm Grove Ln" → 1200, "1200-1210", "Elm Grove Ln". */
export function typedNumbers(typed: string): { first: string; numbers: string; rest: string } | null {
  const m = typed.trim().split(',')[0].match(/^(\d+[A-Za-z]?)(?:\s*[-–&]\s*(\d+[A-Za-z]?))?\s+(.+)$/);
  if (!m) return null;
  return { first: m[1], numbers: m[2] ? `${m[1]}-${m[2]}` : m[1], rest: m[3].trim() };
}

/** What to search for: a range by its first number, and near the place on the form when none was typed. */
export function searchText(typed: string, near?: Near): string {
  const t = typed.trim().replace(/\s+/g, ' ');
  const comma = t.indexOf(',');
  const head = comma >= 0 ? t.slice(0, comma) : t;
  const tail = comma >= 0 ? t.slice(comma) : '';
  const n = typedNumbers(head);
  const street = n && n.numbers !== n.first ? `${n.first} ${n.rest}` : head;
  if (comma >= 0 || !near) return `${street}${tail}`;
  const stateZip = [near.state, near.zip].map(s => (s ?? '').trim()).filter(Boolean).join(' ');
  const place = [(near.city ?? '').trim(), stateZip].filter(Boolean).join(', ');
  return place ? `${street}, ${place}` : street;
}

const DIRECTION = /^(N|S|E|W|NE|NW|SE|SW|NORTH|SOUTH|EAST|WEST)\.?\s+/;
/** The first word of a street's name, its direction left off: "N Elm Grove Ln" → ELM. */
const nameWord = (street: string) => street.toUpperCase().replace(/^\d+[A-Z]?(\s*[-–&]\s*\d+[A-Z]?)?\s+/, '').replace(DIRECTION, '').split(/\s+/)[0] ?? '';

/**
 * A suggestion's street line as the owner typed its number: the range kept on the same first number
 * ("1200 Elm Grove Ln" → "1200-1210 Elm Grove Ln"), and the typed number put on a street the map knows only by name.
 * Any other address is left as it is.
 */
export function withTypedNumbers(line1: string, typed: string): string {
  const n = typedNumbers(typed);
  if (!n) return line1;
  const sameStreet = !!nameWord(line1) && nameWord(line1) === nameWord(n.rest);
  // Already as typed (a suggestion rewritten when shown, then picked): as it is.
  const has = typedNumbers(line1);
  if (has && has.numbers.toUpperCase() === n.numbers.toUpperCase()) return line1;
  const m = line1.trim().match(/^(\d+[A-Za-z]?)\s+(.+)$/);
  if (m) return sameStreet && m[1].toUpperCase() === n.first.toUpperCase() && n.numbers !== n.first ? `${n.numbers} ${m[2]}` : line1;
  return sameStreet && !has ? `${n.numbers} ${line1.trim()}` : line1;
}

/** A suggestion's one-line label with its street line rewritten the same way. */
export function labelWithTypedNumbers(label: string, typed: string): string {
  const comma = label.indexOf(',');
  return comma < 0 ? withTypedNumbers(label, typed) : `${withTypedNumbers(label.slice(0, comma), typed)}${label.slice(comma)}`;
}
