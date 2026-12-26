/**
 * Finding an account among many properties' accounts: every word typed must be in the account's property (nickname,
 * address, city), company, kind ("insurance", "trash"), label or number — "elm ins", "sdge b", "3456" — with
 * street words short or long ("Ave", "Avenue"). And which accounts a file is likely for, from what it says: its
 * service address or the address in its file name, its kind, its company and its number. Pure.
 */

export interface PickAccount { id: string; providerName: string; category: string; serviceLabel?: string | null; accountNumber?: string | null; isPersonal?: boolean; isActive?: boolean }
export interface PickProperty { id: string; address: string; nickname?: string | null; city?: string | null; utilityAccounts: PickAccount[] }
export interface AccountRow { account: PickAccount; property: PickProperty; label: string; hay: string }

const LONG: Record<string, string> = {
  avenue: 'ave', street: 'st', drive: 'dr', road: 'rd', boulevard: 'blvd', highway: 'hwy', lane: 'ln', court: 'ct', place: 'pl', circle: 'cir', terrace: 'ter', parkway: 'pkwy',
  north: 'n', south: 's', east: 'e', west: 'w', insurance: 'ins', electricity: 'electric', garbage: 'trash',
};
const words = (s: string) => s.toLowerCase().replace(/[&'’.]/g, '').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(Boolean).map(w => LONG[w] ?? w);
const KIND_WORDS: Record<string, string> = {
  ELECTRIC: 'electric power', GAS: 'gas', WATER: 'water', SEWER: 'sewer', TRASH: 'trash hauler', INSURANCE: 'ins policy', HOA: 'hoa dues', TAXES: 'taxes tax',
  PHONE: 'phone', INTERNET: 'internet wifi cable', LOAN: 'loan mortgage', SOLAR: 'solar', CREDIT_CARD: 'credit card',
};

export function accountRows(properties: PickProperty[]): AccountRow[] {
  return properties.flatMap(property => property.utilityAccounts.map(account => {
    const label = [account.serviceLabel, account.accountNumber].filter(Boolean).join(' · ');
    return {
      account, property, label,
      hay: ` ${words([property.nickname, property.address, property.city, account.providerName, KIND_WORDS[account.category] ?? '', account.category.replace(/_/g, ' '), account.isPersonal ? 'personal' : '', label].filter(Boolean).join(' ')).join(' ')} `,
    };
  }));
}

/** The rows holding every word typed, each at the start of a word; best first when a word is a whole one. */
export function searchAccounts(rows: AccountRow[], q: string): AccountRow[] {
  const ws = words(q);
  if (!ws.length) return rows;
  const whole = (r: AccountRow) => ws.filter(w => r.hay.includes(` ${w} `)).length;
  return rows.filter(r => ws.every(w => r.hay.includes(` ${w}`) || (/^\d+$/.test(w) && w.length >= 3 && r.hay.includes(w))))
    .map(r => ({ r, n: whole(r) })).sort((a, b) => b.n - a.n).map(x => x.r);
}

export interface FileHints { fileName?: string | null; serviceAddress?: string | null; providerName?: string | null; category?: string | null; accountNumber?: string | null }

/** The property a file names, by house number and street, in its service address or else its file name. */
export function propertyInFile(properties: PickProperty[], h: FileHints): PickProperty | null {
  for (const text of [h.serviceAddress, h.fileName?.replace(/\.[a-z0-9]{2,5}$/i, '')]) {
    if (!text) continue;
    const inText = words(text);
    const hits = properties.filter(p => {
      const [no, ...street] = words(p.address);
      if (!/^\d+$/.test(no ?? '')) return false;
      const at = inText.indexOf(no);
      const name = street.find(w => w.length > 2 && !/^\d+$/.test(w));
      return at >= 0 && !!name && inText.slice(at + 1, at + 5).includes(name);
    });
    if (hits.length === 1) return hits[0];
  }
  return null;
}

/** The accounts a file is likely for, likeliest first: at the property it names, of its kind, its company, its number. */
export function likelyAccounts(rows: AccountRow[], property: PickProperty | null, h: FileHints): AccountRow[] {
  const kind = (h.category ?? '').toUpperCase();
  const company = words(h.providerName ?? '').filter(w => w.length > 3 && !['city', 'company', 'agency', 'services', 'service', 'inc', 'llc', 'group'].includes(w));
  const last4 = (h.accountNumber ?? '').replace(/[^0-9a-z]/gi, '').slice(-4);
  return rows.map(r => {
    const here = property?.id === r.property.id;
    const sameKind = !!kind && r.account.category === kind;
    const sameCompany = company.some(w => ` ${words(r.account.providerName).join(' ')} `.includes(` ${w} `));
    const sameNo = last4.length === 4 && (r.account.accountNumber ?? '').replace(/[^0-9a-z]/gi, '').endsWith(last4);
    const score = (sameNo ? 6 : 0) + (here ? 3 : 0) + (sameKind ? 2 : 0) + (sameCompany ? 2 : 0);
    // The property alone, or the kind alone, is not enough to suggest an account.
    return { r, score: score >= 4 ? score : 0 };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 5).map(x => x.r);
}
