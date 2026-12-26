/**
 * A county's MPTS (Megabyte, mptsweb.com) tax pages read in code: no AI, nothing guessed. Each fiscal year of a
 * parcel has a Tax Details page (its installments, roll category, every tax code with its rate and amount, the
 * defaulted-taxes balance), and each year's bill is on apps.mptsweb.com — a PDF, and an accessible web page with the
 * values on the roll.
 *
 * A year left unpaid moves from the current secured roll (CS) to the delinquent one (DS): its page is still that year
 * — its own charges, the penalties since, what is owed — and it is part of the parcel's default. A lookup read four
 * such years (Imperial County, 2022-23 to 2025-26) and the AI folded them into one default, so only the current year
 * was saved. Read here, every year the county shows is saved, with its bill.
 */
import type { LookupDefault, LookupReport, LookupYear } from './taxLookupReport';

export interface MptsInstallment { status: string | null; delinquent: string | null; paid: string | null; totalDue: number; totalPaid: number; balance: number }
export interface MptsCharge { code: string; description: string; rate: number | null; first: number; second: number; total: number }
export interface MptsDetails {
  fy: number;
  roll: string | null; rollLabel: string | null;
  installments: MptsInstallment[];
  charges: MptsCharge[];
  totalDue: number | null; totalPaid: number | null; totalBalance: number | null;
  defaulted: { number: string | null; plan: boolean; annualPayment: number | null; balance: number | null } | null;
  /** The year's bill on apps.mptsweb.com as this page links it: the PDF and the accessible page. */
  billPdf: string | null; billPage: string | null;
}
export interface MptsBill {
  taxYear: number | null; land: number | null; improvements: number | null; personal: number | null; exemptions: number | null;
  net: number | null; defaultNumber: string | null; defaultDate: string | null; billDate: string | null; escapeYear: number | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (s: string | null | undefined): number | null => {
  const t = String(s ?? '').replace(/[$,\s]/g, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};
/** "4/10/2026" → "2026-04-10". */
export const mdy = (s: string | null | undefined): string | null => {
  const m = String(s ?? '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
};
const cell = (h: string) => h
  .replace(/<sup[^>]*>([\s\S]*?)<\/sup>/gi, '$1')
  .replace(/<span[^>]*class="sr-only"[^>]*>[\s\S]*?<\/span>/gi, '')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#36;/g, '$')
  .replace(/\s+/g, ' ').trim();

/** Every <dl> on the page as its label → value pairs, in order. */
function definitionLists(html: string): Map<string, string>[] {
  return [...html.matchAll(/<dl[^>]*>([\s\S]*?)<\/dl>/gi)].map(m => {
    const pairs = new Map<string, string>();
    for (const p of m[1].matchAll(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi)) {
      const k = cell(p[1]);
      if (!pairs.has(k)) pairs.set(k, cell(p[2]));
    }
    return pairs;
  });
}

const billLink = (html: string, pdf: boolean): string | null => {
  for (const m of html.matchAll(/href\s*=\s*["'](https?:\/\/apps\.mptsweb\.com\/TaxBill[^"']*)["']/gi)) {
    const url = m[1].replace(/&amp;/g, '&');
    if (/DisplayType=HTML/i.test(url) !== !pdf) continue;
    if (pdf && !/RollType=/i.test(url)) continue;
    return url;
  }
  return null;
};

/** The Pay Defaulted Taxes tab: label and value in boxes of their own, not a list. */
function defaultedBox(html: string): Map<string, string> | null {
  const at = html.search(/Pay Defaulted Taxes tab/i);
  if (at < 0) return null;
  const part = html.slice(at, at + 6000);
  const pairs = new Map<string, string>();
  for (const m of part.matchAll(/<strong>\s*([^<]{2,40}?)\s*<\/strong>\s*<\/div>\s*<div[^>]*>([\s\S]*?)<\/div>/gi)) {
    const k = cell(m[1]);
    if (!pairs.has(k)) pairs.set(k, cell(m[2]));
  }
  return pairs.has('Default Number') ? pairs : null;
}

/** One Tax Details page, or null when it is not one (an error page, a search form). */
export function parseMptsDetails(html: string): MptsDetails | null {
  const dls = definitionLists(html);
  const assessment = dls.find(d => d.has('Roll Category'));
  const fy = Number(assessment?.get('Tax Year') ?? html.match(/>\s*YEAR\s*<[\s\S]{0,200}?>\s*((?:19|20)\d{2})\s*</)?.[1]);
  if (!Number.isInteger(fy) || fy < 1990) return null;
  const installments: MptsInstallment[] = dls.filter(d => d.has('Paid Status')).slice(0, 2).map(d => {
    const delinquent = [...d.entries()].find(([k]) => /delinq/i.test(k))?.[1] ?? null;
    const paid = [...d.entries()].find(([k]) => /paid date|date paid/i.test(k))?.[1] ?? null;
    return {
      status: d.get('Paid Status') || null, delinquent: mdy(delinquent), paid: mdy(paid),
      totalDue: money(d.get('Total Due')) ?? 0, totalPaid: money(d.get('Total Paid')) ?? 0, balance: money(d.get('Balance')) ?? 0,
    };
  });
  const charges: MptsCharge[] = dls.filter(d => d.has('Tax Code') && d.has('Description')).map(d => ({
    code: d.get('Tax Code') ?? '', description: d.get('Description') ?? '',
    rate: money(d.get('Rate')),
    first: money(d.get('1st Installment')) ?? 0, second: money(d.get('2nd Installment')) ?? 0,
    total: money(d.get('Total')) ?? r2((money(d.get('1st Installment')) ?? 0) + (money(d.get('2nd Installment')) ?? 0)),
  }));
  if (!installments.length && !charges.length) return null;
  const totals = dls.find(d => d.has('Total Balance'));
  const dflt = defaultedBox(html);
  const rollText = assessment?.get('Roll Category') ?? null;
  return {
    fy, roll: rollText?.match(/^([A-Z]{2,3})\b/)?.[1] ?? null, rollLabel: rollText,
    installments, charges,
    totalDue: money(totals?.get('Total Due')), totalPaid: money(totals?.get('Total Paid')), totalBalance: money(totals?.get('Total Balance')),
    defaulted: dflt ? {
      number: dflt.get('Default Number') || null, plan: /^y/i.test(dflt.get('Pay Plan in Effect') ?? ''),
      annualPayment: money(dflt.get('Annual Payment')), balance: money(dflt.get('Balance')),
    } : null,
    billPdf: billLink(html, true), billPage: billLink(html, false),
  };
}

/**
 * A year's bill as its accessible web page shows it (pageText of RollCatCS.aspx). Its heading prints the year it was
 * printed in ("2026 - 2027 PROPERTY TAX BILL" on a 2025-26 bill), so the year is taken from its payment stub
 * ("TAX YEAR: 2025"), never the heading.
 */
export function parseMptsBill(text: string): MptsBill {
  const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
  const num = (s: string | undefined) => { const v = money(s); return v == null ? null : v; };
  const out: MptsBill = { taxYear: null, land: null, improvements: null, personal: null, exemptions: null, net: null, defaultNumber: null, defaultDate: null, billDate: null, escapeYear: null };
  const start = lines.findIndex(l => /COUNTY VALUES, EXEMPTIONS/i.test(l));
  const netAt = lines.findIndex(l => /^NET TAXABLE VALUE/i.test(l));
  if (start >= 0 && netAt > start) {
    for (let i = start + 1; i < netAt; i++) {
      const label = lines[i];
      // A row: its description, then the prior, current and billed figures. Phone labels ("ASSESSOR (442) …") are not rows.
      if (/\d/.test(label) || !/^[A-Z][A-Z .&'/-]+$/.test(label)) continue;
      const nums = [lines[i + 1], lines[i + 2], lines[i + 3]].map(num);
      if (nums.some(n => n == null)) continue;
      const billed = nums[2]!;
      if (/^LAND/.test(label)) out.land = billed;
      else if (/IMPROVEMENT/.test(label)) out.improvements = r2((out.improvements ?? 0) + billed);
      else if (/PERSONAL/.test(label)) out.personal = r2((out.personal ?? 0) + billed);
      else if (/EXEMPT/.test(label)) out.exemptions = r2((out.exemptions ?? 0) + Math.abs(billed));
    }
  }
  if (netAt >= 0) out.net = num(lines[netAt].replace(/^NET TAXABLE VALUE/i, '').trim() || lines[netAt + 1]);
  const stub = lines.findIndex(l => /^TAX YEAR:?$/i.test(l));
  const y = stub >= 0 ? Number(lines[stub + 1]) : Number(text.match(/TAX YEAR:\s*((?:19|20)\d{2})/i)?.[1]);
  out.taxYear = Number.isInteger(y) && y > 1990 ? y : null;
  const def = text.match(/Default\s*#\s*([A-Z0-9-]+)\s*,\s*default date\s*(\d{1,2}\/\d{1,2}\/\d{4})/i);
  if (def) { out.defaultNumber = def[1]; out.defaultDate = mdy(def[2]); }
  out.billDate = mdy(text.match(/Original bill date\s*(\d{1,2}\/\d{1,2}\/\d{4})/i)?.[1]);
  const esc = Number(text.match(/Escape year:\s*((?:19|20)\d{2})/i)?.[1]);
  out.escapeYear = Number.isInteger(esc) && esc > 1990 ? esc : null;
  return out;
}

/** A year's mailed bill (mptsOriginalBillUrl), as it stands today: what was charged, what was paid and when. */
export interface MailedBill {
  fy: number; annual: number;
  /** The two installments without their late penalties, and the penalty (the 2nd's cost included) on each. */
  installments: [number, number]; penalties: [number, number];
  paid: [string | null, string | null]; delinquent: [string | null, string | null];
  net: number | null; land: number | null; improvements: number | null; exemptions: number | null; billDate: string | null;
}

/**
 * The bill PDF's text (services/pdfForms.ts `layoutText`): "PENALTY & COST $41.01", "1st INSTALLMENT $451.15 2nd
 * INSTALLMENT $410.14", under each "PAID ON 12/12/2025" or "DELINQUENT AFTER 04/10/2026", the total. An installment
 * paid or left past its date prints with its penalty inside, and the county's page for a year paid in full is gone, so
 * the bill is the only place that says a paid year was paid late. Taken only when the halves come out equal once the
 * penalties are off, as California's are; null for any other bill, or a reprint headed with another year.
 */
export function parseMailedBill(text: string): MailedBill | null {
  const flat = text.replace(/[ \t]+/g, ' ');
  const head = flat.match(/COUNTY\s+((?:19|20)\d{2})\s*[-–]\s*((?:19|20)\d{2})\s+PROPERTY TAX BILL/i);
  const stub = flat.match(/TAX YEAR:\s*((?:19|20)\d{2})\b/i);
  const box = flat.match(/1st\s+INSTALLMENT\s*\$\s*([\d,]+\.\d{2})\s*2nd\s+INSTALLMENT\s*\$\s*([\d,]+\.\d{2})([\s\S]{0,400}?)(?=PAYMENT STUB)/i);
  const extra = money(flat.match(/PENALTY\s*&\s*COST\s*\$\s*([\d,]+\.\d{2})/i)?.[1]);
  if (!head || !box || extra == null) return null;
  const fy = Number(head[1]);
  if (Number(head[2]) !== fy + 1 || (stub && Number(stub[1]) !== fy)) return null;
  const a = money(box[1])!, b = money(box[2])!, annual = r2(a + b - extra), half = r2(annual / 2);
  const total = money(box[3].match(/\$\s*([\d,]+\.\d{2})/)?.[1]);
  if (!(annual > 0) || Math.abs(half * 2 - annual) > 0.011 || (total != null && Math.abs(total - (a + b)) > 0.02)) return null;
  const penalties: [number, number] = [r2(a - half), r2(annual === r2(half * 2) ? b - half : b - r2(annual - half))];
  if (penalties.some(p => p < 0) || Math.abs(penalties[0] + penalties[1] - extra) > 0.02) return null;
  const marks = [...box[3].matchAll(/(PAID ON|DELINQUENT AFTER)\s+(\d{1,2}\/\d{1,2}\/\d{4})/gi)].slice(0, 2);
  if (marks.length < 2) return null;
  const on = (i: 0 | 1, k: RegExp) => (k.test(marks[i][1]) ? mdy(marks[i][2]) : null);
  const row = (k: RegExp) => { const m = flat.match(k); return m ? money(m[1]) : null; };
  return {
    fy, annual, installments: [half, r2(annual - half)], penalties,
    paid: [on(0, /paid/i), on(1, /paid/i)], delinquent: [on(0, /delinq/i), on(1, /delinq/i)],
    net: row(/NET TAXABLE VALUE\s+(?:[\d,]+\s+)*?([\d,]+)\s*(?:\n|$)/i),
    land: row(/\bLAND\s+[\d,]+\s+[\d,]+\s+([\d,]+)/i),
    improvements: row(/STRUCTURAL IMPROVEMENTS\s+[\d,]+\s+[\d,]+\s+([\d,]+)/i),
    exemptions: ((v: number | null) => (v == null ? null : Math.abs(v)))(row(/EXEMPTION\s+-?[\d,]+\s+-?[\d,]+\s+(-?[\d,]+)/i)),
    billDate: mdy(flat.match(/Original bill date\s*(\d{1,2}\/\d{1,2}\/\d{4})/i)?.[1]),
  };
}

/**
 * A year's bill on apps.mptsweb.com as it stands on this year's roll (no roll year): the PDF, or with `page` the
 * accessible web page. For a past year left unpaid that is a reprint headed with this year ("2026 - 2027 PROPERTY
 * TAX BILL" over the 2025-26 tax); for a past year paid, the county's error page. The bill mailed for a past year
 * is mptsOriginalBillUrl.
 */
export function mptsBillUrl(county: string, asmt: string, fy: number, page = false): string {
  return `https://apps.mptsweb.com/TaxBillv2/Default.aspx?County=${encodeURIComponent(county)}&Asmt=${asmt.replace(/\D/g, '')}&TaxYear=${fy}&RollCat=CS&RollYr=&RollType=S${page ? '&DisplayType=HTML' : ''}`;
}

/**
 * A past year's bill as it was mailed: the year's own roll (RollYr), headed with that year ("2024 - 2025 PROPERTY TAX
 * BILL", its original bill date). Without the roll year a year left unpaid came back as this year's reprint, and a
 * lookup put that on every earlier year, so each year's Bill opened a bill headed 2026 - 2027. The current year's
 * roll answers this with an error page: its bill is the one its Tax Details page links.
 */
export function mptsOriginalBillUrl(county: string, asmt: string, fy: number): string {
  return `https://apps.mptsweb.com/TaxBillv2/Default.aspx?County=${encodeURIComponent(county)}&Asmt=${asmt.replace(/\D/g, '')}&TaxYear=${fy}&RollCat=CS&RollYr=${fy}&RollType=S`;
}

export const fiscalLabel = (fy: number) => `${fy}-${fy + 1}`;
const isOnePercent = (c: MptsCharge) => c.code === '00001' || /^1\s*PERCENT/i.test(c.description);
const lastOfMonth = (today: string) => { const [y, m] = today.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

/**
 * One year from its Tax Details page and its bill (when read). California's installments: Nov 1 and Feb 1. The page of
 * a year on the delinquent roll puts all of its tax in the 2nd installment and its interest in what is owed; its
 * mailed bill (`mailed`) has the two installments, the penalty on each and any paid before it defaulted.
 */
export function mptsYear(d: MptsDetails, bill: MptsBill | null, pageUrl: string, defaultNumber: string | null, mailed: MailedBill | null = null): LookupYear {
  const sum = (f: (c: MptsCharge) => number) => r2(d.charges.reduce((t, c) => t + f(c), 0));
  const base = [sum(c => c.first), sum(c => c.second)];
  const annual = sum(c => c.total) || r2(base[0] + base[1]);
  const delinquentRoll = /^D/.test(d.roll ?? '');
  const inst = d.installments.map((i, n) => {
    const amount = base[n] > 0 ? base[n] : i.totalDue > 0 ? i.totalDue : null;
    const shown = base[n] > 0 || i.totalDue > 0;
    const paidFull = shown && i.balance === 0 && i.totalPaid > 0;
    // Paid late: the total paid holds the penalty. Late and owing: the total due does.
    const charged = base[n] > 0 && !delinquentRoll ? Math.max(0, r2((paidFull ? i.totalPaid : i.totalDue) - base[n])) : 0;
    return { shown, amount, paidFull, penalty: i.balance > 0 ? Math.max(0, r2(i.totalDue - base[n])) : 0, charged, ...i };
  });
  const own = delinquentRoll && mailed?.fy === d.fy ? mailed : null;
  const anyPaid = inst.some(i => i.totalPaid > 0);
  const balance = d.totalBalance ?? r2(inst.reduce((t, i) => t + i.balance, 0));
  const status: LookupYear['status'] = balance === 0 && anyPaid ? 'PAID'
    : delinquentRoll || inst.some(i => /late|delinq/i.test(i.status ?? '')) ? 'DELINQUENT'
    : anyPaid ? 'PARTIALLY_PAID' : 'UNPAID';
  const one = d.charges.find(isOnePercent);
  const rate = d.charges.reduce((t, c) => t + (c.rate ?? 0), 0);
  const fromOne = one && one.rate ? Math.round(one.total / (one.rate / 100)) : null;
  const due = [`${d.fy}-11-01`, `${d.fy + 1}-02-01`];
  const pick = (n: 0 | 1) => {
    const i = inst[n];
    if (!i?.shown) return {};
    return {
      amount: i.amount, due: due[n], delinquent: i.delinquent, penalty: i.charged || null,
      // Paid, by the page's own date when it shows one; a paid installment with no date stays unmarked (the year's status says it).
      paid: i.paidFull ? i.paid : null,
    };
  };
  const billed = (n: 0 | 1) => ({ amount: own!.installments[n], due: due[n], delinquent: own!.delinquent[n] ?? inst[n]?.delinquent ?? null, penalty: own!.penalties[n] || null, paid: own!.paid[n] });
  const [a, b] = own ? [billed(0), billed(1)] : [pick(0), pick(1)];
  const where = delinquentRoll
    ? `Tax Details · ${d.rollLabel ?? 'delinquent roll'} — left unpaid${defaultNumber ? `, part of default ${defaultNumber}` : ''}`
    : `Tax Details · ${d.rollLabel ?? 'current roll'}`;
  return {
    taxYear: fiscalLabel(d.fy), annualTaxAmount: own?.annual ?? (annual || null), status,
    installment1Penalty: a.penalty ?? null, installment2Penalty: b.penalty ?? null,
    installment1Amount: a.amount ?? null, installment1Due: a.due ?? null, installment1Delinquent: a.delinquent ?? null, installment1Paid: a.paid ?? null,
    installment2Amount: b.amount ?? null, installment2Due: b.due ?? null, installment2Delinquent: b.delinquent ?? null, installment2Paid: b.paid ?? null,
    assessedValue: bill?.net ?? fromOne, landValue: bill?.land ?? null, improvementValue: bill?.improvements ?? null,
    exemptionsValue: bill?.exemptions ?? null,
    taxRate: rate > 0 ? Math.round(rate * 1e6) / 1e6 : null,
    specialAssessments: d.charges.filter(c => !isOnePercent(c) && c.total > 0).map(c => ({ name: c.description, amount: c.total })),
    penaltiesOwed: r2(inst.reduce((t, i) => t + i.penalty, 0)) || null,
    balanceOwed: balance,
    readFrom: bill?.billDate ? `${where} · bill dated ${bill.billDate}${bill.escapeYear ? ` (escape assessment for ${bill.escapeYear})` : ''}` : where,
    pageUrl,
  };
}

/** A year paid in full, from its mailed bill: the county's Tax Details page for it is gone. */
export function mailedYear(m: MailedBill): LookupYear {
  const [p1, p2] = m.paid;
  return {
    taxYear: fiscalLabel(m.fy), annualTaxAmount: m.annual, status: p1 && p2 ? 'PAID' : p1 || p2 ? 'PARTIALLY_PAID' : 'UNPAID',
    installment1Amount: m.installments[0], installment1Due: `${m.fy}-11-01`, installment1Delinquent: m.delinquent[0], installment1Paid: p1, installment1Penalty: m.penalties[0] || null,
    installment2Amount: m.installments[1], installment2Due: `${m.fy + 1}-02-01`, installment2Delinquent: m.delinquent[1], installment2Paid: p2, installment2Penalty: m.penalties[1] || null,
    assessedValue: m.net, landValue: m.land, improvementValue: m.improvements, exemptionsValue: m.exemptions,
    readFrom: `the year's own bill${m.billDate ? `, dated ${m.billDate}` : ''}`, fillOnly: true,
  };
}

/**
 * The parcel's report from its MPTS pages: every year, and the default with the years it covers. Null when no page
 * could be read in code (the site's layout changed): the AI reads the pages instead. `paid`: years with no page, from
 * their mailed bills.
 */
export function mptsReport(pages: { url: string; details: MptsDetails; bill: MptsBill | null; mailed?: MailedBill | null }[], apn: string, today: string, county: string, paid: MailedBill[] = []): LookupReport | null {
  if (!pages.length) return null;
  const dflt = pages.find(p => p.details.defaulted?.number)?.details.defaulted ?? null;
  const fromBill = pages.find(p => p.bill?.defaultNumber)?.bill ?? null;
  const number = dflt?.number ?? fromBill?.defaultNumber ?? null;
  const years = pages.map(p => mptsYear(p.details, p.bill, p.url, number, p.mailed));
  const delinquent = pages.filter(p => /^D/.test(p.details.roll ?? '')).map(p => p.details.fy).sort((a, b) => a - b);
  const defaults: LookupDefault[] = [];
  if (dflt && (dflt.balance ?? 0) > 0) {
    // The year that defaulted: the fiscal year ending on the default date (June 30), else the oldest year left unpaid.
    const dy = fromBill?.defaultDate ? Number(fromBill.defaultDate.slice(0, 4)) - 1 : delinquent[0] ?? null;
    if (dy) {
      const covers = delinquent.filter(fy => fy !== dy).map(fiscalLabel);
      defaults.push({
        taxYear: fiscalLabel(dy), status: dflt.plan ? 'PLAN' : 'OPEN', defaultNumber: number,
        defaultDate: fromBill?.defaultDate ?? null,
        taxAmount: r2(years.filter(y => delinquent.some(fy => fiscalLabel(fy) === y.taxYear)).reduce((t, y) => t + (y.annualTaxAmount ?? 0), 0)) || null,
        amountToRedeem: dflt.balance, redeemGoodThrough: lastOfMonth(today),
        payPlan: dflt.plan && dflt.annualPayment != null ? { installment: dflt.annualPayment } : null,
        notes: `${county} County's defaulted tax balance through the end of the month${covers.length ? `, which also pays ${covers.join(', ')}` : ''}.`,
        coversYears: covers,
      });
    }
  }
  years.push(...paid.map(mailedYear));
  years.sort((a, b) => Number(b.taxYear.slice(0, 4)) - Number(a.taxYear.slice(0, 4)));
  return {
    found: true, apn, sourceUrl: pages[0].url, taxingAuthority: `${county} County Tax Collector`,
    years, defaults,
    notes: `Read from the county's own pages for ${years.length} year${years.length === 1 ? '' : 's'} (${years.map(y => y.taxYear).join(', ')}).`,
  };
}
