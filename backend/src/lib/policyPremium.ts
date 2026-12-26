/**
 * What an insurance policy's term costs, as its documents print it: the base premium, each tax and fee the
 * carrier adds (a surplus lines tax, a stamping fee, a policy fee), the company's total, and a broker's or
 * agency's own fee on top of that — and the limits and deductible the coverage section lists. Read from a
 * policy's page-ordered text, label and amount on one line:
 *
 *   Premium  $1,240                          Company Premium and Fees  $1,429.43
 *   Surplus Lines Tax  $37.20                Agency Fee  $75.00
 *   Stamping Fee  $2.23                      Total Amount  $1,504.43
 *   Policy Fee  $150.00
 *   Premium including Taxes and Fees  $1,429.43
 *
 * Taken only when the parts add up to the total printed. A policy document read as one figure used to file
 * the whole term as a single month's bill with nothing saying what it was made of.
 */

export interface PremiumLine { label: string; amount: number }
export interface CoverageLimit { label: string; amount: number; note?: string | null }
export interface PremiumBreakdown {
  /** The premium's parts as printed, the agency fee last when there is one. */
  lines: PremiumLine[];
  /** What the carrier charges for the term: the premium with its taxes and fees. */
  companyTotal: number | null;
  /** The broker's or agency's own fee on top of the company's total. */
  agencyFee: number | null;
  /** Everything the term costs: the company's total and the agency fee. */
  total: number | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (s: string) => parseFloat(s.replace(/[$,\s]/g, ''));
// The amount ends the line, or is followed by a short note ("$100,000  ANY ONE PREMISES").
const AMOUNT = /\$\s*(-?[\d,]+(?:\.\d{2})?)(?:\s{2,}([A-Za-z][A-Za-z ]{0,30}))?\s*$/;

/** Each "label  $amount" line, with the label tidied ("Surplus Lines Tax"). */
function labelled(text: string): { label: string; amount: number; at: number; note: string | null }[] {
  const out: { label: string; amount: number; at: number; note: string | null }[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.replace(/\s+$/, '');
    // pdf-parse puts the amount on the next line: "Stamping Fee" / "$2.23".
    if (!AMOUNT.test(line) && /^\s*\$\s*[\d,]+(?:\.\d{2})?\s*$/.test(lines[i + 1] ?? '')) line = `${line}  ${lines[i + 1]!.trim()}`;
    const m = line.match(AMOUNT);
    if (!m) continue;
    const label = line.slice(0, m.index).replace(/[:.\s]+$/, '').replace(/\s{2,}/g, ' ').trim();
    if (!label || label.length > 60 || /\$/.test(label)) continue;
    const amount = money(m[1]!);
    if (!Number.isFinite(amount)) continue;
    out.push({ label, amount, at: i, note: m[2]?.trim().toLowerCase() || null });
  }
  return out;
}

const COMPANY_TOTAL = /^(?:total\s+)?premium\s+(?:including|incl\.?|with)\s+(?:all\s+)?taxes(?:\s+and\s+fees)?$|^company\s+premium\s+(?:and|&)\s+fees$|^total\s+(?:policy\s+)?premium(?:\s+(?:and|&)\s+fees)?$|^total\s+(?:policy\s+)?cost$|^total\s+premium,?\s+taxes\s+(?:and|&)\s+fees$/i;
const PART = /premium$|^premium\b|tax$|taxes$|\bfee$|\bfees$|surcharge|assessment|^tria\b|terrorism|inspection|^membership/i;
const SUBTOTAL = /excluding|subtotal|sub-total|before\s+tax/i;
const AGENCY = /^(?:agency|agent|broker(?:'s)?|brokerage|service)\s+fee$/i;
const GRAND = /^total\s+(?:amount|due|cost|price)$|^grand\s+total$|^total$/i;

/**
 * The premium's parts from a policy's text. The parts are the lines just above the company's total that are a
 * premium, a tax or a fee, and they must add up to it; the agency fee and the grand total ("Total Amount") are
 * taken when the grand total is the company's total and the fee.
 */
export function premiumBreakdownFromText(text: string): PremiumBreakdown | null {
  const rows = labelled(text);
  let lines: PremiumLine[] = [];
  let companyTotal: number | null = null;
  for (const [n, row] of rows.entries()) {
    if (!COMPANY_TOTAL.test(row.label) || row.amount <= 0) continue;
    // Walk back over the parts printed above it, at most a dozen lines up.
    const parts: PremiumLine[] = [];
    for (let k = n - 1; k >= 0; k--) {
      const p = rows[k]!;
      if (row.at - p.at > 14) break;
      if (SUBTOTAL.test(p.label) || COMPANY_TOTAL.test(p.label)) continue;
      if (!PART.test(p.label)) break;
      parts.unshift({ label: p.label, amount: p.amount });
    }
    // The parts that add up to it, starting as low as needed: a heading line above ("General Liability Premium
    // $1,240") repeats the premium. ("Premium Excluding TRIA" was skipped above: the base premium once.)
    let fit: PremiumLine[] | null = null;
    for (let from = 0; from <= parts.length - 2 && !fit; from++) {
      const tail = parts.slice(from);
      if (Math.abs(r2(tail.reduce((t, p) => t + p.amount, 0)) - row.amount) < 0.02) fit = tail;
    }
    if (fit) { lines = fit; companyTotal = row.amount; break; }
    // A total on its own ("Company Premium and Fees $1,429.43") still says what the carrier charges.
    companyTotal ??= row.amount;
  }
  // The agency's fee, and the grand total that is the company's total with it.
  let agencyFee: number | null = null;
  let total: number | null = null;
  const fee = rows.find(r => AGENCY.test(r.label) && r.amount > 0 && r.amount < 5000);
  if (fee) {
    const grand = rows.find(r => GRAND.test(r.label) && r.at > fee.at && r.at - fee.at <= 3);
    if (grand && companyTotal != null && Math.abs(r2(companyTotal + fee.amount) - grand.amount) < 0.02) { agencyFee = fee.amount; total = grand.amount; }
    else if (companyTotal != null && !grand) { agencyFee = fee.amount; total = r2(companyTotal + fee.amount); }
  }
  if (!lines.length && companyTotal == null) return null;
  if (!lines.length && companyTotal != null) lines = [{ label: 'Premium, taxes and fees', amount: companyTotal }];
  if (agencyFee != null) lines = [...lines, { label: 'Agency fee', amount: agencyFee }];
  return { lines, companyTotal, agencyFee, total: total ?? companyTotal };
}

const LIMIT = /limit|aggregate|occurrence|injury|dwelling|other\s+structures|personal\s+property|loss\s+of\s+use|liability|medical\s+(?:payments|expense)|fair\s+rental|building/i;

/** Each limit the coverage section prints ("EACH OCCURRENCE LIMIT $1,000,000"), as written but in sentence case. */
export function coverageLimitsFromText(text: string): CoverageLimit[] {
  const out: CoverageLimit[] = [];
  // One coverage section: the limits printed together, not those a later application form repeats.
  let last = -1;
  for (const row of labelled(text)) {
    if (!LIMIT.test(row.label) || row.amount < 1000 || /premium|fee|tax|deductible|rate/i.test(row.label)) continue;
    if (last >= 0 && row.at - last > 6) break;
    last = row.at;
    const label = row.label.toLowerCase().replace(/(^|[.\s/(])([a-z])/g, (_, a: string, b: string) => `${a}${b.toUpperCase()}`).replace(/\s+Limit$/i, '');
    if (out.some(o => o.label === label)) continue;
    out.push({ label, amount: row.amount, ...(row.note ? { note: row.note } : {}) });
    if (out.length >= 12) break;
  }
  return out;
}

/** The deductible in dollars: "DEDUCTIBLE: BI $1,000 PD $1,000", "All Other Perils Deductible $1,000". */
export function deductibleFromText(text: string): number | null {
  const m = text.match(/deductible[^$\n]{0,40}\$\s?([\d,]+(?:\.\d{2})?)/i);
  if (!m) return null;
  const v = money(m[1]!);
  return Number.isFinite(v) && v > 0 && v < 1_000_000 ? v : null;
}

/** What the term costs in all: the total printed, else the company's total and the agency fee, else the premium. */
export function termCost(ins: { termPremium?: number | null; totalCost?: number | null; agencyFee?: number | null; premiumLines?: PremiumLine[] | null }): number | null {
  const lines = ins.premiumLines ?? [];
  const fromLines = lines.length ? r2(lines.reduce((t, l) => t + l.amount, 0)) : null;
  if (ins.agencyFee != null && ins.termPremium != null) {
    const both = r2(ins.termPremium + ins.agencyFee);
    if (ins.totalCost == null || Math.abs(ins.totalCost - both) < 0.02) return both;
  }
  return ins.totalCost ?? fromLines ?? ins.termPremium ?? null;
}

/** A term's cost a month: "$1,504.43 a year is $125.37 a month". */
export function monthlyEquivalent(cost: number, start: Date | null, end: Date | null): number {
  const months = start && end ? Math.max(1, Math.round((end.getTime() - start.getTime()) / (86400000 * 30.4375))) : 12;
  return r2(cost / months);
}

export interface TermShare {
  /** The month of the term it is for: from its first day up to the next one's. */
  from: string;
  to: string;
  amount: number;
  /** Each part of the premium, its share of this month. */
  lines: PremiumLine[];
}

/** The same day `n` months on, the month's last day when it has no such day (Jan 31 → Feb 28). */
function monthsOn(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}

/**
 * A term's premium as its months: May 16 to May 16 is twelve, each with its share of the premium, every tax and every
 * fee, adding up to the term's cost to the cent (the last month takes the odd cents). Paid once, it is what the cover
 * cost every month of the term — as one bill in its first month, a year's insurance read as May's and the next year
 * showed none.
 */
export function termShares(lines: PremiumLine[], start: string, end: string | null): TermShare[] {
  const whole = end && end > start ? (Date.parse(end) - Date.parse(start)) / 86_400_000 : 365;
  const n = Math.max(1, Math.min(36, Math.round(whole / 30.4375)));
  const each = lines.map(l => ({ label: l.label, part: r2(l.amount / n), amount: l.amount }));
  return Array.from({ length: n }, (_, i) => {
    const mine = each.map(l => ({ label: l.label, amount: i < n - 1 ? l.part : r2(l.amount - l.part * (n - 1)) }));
    return { from: monthsOn(start, i), to: i === n - 1 && end && end > start ? end : monthsOn(start, i + 1), amount: r2(mine.reduce((t, l) => t + l.amount, 0)), lines: mine };
  });
}
