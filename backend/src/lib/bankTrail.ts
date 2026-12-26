/**
 * The bank check on Where it went: every line of the owner's checking and savings accounts over a period, each
 * matched to what Sollux has — the record it is (rent received, a loan or bill payment, a card payment, a property
 * tax payment, an expense, money sent to a project, other income), money moved between the owner's own accounts or
 * to and from cash and the apps — and the rest, with no record in Sollux, named from the bank's own words: a card
 * payment, a utility or insurer Sollux knows, Zelle to someone, a check written, a wire, cash taken out, shopping.
 * The balances are the bank's: each account's balance at the start is its balance now less what moved since, so
 * start + in − out = end holds to the cent, and what went out with no record is what the owner cannot account for.
 * Pure: services/bankTrail.ts gathers the lines, the records and the names.
 */
import { walletLineOf } from './walletLines';
import { REGULAR_ORDER, ONE_TIME_ORDER, type GroupTotal } from './moneyFlow';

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
}

/** A record in Sollux that money in or out of a bank account stands for. */
export interface RecordIn {
  ref: string;
  date: string;
  amount: number;
  out: boolean;
  /** The bank account it was paid from or into, when the record says. */
  accountId: string | null;
  group: string;
  kind: LineKind;
  what: string;
  /** Paid by check: the bank can take weeks to show it. */
  check?: boolean;
}

export interface DirectLink { refs: string[]; group: string; kind: LineKind; what: string }

export interface Known {
  /** Lines Sollux already tied to a record (the sync logged it, a deposit was recorded check by check, a pending item cleared on it). */
  direct: Map<string, DirectLink>;
  /** Bill accounts by provider, with the group their payments are. */
  bills: { name: string; group: string; kind: LineKind; what: string }[];
  lenders: { name: string; what: string }[];
  cards: { name: string; what: string }[];
  /** Words naming the places the owner's properties are in (their cities and counties): "Oceanside" in a card
   *  purchase's "…OCEANSIDE CA 12/18" is where the shop is, not the City of Oceanside's water bill. */
  places?: string[];
  /** What the owner said lines from a payee were, by `payeeKey`: the next line from them is the same. */
  learned?: Map<string, string>;
  /** The owner's card accounts' credits (a payment received), to pair with the bank side. */
  cardCredits: { id: string; accountId: string; accountName: string; date: string; amount: number }[];
}

export interface TrailLine extends BankLineIn {
  group: string;
  kind: LineKind;
  what: string;
  /** The Sollux record it is (or `linked` for one the sync tied without a record ref); null: not in Sollux. */
  recorded: string | null;
  /** How it was placed: a record of the amount and day, a link Sollux made, a pair of the owner's own accounts, the
   *  owner's word, what the owner said of another line from the same payee, or the bank's words. */
  how: 'record' | 'linked' | 'pair' | 'you' | 'learned' | 'words';
}

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const gapDays = (later: string, earlier: string) => Math.round((Date.parse(later) - Date.parse(earlier)) / DAY);

export const BETWEEN = 'Between your accounts';
export const TO_CASH = 'To your cash & apps';
export const FROM_CASH = 'From your cash & apps';
const MOVES = new Set([BETWEEN, TO_CASH, FROM_CASH]);
const REGULAR = new Set(REGULAR_ORDER);

/** What the owner can say a line was (the bank check's "What was it?"). */
export const OUT_CHOICES = [
  ...REGULAR_ORDER, ...ONE_TIME_ORDER, 'Sent to people', 'Sent abroad', 'Checks written', 'Living costs', 'Income & other taxes', 'Bank fees',
  BETWEEN, TO_CASH,
];
export const IN_CHOICES = ['Rent', 'Paid-back utilities', 'Other income', 'Loan money in', 'Refunds', 'Interest', BETWEEN, FROM_CASH];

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

/** A card purchase's place and date ("…OCEANSIDE CA 12/18", "…OCEANSIDE CA 239442 12/18") taken off: it says where the shop is, not who was paid. */
export function stripLocation(name: string): string {
  return name.replace(/\s+[\w'.-]+\s+(?:A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])\s+(?:\S+\s+)?\d{1,2}\/\d{1,2}\b.*$/, '').trim();
}

/**
 * How well a Sollux name fits a bank line's words: 0 none, higher better. A word the line cut short counts ("TERRAC" is
 * "Terrace"), and so does bank shorthand. A place's name alone is never enough: "City of Oceanside" needs "city" (or
 * the bills' words) beside "Oceanside", "San Diego Gas & Electric" needs "gas" or "electric", "Imperial Irrigation
 * District" needs "irrigation" — so a shop in Oceanside, or a payment to Imperial County, is not the water bill.
 */
export function nameFit(name: string, lineText: string, places: Set<string> = new Set()): number {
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

/**
 * Who a line paid, as a key: the same payee's lines share it whatever their dates and reference numbers ("Zelle
 * payment to Sam R 8KX2…" and "…9QF1…" are one), so what the owner says of one line is said of the next.
 */
export function payeeKey(l: { name: string; merchant: string | null }): string {
  const useMerchant = l.merchant && l.merchant.length > 4 && !PEOPLE.test(l.merchant) && !PEOPLE.test(l.name);
  return tokens(stripLocation(useMerchant ? l.merchant! : l.name)).filter(t => !/\d/.test(t)).join(' ').slice(0, 48);
}

// ── The bank's words ───────────────────────────────────────────────────────

const CARD_ISSUER = /\b(chase|amex|american express|citi|citibank|capital one|cap one|capone|discover|barclay|barclays|synchrony|apple card|goldman|bank of america|bk of amer|boa|us bank|usaa|navy federal|credit one|mission lane|bilt|wells fargo)\b/i;
const CARD_PAY = /\b(card|crd|cc|epay|e-payment|autopay|payment|pymt|pmt|thank you)\b/i;
const LOAN_WORDS = /\b(mortgage|mtg|loan|servicing|mr\.? cooper|rocket|nationstar|pennymac|freedom mortgage|newrez|shellpoint|nelnet|mohela|navient|lakeview|carrington|loancare)\b/i;
const INSURER = /\b(insur\w*|geico|state farm|allstate|progressive|farmers|safeco|bamboo|liberty mutual|travelers|nationwide|fair plan|amtrust|ipfs|premium fin\w*)\b/i;
const UTILITY = /\b(sdg ?& ?e|sdge|socalgas|so cal gas|edison|sce|pg&e|pge|irrigation|waste|republic services|edco|sewer|utilit\w*|water)\b/i;
const PHONE = /\b(t-?mobile|at ?& ?t|att\b|verizon|cox|spectrum|comcast|xfinity|frontier|sprint|mint mobile|visible)\b/i;
const PEOPLE = /\b(zelle|venmo|cash ?app|square cash|paypal|apple cash)\b/i;
const ABROAD = /\b(taptap|tap tap|remitly|wise|transferwise|western union|xoom|worldremit|moneygram|bkash|sendwave|ria money)\b/i;
const WIRE = /\b(wire|fedwire|swift)\b/i;
const CHECK = /^(check|chk)\b|\bcheck\s*#?\s*\d|\bchk\s*#?\s*\d|\bcheck paid\b/i;
const TRANSFER = /\b(transfer|xfer|trnsfr|tfr|online banking)\b/i;
const FEE = /\b(fee|overdraft|nsf|service charge|maint\w* charge)\b/i;
const MATERIALS = /\b(home depot|homedepot|lowe'?s|ace hardware|menards|harbor freight|floor ?& ?decor|ferguson|sherwin|orchard supply)\b/i;
const COUNTY_TAX = /\b(tax coll\w*|treasurer|ttc|property tax|secured tax|county tax)\b/i;
// A payment to a county (not its water district): for an owner of property, the property tax.
const COUNTY = /\b(county|cnty)\b|\bcounty of\b/i;
const NOT_TAX = /\b(clerk|recorder|court|jail|animal|library|parks?|dmv|sheriff|landfill|transit)\b/i;
// A shop, a restaurant, fuel: what Plaid's own category or the shop's name says is a purchase.
const MERCHANT_CATEGORIES = new Set(['FOOD_AND_DRINK', 'GENERAL_MERCHANDISE', 'TRANSPORTATION', 'TRAVEL', 'MEDICAL', 'PERSONAL_CARE', 'ENTERTAINMENT', 'HOME_IMPROVEMENT']);
const SHOP = /(\btst\*|\bsq ?\*|\btoast\b|\bfuel\b|gas station|\bchevron\b|\bshell\b|\barco\b|\bexxon\b|\bmobil\b|circle k|7-?eleven|\brestaurant|\bcafe\b|coffee|starbucks|mcdonald|\btaco|pizza|burger|\bgrill\b|\bbar\b|\bdiner\b|\bbeach club\b|\bmarket\b|costco|walmart|\btarget\b|amazon|\bamzn\b|\bcvs\b|walgreens|\buber\b|\blyft\b|doordash|grubhub|instacart|trader joe|\bvons\b|ralphs|albertsons|safeway|smart ?& ?final|in-n-out|chipotle|subway|netflix|spotify|apple\.com|google \*|dollar tree|\bross\b|\btjmaxx\b|marshalls)/i;
// A card purchase: the shop's place and date at the end, or the bank saying so.
const PURCHASE = /\s(?:A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])\s+(?:\S+\s+)?\d{1,2}\/\d{1,2}\b|purchase authorized|pos purchase|debit card purchase|checkcard|card purchase/i;
const BILL_PAY = /\b(online ?pay|bill ?pay|web ?pay|e-?pay|auto ?pay|ach pmt|ach debit)\b/i;
const OTHER_TAX = /\b(irs|usataxpymt|franchise tax|ftb|state tax|tax pymt|tax payment)\b/i;
const REFUND = /\b(refund|reversal|returned|rebate|credit adj\w*|cash ?back|chargeback)\b/i;
const INTEREST = /\binterest\b/i;
const DEPOSIT = /\b(deposit|mobile dep|remote dep|dep id|branch dep)\b/i;

/** Where a line with no record goes, from the owner's names (bill accounts, lenders, cards) and then the bank's words. */
export function groupFromWords(l: BankLineIn, known: Pick<Known, 'bills' | 'lenders' | 'cards' | 'places'>): { group: string; what: string } {
  const text = `${l.name} ${l.merchant ?? ''}`.trim();
  // Who was paid: Plaid's own merchant name and the bank's words without the shop's place and date.
  const who = `${l.merchant ?? ''} ${stripLocation(l.name)}`.trim();
  const places = new Set((known.places ?? []).flatMap(tokens).filter(w => w.length >= 3));
  const d = l.detailed ?? '';
  const p = l.category ?? '';
  const display = l.merchant || l.name;
  const wallet = walletLineOf({ name: text, amount: l.out ? l.amount : -l.amount, category: d || null });
  if (l.out) {
    if (wallet) return { group: TO_CASH, what: wallet.kind === 'CASH_WITHDRAWAL' ? 'Cash taken out' : `To ${wallet.wallet.replace('_', ' ').toLowerCase()}` };
    // A purchase at a shop is matched to a bill account, lender or card only by a strong fit of the name.
    const shop = MERCHANT_CATEGORIES.has(p) || SHOP.test(text);
    const strong = (f: { score: number } | null) => !!f && (!shop || f.score >= 2.5);
    const card = bestFit(known.cards, who, places);
    if (card && strong(card) && CARD_PAY.test(text)) return { group: 'Credit cards', what: card.item.what };
    const bill = bestFit(known.bills, who, places);
    if (bill && strong(bill)) return { group: bill.item.group, what: bill.item.what };
    const lender = bestFit(known.lenders, who, places);
    if (lender && strong(lender)) return { group: 'Mortgages & loans', what: lender.item.what };
    if (d === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' || (CARD_ISSUER.test(text) && CARD_PAY.test(text) && !LOAN_WORDS.test(text))) return { group: 'Credit cards', what: display };
    if (p === 'LOAN_PAYMENTS' || LOAN_WORDS.test(text)) return { group: 'Mortgages & loans', what: display };
    if (d === 'GENERAL_SERVICES_INSURANCE' || INSURER.test(text)) return { group: 'Insurance', what: display };
    if (COUNTY_TAX.test(text) || (COUNTY.test(who) && !UTILITY.test(who) && !NOT_TAX.test(who) && !shop)) return { group: 'Property tax', what: display };
    if (d === 'RENT_AND_UTILITIES_TELEPHONE' || d === 'RENT_AND_UTILITIES_INTERNET_AND_CABLE' || PHONE.test(who)) return { group: 'Phone & internet', what: display };
    if ((p === 'RENT_AND_UTILITIES' && d !== 'RENT_AND_UTILITIES_RENT') || (UTILITY.test(who) && !shop)) return { group: 'Utilities', what: display };
    if (d === 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT' || OTHER_TAX.test(text)) return { group: 'Income & other taxes', what: display };
    if (ABROAD.test(text)) return { group: 'Sent abroad', what: display };
    if (PEOPLE.test(text)) return { group: 'Sent to people', what: display };
    if (WIRE.test(text)) return { group: 'Sent to people', what: `Wire — ${display}` };
    if (l.check || CHECK.test(text)) return { group: 'Checks written', what: l.check ? `Check #${l.check}` : display };
    if (p === 'BANK_FEES' || FEE.test(text)) return { group: 'Bank fees', what: display };
    if (p === 'HOME_IMPROVEMENT' || MATERIALS.test(text)) return { group: 'Materials & supplies', what: display };
    if (shop || PURCHASE.test(l.name)) return { group: 'Living costs', what: display };
    if (p === 'TRANSFER_OUT' || TRANSFER.test(text)) return { group: 'Transfers out', what: display };
    if (BILL_PAY.test(text)) return { group: 'Other bills', what: display };
    if (['GENERAL_SERVICES', 'RENT_AND_UTILITIES'].includes(p)) return { group: 'Living costs', what: display };
    return { group: 'Other spending', what: display };
  }
  if (wallet) return { group: FROM_CASH, what: wallet.kind === 'CASH_DEPOSIT' ? 'Cash deposited' : `From ${wallet.wallet.replace('_', ' ').toLowerCase()}` };
  if (d === 'INCOME_INTEREST_EARNED' || INTEREST.test(text)) return { group: 'Interest', what: display };
  if (REFUND.test(text)) return { group: 'Refunds', what: display };
  if (d === 'TRANSFER_IN_CASH_ADVANCES_AND_LOANS') return { group: 'Loan money in', what: display };
  if (PEOPLE.test(text)) return { group: 'Zelle & apps in', what: display };
  if (p === 'TRANSFER_IN' || TRANSFER.test(text) || WIRE.test(text)) return { group: 'Transfers in', what: display };
  if (DEPOSIT.test(text) || l.check) return { group: 'Deposits', what: display };
  if (p === 'INCOME') return { group: 'Income', what: display };
  return { group: 'Other money in', what: display };
}

// ── Matching ───────────────────────────────────────────────────────────────

/**
 * Each line placed: first what Sollux already tied to it, then the record of the same amount and direction it
 * stands for (the day the bank took it from three days before the record to a week after — 45 days for a check —
 * on the same account when the record says which; closest first), then the owner's own accounts paired (out of one,
 * into another, the same amount within three days; a payment into one of their card accounts is a card payment),
 * then the owner's word for it, then the bank's words. Returns the lines and the records they used.
 */
export function placeLines(lines: BankLineIn[], records: RecordIn[], known: Known): { lines: TrailLine[]; used: Set<string> } {
  const used = new Set<string>();
  const byRef = new Map(records.map(r => [r.ref, r]));
  const placed = new Map<string, TrailLine>();
  const put = (l: BankLineIn, x: Omit<TrailLine, keyof BankLineIn>) => placed.set(l.id, { ...l, ...x });

  for (const l of lines) {
    const link = known.direct.get(l.id);
    if (!link) continue;
    const rec = link.refs.map(r => byRef.get(r)).find(Boolean);
    for (const r of link.refs) used.add(r);
    put(l, { group: rec?.group ?? link.group, kind: rec?.kind ?? link.kind, what: rec?.what ?? link.what, recorded: link.refs[0] ?? 'linked', how: 'linked' });
  }

  // Records: every candidate pair, closest first, each line and record used once.
  const pairs: { l: BankLineIn; r: RecordIn; score: number }[] = [];
  for (const l of lines) {
    if (placed.has(l.id)) continue;
    for (const r of records) {
      if (used.has(r.ref) || r.out !== l.out || Math.abs(r.amount - l.amount) > 0.005) continue;
      if (r.accountId && r.accountId !== l.accountId) continue;
      const g = gapDays(l.date, r.date);
      if (g < -3 || g > (r.check ? 45 : 7)) continue;
      pairs.push({ l, r, score: Math.abs(g) + (r.accountId ? 0 : 0.5) });
    }
  }
  pairs.sort((a, b) => a.score - b.score);
  for (const { l, r } of pairs) {
    if (placed.has(l.id) || used.has(r.ref)) continue;
    used.add(r.ref);
    put(l, { group: r.group, kind: r.kind, what: r.what, recorded: r.ref, how: 'record' });
  }

  // The owner's own accounts: out of one and into another.
  const open = lines.filter(l => !placed.has(l.id) && !l.ownerKind);
  for (const o of open.filter(l => l.out)) {
    if (placed.has(o.id)) continue;
    const twin = open
      .filter(i => !i.out && !placed.has(i.id) && i.accountId !== o.accountId && Math.abs(i.amount - o.amount) <= 0.005 && Math.abs(gapDays(i.date, o.date)) <= 3)
      .sort((a, b) => Math.abs(gapDays(a.date, o.date)) - Math.abs(gapDays(b.date, o.date)))[0];
    if (twin) {
      put(o, { group: BETWEEN, kind: 'move', what: o.merchant || o.name, recorded: null, how: 'pair' });
      put(twin, { group: BETWEEN, kind: 'move', what: twin.merchant || twin.name, recorded: null, how: 'pair' });
    }
  }
  const credits = [...known.cardCredits];
  for (const o of open.filter(l => l.out && !placed.has(l.id))) {
    const i = credits.findIndex(c => Math.abs(c.amount - o.amount) <= 0.005 && Math.abs(gapDays(c.date, o.date)) <= 5);
    if (i < 0) continue;
    const c = credits.splice(i, 1)[0];
    put(o, { group: 'Credit cards', kind: 'regular', what: c.accountName, recorded: null, how: 'pair' });
  }

  const out: TrailLine[] = [];
  for (const l of lines) {
    const p = placed.get(l.id);
    const learned = !l.ownerKind && !p ? known.learned?.get(payeeKey(l)) : undefined;
    if (l.ownerKind && (!p || p.how === 'pair' || p.how === 'words')) {
      out.push({ ...l, group: l.ownerKind, kind: kindOfGroup(l.ownerKind, l.out), what: l.ownerNote || l.merchant || l.name, recorded: null, how: 'you' });
    } else if (p) out.push(p);
    else if (learned && (l.out ? OUT_CHOICES : IN_CHOICES).includes(learned)) {
      out.push({ ...l, group: learned, kind: kindOfGroup(learned, l.out), what: l.merchant || l.name, recorded: null, how: 'learned' });
    } else {
      const w = groupFromWords(l, known);
      out.push({ ...l, group: w.group, kind: kindOfGroup(w.group, l.out), what: w.what, recorded: null, how: 'words' });
    }
  }
  return { lines: out, used };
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

function totals(rows: TrailLine[], order: string[] = []): GroupTotal[] {
  const by = new Map<string, GroupTotal>();
  for (const r of rows) {
    const g = by.get(r.group) ?? { group: r.group, total: 0, count: 0 };
    g.total = r2(g.total + r.amount); g.count++;
    by.set(r.group, g);
  }
  const rank = (g: string) => { const i = order.indexOf(g); return i < 0 ? order.length : i; };
  return [...by.values()].sort((a, b) => b.total - a.total || rank(a.group) - rank(b.group));
}

export interface TrailSummary {
  start: number | null;
  end: number | null;
  /** Into the accounts and out of them, leaving out money moved between them. */
  in: number;
  out: number;
  between: number;
  outRecorded: { total: number; groups: GroupTotal[] };
  outUnrecorded: { total: number; groups: GroupTotal[] };
  inRecorded: { total: number; groups: GroupTotal[] };
  inUnrecorded: { total: number; groups: GroupTotal[] };
  toCash: number;
  fromCash: number;
}

export function summarizeTrail(lines: TrailLine[], accounts: AccountTrail[]): TrailSummary {
  const sum = (xs: TrailLine[]) => r2(xs.reduce((t, l) => t + l.amount, 0));
  const between = lines.filter(l => l.group === BETWEEN);
  const outs = lines.filter(l => l.out && l.group !== BETWEEN);
  const ins = lines.filter(l => !l.out && l.group !== BETWEEN);
  const spent = outs.filter(l => l.kind !== 'move');
  const came = ins.filter(l => l.kind !== 'move');
  const recorded = (l: TrailLine) => l.recorded != null;
  const pack = (xs: TrailLine[]) => ({ total: sum(xs), groups: totals(xs, [...REGULAR_ORDER, ...ONE_TIME_ORDER]) });
  const known = accounts.filter(a => a.start != null);
  return {
    start: known.length ? r2(known.reduce((t, a) => t + (a.start ?? 0), 0)) : null,
    end: known.length ? r2(known.reduce((t, a) => t + (a.end ?? 0), 0)) : null,
    in: sum(ins),
    out: sum(outs),
    between: r2(sum(between.filter(l => l.out))),
    outRecorded: pack(spent.filter(recorded)),
    outUnrecorded: pack(spent.filter(l => !recorded(l))),
    inRecorded: pack(came.filter(recorded)),
    inUnrecorded: pack(came.filter(l => !recorded(l))),
    toCash: sum(outs.filter(l => l.group === TO_CASH)),
    fromCash: sum(ins.filter(l => l.group === FROM_CASH)),
  };
}
