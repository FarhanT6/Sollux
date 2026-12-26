/**
 * Where money went, as a few main categories with their subcategories — the Bank check and Month by month
 * (Money → Where it went) read the same list. Property costs come first; everyday spending is one category, Living
 * costs, split into food, coffee, groceries, gas and so on. A line or record carries its subcategory (`group`); the
 * main category follows from it. Pure.
 */

export interface Category { name: string; subs: string[] }

export const OUT_CATEGORIES: Category[] = [
  { name: 'Mortgages & loans', subs: ['Mortgages & loans', 'Student loans', 'Car loans'] },
  { name: 'Bills & utilities', subs: ['Utilities', 'HOA', 'Phone & internet', 'Personal bills', 'Other bills'] },
  { name: 'Insurance', subs: ['Property insurance', 'Health insurance', 'Auto insurance', 'Other insurance'] },
  { name: 'Taxes', subs: ['Property tax', 'Income & other taxes'] },
  { name: 'Property work', subs: ['Repairs & handyman', 'Materials & supplies', 'Improvements & demolition', 'Property management', 'Legal, permits & fines'] },
  { name: 'Projects & money abroad', subs: ['Projects', 'Family abroad', 'Weddings & helping others', 'Sent abroad, not sorted'] },
  { name: 'Credit card payments', subs: ['Credit cards'] },
  { name: 'Living costs', subs: [
    'Restaurants & takeout', 'Coffee', 'Groceries', 'Gas', 'Parking, tolls & rides', 'Car', 'Shopping & clothes', 'Amazon & online shopping',
    'Subscriptions', 'Health & personal care', 'Fun & travel', 'Gifts & donations', 'Investing & betting apps', 'Printing & shipping', 'Personal', 'Miscellaneous',
  ] },
  { name: 'People, checks & transfers', subs: ['Sent to people', 'Checks written', 'Transfers out'] },
  { name: 'Fees & other', subs: ['Bank fees', 'Other spending', 'Other'] },
];

export const IN_CATEGORIES: Category[] = [
  { name: 'Rent & tenants', subs: ['Rent', 'Paid-back utilities'] },
  { name: 'Other income', subs: ['Other income', 'Income', 'Interest', 'Refunds', 'Loan money in'] },
  { name: 'Not matched yet', subs: ['Deposits', 'Zelle & apps in', 'Transfers in', 'Other money in'] },
];

export const BETWEEN = 'Between your accounts';
export const TO_CASH = 'To your cash & apps';
export const FROM_CASH = 'From your cash & apps';
/** To or from an account the owner left out of the bank check: still theirs, so not spending or income. */
export const TO_LEFT_OUT = 'To accounts you left out';
export const FROM_LEFT_OUT = 'From accounts you left out';
export const MOVES = new Set([BETWEEN, TO_CASH, FROM_CASH, TO_LEFT_OUT, FROM_LEFT_OUT]);

const OUT_OF = new Map(OUT_CATEGORIES.flatMap(c => c.subs.map(s => [s, c.name] as const)));
const IN_OF = new Map(IN_CATEGORIES.flatMap(c => c.subs.map(s => [s, c.name] as const)));

/** The main category a subcategory is in. */
export function categoryOf(sub: string, out = true): string {
  if (MOVES.has(sub)) return 'Moved';
  return out ? OUT_OF.get(sub) ?? 'Fees & other' : IN_OF.get(sub) ?? 'Not matched yet';
}

const HEALTH = /\b(health|medical|dental|vision|covered california|covered ca|blue ?shield|blue ?cross|anthem|kaiser|aetna|cigna|united ?health\w*|uhc|molina|ambetter|oscar|medicare|medi-?cal)\b/i;
const AUTO = /\b(auto|car|vehicle|motor\w*|geico|progressive|mercury|esurance|root ins\w*|aaa|triple a)\b/i;
const HOME = /\b(property|home\w*|landlord|dwelling|fire|hazard|fair plan|bamboo|safeco|foremost|amtrust|premium fin\w*|liability|umbrella)\b/i;

/** An insurance payment, by who it was paid to: the property's, health, the car's — else `fallback`. */
export function insuranceSub(who: string, fallback = 'Other insurance'): string {
  if (HEALTH.test(who)) return 'Health insurance';
  if (HOME.test(who)) return 'Property insurance';
  if (AUTO.test(who)) return 'Auto insurance';
  return fallback;
}

/**
 * A record's group (lib/moneyFlow), or a label the owner gave before the categories were set, as its subcategory:
 * "Insurance" is the property's, health's or the car's by the company; "Living costs" and "Sent abroad" are not sorted.
 */
export function subOf(group: string, who = ''): string {
  if (group === 'Insurance') return insuranceSub(who, 'Property insurance');
  if (group === 'Living costs') return 'Miscellaneous';
  if (group === 'Sent abroad') return 'Sent abroad, not sorted';
  return group;
}

/** What the owner can say a line was: each main category with its subcategories, and money that only moved. */
export const OUT_CHOICES: Category[] = [...OUT_CATEGORIES, { name: 'Not spending — it only moved', subs: [BETWEEN, TO_CASH] }];
export const IN_CHOICES: Category[] = [...IN_CATEGORIES.filter(c => c.name !== 'Not matched yet'), { name: 'Not income — it only moved', subs: [BETWEEN, FROM_CASH] }];
export const isChoice = (sub: string, out: boolean) => (out ? OUT_CHOICES : IN_CHOICES).some(c => c.subs.includes(sub));
