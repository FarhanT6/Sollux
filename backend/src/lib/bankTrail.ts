/**
 * The bank check on Where it went: every line of the owner's checking and savings accounts over a period, each
 * matched to what Sollux has — the record it is (rent received, a loan or bill payment, a card payment, a property
 * tax payment, an expense, money sent to a project, other income), money moved between the owner's own accounts or
 * to and from cash and the apps — and the rest, with no record in Sollux, named by what its words say it is
 * (lib/lineWords.ts) in one list of main categories with subcategories (lib/spendCategories.ts).
 *
 * A record is never a line's on the amount alone: the line names who was paid, or is the same kind of cost, or says
 * nothing of what it was (a check, Zelle, a transfer) — a $500 purchase at a hardware store was taken for the $500
 * loan payment, and the check that paid the loan listed as not in Sollux. Equal amounts are given out together, the
 * most lines matched and then the closest days. The balances are the bank's: an account's balance at the start is its
 * balance now less what moved since, so start + in − out = end holds to the cent.
 * Pure: services/bankTrail.ts gathers the lines, the records and the names.
 */
import { walletLineOf } from './walletLines';
import { BETWEEN, TO_CASH, FROM_CASH, TO_LEFT_OUT, FROM_LEFT_OUT, MOVES, OUT_CATEGORIES, categoryOf, insuranceSub, isChoice, subOf } from './spendCategories';
import {
  isCheckLine, isPerson, isPurchase, mixedPayee, payeeKey, payeeName, saysNothing, sharesName, stripLocation, telling, whatItIs, TRANSFER,
  type LineText,
} from './lineWords';

export { BETWEEN, TO_CASH, FROM_CASH } from './spendCategories';
export { payeeKey, stripLocation } from './lineWords';

export type LineKind = 'regular' | 'oneTime' | 'in' | 'move';

export interface BankLineIn {
  id: string;
  accountId: string;
  date: string;
  /** Always positive; `out` says which way it went. */
  amount: number;
  out: boolean;
  name: string;
  merchant: string | null;
  category: string | null;
  detailed: string | null;
  check: string | null;
  ownerKind: string | null;
  ownerNote: string | null;
  /** The record the owner tied it to ("transfer:…"), and records they said it is not. */
  ownerRef?: string | null;
  notRefs?: string[];
}

/** A record in Sollux that money in or out of a bank account stands for. */
export interface RecordIn {
  ref: string;
  date: string;
  amount: number;
  out: boolean;
  /** The bank account it was paid from or into, when the record says; `usual`, where that loan or bill is usually paid from. */
  accountId: string | null;
  usual?: string | null;
  group: string;
  kind: LineKind;
  what: string;
  /** Who was paid, by every name the record knows: the lender and the name in its parenthesis, the vendor, the recipient. */
  names?: (string | null | undefined)[];
  /** How it was paid, as logged (CASH, CHECK, ZELLE, DEDUCTED…). */
  method?: string | null;
  /** The card it paid, or the check's number. */
  last4?: string | null;
  checkNo?: string | null;
  /** Payments to one lender or through one manager: several can leave the bank as one debit. */
  family?: string | null;
  /** One debit for several records (a manager's statement): the records it covers. */
  parts?: string[];
}

export interface DirectLink {
  refs: string[]; group: string; kind: LineKind; what: string;
  names?: (string | null | undefined)[];
  /** Sollux logged the payment itself from this line: the owner can take it off when it is wrong. */
  logged?: boolean;
}

/** A manager's statement waiting for review: what it would record. */
export interface DraftHint { amount: number; date: string; out: boolean; names: string[]; what: string; link: string }

export interface Known {
  /** Lines Sollux already tied to a record (the sync logged it, a deposit was recorded check by check, a pending item cleared on it). */
  direct: Map<string, DirectLink>;
  /** Bill accounts by provider, with the group their payments are. */
  bills: { name: string; group: string; kind: LineKind; what: string }[];
  lenders: { name: string; what: string }[];
  cards: { name: string; what: string; last4?: string | null }[];
  /** Each loan's regular payment: a check of exactly that much, with no payment logged for it. */
  loans?: { id: string; what: string; monthly: number }[];
  drafts?: DraftHint[];
  /** Words naming the places the owner's properties are in (their cities and counties): "Oceanside" in a card
   *  purchase's "…OCEANSIDE CA 12/18" is where the shop is, not the City of Oceanside's water bill. */
  places?: string[];
  /** What the owner said lines from a payee were, by `payeeKey`: the next line from them is the same. */
  learned?: Map<string, string>;
  /** The owner's card accounts' credits (a payment received), to pair with the bank side. */
  cardCredits: { id: string; accountId: string; accountName: string; date: string; amount: number }[];
  /** Accounts the owner left out of the check: money to and from them only moved. */
  leftOut?: Set<string>;
}

export interface TrailLine extends BankLineIn {
  /** The main category, and the subcategory in it. */
  main: string;
  group: string;
  kind: LineKind;
  what: string;
  /** Who the line paid (or who paid), as a person would write it. */
  payee: string;
  /** The Sollux record it is (or `linked` for one the sync tied without a record ref); null: not in Sollux. */
  recorded: string | null;
  /** How it was placed: a record of the amount and day, a link Sollux made, a pair of the owner's own accounts, the
   *  owner's word, what the owner said of another line from the same payee, or the bank's words. */
  how: 'record' | 'linked' | 'pair' | 'you' | 'learned' | 'words';
  /** Anything to say of it: it paid several loans at once, a few dollars off, the monthly payment with none logged. */
  note?: string | null;
  link?: string | null;
  /** A payment Sollux logged from this line though its words say it was something else. */
  wrong?: { ref: string; what: string } | null;
  /** A payee paid for different things (Amazon, PayPal, a check): the owner's word for one line is that line's only. */
  mixed?: boolean;
}

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const cents = (n: number) => Math.round(n * 100);
const gapDays = (later: string, earlier: string) => Math.round((Date.parse(later) - Date.parse(earlier)) / DAY);
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The costs that come every month or near it; the rest are one-time or everyday spending. */
const REGULAR = new Set([
  ...OUT_CATEGORIES.filter(c => ['Mortgages & loans', 'Bills & utilities', 'Insurance', 'Credit card payments'].includes(c.name)).flatMap(c => c.subs), 'Property management',
]);

export function kindOfGroup(group: string, out: boolean): LineKind {
  if (MOVES.has(group)) return 'move';
  if (!out) return 'in';
  return REGULAR.has(group) ? 'regular' : 'oneTime';
}

// ── Names ──────────────────────────────────────────────────────────────────

const NOISE = new Set([
  'the', 'of', 'and', 'inc', 'llc', 'co', 'corp', 'company', 'payment', 'payments', 'pymt', 'pmt', 'paymt', 'online', 'web', 'ach', 'debit', 'credit',
  'bill', 'billpay', 'pay', 'autopay', 'auto', 'epay', 'service', 'services', 'svc', 'city', 'county', 'district', 'des', 'id', 'indn', 'ppd', 'ccd',
  'web', 'tel', 'pos', 'purchase', 'recurring', 'electronic', 'withdrawal', 'from', 'to', 'for', 'www', 'com', 'net', 'org', 'usa', 'us', 'na',
  'gas', 'electric', 'water', 'utilities', 'utility', 'bank', 'card', 'financial', 'finance', 'insurance', 'mortgage', 'loan', 'loans', 'servicing',
]);
const tokens = (s: string) => s.toLowerCase().replace(/&/g, '').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
const keyWords = (s: string) => tokens(s).filter(w => w.length >= 3 && !NOISE.has(w) && !/^\d+$/.test(w));
const initials = (s: string) => { const t = tokens(s).filter(w => !['of', 'the', 'and'].includes(w)); return t.length >= 3 ? t.map(w => w[0]).join('') : ''; };

// Words that say nothing of who was paid — left out when the rest of a name is looked for in a line.
const STOP = new Set(['of', 'the', 'and', 'inc', 'llc', 'co', 'corp', 'company', 'payment', 'payments', 'pymt', 'pmt', 'online', 'web', 'ach', 'debit',
  'credit', 'bill', 'billpay', 'pay', 'autopay', 'auto', 'epay', 'service', 'services', 'svc', 'des', 'indn', 'ppd', 'ccd', 'tel', 'pos', 'purchase',
  'recurring', 'electronic', 'from', 'for', 'www', 'com', 'net', 'org', 'usa', 'na']);
// Bank shorthand: a line's "CTY" may be a city or a county, "UTIL" utilities.
const ALIAS: Record<string, string[]> = { cty: ['city', 'county'], cnty: ['county'], twn: ['town'], util: ['utilities', 'utility'], utl: ['utilities', 'utility'], elec: ['electric'], wtr: ['water'], dist: ['district'], irr: ['irrigation'], ins: ['insurance'], mgmt: ['management'], assn: ['association'], hoa: ['homeowners', 'association'] };

/**
 * How well a Sollux name fits a bank line's words: 0 none, higher better. A word the line cut short counts ("TERRAC" is
 * "Terrace"), and so does bank shorthand. A place's name alone is never enough: "City of Oceanside" needs "city" (or
 * the bills' words) beside "Oceanside", "San Diego Gas & Electric" needs "gas" or "electric", "Imperial Irrigation
 * District" needs "irrigation" — so a shop in Oceanside, or a payment to Imperial County, is not the water bill.
 */
export function nameFit(name: string, lineText: string, places: Set<string> = new Set()): number {
  // A company's debit carries only the first 16 characters of its name: "Bayline Executive Realty" is "BAYLINE EXECUTIV".
  const flat = tokens(name).join(' ');
  const cut = flat.slice(0, 16).trim();
  if (flat.length > 16 && cut.length >= 10 && ` ${tokens(lineText).join(' ')}`.includes(` ${cut}`)) return 4;
  const lineToks = tokens(lineText);
  const line = new Set(lineToks.flatMap(t => [t, ...(ALIAS[t] ?? [])]));
  const joined = lineToks.join('');
  const has = (w: string) => line.has(w) || (w.length >= 5 && joined.includes(w)) || lineToks.some(t => t.length >= 5 && w.length > t.length && w.startsWith(t));
  const words = keyWords(name);
  const init = initials(name);
  let score = 0;
  if (init.length >= 3 && (line.has(init) || joined.includes(init) && init.length >= 4)) score = 1.5;
  if (words.length) {
    const hits = words.filter(has);
    const real = hits.filter(w => !places.has(w));
    if (hits.length && !real.length) {
      // Only the place matched: the name's other words must be in the line too.
      const others = tokens(name).filter(w => w.length >= 3 && !places.has(w) && !STOP.has(w));
      if (others.some(has)) score = Math.max(score, hits.length + 0.5);
    } else if (hits.length) {
      // Half the name's words at least — two of them, or one long one, when it has several ("Harbor Home Loans" is not "HOME DEPOT").
      const enough = real.length >= 2 || words.length === 1 || real.some(w => w.length >= 7) || hits.length >= 2;
      if (enough && hits.length / words.length >= 0.5) score = Math.max(score, hits.length + hits.length / words.length);
    }
  }
  // A name that is all noise but one short word ("SDG&E" → "sdge"): the squashed name in the line.
  const squashed = tokens(name).join('');
  if (!score && squashed.length >= 4 && !places.has(squashed) && (line.has(squashed) || joined.includes(squashed))) score = 1;
  return score;
}

function bestFit<T extends { name: string }>(list: T[], text: string, places: Set<string>): { item: T; score: number } | null {
  let best: T | null = null, top = 0;
  for (const x of list) { const f = nameFit(x.name, text, places); if (f > top) { top = f; best = x; } }
  return best ? { item: best, score: top } : null;
}

// ── What a line with no record is ──────────────────────────────────────────

const MERCHANT_CATEGORIES = new Set(['FOOD_AND_DRINK', 'GENERAL_MERCHANDISE', 'TRANSPORTATION', 'TRAVEL', 'MEDICAL', 'PERSONAL_CARE', 'ENTERTAINMENT', 'HOME_IMPROVEMENT']);
const PEOPLE = /\b(zelle|venmo|cash ?app|square cash|paypal|apple cash)\b/i;
const WIRE = /\b(wire|fedwire|swift)\b/i;
const REFUND = /\b(refund|reversal|returned|rebate|credit adj\w*|cash ?back|chargeback)\b/i;
const INTEREST = /\binterest\b/i;
const DEPOSIT = /\b(deposit|mobile dep|remote dep|dep id|branch dep)\b/i;

const placeSet = (places?: string[]) => new Set((places ?? []).flatMap(tokens).filter(w => w.length >= 3));
/** Who was paid: Plaid's own merchant name and the bank's words without the shop's place and date. */
const whoOf = (l: BankLineIn) => `${l.merchant ?? ''} ${stripLocation(l.name)}`.trim();
/** The card a line paid ("…TO REWARDS VISA CARD XXXXXXXXXXXX7228"). */
export const cardLast4 = (l: LineText) => /\bcard\s+x*(\d{4})\b/i.exec(isPurchase(l) ? '' : l.name)?.[1] ?? null;

type Names = Pick<Known, 'bills' | 'lenders' | 'cards' | 'places' | 'loans' | 'drafts'>;
interface Said { group: string; what: string; note?: string | null; link?: string | null }

/** Where a line with no record goes: the owner's own names (bill accounts, lenders, cards), then what its words say. */
export function groupFromWords(l: BankLineIn, known: Names): Said {
  const text = `${l.name} ${l.merchant ?? ''}`.trim();
  const who = whoOf(l);
  const places = placeSet(known.places);
  const d = l.detailed ?? '';
  const p = l.category ?? '';
  const payee = payeeName(l);
  const wallet = walletLineOf({ name: text, amount: l.out ? l.amount : -l.amount, category: d || null });
  if (l.out) {
    if (wallet) return { group: TO_CASH, what: wallet.kind === 'CASH_WITHDRAWAL' ? 'Cash taken out' : `To ${wallet.wallet.replace('_', ' ').toLowerCase()}` };
    const w = whatItIs(l);
    // Paid to a credit card: which one, by its last 4 or its name.
    if (w.sub === 'Credit cards') {
      const last4 = cardLast4(l);
      // Two cards of one bank: which one it was is not known, so the bank's words stand.
      const top = last4 ? null : bestFit(known.cards, who, places);
      const card = (last4 && known.cards.find(c => c.last4 === last4)) || (top && known.cards.filter(c => nameFit(c.name, who, places) === top.score).length === 1 ? top.item : null);
      return { group: 'Credit cards', what: card ? card.what : payee };
    }
    // A shop, or money sent to a person, is one of the owner's bills or lenders only by a strong fit of the name.
    const shop = isPurchase(l) || isPerson(l) || MERCHANT_CATEGORIES.has(p) || (w.sure && categoryOf(w.sub) === 'Living costs');
    const strong = (f: { score: number } | null) => !!f && (!shop || f.score >= 2.5);
    const bill = bestFit(known.bills, who, places);
    if (bill && strong(bill)) return { group: subOf(bill.item.group, bill.item.name), what: bill.item.what };
    const lender = bestFit(known.lenders, who, places);
    if (lender && strong(lender)) return { group: 'Mortgages & loans', what: lender.item.what };
    if (!saysNothing(w)) return { group: w.sub, what: payee };
    // It says nothing: a manager's statement waiting for review, or a loan's own monthly payment, for exactly that much.
    const draft = known.drafts?.find(x => x.out && cents(x.amount) === cents(l.amount) && Math.abs(gapDays(l.date, x.date)) <= 40);
    if (draft) return { group: 'Mortgages & loans', what: payee, note: `Matches ${draft.what}, still waiting for your review`, link: draft.link };
    if (!isPerson(l) && !isPurchase(l) && telling(l.amount)) {
      const loans = (known.loans ?? []).filter(x => cents(x.monthly) === cents(l.amount));
      if (loans.length === 1) return { group: 'Mortgages & loans', what: `${payee} — ${loans[0].what}?`, note: `The same as ${loans[0].what}'s monthly payment, with no payment logged for it`, link: `/loans/${loans[0].id}` };
    }
    return { group: w.sub, what: WIRE.test(text) && w.sub === 'Sent to people' ? `Wire — ${payee}` : payee };
  }
  if (wallet) return { group: FROM_CASH, what: wallet.kind === 'CASH_DEPOSIT' ? 'Cash deposited' : `From ${wallet.wallet.replace('_', ' ').toLowerCase()}` };
  const draft = known.drafts?.find(x => !x.out && cents(x.amount) === cents(l.amount) && Math.abs(gapDays(l.date, x.date)) <= 40);
  if (draft && telling(l.amount)) return { group: 'Rent', what: payee, note: `Matches ${draft.what}, still waiting for your review`, link: draft.link };
  if (d === 'INCOME_INTEREST_EARNED' || INTEREST.test(text)) return { group: 'Interest', what: payee };
  if (REFUND.test(text)) return { group: 'Refunds', what: payee };
  if (d === 'TRANSFER_IN_CASH_ADVANCES_AND_LOANS') return { group: 'Loan money in', what: payee };
  if (PEOPLE.test(text)) return { group: 'Zelle & apps in', what: payee };
  if (p === 'TRANSFER_IN' || TRANSFER.test(text) || WIRE.test(text)) return { group: 'Transfers in', what: payee };
  if (DEPOSIT.test(text) || l.check) return { group: 'Deposits', what: l.merchant || l.name };
  if (p === 'INCOME') return { group: 'Income', what: payee };
  return { group: 'Other money in', what: payee };
}

// ── Matching ───────────────────────────────────────────────────────────────

const P2P = /zelle|venmo|cash_?app|paypal|p2p|apple/i;
const CHECKS = /check|chk|money.?order/i;
/** The words of a person's name shared with a Zelle: "Zelle to Sam Rivera" and a transfer to "Sam". */
const personFit = (names: (string | null | undefined)[], payee: string) => {
  const said = new Set(tokens(payee).filter(w => w.length >= 3 && !['zelle', 'cash', 'app'].includes(w)));
  return names.some(n => tokens(n ?? '').some(w => w.length >= 3 && !STOP.has(w) && !NOISE.has(w) && said.has(w)));
};

/** Why a line could be a record beyond the amount: it names who was paid, it is the same kind of cost, or it says nothing. */
export function evidenceOf(l: BankLineIn, r: RecordIn, known: Pick<Known, 'bills' | 'lenders' | 'places'>): 'named' | 'kind' | 'open' | null {
  const names = r.names ?? [r.what];
  const who = whoOf(l);
  const places = placeSet(known.places);
  if (names.some(n => !!n && nameFit(n, who, places) >= 1.5) || sharesName(names, who, places)) return 'named';
  const w = whatItIs(l);
  const main = categoryOf(subOf(r.group, names.find(Boolean) ?? ''));
  if (isPerson(l)) {
    if (personFit(names, payeeName(l))) return 'named';
    return telling(l.amount) || (!!r.method && P2P.test(r.method)) ? 'open' : null;
  }
  // It names another of the owner's own accounts or lenders: that one's payment, whatever this one's amount.
  const other = [bestFit(known.bills, who, places), bestFit(known.lenders, who, places)].some(f => !!f && f.score >= 2 && !isPurchase(l));
  if (other) return null;
  if (w.sure && categoryOf(w.sub) === main && main !== 'Fees & other') return 'kind';
  if (isPurchase(l) || !saysNothing(w)) return null;
  // Logged as paid another way than by check: a check of a round amount is not it.
  if (isCheckLine(l) && r.method && !CHECKS.test(r.method) && !telling(l.amount)) return null;
  return 'open';
}

/** What it costs to give a line a record (days apart, and how sure it is), or null when it cannot be. */
function costOf(l: BankLineIn, r: RecordIn, known: Known): number | null {
  if (r.out !== l.out || l.notRefs?.includes(r.ref)) return null;
  const gap = gapDays(l.date, r.date);
  if (!l.out) {
    // Money in: a deposit rarely says whose it is; the account and the days decide.
    if (r.accountId && r.accountId !== l.accountId) return null;
    const late = !!r.method && CHECKS.test(r.method) ? 45 : 7;
    return gap < -3 || gap > late ? null : Math.abs(gap) + (r.accountId ? 0 : 0.5);
  }
  if (/^cash$|^credit_?card$/i.test(r.method ?? '')) return null;
  const last4 = cardLast4(l);
  if (last4 && r.last4 && r.group === 'Credit cards' && last4 !== r.last4) return null;
  // The owner said what it was: only a record of that kind is it.
  if (l.ownerKind && categoryOf(l.ownerKind) !== categoryOf(subOf(r.group, r.names?.find(Boolean) ?? ''))) return null;
  const ev = evidenceOf(l, r, known);
  if (!ev) return null;
  const check = isCheckLine(l);
  const byCheck = check && (!r.method || CHECKS.test(r.method) || telling(l.amount));
  const sure = ev === 'named' || telling(l.amount);
  const [early, late] = byCheck ? [-20, 60] : sure ? [-20, 35] : [-3, 7];
  if (gap < early || gap > late) return null;
  const elsewhere = !!r.accountId && r.accountId !== l.accountId;
  if (elsewhere && !sure && !byCheck) return null;
  const number = check && r.checkNo && l.check ? (l.check.replace(/^0+/, '') === r.checkNo.replace(/^0+/, '') ? -15 : 6) : 0;
  return Math.max(0, 20 + Math.abs(gap) + (ev === 'named' ? 0 : ev === 'kind' ? 1 : 2) + (elsewhere ? 10 : 0)
    + (!r.accountId && r.usual && r.usual !== l.accountId ? 2 : 0) + (check && r.method && !CHECKS.test(r.method) ? 4 : 0) + number);
}

/** The most pairs, then the least cost: rows (lines) to columns (records); Hungarian method over a small table. */
export function bestPairs(cost: (number | null)[][]): number[] {
  const rows = cost.length, cols = cost[0]?.length ?? 0;
  const n = Math.max(rows, cols);
  if (!n) return [];
  const NONE = 1e6;
  const at = (i: number, j: number) => (i < rows && j < cols ? cost[i][j] ?? NONE : NONE);
  const u = new Array(n + 1).fill(0), v = new Array(n + 1).fill(0), p = new Array(n + 1).fill(0), way = new Array(n + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const min = new Array(n + 1).fill(Infinity), seen = new Array(n + 1).fill(false);
    do {
      seen[j0] = true;
      const i0 = p[j0];
      let delta = Infinity, j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (seen[j]) continue;
        const cur = at(i0 - 1, j - 1) - u[i0] - v[j];
        if (cur < min[j]) { min[j] = cur; way[j] = j0; }
        if (min[j] < delta) { delta = min[j]; j1 = j; }
      }
      for (let j = 0; j <= n; j++) if (seen[j]) { u[p[j]] += delta; v[j] -= delta; } else min[j] -= delta;
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const out = new Array(rows).fill(-1);
  for (let j = 1; j <= n; j++) if (p[j] && p[j] - 1 < rows && j - 1 < cols && at(p[j] - 1, j - 1) < NONE) out[p[j] - 1] = j - 1;
  return out;
}

/** Two to five of these amounts that add up to `want` (cents), the first found with the fewest. */
function subsetFor<T extends { amount: number }>(want: number, items: T[]): T[] | null {
  const list = items.slice(0, 14);
  for (let size = 2; size <= Math.min(5, list.length); size++) {
    const pick = (from: number, left: number, sum: number): T[] | null => {
      if (!left) return sum === want ? [] : null;
      for (let i = from; i <= list.length - left; i++) {
        const next = sum + cents(list[i].amount);
        if (next > want) continue;
        const rest = pick(i + 1, left - 1, next);
        if (rest) return [list[i], ...rest];
      }
      return null;
    };
    const found = pick(0, size, 0);
    if (found) return found;
  }
  return null;
}

/**
 * Each line placed. First what Sollux already tied to it — unless its words plainly say it was something else, when
 * the payment Sollux logged from it is pointed out — and what the owner tied it to; then the record of the same amount
 * it could be (costOf: who was paid, the kind of cost, the days, the account), equal amounts given out together; then
 * one debit that paid several (a manager's statement, two loans of one lender) and one a few dollars off that names
 * who was paid; then the owner's own accounts paired, their card accounts, the owner's word, and the line's own words.
 * Returns the lines and the records they used.
 */
export function placeLines(lines: BankLineIn[], records: RecordIn[], known: Known): { lines: TrailLine[]; used: Set<string> } {
  const used = new Set<string>();
  const byRef = new Map(records.map(r => [r.ref, r]));
  const placed = new Map<string, TrailLine>();
  const wrong = new Map<string, { ref: string; what: string }>();
  const put = (l: BankLineIn, x: { group: string; what: string; recorded: string | null; how: TrailLine['how']; note?: string | null; link?: string | null; names?: (string | null | undefined)[] }) => {
    const group = subOf(x.group, x.names?.find(Boolean) ?? x.what);
    placed.set(l.id, {
      ...l, group, main: categoryOf(group, l.out), kind: kindOfGroup(group, l.out), what: x.what, payee: payeeName(l), recorded: x.recorded, how: x.how,
      note: x.note ?? null, link: x.link ?? null, wrong: wrong.get(l.id) ?? null, mixed: mixedPayee(l),
    });
  };
  const take = (l: BankLineIn, r: RecordIn, how: TrailLine['how'] = 'record', note?: string | null) => {
    used.add(r.ref);
    r.parts?.forEach(x => used.add(x));
    put(l, { group: r.group, what: r.what, names: r.names, recorded: r.ref, how, note });
  };
  const free = (r: RecordIn) => !used.has(r.ref) && !(r.parts ?? []).some(x => used.has(x));

  for (const l of lines) {
    const own = l.ownerRef ? byRef.get(l.ownerRef) : undefined;
    if (own) { take(l, own, 'you'); continue; }
    const link = known.direct.get(l.id);
    if (!link || link.refs.some(r => l.notRefs?.includes(r))) continue;
    const rec = link.refs.map(r => byRef.get(r)).find(Boolean);
    const group = rec?.group ?? link.group;
    if (l.out && link.kind !== 'move') {
      const names = [...(rec?.names ?? []), ...(link.names ?? []), rec?.what];
      const w = whatItIs(l);
      const named = names.some(n => !!n && nameFit(n, whoOf(l), placeSet(known.places)) >= 1.5) || sharesName(names, whoOf(l));
      if (!named && !saysNothing(w) && categoryOf(w.sub) !== categoryOf(subOf(group, names.find(Boolean) ?? ''))) {
        if (link.logged && link.refs[0]) wrong.set(l.id, { ref: link.refs[0], what: rec?.what ?? link.what });
        continue;
      }
    }
    for (const r of link.refs) used.add(r);
    put(l, { group, what: rec?.what ?? link.what, names: rec?.names, recorded: link.refs[0] ?? 'linked', how: 'linked' });
  }

  // Records: equal amounts given out together — the most lines matched, then the closest.
  const open = (l: BankLineIn) => !placed.has(l.id);
  const bucket = new Map<string, { ls: BankLineIn[]; rs: RecordIn[] }>();
  const keyOf = (x: { out: boolean; amount: number }) => `${x.out ? 'o' : 'i'}${cents(x.amount)}`;
  const wrongRefs = new Set([...wrong.values()].map(w => w.ref));
  for (const l of lines) if (open(l)) { const b = bucket.get(keyOf(l)) ?? { ls: [], rs: [] }; b.ls.push(l); bucket.set(keyOf(l), b); }
  for (const r of records) if (free(r) && !wrongRefs.has(r.ref)) bucket.get(keyOf(r))?.rs.push(r);
  for (const { ls, rs } of bucket.values()) {
    if (!rs.length) continue;
    const pick = bestPairs(ls.map(l => rs.map(r => costOf(l, r, known))));
    pick.forEach((j, i) => { if (j >= 0 && free(rs[j])) take(ls[i], rs[j], 'record', rs[j].parts?.length ? `One debit for ${rs[j].parts!.length} payments` : null); });
  }
  // One debit that paid several: two loans of one lender, or everything one manager takes.
  const families = new Map<string, RecordIn[]>();
  for (const r of records) if (r.out && r.family && !r.parts) families.set(r.family, [...(families.get(r.family) ?? []), r]);
  for (const l of lines) {
    if (!l.out || !open(l) || isPurchase(l)) continue;
    for (const rs of families.values()) {
      const could = rs.filter(r => free(r) && !wrongRefs.has(r.ref) && Math.abs(gapDays(l.date, r.date)) <= 12 && r.amount < l.amount && evidenceOf(l, r, known) && !l.notRefs?.includes(r.ref));
      if (could.length < 2 || (!telling(l.amount) && !could.some(r => evidenceOf(l, r, known) === 'named'))) continue;
      const found = subsetFor(cents(l.amount), could);
      if (!found) continue;
      found.forEach(r => used.add(r.ref));
      put(l, { group: found[0].group, what: [...new Set(found.map(r => r.what))].join(' + '), names: found[0].names, recorded: found[0].ref, how: 'record', note: `One debit for ${found.length} payments: ${found.map(r => usd(r.amount)).join(' + ')}` });
      break;
    }
  }
  // Named, and a few dollars off: a fee the payment was logged without, a figure rounded.
  for (const l of lines) {
    if (!l.out || !open(l) || l.ownerKind) continue;
    const near = records
      .filter(r => free(r) && r.out && !r.parts && r.group !== 'Credit cards' && !l.notRefs?.includes(r.ref) && !wrongRefs.has(r.ref) && !/^cash$|^credit_?card$/i.test(r.method ?? '')
        && Math.abs(r.amount - l.amount) <= Math.min(100, r.amount * 0.03) && gapDays(l.date, r.date) >= -7 && gapDays(l.date, r.date) <= 10 && evidenceOf(l, r, known) === 'named')
      .sort((a, b) => Math.abs(a.amount - l.amount) - Math.abs(b.amount - l.amount))[0];
    if (near) take(l, near, 'record', `Logged as ${usd(near.amount)} — the bank took ${usd(l.amount)}`);
  }

  // The owner's own accounts: out of one and into another. A transfer, or an amount two strangers would not share —
  // $500 sent to someone the day a tenant paid $500 is not one.
  const left = lines.filter(l => open(l) && !l.ownerKind);
  const moves = (l: BankLineIn) => TRANSFER.test(l.name) || /^TRANSFER_(IN|OUT)_(ACCOUNT_TRANSFER|SAVINGS)/.test(l.detailed ?? '');
  for (const o of left.filter(l => l.out)) {
    if (!open(o) || (!saysNothing(whatItIs(o)) && !moves(o)) || whatItIs(o).sub === 'Credit cards') continue;
    const twin = left
      .filter(i => !i.out && open(i) && i.accountId !== o.accountId && cents(i.amount) === cents(o.amount) && Math.abs(gapDays(i.date, o.date)) <= 3
        && (moves(o) || moves(i) || telling(o.amount)))
      .sort((a, b) => Math.abs(gapDays(a.date, o.date)) - Math.abs(gapDays(b.date, o.date)))[0];
    if (!twin) continue;
    put(o, { group: known.leftOut?.has(twin.accountId) ? TO_LEFT_OUT : BETWEEN, what: payeeName(o), recorded: null, how: 'pair' });
    put(twin, { group: known.leftOut?.has(o.accountId) ? FROM_LEFT_OUT : BETWEEN, what: payeeName(twin), recorded: null, how: 'pair' });
  }
  const credits = [...known.cardCredits];
  for (const o of left.filter(l => l.out && open(l) && !isPurchase(l))) {
    const w = whatItIs(o);
    if (w.sub !== 'Credit cards' && !saysNothing(w)) continue;
    const i = credits.findIndex(c => cents(c.amount) === cents(o.amount) && Math.abs(gapDays(c.date, o.date)) <= 5 && (w.sub === 'Credit cards' || telling(o.amount)));
    if (i < 0) continue;
    const c = credits.splice(i, 1)[0];
    put(o, { group: 'Credit cards', what: c.accountName, recorded: null, how: 'pair' });
  }

  for (const l of lines) {
    const p = placed.get(l.id);
    const learned = !l.ownerKind && !p ? known.learned?.get(payeeKey(l)) : undefined;
    // Said to be living costs before those were split up: which of them, the line's own words say.
    const vague = l.ownerKind === 'Living costs' ? groupFromWords(l, known).group : null;
    if (l.ownerKind && (!p || p.how === 'pair')) put(l, { group: vague && categoryOf(vague) === 'Living costs' ? vague : l.ownerKind, what: l.ownerNote || payeeName(l), recorded: null, how: 'you', names: [payeeName(l)] });
    else if (p) continue;
    else if (learned && isChoice(learned, l.out)) put(l, { group: learned, what: payeeName(l), recorded: null, how: 'learned' });
    else put(l, { ...groupFromWords(l, known), recorded: null, how: 'words' });
  }
  return { lines: lines.map(l => placed.get(l.id)!), used };
}

// ── Balances and totals ────────────────────────────────────────────────────

export interface AccountIn { id: string; name: string; balance: number | null; balanceOn: string | null }
export interface AccountTrail { id: string; name: string; start: number | null; end: number | null; in: number; out: number; balance: number | null; balanceOn: string | null; firstLine: string | null }

/**
 * Each account's balance at the start of the period and at its end, from the bank's balance on a day and the
 * posted lines between: start = balance − what moved from the first day through the balance's day.
 */
export function accountBalances(acct: AccountIn, lines: { date: string; amount: number; out: boolean }[], from: string, to: string): Pick<AccountTrail, 'start' | 'end' | 'in' | 'out'> {
  const net = (l: { amount: number; out: boolean }) => (l.out ? -l.amount : l.amount);
  const inPeriod = lines.filter(l => l.date >= from && l.date <= to);
  const moneyIn = r2(inPeriod.filter(l => !l.out).reduce((t, l) => t + l.amount, 0));
  const moneyOut = r2(inPeriod.filter(l => l.out).reduce((t, l) => t + l.amount, 0));
  if (acct.balance == null || !acct.balanceOn) return { start: null, end: null, in: moneyIn, out: moneyOut };
  const on = acct.balanceOn;
  const since = (d: string) => r2(lines.filter(l => l.date >= d && l.date <= on).reduce((t, l) => t + net(l), 0));
  const before = (d: string) => r2(lines.filter(l => l.date > on && l.date < d).reduce((t, l) => t + net(l), 0));
  // A balance taken before the period started (an account not synced lately) carries forward instead.
  const start = from <= on ? r2(acct.balance - since(from)) : r2(acct.balance + before(from));
  const afterTo = new Date(Date.parse(`${to}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
  const end = afterTo <= on ? r2(acct.balance - since(afterTo)) : r2(acct.balance + before(afterTo));
  return { start, end, in: moneyIn, out: moneyOut };
}

export interface TrailSummary {
  start: number | null;
  end: number | null;
  /** Into the accounts and out of them, leaving out money moved between them. */
  in: number;
  out: number;
  between: number;
  /** Money out that was spent (moves left out): what Sollux has a record of, and what it has not. */
  spent: number;
  outRecorded: number;
  outUnrecorded: number;
  toCash: number;
  fromCash: number;
  toLeftOut: number;
  fromLeftOut: number;
}

export function summarizeTrail(lines: TrailLine[], accounts: AccountTrail[]): TrailSummary {
  const sum = (xs: TrailLine[]) => r2(xs.reduce((t, l) => t + l.amount, 0));
  const outs = lines.filter(l => l.out && l.group !== BETWEEN);
  const ins = lines.filter(l => !l.out && l.group !== BETWEEN);
  const spent = outs.filter(l => l.kind !== 'move');
  const known = accounts.filter(a => a.start != null);
  return {
    start: known.length ? r2(known.reduce((t, a) => t + (a.start ?? 0), 0)) : null,
    end: known.length ? r2(known.reduce((t, a) => t + (a.end ?? 0), 0)) : null,
    in: sum(ins),
    out: sum(outs),
    between: sum(lines.filter(l => l.group === BETWEEN && l.out)),
    spent: sum(spent),
    outRecorded: sum(spent.filter(l => l.recorded != null)),
    outUnrecorded: sum(spent.filter(l => l.recorded == null)),
    toCash: sum(outs.filter(l => l.group === TO_CASH)),
    fromCash: sum(ins.filter(l => l.group === FROM_CASH)),
    toLeftOut: sum(outs.filter(l => l.group === TO_LEFT_OUT)),
    fromLeftOut: sum(ins.filter(l => l.group === FROM_LEFT_OUT)),
  };
}
