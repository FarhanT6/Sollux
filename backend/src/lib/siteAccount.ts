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

/** An account's last 4 digits, and the last 4 without a trailing check digit (only for a long number, as SDG&E's). */
export function endingsOf(number: string | null | undefined): { last4: string; alt: string } {
  const d = digitsOf(number);
  return { last4: d.slice(-4), alt: d.length >= 10 ? d.slice(0, -1).slice(-4) : '' };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Which of the run's accounts the agent meant by what it reported: a service address (when it wrote words), else an
 * ending — the last 4 digits, the site's ending, or the last 3 of either. Nothing when it fits none, or more than one.
 */
export function whichAccount<T extends { last4: string; alt?: string; address?: string }>(reported: unknown, accounts: T[]): T | undefined {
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
  const tail = d.slice(-4);
  const exact = one(accounts.filter(a => !!a.last4 && (a.last4 === tail || a.alt === tail)));
  if (exact) return exact;
  // Told "ending 54 3", it reported "543".
  if (d.length === 3) return one(accounts.filter(a => (!!a.last4 && a.last4.endsWith(d)) || (!!a.alt && a.alt.endsWith(d))));
  return undefined;
}

/** How an account is named to the agent: its ending, the one the site may show, and its address. */
export function accountLine(a: { last4: string; alt?: string; address?: string }): string {
  const ending = a.last4 ? `account ending ${a.last4}${a.alt ? ` (the site may show it as …${a.alt}, the number without its last digit)` : ''}` : 'an account';
  return a.address ? `${ending} at ${a.address}` : ending;
}
