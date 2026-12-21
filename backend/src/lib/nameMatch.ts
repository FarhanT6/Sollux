/**
 * When a payer's name fits more than one tenant, or fits none exactly, the rules that still find the one it is — pure,
 * so they are tested without a database (matchLease in services/transactionMatchService.ts uses them last):
 *
 *  - breakNameTie: "Marco T Vela / Lucia R Vela" fits a tenant entered as "Marco" and another as "Marco Ortiz" at
 *    another property; all of "Marco" is in the payer's name and only half of "Marco Ortiz" (its surname is not), so it
 *    is the one entered as "Marco". Still tied, the one at the property the rest of the deposit is from.
 *  - closeNameMatch: no name fits, but one is spelled almost the same — a check from "Leondo Arce" for the tenant
 *    entered as "Leonardo" (a letter or two apart, the same first letter).
 *
 * Either is a weak match: offered to the owner, never logged on its own.
 */

export const nameWords = (s: string): string[] =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(w => w.length > 1);

export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

/** A misspelling of the same name: the same first letter, one letter off for names of 5–7 letters, two for longer ones. */
export function closeWord(a: string, b: string): boolean {
  if (a === b) return true;
  if (a[0] !== b[0]) return false;
  const longest = Math.max(a.length, b.length);
  const allowed = longest >= 8 ? 2 : longest >= 5 ? 1 : 0;
  return allowed > 0 && Math.abs(a.length - b.length) <= allowed && editDistance(a, b) <= allowed;
}

export interface NameCandidate { id: string; propertyId: string | null; names: string[] }

/** The share of a name's words in the payer's name, at its best name. */
function coverage(payer: string[], names: string[]): number {
  let best = 0;
  for (const n of names) {
    const w = nameWords(n);
    if (!w.length) continue;
    best = Math.max(best, w.filter(x => payer.includes(x)).length / w.length);
  }
  return best;
}

function onePreferred(ids: NameCandidate[], prefer?: string[] | null): string | null {
  if (!prefer?.length) return null;
  const at = ids.filter(c => c.propertyId && prefer.includes(c.propertyId));
  return at.length === 1 ? at[0].id : null;
}

/** Of leases whose names partly fit the payer's, the one it covers best; else the one at a preferred property. */
export function breakNameTie(payer: string[], cands: NameCandidate[], prefer?: string[] | null): string | null {
  const scored = cands.map(c => ({ c, s: coverage(payer, c.names) })).filter(x => x.s >= 0.5);
  if (!scored.length) return null;
  const top = Math.max(...scored.map(x => x.s));
  const best = scored.filter(x => Math.abs(x.s - top) < 1e-9).map(x => x.c);
  return best.length === 1 ? best[0].id : onePreferred(best, prefer);
}

/** How many of a name's words the payer's spell exactly or closely, each payer word used once; and how many closely. */
function closeCover(payer: string[], name: string): { share: number; close: number } {
  const w = nameWords(name);
  if (!w.length) return { share: 0, close: 0 };
  const left = [...payer];
  let hit = 0, close = 0;
  for (const x of w) {
    let i = left.indexOf(x);
    if (i < 0) { i = left.findIndex(p => closeWord(p, x)); if (i >= 0) close++; }
    if (i >= 0) { hit++; left.splice(i, 1); }
  }
  return { share: hit / w.length, close };
}

/** No name fits exactly: the one lease with a name the payer spells closely (at least half its words, one of them close). */
export function closeNameMatch(payer: string[], cands: NameCandidate[], prefer?: string[] | null): string | null {
  const fits = cands.filter(c => c.names.some(n => { const r = closeCover(payer, n); return r.close >= 1 && r.share >= 0.5; }));
  if (fits.length === 1) return fits[0].id;
  return fits.length > 1 ? onePreferred(fits, prefer) : null;
}
