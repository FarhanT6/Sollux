/**
 * What a bill's charge is, however that bill worded it — for every utility: the P&L's kinds of charge and an account's
 * charge history (services/chargeAnalytics.ts) read this one rule.
 *
 * One charge is printed many ways: dates, usage, rates, meter and ticket numbers and a container's lift schedule come
 * and go ("1 Fl Waste Container 3 Yd, 1 Lift Per Week Pickup Service 06/01-06/30", "Waste Container 3 Cu Yd"), a word is
 * dropped or abbreviated ("Sewer", "SEWER SERVICE CHARGE", "SWR SVC"), the size is left off. Read by its label alone a
 * year of one container was seven kinds of charge. `groupCharges` puts them together:
 *
 * 1. the same words once what changes from bill to bill is taken out (`identify` `key`);
 * 2. the same meaning — spellings, abbreviations and the words every charge has (service, charge, fee) aside;
 * 3. a container whose size was left off, on the one container of its kind the account has;
 * 4. a shorter or longer name for a charge of the same amount ("Internet" and "Internet Preferred 500", $80.00 each).
 *
 * From 2 on, never two charges one bill printed: that bill says they are two. Different sizes, tiers and lines stay
 * apart. Pure.
 */

export interface PrintedCharge {
  label: string;
  amount: number;
  /** The bill it is on. */
  bill: string;
}
export interface ChargeKind<T extends PrintedCharge = PrintedCharge> {
  /** The wordings' keys, its own first: a pick kept by any of them finds it in another period. */
  keys: string[];
  name: string;
  items: T[];
}

// ── What changes from bill to bill ──

const MON = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b\\.?';
const YEAR = '(?:19|20)\\d{2}';
const DAY = `${MON}\\s*\\d{1,2}(?:st|nd|rd|th)?\\b(?!\\s*(?:yd|gal|kwh|hcf|ccf|therm))(?:,?\\s*${YEAR})?`;
/** 06/01, 6/1/26 — a real month and day: "95/96 Gal" is a cart's size. */
const MD = '(?<![\\d/.])(?:0?[1-9]|1[0-2])\\/(?:0?[1-9]|[12]\\d|3[01])(?:\\/(?:\\d{4}|\\d{2}))?(?![\\d/])';
const TO = '\\s*(?:-|–|—|to|thru|through)\\s*';
const UNIT = 'kwh|mwh|kw|kva|ccf|hcf|tcf|mcf|cf|therms?|kgals?|mgals?|gallons?|gals?|cu\\.?\\s*ft\\.?|cubic\\s+feet|units?|days?|gb|minutes?|hours?';
const re = (s: string) => new RegExp(s, 'gi');

const DATE_RANGES = [re(`\\(?\\s*${MD}${TO}${MD}\\s*\\)?`), re(`\\(?\\s*${DAY}(?:${TO}|\\s+)${DAY}\\s*\\)?`), re(`\\(?\\s*${DAY}${TO}\\d{1,2}(?:,?\\s*${YEAR})?\\s*\\)?`)];
const DATES = [
  re(`\\b${YEAR}-\\d{2}-\\d{2}\\b`), re('\\b\\d{1,2}-\\d{1,2}-(?:\\d{4}|\\d{2})\\b'),
  // A lone 05/20; not a meter's size (3/4", 5/8 x 3/4, 3/4 Meter).
  re(`(?<!x\\s*)${MD}(?!\\s*(?:["”x]|in\\b|inch|gal|yd|meter|hp))`),
  re(`\\b${DAY}`), re(`\\b${MON}\\s*(?:,\\s*)?(?:${YEAR}|['’]\\d{2})\\b`), re(`\\bQ[1-4]\\b(?:\\s*(?:of\\s*)?${YEAR})?`),
  re(`\\b${YEAR}(?:\\s*[-–/]\\s*(?:(?:19|20)?\\d{2}))?\\b(?!\\s*(?:${UNIT})\\b)`),
];
const MONTH_ALONE = re(`\\b${MON}`);
const PHONE = re('(?:\\(\\d{3}\\)\\s*|\\b\\d{3}[\\s.-])\\d{3}[\\s.-]\\d{4}\\b');
const QUANTITIES = [
  re('\\b(?:month|no\\.?|#)?\\s*\\d{1,3}\\s+of\\s+\\d{1,3}\\b'),                             // 3 of 9, month 8 of 12
  re(`\\b[\\d,]+(?:\\.\\d+)?\\s*(?:${UNIT})\\b(?:\\s*(?:@|x|at)\\s*\\$?[\\d.,]+(?:\\s*(?:\\/|per)\\s*\\w+)?)?`), // 10,790 kWh @ $0.1093/kWh, 14 HCF, 31 days
  re('(?:@|\\bx)\\s*\\$?\\d*\\.\\d+(?:\\s*(?:\\/|per)\\s*\\w+)?'), re('\\$\\s*[\\d.,]*\\d(?:\\s*(?:\\/|per)\\s*\\w+)?'), re('\\b\\d+(?:\\.\\d+)?\\s*%'), // a rate, an amount, a percentage
  re('\\b(?:meter|acct|account|invoice|inv|ticket|ref(?:erence)?|order|work\\s*order|confirmation|p\\.?o\\.?)\\s*(?:no\\.?|number|num\\.?|#)?\\s*[:#]?\\s*[a-z]{0,3}-?\\d[\\da-z-]{3,}\\b'),
  re('#?\\b\\d{5,}\\b'), re('(?<![\\w/])\\d*\\.\\d+\\b'),
];
const IN_PARENS = new RegExp(`(?:\\d.*(?:${UNIT})\\b|@|\\$|%|^\\s*#?\\d+\\s*$|\\blogged\\b|added to the next bill)`, 'i');

// ── A hauler's container ──

const VESSEL = /\b(?:containers?|carts?|bins?|dumpsters?|toters?|barrels?|roll[\s-]?offs?)\b/i;
const CART = /\b(?:carts?|toters?|barrels?)\b/i;
const SIZE = /\b(\d{1,3}(?:\.\d)?(?:\s*\/\s*\d{1,3})?)\s*-?\s*(?:cu(?:bic|\.)?\s*)?(yds?|yards?|gals?|gallons?)\b\.?/i;
/** A charge of its own whatever container it was printed against: its name is these words. */
const ON_ITS_OWN = /\b(?:contaminat\w*(?:\s+materials?|\s+(?:charge|fee|surcharge))?|(?:waste\/recycling\s+)?over(?:age|fill(?:ed)?|load(?:ed)?)\b.*|(?:extra|additional)\s+\w+.*|(?:delivery|exchange|relocation|removal|rental|swap|lock(?:\s*bar)?|enclosure|gate|roll[\s-]?out|push[\s-]?out)\b.*|fuel\b.*|environmental\b.*|franchise\b.*|ab\s*-?\s*\d{3,4}\b.*|\w+\s+(?:waste\s+)?processing\b.*)$/i;

const ABOUT_IT = /^(?:delivery|exchange|relocation|removal|rental|swap|lock|enclosure|gate|roll|push)/i;

const KEEP_CAPS = new Set(['HOA', 'EIP', 'PCIA', 'CCA', 'UUT', 'NSF', 'DWR', 'PPP', 'LLC', 'TV', 'EV']);
const tidy = (s: string) => s.replace(/\(\s*\)/g, ' ').replace(/\s+([,.:;)])/g, '$1').replace(/\(\s+/g, '(').replace(/\s+/g, ' ')
  .replace(/^(?:[\s,.:;–—*•|/-]|&(?=\s))+/, '').replace(/[\s,.:;–—*•|/&-]+$/, '').trim();
/** A label in one case says nothing by it (SEWER, sewer): title case. */
const cased = (s: string) => (s === s.toUpperCase() || s === s.toLowerCase()
  ? s.toLowerCase().replace(/\b[a-z][a-z0-9']*/g, w => (KEEP_CAPS.has(w.toUpperCase()) || /\d/.test(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1))) : s);

/** The size said one way: "3 Cu Yd" and "3-Yard" are 3 Yd; 95, 96 and 95/96 gallons are one cart. */
function sizeOf(m: RegExpMatchArray): { token: string; shown: string } {
  const nums = m[1].replace(/\s/g, '').split('/');
  const yd = /^y/i.test(m[2]);
  const last = nums[nums.length - 1];
  const n = !yd && (last === '95' || last === '96') ? '96' : !yd && (last === '64' || last === '65') ? '64' : last;
  return { token: `${n}${yd ? 'yd' : 'gal'}`, shown: `${nums.join('/')} ${yd ? 'Yd' : 'Gal'}` };
}

// ── What the words mean ──

const PHRASES: [RegExp, string][] = [
  [/\bsolid\s+waste\b/g, 'waste'], [/\bwaste\s*water\b|\bsewage\b/g, 'sewer'], [/\bstorm\s*(?:water|drain(?:age)?)\b/g, 'storm'],
  [/\b(?:yard|green|food|organics?)\s*waste\b/g, 'organics'], [/\bnatural\s+gas\b/g, 'gas'], [/\bpick\s*-?\s*up\b/g, 'pickup'],
  [/\butility\s+users?'?\s+tax\b/g, 'uut'], [/\bab\s*-?\s*(\d{3,4})\b/g, 'ab$1'], [/\btrue\s*-?\s*up\b/g, 'trueup'], [/\b(on|off)\s*-?\s*peak\b/g, '$1peak'],
];
const ALIAS: Record<string, string> = {
  electricity: 'electric', electrical: 'electric', elec: 'electric', elect: 'electric', trash: 'waste', refuse: 'waste', garbage: 'waste', rubbish: 'waste', msw: 'waste',
  recycle: 'recycling', recycled: 'recycling', recyclable: 'recycling', recyclables: 'recycling', recyc: 'recycling', organic: 'organics', greenwaste: 'organics', compost: 'organics',
  wtr: 'water', wastewater: 'sewer', swr: 'sewer', consumption: 'usage', usg: 'usage', used: 'usage', base: 'basic', svc: 'service', serv: 'service', srv: 'service', svcs: 'service',
  fees: 'fee', chg: 'charge', chgs: 'charge', chrg: 'charge', mthly: 'monthly', res: 'residential', resid: 'residential', com: 'commercial', comm: 'commercial', coml: 'commercial',
  maint: 'maintenance', irrig: 'irrigation', irr: 'irrigation', dues: 'assessment', taxes: 'tax', telephone: 'phone', contaminated: 'contamination',
};
/** Words every charge can have, or not. */
const FILLER = new Set('charge service fee monthly total current the of for and your a an to this month period billing bill new amount item pickup collection rate cost regular per in on'.split(' '));
/** More of them on a hauler's container. */
const WASTE_FILLER = new Set('container cart bin dumpster toter barrel roll off rolloff commercial residential mixed front rear side load fl fel rl rel lift week disposal x'.split(' '));
/** A part of what a utility charges. */
const PARTS = new Set('basic usage tier block fixed flat variable volumetric commodity delivery generation distribution transmission transportation capital meter demand energy customer'.split(' '));
const MATERIALS = ['waste', 'recycling', 'organics'];
const singular = (w: string) => (w.length > 4 && /[^su]s$/.test(w) && w !== 'organics' ? w.slice(0, -1) : w);

export interface Identity {
  /** The same words, once what changes is taken out. */
  key: string;
  /** The label as a bill words it, without what changes. */
  name: string;
  /** What it means, as a set of words. */
  words: string[];
  size: string | null;
  cart: boolean | null;
}

/** What one printed charge is. `provider`'s own name in a label ("Cox Internet") says nothing about the charge. */
export function identify(label: string, provider = ''): Identity | null {
  let t = ` ${label.replace(/ /g, ' ')} `;
  // A container's size is what it is, not how much was used: kept aside while quantities are taken out.
  const container = VESSEL.test(t);
  const sm = container ? t.match(SIZE) : null;
  const size = sm ? sizeOf(sm) : null;
  if (sm) t = t.replace(sm[0], ' \u0001 ');
  t = t.replace(PHONE, ' ');
  for (const r of DATE_RANGES) t = t.replace(r, ' ');
  t = t.replace(/\(([^()]*)\)/g, (whole, inner) => (IN_PARENS.test(inner) ? ' ' : whole));
  for (const r of [...DATES, ...QUANTITIES]) t = t.replace(r, ' ');
  // "September Assessment"; not a word that only looks like a month ("may").
  t = t.replace(MONTH_ALONE, m => (m === m.toLowerCase() && t.trim() !== t.trim().toLowerCase() ? m : ' '));
  t = t.replace(/\(\s*(?:-|–|to|,)*\s*\)/g, ' ').replace(/^\s*total\s+/i, ' ');

  // A late fee is one kind however it is said.
  if (/\blate\b.*\b(?:fee|charge|penalt\w*|payment)|\blate\s*$|penalt\w*.*\blate\b/i.test(t)) return { key: 'late fee', name: 'Late Fee', words: ['late'], size: null, cart: null };

  if (container) {
    t = t.replace(/,?\s*\b\d+\s*x?\s*(?:lifts?|pickups?|times?|x)\s*(?:per|\/|a|each)\s*w(?:ee)?k\b/gi, ' ').replace(/^\s*\d+\s*x?\s+(?=[a-z\u0001])/i, ' ').replace(/^\s*(?:f\.?e?\.?l|r\.?e?\.?l|front\s*load|rear\s*load)\.?\s+(?=\S)/i, ' ');
    const own = tidy(t.replace(/\u0001/g, ' ')).match(ON_ITS_OWN);
    if (own) {
      const id = identify(own[0], provider);
      return id && ABOUT_IT.test(own[0]) ? { ...id, name: `Container ${id.name[0].toLowerCase()}${id.name.slice(1)}` } : id;
    }
    // What follows the container ("Pickup Service", "Recycling Service") names the same service again.
    t = t.replace(/[\s–-]+(?:(?:pick[\s-]?up|recycl\w*|trash|waste|refuse|organics?|yard\s*waste|collection)\s+)*(?:services?|pick[\s-]?up|collection)\s*$/i, ' ');
  }
  const name = cased(tidy(t.replace(/\s+[-–—]\s+/g, ' ').replace('\u0001', size ? size.shown : ' '))).slice(0, 80);
  if (!/[a-z]{2}/i.test(name)) return null;

  let w = t.replace('\u0001', ' ').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '');
  for (const [r, to] of PHRASES) w = w.replace(r, to);
  const all = w.replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(x => x && !/^\d{3,}$/.test(x)).map(x => ALIAS[x] ?? ALIAS[singular(x)] ?? singular(x));
  const theirs = new Set(provider.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').map(x => ALIAS[x] ?? singular(x)));
  const waste = container || all.some(x => MATERIALS.includes(x));
  // A provider's name goes from a label only when something of the charge is left.
  const meaning = [...new Set(all)].filter(x => !FILLER.has(x) && !(waste && WASTE_FILLER.has(x)) && !(x === 'material' && all.includes('contamination')));
  const without = meaning.filter(x => !theirs.has(x) || MATERIALS.includes(x) || /^(?:water|sewer|electric|gas|internet|phone|solar)$/.test(x));
  const words = without.length ? without : meaning.length ? meaning : [...new Set(all)].filter(x => !/^(?:charge|fee|monthly|total|current|the|of|for|and)$/.test(x));
  if (!words.length) words.push('charge');
  words.sort();
  const cart = container ? CART.test(t) : null;
  const plain = all.join(' ');
  const key = all.includes('contamination') && words.length === 1 ? 'contamination'
    : container ? [...words, ...(size ? [size.token] : []), cart ? 'cart' : 'container'].join(' ')
    : plain || name.toLowerCase();
  return { key, name, words, size: size?.token ?? null, cart };
}

/** A label as its bill words it, without the dates, usage, rates and numbers that change. */
export const chargeName = (label: string): string => identify(label)?.name ?? '';

// ── Which are one charge ──

interface Group<T extends PrintedCharge> { id: Identity; keys: string[]; names: Map<string, { n: number; sized: boolean }>; items: T[]; bills: Set<string> }

const digits = (g: { id: Identity }) => [...g.id.words, ...(g.id.size ? [g.id.size] : [])].filter(w => /\d/.test(w)).sort().join(' ');
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.01, Math.abs(a) * 0.002);

export function groupCharges<T extends PrintedCharge>(charges: T[], provider = ''): ChargeKind<T>[] {
  const known = new Map<string, Identity | null>();
  const byKey = new Map<string, Group<T>>();
  // The charges each bill printed, to know whether "Water" stood for all of the water or for one part of it.
  const onBill = new Map<string, Identity[]>();
  for (const c of charges) {
    if (!known.has(c.label)) known.set(c.label, identify(c.label, provider));
    const id = known.get(c.label);
    if (!id) continue;
    let g = byKey.get(id.key);
    if (!g) { g = { id, keys: [id.key], names: new Map(), items: [], bills: new Set() }; byKey.set(id.key, g); }
    g.items.push(c); g.bills.add(c.bill);
    const nm = g.names.get(id.name) ?? { n: 0, sized: !!id.size };
    nm.n += 1; g.names.set(id.name, nm);
    onBill.set(c.bill, [...(onBill.get(c.bill) ?? []), id]);
  }
  let groups = [...byKey.values()].sort((a, b) => b.items.length - a.items.length);

  const apart = (a: Group<T>, b: Group<T>) => { for (const x of a.bills.size < b.bills.size ? a.bills : b.bills) if (a.bills.has(x) && b.bills.has(x)) return true; return false; };
  const merge = (into: Group<T>, from: Group<T>) => {
    into.keys.push(...from.keys); into.items.push(...from.items); from.bills.forEach(x => into.bills.add(x));
    for (const [n, v] of from.names) { const was = into.names.get(n); into.names.set(n, was ? { ...was, n: was.n + v.n } : v); }
    if (from.id.words.length > into.id.words.length || (!into.id.size && from.id.size)) into.id = { ...from.id, size: from.id.size ?? into.id.size, cart: from.id.cart ?? into.id.cart };
    groups = groups.filter(g => g !== from);
  };

  // 2. The same meaning. A charge named for its utility alone ("Water") is the whole of it on one bill and a part of it
  // on another that also lists "Water Usage": the same words, not the same charge.
  const parts = (g: Group<T>) => g.id.words.length === 1 && [...g.bills].some(b => onBill.get(b)!.some(o => o.words.includes(g.id.words[0]) && o.words.some(w => PARTS.has(w))));
  const sameVessel = (a: Group<T>, b: Group<T>) => a.id.cart == null || b.id.cart == null || a.id.cart === b.id.cart;
  for (const g of [...groups]) {
    if (!groups.includes(g)) continue;
    for (const o of [...groups]) {
      if (o === g || !groups.includes(o)) continue;
      if (o.id.words.join(' ') === g.id.words.join(' ') && o.id.size === g.id.size && sameVessel(g, o) && !apart(g, o) && parts(g) === parts(o)) merge(g, o);
    }
  }

  /** At least half of the fewer ones' amounts are among the other's. */
  const sameAmounts = (a: Group<T>, b: Group<T>) => {
    const [few, many] = a.items.length <= b.items.length ? [a, b] : [b, a];
    const hits = few.items.filter(x => Math.abs(x.amount) >= 2 && many.items.some(y => near(x.amount, y.amount))).length;
    return hits > 0 && hits * 2 >= few.items.length;
  };

  // 3. A container's size left off: the one container of its kind on the account, or of several the one at its price.
  for (const g of [...groups]) {
    if (!groups.includes(g) || g.id.size || !g.id.words.every(w => MATERIALS.includes(w))) continue;
    const sized = groups.filter(o => o !== g && o.id.size && o.id.words.join(' ') === g.id.words.join(' ') && sameVessel(g, o) && !apart(g, o));
    const pick = sized.length > 1 ? sized.filter(o => sameAmounts(g, o)) : sized;
    if (pick.length === 1) merge(pick[0], g);
  }

  // 4. A shorter or longer name at the same amount.
  const alike = (a: Group<T>, b: Group<T>) => {
    const [x, y] = [a.id.words, b.id.words];
    const both = x.filter(w => y.includes(w)).length;
    if (!both || (both < 2 && both !== Math.min(x.length, y.length))) return false;
    const [da, db] = [digits(a), digits(b)];
    return !(da && db && da !== db) && sameVessel(a, b) && !apart(a, b) && sameAmounts(a, b);
  };
  for (const g of [...groups].sort((a, b) => a.items.length - b.items.length)) {
    if (!groups.includes(g)) continue;
    const to = groups.filter(o => o !== g && alike(g, o)).sort((a, b) => b.items.length - a.items.length);
    // Two it could be, themselves two charges: left on its own.
    if (to.length && to.every(o => o === to[0] || alike(o, to[0]))) merge(to[0], g);
  }

  return groups.map(g => ({
    keys: [...new Set(g.keys)],
    name: [...g.names.entries()].sort((a, b) => Number(b[1].sized) - Number(a[1].sized) || b[1].n - a[1].n || b[0].length - a[0].length)[0][0],
    items: g.items,
  }));
}
