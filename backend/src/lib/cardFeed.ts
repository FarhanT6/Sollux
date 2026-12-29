/**
 * A connected card's own lines (bank_lines of its account): what each is, and which record on file it already is —
 * a purchase or payment the owner typed in, or the statement's line of it. And a payment leaving a checking account:
 * which card it paid. Pure; services/cardFeed.ts reads and writes.
 */
import { cardLast4, nameFit } from './bankTrail';
import { whatItIs, stripLocation, type LineText } from './lineWords';

export interface FeedLine {
  id: string;
  /** The day it posted (YYYY-MM-DD). */
  day: string;
  /** Plaid's sign, the statement's too: positive is a charge, negative a payment or a credit. */
  amount: number;
  name: string;
  merchant: string | null;
  category: string | null;
  detailed: string | null;
  pending: boolean;
}

const RETURNED = /payment\s+(?:revers|return)|returned?\s+(?:payment|check|pymt)|revers\w*\s+(?:of\s+)?payment|dishonou?red|\bnsf\b/i;
const PAID = /\b(payment|pymt|pmt|autopay|auto ?pay|epay|thank you)\b/i;
const NOT_PAID = /\b(refund|reversal|credit adj\w*|adjustment|reward|cash ?back|statement credit|rebate)\b/i;

/** PURCHASE | PAYMENT | CREDIT | FEE | INTEREST | CASH_ADVANCE, as a statement's lines are kept. */
export function feedKind(l: FeedLine): string {
  const text = `${l.name} ${l.merchant ?? ''}`;
  const d = l.detailed ?? '';
  if (l.amount < 0) {
    if (NOT_PAID.test(text)) return 'CREDIT';
    return d === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' || (l.category === 'LOAN_PAYMENTS') || PAID.test(text) ? 'PAYMENT' : 'CREDIT';
  }
  if (RETURNED.test(text) && !/\b(fee|chg|charge)\b/i.test(text)) return 'PAYMENT';
  if (d === 'BANK_FEES_INTEREST_CHARGE' || /\binterest charge|\bpurchase interest\b|^interest\b/i.test(text)) return 'INTEREST';
  if (d === 'BANK_FEES_CASH_ADVANCES' || /\bcash advance\b/i.test(text)) return /\bfee\b/i.test(text) ? 'FEE' : 'CASH_ADVANCE';
  if (l.category === 'BANK_FEES' || /\b(late|annual|membership|foreign transaction|returned payment|balance transfer) fee\b/i.test(text)) return 'FEE';
  return 'PURCHASE';
}

const CATEGORY: [RegExp, string][] = [
  [/^BANK_FEES/, 'Fees & interest'], [/^FOOD_AND_DRINK_GROCERIES/, 'Groceries'], [/^FOOD_AND_DRINK/, 'Dining'], [/^TRANSPORTATION_GAS/, 'Gas'],
  [/^(TRAVEL|TRANSPORTATION)/, 'Travel'], [/^HOME_IMPROVEMENT/, 'Home improvement'], [/^GENERAL_MERCHANDISE/, 'Shopping'], [/^RENT_AND_UTILITIES/, 'Utilities'],
  [/^GENERAL_SERVICES_INSURANCE/, 'Insurance'], [/^(MEDICAL|PERSONAL_CARE)/, 'Medical'], [/^ENTERTAINMENT_(TV|MUSIC)/, 'Subscriptions'], [/^ENTERTAINMENT/, 'Entertainment'],
  [/^GENERAL_SERVICES/, 'Services'],
];
/** The card page's own categories, from Plaid's. */
export function feedCategory(l: FeedLine, kind = feedKind(l)): string | null {
  if (kind === 'FEE' || kind === 'INTEREST') return 'Fees & interest';
  if (kind === 'PAYMENT') return null;
  const c = l.detailed || l.category || '';
  return CATEGORY.find(([re]) => re.test(c))?.[1] ?? null;
}

const DAY = 86_400_000;
const cents = (n: number) => Math.round(n * 100);
const gapDays = (a: string, b: string) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);

export interface OnFile { id: string; day: string; postDay?: string | null; amount: number; what?: string | null }

/**
 * Which record on file each line is, one each: the same amount to the cent, within `before` days before the line's day
 * and `after` after it (by the day it was made or posted), the closest pairs first and, between equals, the one whose
 * words it shares.
 */
export function pairUp(lines: OnFile[], onFile: OnFile[], before: number, after: number): Map<string, string> {
  const words = (s?: string | null) => new Set((s ?? '').toLowerCase().match(/[a-z]{3,}/g) ?? []);
  const pairs: { line: string; rec: string; off: number; shared: number }[] = [];
  for (const l of lines) {
    const lw = words(l.what);
    for (const r of onFile) {
      if (cents(l.amount) !== cents(r.amount)) continue;
      const offs = [l.day, l.postDay].flatMap(a => [r.day, r.postDay].map(b => (a && b ? gapDays(b, a) : null))).filter((x): x is number => x != null && x >= -before && x <= after);
      if (!offs.length) continue;
      pairs.push({ line: l.id, rec: r.id, off: Math.min(...offs.map(Math.abs)), shared: [...words(r.what)].filter(w => lw.has(w)).length });
    }
  }
  pairs.sort((a, b) => Number(b.shared > 0) - Number(a.shared > 0) || a.off - b.off || b.shared - a.shared);
  const out = new Map<string, string>(), taken = new Set<string>();
  for (const p of pairs) if (!out.has(p.line) && !taken.has(p.rec)) { out.set(p.line, p.rec); taken.add(p.rec); }
  return out;
}

export interface CardName { id: string; name: string; issuer: string | null; last4: string | null }

/**
 * The cards a checking or savings line paid: the one whose last four it names; else those its words name best, more
 * than one when a bank issued several (which one is then the payment on record's to say). None for a line that is
 * not a card payment, or that names a card not on file.
 */
export function cardsPaid(l: LineText & { name: string }, cards: CardName[], places: Set<string> = new Set()): CardName[] {
  if (whatItIs(l).sub !== 'Credit cards') return [];
  const last4 = cardLast4(l);
  if (last4) return cards.filter(c => c.last4 === last4);
  const text = `${l.merchant ?? ''} ${stripLocation(l.name)}`.trim();
  // A card's own name ("Quicksilver", "Home Depot"), without its bank's, says which; the bank's alone could be any of
  // the bank's cards, however well one card's whole name happens to fit.
  // An issuer or store mentioned without an account number is shared
  // evidence. Don't let punctuation or an issuer prefix win a tie.
  const compact=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]/g,'');
  const merchant=compact(text);
  const store=['homedepot','lowes','macys','bestbuy'].find(s=>merchant.includes(s));
  if (store) {
    const family=cards.filter(c=>compact(c.name).includes(store));
    if(family.length>1) return family;
  }
  const own = (c: CardName) => {
    const bank = new Set((c.issuer ?? '').toLowerCase().match(/[a-z]{3,}/g) ?? []);
    const name = c.name.split(/\s+/).filter(w => !bank.has(w.toLowerCase().replace(/[^a-z]/g, ''))).join(' ');
    return name ? nameFit(name, text, places) : 0;
  };
  const named = cards.map(c => ({ c, f: own(c) }));
  const top = Math.max(0, ...named.map(x => x.f));
  if (top > 0) return named.filter(x => x.f === top).map(x => x.c);
  return cards.filter(c => nameFit(c.issuer || c.name, text, places) > 0);
}

/** A connected card account and a card on file are the same card: the same last four, and no other bank's name. */
export function sameCard(account: { last4: string | null; bank: string | null; name: string }, card: CardName): boolean {
  const a = account.last4?.slice(-4), b = card.last4?.slice(-4);
  if (!a || !b || a !== b) return false;
  if (!card.issuer || !account.bank) return true;
  const words = (s: string) => s.toLowerCase().match(/[a-z]{3,}/g)?.filter(w => !/^(bank|card|cards|credit|the|and|of|national|usa|financial|services|online)$/.test(w)) ?? [];
  const ours = new Set(words(`${card.issuer} ${card.name}`)), theirs = words(`${account.bank} ${account.name}`);
  // Amex is American Express; a store's card is its bank's ("Home Depot" at Citi): only a different known bank rules it out.
  const alias = (w: string) => (w === 'amex' ? 'american' : w === 'citi' || w === 'citicards' ? 'citibank' : w === 'bofa' ? 'america' : w);
  const mine = new Set([...ours].map(alias));
  const BANKS = new Set(['chase', 'american', 'citibank', 'capital', 'discover', 'barclays', 'synchrony', 'america', 'wells', 'usaa', 'apple', 'goldman']);
  const myBanks = [...mine].filter(w => BANKS.has(w)), theirBanks = theirs.map(alias).filter(w => BANKS.has(w));
  return !myBanks.length || !theirBanks.length || myBanks.some(w => theirBanks.includes(w));
}
