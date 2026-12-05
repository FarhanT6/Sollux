/**
 * Telling which of the owner's accounts a portal (and the agent) means, when one login holds several.
 *
 * SDG&E's account picker shows each account under its bill's number without the check digit the bill adds at the
 * end: the bill's "2100 0012 3456 7" is 210000123456 on the site. The agent was told "account ending 56 7" (the
 * last four characters as the owner typed them, space and all), found nothing ending so in the picker, and the
 * account was left "not reached"; an account it did open and reported as "54 3" was not matched to the "6543"
 * Sollux counts by either. Each account now goes to the agent with its last four digits and the ending the site
 * may show, and what it reports is matched by either ending, the tail of one, or the service address.
 */
const digitsOf = (s: unknown) => String(s ?? '').replace(/\D/g, '');

/** A site that shows its accounts without the check digit its bills print at the end. */
export const CHECK_DIGIT_SITES = /(^|\.)(sdge\.com|myenergycenter\.com)$/i;

/**
 * An account's last 4 digits, all its digits, and — on a site that drops the bill's check digit (SDG&E's,
 * `checkDigit`), for a long number — the last 4 the site shows instead.
 */
export function endingsOf(number: string | null | undefined, checkDigit = false): { last4: string; alt: string; digits: string } {
  const d = digitsOf(number);
  return { last4: d.slice(-4), alt: checkDigit && d.length >= 10 ? d.slice(0, -1).slice(-4) : '', digits: d };
}

/**
 * Each account's ending, long enough to tell it from the others on the login: its last 4 digits, more where two share
 * them (two Waste Management accounts on one login both end 2001 — their customer numbers differ before that).
 */
export function withUniqueEndings<T extends { last4: string; digits?: string }>(accounts: T[]): (T & { ending: string })[] {
  return accounts.map(a => {
    const d = a.digits || a.last4;
    let len = Math.min(4, d.length);
    while (len < d.length && accounts.some(o => o !== a && (o.digits || o.last4).endsWith(d.slice(-len)))) len++;
    return { ...a, ending: d.slice(-len) };
  });
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Which of the run's accounts the agent meant by what it reported: a service address (when it wrote words), else an
 * ending — the last 4 digits, the site's ending, or the last 3 of either. Nothing when it fits none, or more than one.
 */
export function whichAccount<T extends { last4: string; alt?: string; digits?: string; address?: string }>(reported: unknown, accounts: T[]): T | undefined {
  const text = String(reported ?? '').trim();
  if (!text) return undefined;
  const one = (hits: T[]) => (hits.length === 1 ? hits[0] : undefined);
  // An address ("1200-1202 Elm Grove Ln"): the street line, either way round.
  if (/[a-z]{3,}/i.test(text)) {
    const t = norm(text);
    const byAddress = one(accounts.filter(a => {
      const head = a.address ? norm(a.address.split(',')[0]) : '';
      return !!head && (t.includes(head) || head.includes(t));
    }));
    if (byAddress) return byAddress;
  }
  const d = digitsOf(text);
  if (d.length < 3) return undefined;
  // The number reported is the end of the account's (told "ending 54 3", it reported "543"; a longer ending where two
  // share their last 4), or of the account's without its check digit (the site's), or the account's is the end of it.
  const fits = (a: T, x: string) => {
    const full = a.digits || a.last4;
    const site = full.length >= 10 ? full.slice(0, -1) : '';
    return (!!full && (full.endsWith(x) || (full.length >= 4 && x.endsWith(full)))) || (!!site && (site.endsWith(x) || x.endsWith(site)));
  };
  const hit = one(accounts.filter(a => fits(a, d)));
  if (hit || d.length <= 4) return hit;
  // A long number that fits none as a whole (the site formats it its own way): by its last 4.
  return one(accounts.filter(a => !!a.last4 && (a.last4 === d.slice(-4) || a.alt === d.slice(-4))));
}

/** How an account is named to the agent: its ending, the one the site may show, and its address. */
export function accountLine(a: { last4: string; alt?: string; ending?: string; address?: string }): string {
  const end = a.ending || a.last4;
  const ending = end ? `account ending ${end}${a.alt ? ` (the site may show it as …${a.alt}, the number without its last digit)` : ''}` : 'an account';
  return a.address ? `${ending} at ${a.address}` : ending;
}
