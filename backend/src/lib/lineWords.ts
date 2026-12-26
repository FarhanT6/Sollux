/**
 * What a bank line says it is, from its own words: a purchase with a debit card, a payment to a credit card, Zelle to
 * someone, a check, a utility, an insurer, coffee — with the payee's name read out of the bank's wording. Used by the
 * bank check (lib/bankTrail.ts), and before a debit is taken for a loan payment or a pending item
 * (services/loanPaymentMatcher.ts, services/pendingMoney.ts): those went by the amount alone, so a $500 purchase at a
 * hardware store was logged as the $500 loan payment. Pure.
 */
import { categoryOf, insuranceSub } from './spendCategories';

export interface LineText { name: string; merchant?: string | null; category?: string | null; detailed?: string | null; check?: string | null }

const STATE = '(?:A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])';

// ── The payee ──────────────────────────────────────────────────────────────

/** A card purchase's place, date and numbers taken off ("…OCEANSIDE CA 12/18", "…SAN DIEGO CA S58635… CARD 3801"): where the shop is, not who was paid. */
export function stripLocation(name: string): string {
  return name
    .replace(/^(?:recurring )?(?:purchase|payment|money transfer|bill payment)s? authorized on \d{1,2}\/\d{1,2}\s+/i, '')
    .replace(new RegExp(`\\s+[\\w'.-]+\\s+${STATE}\\s+(?:\\S+\\s+)?\\d{1,2}\\/\\d{1,2}\\b.*$`), '')
    .replace(new RegExp(`(?:\\s+[\\w'.-]+)?\\s+${STATE}\\s+[SP]\\d{6,}\\b.*$`), '')
    .replace(/\s+card\s+\d{4}\s*$/i, '')
    .trim();
}

const P2P = /\b(zelle|venmo|cash ?app|square cash|paypal|apple cash)\b/i;
const titled = (s: string) => (/[a-z]/.test(s) ? s : s.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase())).replace(/\s+/g, ' ').trim();

/** Who the line paid (or who paid), as a person would write it: "Zelle to Sam", "Rewards Visa Card ····7228", "TapTap Send". */
export function payeeName(l: LineText): string {
  const n = l.name;
  const zelle = /zelle\s+(?:payment\s+|transfer\s+)?(to|from)\s+(.+?)(?=\s+on\s+\d|\s+ref\b|\s+\S*\d\S*|$)/i.exec(n);
  if (zelle) return `Zelle ${zelle[1].toLowerCase()} ${titled(zelle[2])}`;
  const toCard = /\bto\s+(.+?\bcard)\s+x*(\d{4})\b/i.exec(n);
  if (toCard) return `${titled(toCard[1])} ····${toCard[2]}`;
  const cashApp = /cash app\*\s*(.+)/i.exec(stripLocation(n));
  if (cashApp) return `Cash App to ${titled(cashApp[1])}`;
  if (isCheckLine(l)) {
    const no = l.check || /\b(?:check|chk)\s*#?\s*(\d{2,6})\b/i.exec(n)?.[1];
    return no ? `Check #${no.replace(/^0+/, '')}` : 'Check (no number from the bank)';
  }
  const pp = /paypal purchase\s+\d+\s+(\S+)/i.exec(n);
  if (pp && (!l.merchant || P2P.test(l.merchant))) return `${titled(pp[1])} (PayPal)`;
  if (l.merchant && !(P2P.test(n) && !pp)) return l.merchant;
  if (/\birs\b|usataxpymt/i.test(n)) return 'IRS';
  const bare = stripLocation(n).replace(/\s+(?:ppd|ccd|web|tel) id:.*$/i, '').replace(/\s+us$/i, '');
  return titled(bare) || n;
}

const tokens = (s: string) => s.toLowerCase().replace(/&/g, '').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);

/** Who a line paid, as a key: the same payee's lines share it whatever their dates and reference numbers. */
export function payeeKey(l: LineText): string {
  return tokens(payeeName(l)).filter(t => !/\d/.test(t)).join(' ').slice(0, 48);
}

/**
 * A payee paid for different things: a store that sells everything, an app that sends to anyone, a check with no name.
 * What the owner says of one line is not taken for the next unless they say so.
 */
export function mixedPayee(l: LineText): boolean {
  const key = payeeKey(l);
  if (!key || isCheckLine(l) || ABROAD.test(l.name) || TRANSFER.test(key)) return true;
  if (/^(paypal|venmo|cash app|square cash|apple cash|check)\b/.test(key) && !/ to /.test(` ${key} `)) return true;
  return /\b(amazon|amzn|walmart|costco|target|ebay|sams club|paypal)\b/.test(key);
}

// ── What it is ─────────────────────────────────────────────────────────────

const ISSUER = /\b(chase|amex|american express|citi|citibank|citi card\w*|capital one|cap one|capone|discover|barclays?|barclaycard|synchrony|apple ?card|goldman|bank of america|bk of amer\w*|us bank|usaa|navy federal|credit one|mission lane|bilt|wells fargo|macy'?s|nordstrom|best buy|home depot|lowe'?s)\b/i;
const PAID = /\b(payment|paymt|pymt|pmt|epay|e-payment|autopay|auto ?pay|crcardpmt|thank you)\b/i;
/** The words a card payment comes with, whoever issued it: the processors, "to … Visa card ····1234". */
const CARD_WORDS = /\bto\b.{0,60}\b(?:visa|mastercard|amex|credit card|card)\b\s*x*\d{0,4}|citictp|\bsyncb\b|\bcomenity\b|\bcardmember serv|\bcredit crd\b|\bcrcardpmt\b|\bcard ?(?:pmt|pymt|payment)\b|gsbank/i;
const LOAN = /\b(mortgage|mtge?|loans?|servicing|mr\.? cooper|rocket mtg|nationstar|pennymac|newrez|shellpoint|lakeview|carrington|loancare)\b/i;
const STUDENT = /\b(student l(?:oa)?ns?|dept\.? (?:of )?education|department of education|mohela|nelnet|navient|aidvantage|edfinancial|great lakes ed\w*)\b/i;
const INSURER = /\b(insur\w*|ins prem\w*|geico|state farm|allstate|progressive|farmers ins\w*|safeco|bamboo|liberty mutual|travelers|nationwide|fair plan|amtrust|ipfs|premium fin\w*|blue ?shield|blue ?cross|anthem|kaiser|aetna|cigna|covered california|molina|united ?health\w*)\b/i;
const COUNTY_TAX = /\b(tax coll\w*|treasurer|ttc|property tax|secured tax|county tax)\b/i;
const COUNTY = /\b(county|cnty)\b/i;
const NOT_TAX = /\b(clerk|recorder|court|jail|animal|library|parks?|dmv|sheriff|landfill|transit)\b/i;
const PHONE = /\b(t-?mobile|at ?& ?t|att|verizon|cox|spectrum|comcast|xfinity|frontier comm\w*|mint mobile|visible|cricket|metropcs)\b/i;
const UTILITY_NAME = /\b(sdg ?& ?e|sdge|socalgas|so cal gas|edison|pg&e|pge|republic services|edco|waste management)\b/i;
const UTILITY_WORD = /\b(irrigation|waste|sewer|utilit\w*|water)\b/i;
const HOA = /\b(hoa|homeowners? ass\w*|condo\w* ass\w*|community ass\w*|owners ass\w*)\b/i;
const OTHER_TAX = /\b(irs|usataxpymt|franchise tax|ftb|state tax|tax pymt|tax payment)\b/i;
export const ABROAD = /\b(taptap|tap tap|remitly|wise|transferwise|western union|xoom|worldremit|moneygram|bkash|sendwave|ria money)\b/i;
const INVEST = /\b(kalshi|polymarket\w*|coinbase|robinhood|fanduel|draftkings|prizepicks|kraken|gemini|webull|e-?trade|schwab|fidelity|acorns|stash|crypto\w*)\b/i;
const WIRE = /\b(wire|fedwire|swift)\b/i;
const CHECK_LINE = /^(?:check|chk)\b|\b(?:check|chk)\s*#\s*\d|\bcheck\s+\d|\b(?:deposited or )?cashed check\b|\bcheck paid\b|\bsubstitute check\b/i;
export const TRANSFER = /\b(transfer|xfer|trnsfr|tfr|online banking)\b/i;
const FEE = /\b(fee|overdraft|nsf|service charge|maint\w* charge)\b/i;
const MATERIALS = /\b(home depot|homedepot|lowe'?s|ace hardware|menards|harbor freight|floor ?& ?decor|ferguson|sherwin|dixieline|lumber|hardware)\b/i;
// A company taking its money from the account (PPD, CCD) is a bill, not something bought.
const BILL_PAY = /\b(?:ppd|ccd) id\b|\b(online ?pay\w*|bill ?pay|web ?pay|e-?pay|auto ?pay|ach pmt|ach debit)\b/i;
/** A purchase with a debit card: the bank says so, or the line ends with the shop's place and date. */
const PURCHASE = new RegExp(`\\bpurchase\\b.{0,20}\\bauthorized\\b|\\bpos (?:purchase|debit)\\b|debit card purchase|\\bcheckcard\\b|\\bcard purchase\\b|\\bpaypal purchase\\b|\\s${STATE}\\s+(?:\\S+\\s+)?\\d{1,2}\\/\\d{1,2}\\b|\\bcard \\d{4}\\s*$`, 'i');

// Everyday spending, by the shop's name, then by Plaid's own category.
const LIVING: [RegExp, string][] = [
  [/\b(patreon|netflix|spotify|hulu|disney ?\+?|disneyplus|youtube|itunes|icloud|instant ?ink|adobe|microsoft|msft|prime video|amazon prime|audible|openai|chatgpt|claude\.ai|anthropic|dropbox|linkedin|peacock|paramount|hbo|sirius\w*|nytimes|substack|canva|playstation|xbox|nintendo|squarespace|godaddy|membership|subscription)\b|apple\.com|google \*/i, 'Subscriptions'],
  [INVEST, 'Investing & betting apps'],
  [/\b(amazon|amzn|ebay|etsy|temu|shein|aliexpress)\b/i, 'Amazon & online shopping'],
  [/parking|smartpark\w*|parkmobile|\bspplus\b|\btolls?\b|fastrak|\buber(?! ?eats)\b|\blyft\b|metrolink|\btransit\b|\bnctd\b|amtrak/i, 'Parking, tolls & rides'],
  [/\bfuel\b|gas station|\b(chevron|shell|arco|exxon\w*|mobil|circle k|valero|speedway|sinclair|costco gas|conoco|texaco)\b|7-?eleven/i, 'Gas'],
  [/coffee|\bcaf[eé]\b|starbucks|dutch bros|peet'?s|philz|\bboba\b|espresso|\btea (?:house|bar|shop)\b/i, 'Coffee'],
  [/trader joe|\b(vons|ralphs|albertsons|safeway|sprouts|aldi|kroger|northgate|costco|supermarket|grocer\w*|h ?mart|99 ranch|winco|food ?4 ?less)\b|whole foods|smart ?& ?final|stater bro|sams club/i, 'Groceries'],
  [/\btst\*|\buep\*|restaurant|\b(grill|thai|pho|kebab\w*|kabob\w*|taco\w*|tacos|pizza\w*|burger\w*|sushi|ramen|kitchen|diner|bbq|wings?|eatery|bistro|bakery|donuts?|cantina|bar|halal|deli|noodle\w*|chipotle|subway|mcdonald'?s|wendy'?s|popeyes|kfc|panda express|jack in the box|chick-?fil-?a|doordash|grubhub|postmates)\b|uber ?eats|in-n-out|beach club/i, 'Restaurants & takeout'],
  [/\b(cvs|walgreens|rite aid|pharmacy|dental|dentist|clinic|hospital|medical|optometr\w*|urgent care|labcorp|quest diag\w*|salon|barber\w*|nails?|spa|gym|fitness|dry clean\w*|laundr\w*)\b/i, 'Health & personal care'],
  [/\b(walmart|wal-mart|wm supercenter|target|marshalls|tj ?maxx|ross|macy'?s|kohl'?s|old navy|h&m|zara|nordstrom|burlington|thrift|goodwill|dollar tree|big lots|five below|best buy|ikea|nike|adidas|uniqlo|jcpenney)\b/i, 'Shopping & clothes'],
  [/\b(car wash|autozone|o'?reilly auto|jiffy|pep boys|tires?|smog|dmv|auto (?:repair|parts|service))\b/i, 'Car'],
  [/\b(airlines?|southwest air|hotel|marriott|hilton|airbnb|expedia|booking\.com|rental car|hertz|cinema\w*|theat(?:er|re)s?|amc|regal|ticketmaster|stubhub|bowling|golf|museum|zoo)\b/i, 'Fun & travel'],
  [/\b(donation|church|mosque|masjid|zakat|charity|gofundme|launchgood|red cross)\b/i, 'Gifts & donations'],
  [/\b(fedex|ups store|usps|staples|office depot|officemax|kinko'?s|printing|post office)\b/i, 'Printing & shipping'],
];
const PLAID: [RegExp, string][] = [
  [/^FOOD_AND_DRINK_COFFEE/, 'Coffee'], [/^FOOD_AND_DRINK_GROCERIES/, 'Groceries'], [/^FOOD_AND_DRINK/, 'Restaurants & takeout'],
  [/^TRANSPORTATION_GAS/, 'Gas'], [/^TRANSPORTATION/, 'Parking, tolls & rides'], [/^GENERAL_SERVICES_AUTOMOTIVE/, 'Car'],
  [/^GENERAL_MERCHANDISE_ONLINE/, 'Amazon & online shopping'], [/^GENERAL_MERCHANDISE_OFFICE|^GENERAL_SERVICES_POSTAGE/, 'Printing & shipping'],
  [/^GENERAL_MERCHANDISE/, 'Shopping & clothes'], [/^ENTERTAINMENT_(TV|MUSIC)/, 'Subscriptions'], [/^ENTERTAINMENT_CASINOS/, 'Investing & betting apps'],
  [/^ENTERTAINMENT|^TRAVEL/, 'Fun & travel'], [/^MEDICAL|^PERSONAL_CARE/, 'Health & personal care'], [/^GOVERNMENT_AND_NON_PROFIT_DONATIONS/, 'Gifts & donations'],
  [/^HOME_IMPROVEMENT/, 'Materials & supplies'], [/^GENERAL_SERVICES_CONSULTING_AND_LEGAL/, 'Legal, permits & fines'],
  [/^TRANSFER_OUT_INVESTMENT/, 'Investing & betting apps'],
];

export function isCheckLine(l: LineText): boolean {
  return (!!l.check || CHECK_LINE.test(l.name)) && !PURCHASE.test(l.name) && !P2P.test(l.name);
}
export const isPurchase = (l: LineText) => PURCHASE.test(l.name);
export const isPerson = (l: LineText) => P2P.test(l.name) && !/paypal purchase/i.test(l.name);

export interface LineIs {
  sub: string;
  /** Its own words say so; false when only Plaid's category does, or nothing does. */
  sure: boolean;
}

/** What money out was for, by the line's words, then Plaid's category. */
export function whatItIs(l: LineText): LineIs {
  const text = `${l.name} ${l.merchant ?? ''}`.trim();
  const who = `${l.merchant ?? ''} ${stripLocation(l.name)}`.trim();
  const d = l.detailed ?? '';
  const p = l.category ?? '';
  const yes = (sub: string): LineIs => ({ sub, sure: true });
  const maybe = (sub: string): LineIs => ({ sub, sure: false });
  const bought = PURCHASE.test(l.name);
  const person = isPerson(l);

  if (!bought && !person) {
    if (CARD_WORDS.test(text) || (ISSUER.test(text) && PAID.test(text) && !LOAN.test(text))) return yes('Credit cards');
    if (d === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') return maybe('Credit cards');
  }
  if (STUDENT.test(text)) return yes('Student loans');
  if (LOAN.test(who) && !person) return yes('Mortgages & loans');
  if (INSURER.test(who)) return yes(insuranceSub(who));
  if (HOA.test(who)) return yes('HOA');
  if (!bought && !person && (COUNTY_TAX.test(text) || (COUNTY.test(who) && !UTILITY_WORD.test(who) && !NOT_TAX.test(who)))) return yes('Property tax');
  if (PHONE.test(who)) return yes('Phone & internet');
  if (UTILITY_NAME.test(who) || (!bought && !person && UTILITY_WORD.test(who))) return yes('Utilities');
  if (!person && OTHER_TAX.test(text)) return yes('Income & other taxes');
  if (ABROAD.test(text)) return yes('Sent abroad, not sorted');
  if (person) return yes('Sent to people');
  if (MATERIALS.test(who)) return yes('Materials & supplies');
  for (const [re, sub] of LIVING) if (re.test(who)) return yes(sub);
  if (!bought && WIRE.test(text)) return yes('Sent to people');
  if (isCheckLine(l)) return yes('Checks written');
  if (!bought && (p === 'BANK_FEES' || FEE.test(text))) return yes('Bank fees');

  if (d === 'LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT') return maybe('Student loans');
  if (d === 'LOAN_PAYMENTS_CAR_PAYMENT') return maybe('Car loans');
  if (p === 'LOAN_PAYMENTS') return maybe('Mortgages & loans');
  if (d === 'GENERAL_SERVICES_INSURANCE') return maybe(insuranceSub(who));
  if (/^RENT_AND_UTILITIES_(TELEPHONE|INTERNET)/.test(d)) return maybe('Phone & internet');
  if (p === 'RENT_AND_UTILITIES') return maybe(d === 'RENT_AND_UTILITIES_RENT' ? 'Other bills' : 'Utilities');
  if (d === 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT') return maybe('Income & other taxes');
  for (const [re, sub] of PLAID) if (re.test(d || p)) return maybe(sub);
  if (/paypal purchase/i.test(l.name)) return maybe('Amazon & online shopping');
  if (bought) return maybe('Miscellaneous');
  if (p === 'TRANSFER_OUT' || TRANSFER.test(text)) return maybe('Transfers out');
  if (BILL_PAY.test(text)) return maybe('Other bills');
  if (p === 'GENERAL_SERVICES') return maybe('Miscellaneous');
  return maybe('Other spending');
}

/** Lines that do not say what they paid for: a check, Zelle to someone, a transfer, an unnamed debit. */
const OPEN = new Set(['Checks written', 'Sent to people', 'Transfers out', 'Other spending', 'Other bills', 'Miscellaneous']);
export const saysNothing = (w: LineIs) => !w.sure || OPEN.has(w.sub);

/** An amount few other payments would share: with cents, or a large one that is not a round figure. */
export function telling(amount: number): boolean {
  const cents = Math.round(amount * 100);
  return cents % 100 !== 0 ? cents >= 2000 : amount >= 1000 && Math.round(amount) % 50 !== 0;
}

// ── Names ──────────────────────────────────────────────────────────────────

const COMMON = new Set(['trust', 'trustee', 'family', 'living', 'revocable', 'irrevocable', 'estate', 'bank', 'mortgage', 'loan', 'loans', 'home', 'financial', 'finance',
  'servicing', 'services', 'service', 'company', 'group', 'national', 'american', 'credit', 'union', 'federal', 'insurance', 'payment', 'online', 'transfer', 'check',
  'property', 'properties', 'management', 'street', 'avenue', 'position', 'second', 'first', 'zelle', 'paypal', 'venmo', 'mobile', 'deposit', 'purchase', 'authorized', 'visa', 'card']);

/** A distinctive word of any of the names (5 letters or more, not a place or a common word) is in the line. */
export function sharesName(names: (string | null | undefined)[], text: string, places: Set<string> = new Set()): boolean {
  const line = new Set(tokens(text));
  return names.some(n => tokens(n ?? '').some(w => w.length >= 5 && !COMMON.has(w) && !places.has(w) && !/^\d+$/.test(w) && line.has(w)));
}

/**
 * Whether a debit could be this payment, beyond the amount: the payee's name is in it, or nothing in it says
 * otherwise — a purchase at a shop, a payment to a card or a phone bill is not the loan payment of the same amount.
 */
export function couldBe(l: LineText, item: { names: (string | null | undefined)[]; category?: string; check?: boolean; amount: number }): boolean {
  if (sharesName(item.names, `${l.merchant ?? ''} ${l.name}`)) return true;
  const w = whatItIs(l);
  if (w.sure && item.category && categoryOf(w.sub) === item.category) return true;
  if (isPurchase(l) || !saysNothing(w)) return false;
  // A check written shows as a check; another line only when the amount is one few payments share.
  return !item.check || isCheckLine(l) || telling(item.amount);
}
