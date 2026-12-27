import { mptsBillUrl, mptsOriginalBillUrl } from './mptsPage';

/**
 * The pure half of a property-tax lookup (services/propertyTaxLookup.ts):
 * where it starts for a county, and the shape of what the agent reports,
 * typed and trimmed before anything is saved.
 */

/** Where to start, when Sollux knows the county's tax site. Keyed "ST:county" in lower case. */
const COUNTY_SITES: Record<string, string> = {
  'ca:san diego': 'https://www.sdttc.com/',
  'ca:riverside': 'https://countytreasurer.org/',
  'ca:san bernardino': 'https://www.sbcountyatc.gov/',
  'fl:brevard': 'https://brevard.county-taxes.com/public',
};

/**
 * Counties whose tax search is on MPTS (Megabyte, mptsweb.com), by its code in the address. The treasurer's own
 * home page only links there (Pay Taxes Online → search → tax details), which cost a lookup several pages and tabs;
 * the parcel's Tax Details page opens straight from its number.
 */
const MPTS_COUNTIES: Record<string, string> = { 'ca:imperial': 'imperial' };

/** The fiscal year a California tax bill is for, by its first year: July 1 on. */
export const taxYearStart = (today: string) => { const [y, m] = today.split('-').map(Number); return m >= 7 ? y : y - 1; };

function mptsPages(code: string, apn: string, today: string): { main: string | null; search: string } {
  const digits = apn.replace(/\D/g, '');
  const asmt = digits.length === 12 ? digits : digits.length === 9 ? `${digits}000` : null;
  const base = `https://common2.mptsweb.com/MBC/${code}/tax`;
  return { main: asmt ? `${base}/main/${asmt}/${taxYearStart(today)}/0000` : null, search: `${base}/search` };
}

/**
 * A county's tax pages Sollux's server can read with no browser: on MPTS each parcel has a Tax Details page per
 * fiscal year at its own address, a plain page. Read straight from the server, a lookup needs neither the owner's
 * computer nor a turn in line for the one browser — it ran only through the owner's Chrome or, when told "anyway",
 * Sollux's own browser, so from a phone with the computer off it sat "Waiting for a browser". The current year
 * first, then each year before, `years` in all; null for a county without such pages or a parcel with no number.
 */
export function directPagesFor(state: string | null | undefined, county: string | null | undefined, apn: string | null | undefined, today: string, years = 12): DirectPage[] | null {
  const key = `${String(state ?? '').trim().toLowerCase()}:${String(county ?? '').trim().toLowerCase().replace(/\s+county$/, '')}`;
  const code = MPTS_COUNTIES[key];
  if (!code || !apn) return null;
  const { main } = mptsPages(code, apn, today);
  if (!main) return null;
  const now = taxYearStart(today);
  // Each year's bill too: a year left unpaid (moved to the delinquent roll) links none, but its original bill is still
  // there, on that year's own roll — the PDF kept is that one, never this year's reprint of it.
  return Array.from({ length: years }, (_, i) => ({
    fy: now - i, url: main.replace(`/${now}/0000`, `/${now - i}/0000`),
    bill: mptsBillUrl(code, apn, now - i, true), billPdf: i === 0 ? mptsBillUrl(code, apn, now) : mptsOriginalBillUrl(code, apn, now - i),
  }));
}

/** A year's Tax Details page, and where its bill is when the page links none (the accessible page and the PDF). */
export interface DirectPage { fy: number; url: string; bill?: string; billPdf?: string }

/** A page's words, for reading: scripts, styles and tags out, cells and rows kept apart. */
export function pageText(html: string): string {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d|table|section)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#36;|&dollar;/g, '$').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** The parcel's own tax page, not a refusal, a search form or an error: its number and a dollar figure are on it. */
export function looksLikeTaxPage(text: string, apn: string): boolean {
  const digits = apn.replace(/\D/g, '');
  if (digits.length < 8 || !/\$\s?\d/.test(text)) return false;
  return text.replace(/\D/g, '').includes(digits.slice(0, 9));
}

/**
 * Links on an MPTS page to the year's bill (View current tax bill: RollCatCS.aspx, or apps.mptsweb.com/TaxBillv2 with
 * RollCat=), made absolute — the accessible web page first: the plain link is the PDF, which has no words to read.
 */
export function billLinksIn(html: string, base: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/href\s*=\s*["']([^"']*RollCat[^"']*)["']/gi)) {
    try { out.add(new URL(m[1].replace(/&amp;/g, '&'), base).toString()); } catch { /* not a link */ }
  }
  return [...out].sort((a, b) => Number(/DisplayType=HTML/i.test(b)) - Number(/DisplayType=HTML/i.test(a)));
}

/**
 * The county's pages for a parcel, read in turn with `get` (the server's fetch; a test's stand-in): the current year,
 * then each year before until one shows nothing or reprints a year already read (a site that ignores the year in
 * the address), with each year's bill page; at most about 90,000 characters. An error when the first page is not
 * the parcel's — the site refused the server, or showed no such parcel — and the browser takes over.
 */
export async function gatherDirectPages(pages: DirectPage[], apn: string, get: (url: string) => Promise<string | null>,
  say: (t: string) => void = () => {}, cancelled: () => Promise<boolean> = async () => false): Promise<{ read: { url: string; text: string }[]; years: { page: DirectPage; html: string; billText: string | null }[]; error?: string }> {
  const read: { url: string; text: string }[] = [];
  const years: { page: DirectPage; html: string; billText: string | null }[] = [];
  const seen = new Set<string>();
  const sameAs = (t: string) => t.replace(/\d{1,2}:\d{2}(:\d{2})?\s*[AP]M/gi, '').replace(/\s+/g, ' ');
  for (const pg of pages) {
    if (await cancelled()) return { read, years, error: 'Cancelled.' };
    say(`${pg.fy}-${String(pg.fy + 1).slice(2)}`);
    const html = await get(pg.url).catch(() => null);
    const text = html ? pageText(html) : '';
    if (!html || !looksLikeTaxPage(text, apn)) {
      if (!read.length) return { read, years, error: `The county's tax site did not show parcel ${apn} to Sollux's server.` };
      break;
    }
    const key = sameAs(text);
    if (seen.has(key)) break;
    seen.add(key);
    read.push({ url: pg.url, text: text.slice(0, 9000) });
    const entry = { page: pg, html, billText: null as string | null };
    years.push(entry);
    for (const link of [...billLinksIn(html, pg.url), ...(pg.bill ? [pg.bill] : [])].slice(0, 1)) {
      const bill = await get(link).catch(() => null);
      if (bill) { entry.billText = pageText(bill); read.push({ url: link, text: entry.billText.slice(0, 9000) }); }
    }
    if (read.reduce((t, r) => t + r.text.length, 0) > 90_000) break;
  }
  return { read, years };
}

/**
 * Where a county keeps its earlier years when its bill search shows only the current one. San Diego's current-bill
 * search lists this year's bill and the defaulted years; the years before are in a search of their own, so its
 * lookups read three years where Imperial's (MPTS, a page per year) read eight.
 */
const PRIOR_YEARS: Record<string, string> = {
  'ca:san diego': `San Diego County's current-bill search shows this year's bill and any defaulted (prior year secured) years only. The years before are in its separate Prior-Year Property Tax Records search: https://www.sdttc.com/content/ttc/en/tax-collection/prior-year-tax-records.html — once you have the current bill, open it. It has a "Property Tax Year" dropdown with the last three years only and a "Query bill# or parcel" box: choose each year in the dropdown in turn, type the parcel number (its 10 digits, no dashes) and search, and read what it shows (the secured tax as paid by June 30 of that year: the amounts, the installments, when each was paid). Report each with readFrom "prior-year records" and that page's address. "Record not found" for a year means it was not paid in full by June 30 (delinquent or defaulted — check the current-bill search's defaulted years), not that there was no tax: say so in notes. The county keeps nothing older online; do not look further back. Those years have no bill PDF; do not look for one.`,
};

/** What the agent is told about a county's tax site it would otherwise have to work out page by page. */
export function siteNoteFor(state: string | null | undefined, county: string | null | undefined, apn: string, today: string): string {
  const key = `${String(state ?? '').trim().toLowerCase()}:${String(county ?? '').trim().toLowerCase().replace(/\s+county$/, '')}`;
  if (PRIOR_YEARS[key]) return PRIOR_YEARS[key];
  const code = MPTS_COUNTIES[key];
  if (!code) return '';
  const { main, search } = mptsPages(code, apn, today);
  return `This county's tax site is MPTS (mptsweb.com).${main ? ` The parcel's Tax Details page is ${main} (open now); if it does not show the parcel,` : ''} search by the parcel number at ${search}.
Its tabs: TAXES (the current year's installments — amount, due, paid or not), ASSESSMENT INFO (the values on the roll), TAX CODE INFO, and PAY DEFAULTED TAXES (a default number, whether a pay plan is in effect, the annual payment and the balance — report it in defaults: status PLAN when a pay plan is in effect, payPlan.installment the annual payment, payPlan.balance the balance; the default date is printed on the bill).
VIEW CURRENT TAX BILL opens the bill as a page in a new tab: call download_bill on it once — you are given its text — and never click it again. The year is in the Tax Details page's address (…/${main ? taxYearStart(today) : 'YEAR'}/0000): an earlier year may open by changing it; if not, use the site's own links.`;
}

export function startUrlFor(state: string | null | undefined, county: string | null | undefined, apn: string, city?: string | null, today = new Date().toISOString().slice(0, 10)): string {
  const st = String(state ?? '').trim().toLowerCase();
  const co = String(county ?? '').trim().toLowerCase().replace(/\s+county$/, '');
  const mpts = MPTS_COUNTIES[`${st}:${co}`];
  if (mpts) { const pages = mptsPages(mpts, apn, today); return pages.main ?? pages.search; }
  const known = COUNTY_SITES[`${st}:${co}`];
  if (known) return known;
  // Most Florida tax collectors are on Grant Street's county-taxes.com.
  if (st === 'fl' && co) return `https://${co.replace(/[^a-z]/g, '')}.county-taxes.com/public`;
  // No county on file: the city places it.
  const q = `${co ? `${co} county` : city ? `${city} county` : ''} ${st.toUpperCase()} treasurer tax collector property tax search ${apn ? `parcel ${apn}` : 'by address'}`.replace(/\s+/g, ' ').trim();
  return `https://duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
}

/**
 * "2026-2027", "2026-27", "2026/27" and "FY 2026-27" are one tax year: matched by the first year
 * they name. A county lookup writes "2026-27" and a bill reads "2026-2027"; kept apart, the year
 * showed twice and counted twice.
 */
export function sameTaxYear(a: string, b: string): boolean {
  const first = (s: string) => (s.match(/(19|20)\d{2}/) ?? [])[0];
  const x = first(a), y = first(b);
  return x != null && x === y;
}

/**
 * The tax year a bill names in its heading — "2025 - 2026 PROPERTY TAX BILL", "2025-26 ANNUAL SECURED PROPERTY TAX
 * BILL", "FISCAL YEAR JULY 1, 2025 - JUNE 30, 2026" — as "2025-2026"; null when it names none plainly (a picture of a
 * page, a bill that prints only its stub's year). The heading, not a stub's "TAX YEAR": a county's reprint of an
 * unpaid year is headed with the year it was reprinted on, and is not that year's statement.
 */
export function billYearOf(text: string): string | null {
  const t = text.replace(/\s+/g, ' ');
  const pair = (a: string, b: string): string | null => {
    const y = Number(a);
    let z = Number(b);
    if (b.length === 2) { z += y - (y % 100); if (z <= y) z += 100; }
    return z === y + 1 ? `${y}-${z}` : null;
  };
  const heading = t.match(/\b((?:19|20)\d{2})\s*[-–—/]\s*((?:19|20)\d{2}|\d{2})\s+(?:[A-Z]+\s+){0,3}?TAX\s+(?:BILL|STATEMENT)\b/i);
  const fromHeading = heading ? pair(heading[1], heading[2]) : null;
  if (fromHeading) return fromHeading;
  const fiscal = t.match(/\bFISCAL\s+YEAR\s+(?:JULY\s+1,?\s*)?((?:19|20)\d{2})\s*(?:[-–—/]|TO|THROUGH)\s*(?:JUNE\s+30,?\s*)?((?:19|20)\d{2}|\d{2})\b/i);
  return fiscal ? pair(fiscal[1], fiscal[2]) : null;
}

export interface LookupYear {
  taxYear: string; annualTaxAmount?: number | null; status?: 'UNPAID' | 'PAID' | 'PARTIALLY_PAID' | 'DELINQUENT' | null;
  installment1Amount?: number | null; installment1Due?: string | null; installment1Delinquent?: string | null; installment1Paid?: string | null;
  installment2Amount?: number | null; installment2Due?: string | null; installment2Delinquent?: string | null; installment2Paid?: string | null;
  billNumber?: string | null; assessedValue?: number | null; landValue?: number | null; improvementValue?: number | null; marketValue?: number | null;
  exemptionsValue?: number | null; exemptionsNote?: string | null; baseYear?: string | null; taxRate?: number | null;
  specialAssessments?: { name: string; amount: number; phone?: string | null; cfd?: boolean }[] | null;
  /** The late penalty and cost charged on each installment, paid or owed. */
  installment1Penalty?: number | null; installment2Penalty?: number | null;
  penaltiesOwed?: number | null; balanceOwed?: number | null;
  /** Fills only what a year on file leaves blank (a paid year's own bill: the owner's dates and logged payments stand). */
  fillOnly?: boolean;
  /** Where on the county's site the year was read ("current bill page", "defaulted bill"), and that page's address. */
  readFrom?: string | null; pageUrl?: string | null;
}
export interface LookupDefault {
  taxYear: string; status?: 'OPEN' | 'PLAN' | 'REDEEMED' | 'SOLD' | null; defaultNumber?: string | null; defaultDate?: string | null;
  taxAmount?: number | null; penalties?: number | null; costs?: number | null; amountToRedeem?: number | null; redeemGoodThrough?: string | null;
  powerToSellDate?: string | null; payPlan?: { started?: string | null; installment?: number | null; nextDue?: string | null; remaining?: number | null; balance?: number | null } | null;
  certificateNumber?: string | null; certificateHolder?: string | null; certificateRate?: number | null; certificateIssued?: string | null; redeemedOn?: string | null; notes?: string | null;
  /** Later years left unpaid that this default's redemption also pays (California adds each to the parcel's default). */
  coversYears?: string[] | null;
}
export interface LookupReport {
  found: boolean; sourceUrl?: string | null; taxingAuthority?: string | null; apn?: string | null;
  /** The parcel's situs address as the county prints it, and its county: how a parcel found by address is checked. */
  situsAddress?: string | null; county?: string | null;
  years?: LookupYear[]; defaults?: LookupDefault[]; notes?: string | null;
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v.replace(/[$,]/g, ''))) ? Number(v.replace(/[$,]/g, '')) : null);
const day = (v: unknown) => { const s = str(v); return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null; };

/** What the agent reported, typed and trimmed: anything malformed is left out rather than saved. */
export function cleanReport(r: any): LookupReport {
  const years: LookupYear[] = (Array.isArray(r?.years) ? r.years : []).filter((y: any) => str(y?.taxYear)).slice(0, 15).map((y: any) => ({
    taxYear: str(y.taxYear)!, annualTaxAmount: num(y.annualTaxAmount),
    status: ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'DELINQUENT'].includes(y.status) ? y.status : null,
    installment1Amount: num(y.installment1Amount), installment1Due: day(y.installment1Due), installment1Delinquent: day(y.installment1Delinquent), installment1Paid: day(y.installment1Paid),
    installment2Amount: num(y.installment2Amount), installment2Due: day(y.installment2Due), installment2Delinquent: day(y.installment2Delinquent), installment2Paid: day(y.installment2Paid),
    billNumber: str(y.billNumber), assessedValue: num(y.assessedValue), landValue: num(y.landValue), improvementValue: num(y.improvementValue), marketValue: num(y.marketValue),
    exemptionsValue: num(y.exemptionsValue) != null ? Math.abs(num(y.exemptionsValue)!) : null, exemptionsNote: str(y.exemptionsNote), baseYear: str(y.baseYear), taxRate: num(y.taxRate),
    specialAssessments: Array.isArray(y.specialAssessments)
      ? y.specialAssessments.filter((a: any) => str(a?.name) && num(a?.amount) != null).slice(0, 60)
        .map((a: any) => ({ name: str(a.name)!, amount: num(a.amount)!, phone: str(a.phone), cfd: !!a.cfd || /mello|\bcfd\b|community facilities|\bcdd\b/i.test(String(a.name)) }))
      : null,
    installment1Penalty: num(y.installment1Penalty), installment2Penalty: num(y.installment2Penalty),
    penaltiesOwed: num(y.penaltiesOwed), balanceOwed: num(y.balanceOwed),
    readFrom: str(y.readFrom)?.slice(0, 160) ?? null, pageUrl: /^https:\/\//.test(String(y.pageUrl ?? '')) ? str(y.pageUrl) : null,
  }));
  const defaults: LookupDefault[] = (Array.isArray(r?.defaults) ? r.defaults : []).filter((d: any) => str(d?.taxYear)).slice(0, 20).map((d: any) => ({
    taxYear: str(d.taxYear)!, status: ['OPEN', 'PLAN', 'REDEEMED', 'SOLD'].includes(d.status) ? d.status : null,
    defaultNumber: str(d.defaultNumber), defaultDate: day(d.defaultDate), taxAmount: num(d.taxAmount), penalties: num(d.penalties), costs: num(d.costs),
    amountToRedeem: num(d.amountToRedeem), redeemGoodThrough: day(d.redeemGoodThrough), powerToSellDate: day(d.powerToSellDate),
    payPlan: d.payPlan && typeof d.payPlan === 'object'
      ? { started: day(d.payPlan.started), installment: num(d.payPlan.installment), nextDue: day(d.payPlan.nextDue), remaining: num(d.payPlan.remaining), balance: num(d.payPlan.balance) }
      : null,
    certificateNumber: str(d.certificateNumber), certificateHolder: str(d.certificateHolder), certificateRate: num(d.certificateRate), certificateIssued: day(d.certificateIssued),
    redeemedOn: day(d.redeemedOn), notes: str(d.notes),
    coversYears: Array.isArray(d.coversYears) ? d.coversYears.map((y: unknown) => str(y)).filter((y: string | null): y is string => !!y).slice(0, 12) : null,
  }));
  const sourceUrl = str(r?.sourceUrl);
  return { found: !!r?.found, sourceUrl: sourceUrl && /^https?:\/\//.test(sourceUrl) ? sourceUrl : null, taxingAuthority: str(r?.taxingAuthority), apn: str(r?.apn), situsAddress: str(r?.situsAddress), county: str(r?.county), years, defaults, notes: str(r?.notes) };
}


/**
 * A parcel found by address is the property's only when its situs address
 * carries the same street number and street name: "1200 Elm Grove Ln" and
 * "1200 ELM GROVE LANE" agree; "1204 Elm Grove Ln" does not. A building over
 * several numbers ("1200-1202 Elm Grove Ln") agrees with any number in it.
 */
export function sameStreetAddress(ours: string, theirs: string | null | undefined): boolean {
  if (!theirs) return false;
  const norm = (a: string) => a.toUpperCase().replace(/[.,#]/g, ' ').replace(/\s+/g, ' ').trim();
  const a = norm(ours), b = norm(theirs);
  // The first word of the street name after the number (or range).
  const word = (x: string) => x.replace(/^\d+[A-Z]?(\s*[-–&]\s*\d+)?\s+/, '').replace(/^(N|S|E|W|NORTH|SOUTH|EAST|WEST)\s+/, '').split(' ')[0];
  const ra = houseNumberRange(a), rb = houseNumberRange(b);
  if (ra && rb && (ra.to > ra.from || rb.to > rb.from)) return ra.from <= rb.to && rb.from <= ra.to && word(a) === word(b);
  const numA = a.match(/^\d+[A-Z]?/)?.[0], numB = b.match(/^\d+[A-Z]?/)?.[0];
  if (!numA || numA !== numB) return false;
  return word(a) === word(b);
}

/**
 * What the parcel search is told about a building over several house numbers ("1200-1210 Elm Grove Ln"): a county's
 * search takes one number, so it searches each end, and a range that wide can be several parcels — each is listed
 * for the owner to pick. Empty for a single number. It typed the range into the number field and found nothing.
 */
export function rangeSearchNote(address: string): string {
  const r = houseNumberRange(address);
  if (!r || r.to <= r.from) return '';
  const street = address.trim().replace(/^\d+[A-Za-z]?\s*[-–&]\s*\d+[A-Za-z]?\s+/, '').split(',')[0];
  return `The address covers house numbers ${r.from} to ${r.to} on ${street} — one building or lot over several numbers. A search form takes one number: search ${r.from}, then ${r.to}; if neither finds it, search the street with no number and read the situs addresses listed. Take a parcel whose situs number is anywhere from ${r.from} to ${r.to} on that street. If more than one parcel falls in that range, list every one in candidates with its situs address and leave apn empty — the owner picks.`;
}

/** An address's house number, or the range of numbers a building covers ("1200-1202 …"); a wide "range" is not one. */
export function houseNumberRange(address: string): { from: number; to: number } | null {
  const m = address.trim().match(/^(\d+)(?:\s*[-–&]\s*(\d+))?(?=[A-Za-z]?\s)/);
  if (!m) return null;
  const from = Number(m[1]), to = m[2] ? Number(m[2]) : from;
  return { from, to: to > from && to - from <= 40 ? to : from };
}


/**
 * The fields read from a tax bill PDF the lookup downloaded (services/documentReader.ts `tax_bill`), as a year of the
 * report. A lookup that downloaded the bills but reported no figures from the site (Imperial County's MPTS: the agent
 * clicked eight bills and reported nothing) saved nothing — the bills had no year to go on — so the bills themselves
 * are read and their years added.
 */
export function yearFromBill(f: Record<string, any>): LookupYear | null {
  const taxYear = typeof f.taxYear === 'string' ? f.taxYear.trim() : '';
  if (!taxYear || !/(19|20)\d{2}/.test(taxYear)) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const status = ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'DELINQUENT'].includes(f.status) ? f.status : null;
  return {
    taxYear, annualTaxAmount: n(f.annualTaxAmount), status,
    installment1Amount: n(f.installment1Amount), installment1Due: s(f.installment1Due), installment1Delinquent: s(f.installment1Delinquent), installment1Paid: s(f.installment1Paid),
    installment2Amount: n(f.installment2Amount), installment2Due: s(f.installment2Due), installment2Delinquent: s(f.installment2Delinquent), installment2Paid: s(f.installment2Paid),
    billNumber: s(f.billNumber), assessedValue: n(f.assessedValue), landValue: n(f.landValue), improvementValue: n(f.improvementValue), marketValue: n(f.marketValue),
    exemptionsValue: n(f.exemptionsValue), exemptionsNote: s(f.exemptionsNote), baseYear: s(f.baseYear), taxRate: n(f.taxRate),
    specialAssessments: Array.isArray(f.specialAssessments) ? f.specialAssessments : null,
    installment1Penalty: n(f.installment1Penalty), installment2Penalty: n(f.installment2Penalty),
    penaltiesOwed: n(f.penaltiesOwed), balanceOwed: n(f.balanceOwed),
    readFrom: "the county's tax bill PDF",
  };
}

/**
 * The report with what the bills read add: a year the site gave is filled where it left a figure out (the site's
 * own figures stand — it knows of a payment made since the bill); a year only a bill gave is added; an earlier unpaid
 * year a bill warns about is added as a default when the site gave none for it (on a plan when the bill says so).
 */
export function mergeBillYears(report: LookupReport | null, reads: Record<string, any>[]): { report: LookupReport; fromBills: number } {
  const out: LookupReport = { ...(report ?? { found: false }), years: [...(report?.years ?? [])], defaults: [...(report?.defaults ?? [])] };
  let fromBills = 0;
  for (const f of reads) {
    const y = yearFromBill(f);
    if (!y) continue;
    const i = out.years!.findIndex(x => sameTaxYear(x.taxYear, y.taxYear));
    if (i < 0) { out.years!.push(y); fromBills++; }
    else {
      const have = out.years![i] as unknown as Record<string, unknown>;
      const filled = { ...have };
      let any = false;
      for (const [k, v] of Object.entries(y)) if (v != null && (have[k] == null || (Array.isArray(have[k]) && !(have[k] as unknown[]).length)) && k !== 'readFrom') { filled[k] = v; any = true; }
      if (any) { out.years![i] = filled as unknown as LookupYear; if (have.annualTaxAmount == null && y.annualTaxAmount != null) fromBills++; }
    }
    for (const d of Array.isArray(f.priorYearsDelinquent) ? f.priorYearsDelinquent : []) {
      if (!d?.taxYear || out.defaults!.some(x => sameTaxYear(x.taxYear, d.taxYear) || (d.defaultNumber && x.defaultNumber === d.defaultNumber))) continue;
      out.defaults!.push({
        taxYear: String(d.taxYear), status: d.onPlan ? 'PLAN' : 'OPEN', defaultNumber: d.defaultNumber ?? null, defaultDate: d.defaultDate ?? null,
        amountToRedeem: typeof d.amount === 'number' ? d.amount : null, certificateHolder: d.certificateHolder ?? null,
        notes: "From the county's tax bill" + (d.onPlan ? ': an installment plan for it is in effect.' : '.'),
      });
    }
  }
  if (out.years!.some(y => y.annualTaxAmount != null || y.installment1Amount != null) || out.defaults!.length) out.found = true;
  return { report: out, fromBills };
}
