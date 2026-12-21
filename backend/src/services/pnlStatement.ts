/**
 * A property's profit and loss (operating) statement, built from Sollux's records and the owner's picks
 * (lib/pnlStatement.ts does the arithmetic):
 *
 * - Income: rent by lease (collected, or the rent roll on the billed basis, with fees charged to tenants), and the
 *   utilities tenants pay back (reimbursement invoices, and utilities billed with the rent), which the owner counts as
 *   income, takes off the utility costs, or leaves out.
 * - Expenses: the cost ledger's lines (lib/costLedger.ts) by type — each bill account, logged expense, tax year,
 *   policy and loan — on the paid or billed basis. A bill account lists the kinds of charge its bills printed (a
 *   hauler's contamination charge, an environmental fee…), and every line its late fees and penalties: the bills'
 *   penalties and fees, a tax installment paid with a penalty, a loan payment's late fee, a card fee on a payment.
 *   Any can be left out on its own, or every late fee and penalty at once.
 * - Accounts a loan's escrow pays are counted only when debt service is left out (otherwise the loan payment holds them).
 *
 * The picks are kept per property (`app_settings` `pnl-picks:<userId>:<propertyId>`), so the statement opens the way
 * it was left. PDF and CSV are the same statement as files.
 */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { db } from '../config/db';
import { buildLedger } from '../lib/costLedger';
import { typeOfAccount, operatingCharge, monthsBetween } from '../lib/costTypes';
import { billMonthsFor } from './billMonths';
import { monthRentDue } from '../lib/rentDue';
import { applyPicks, chargeKey, cleanPicks, DEFAULT_PICKS, EXPENSE_ORDER, SECTION_LABELS, type Basis, type PnlCharge, type PnlLine, type PnlPicks, type PnlRaw, type PnlSection, type PickedStatement } from '../lib/pnlStatement';
import { printable, wrap } from './rentLedger';

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v == null ? 0 : Number(v));
const ym = (d: Date) => d.toISOString().slice(0, 7);
const picksKey = (userId: string, propertyId: string) => `pnl-picks:${userId}:${propertyId}`;
export const FEE_KEY = 'late-fees-penalties';
const FEE_LABEL = 'Late fees and penalties';
/** A charge line that is a late fee or penalty (counted with the bill's penalties and fees, not on its own). */
const FEE_TEXT = /\blate\b|penalt|\bfinance charge\b|\binterest charge\b|returned (check|payment)|\bnsf\b|reconnect|disconnect|door ?hanger|collection fee/i;

export class PnlError extends Error { constructor(message: string, public status = 400) { super(message); } }

export async function loadPicks(userId: string, propertyId: string): Promise<PnlPicks> {
  const row = await db.appSetting.findUnique({ where: { key: picksKey(userId, propertyId) } });
  if (!row) return { ...DEFAULT_PICKS };
  try { return cleanPicks(JSON.parse(row.value)); } catch { return { ...DEFAULT_PICKS }; }
}
export async function savePicks(userId: string, propertyId: string, picks: unknown): Promise<PnlPicks> {
  const p = cleanPicks(picks);
  const value = JSON.stringify(p);
  await db.appSetting.upsert({ where: { key: picksKey(userId, propertyId) }, create: { key: picksKey(userId, propertyId), value }, update: { value } });
  return p;
}

/** Each kind of charge, by month: added up from the bills (and payments, loans, tax) that printed it. */
class Charges {
  private by = new Map<string, PnlCharge & { fee?: boolean }>();
  constructor(private months: string[]) {}
  add(label: string, month: string, amount: number, fee = false) {
    if (!this.months.includes(month) || !(Math.abs(amount) > 0.004)) return;
    const key = fee ? FEE_KEY : chargeKey(label);
    if (!key) return;
    const c = this.by.get(key) ?? { key, label: fee ? FEE_LABEL : label.trim().slice(0, 80), months: Object.fromEntries(this.months.map(m => [m, 0])), total: 0, bills: 0, ...(fee ? { fee: true } : {}) };
    c.months[month] = r2(c.months[month] + amount);
    c.total = r2(c.total + amount);
    c.bills += 1;
    this.by.set(key, c);
  }
  list() { return [...this.by.values()].filter(c => Math.abs(c.total) > 0.004).sort((a, b) => (a.fee ? -1 : 0) - (b.fee ? -1 : 0) || b.total - a.total); }
}

/** The statement's figures before the picks: every section and line with its months. */
export async function pnlRaw(userId: string, propertyId: string, from: string, to: string, basis: Basis) {
  const property = await db.property.findFirst({ where: { id: propertyId, userId }, select: { id: true, nickname: true, address: true, city: true, state: true } });
  if (!property) throw new PnlError('Property not found.', 404);
  const months = monthsBetween(from, to);
  if (!months.length || months.length > 60) throw new PnlError('Pick up to five years of months.');
  const start = new Date(`${from}-01T00:00:00.000Z`);
  const [ty, tm] = to.split('-').map(Number);
  const end = new Date(Date.UTC(ty, tm, 1));
  const thisMonth = new Date().toISOString().slice(0, 7);
  const zero = () => Object.fromEntries(months.map(m => [m, 0])) as Record<string, number>;
  const sections = new Map<string, PnlSection>();
  const section = (key: string, kind: 'income' | 'expense') => {
    let s = sections.get(key);
    if (!s) { s = { key, label: SECTION_LABELS[key] ?? key, kind, lines: [] }; sections.set(key, s); }
    return s;
  };
  const nonZero = (l: PnlLine) => Object.values(l.months).some(v => Math.abs(v) > 0.004) || (l.charges?.length ?? 0) > 0;

  // ── Income ──
  const leases = await db.lease.findMany({
    where: { unit: { propertyId } },
    select: {
      id: true, status: true, startDate: true, endDate: true, rentAmount: true, firstMonthRent: true, proratedNextMonth: true,
      unit: { select: { unitLabel: true } }, leaseTenants: { select: { tenant: { select: { fullName: true } } } },
      utilityCharges: { select: { amount: true } },
    },
  });
  const leaseName = (l: typeof leases[number]) => [l.unit.unitLabel, l.leaseTenants.map(t => t.tenant.fullName).join(' & ') || null].filter(Boolean).join(' · ') || 'Lease';
  // Utilities billed with the rent: their share of what the tenant pays.
  const utilShare = (l: typeof leases[number]) => { const rent = num(l.rentAmount); const u = l.utilityCharges.reduce((t, c) => t + num(c.amount), 0); return rent > 0 && u > 0 ? Math.min(1, u / rent) : 0; };
  const rentLines = new Map<string, PnlLine>(), withRentUtil = new Map<string, PnlLine>();
  const rentLine = (l: typeof leases[number]) => {
    let line = rentLines.get(l.id);
    if (!line) { line = { key: `rent:${l.id}`, label: leaseName(l), sub: l.status === 'ACTIVE' ? null : l.status.toLowerCase(), link: `/tenants/ledger/${l.id}`, months: zero() }; rentLines.set(l.id, line); }
    return line;
  };
  const utilLine = (l: typeof leases[number]) => {
    let line = withRentUtil.get(l.id);
    if (!line) { line = { key: `rentutil:${l.id}`, label: `${leaseName(l)} — utilities billed with rent`, months: zero() }; withRentUtil.set(l.id, line); }
    return line;
  };
  if (basis === 'paid') {
    const pays = await db.rentPayment.findMany({ where: { leaseId: { in: leases.map(l => l.id) }, status: 'RECEIVED', paidDate: { gte: start, lt: end } }, select: { leaseId: true, amount: true, paidDate: true } });
    for (const p of pays) {
      const l = leases.find(x => x.id === p.leaseId)!; const m = ym(p.paidDate); const share = utilShare(l);
      const util = r2(num(p.amount) * share);
      rentLine(l).months[m] = r2((rentLine(l).months[m] ?? 0) + num(p.amount) - util);
      if (util) utilLine(l).months[m] = r2((utilLine(l).months[m] ?? 0) + util);
    }
  } else {
    // The rent roll: each month a lease ran, its rent for that month (the part month at move-in), none ahead of today.
    for (const l of leases) {
      for (const m of months) {
        if (m > thisMonth) continue;
        const mStart = new Date(`${m}-01T00:00:00.000Z`);
        const [y, mo] = m.split('-').map(Number);
        const mEnd = new Date(Date.UTC(y, mo, 1));
        if (l.startDate && l.startDate >= mEnd) continue;
        if (l.status !== 'ACTIVE' && l.endDate && l.endDate < mStart) continue;
        if (l.status === 'PENDING') continue;
        const due = monthRentDue({ rentAmount: l.rentAmount, startDate: l.startDate, firstMonthRent: l.firstMonthRent, proratedNextMonth: l.proratedNextMonth } as any, mStart);
        if (!due) continue;
        const util = r2(due * utilShare(l));
        rentLine(l).months[m] = r2(rentLine(l).months[m] + due - util);
        if (util) utilLine(l).months[m] = r2(utilLine(l).months[m] + util);
      }
    }
    // Fees charged to tenants (late fees, pet fees…), by kind.
    const charges = await db.rentCharge.findMany({ where: { leaseId: { in: leases.map(l => l.id) }, periodDate: { gte: start, lt: end } }, select: { kind: true, amount: true, periodDate: true, chargedOn: true } });
    const byKind = new Map<string, PnlLine>();
    for (const c of charges) {
      const label = c.kind === 'LATE_FEE' ? 'Late fees charged to tenants' : 'Other charges to tenants (pet, parking, damage…)';
      const key = c.kind === 'LATE_FEE' ? 'tenantfees:late' : 'tenantfees:other';
      const line = byKind.get(key) ?? { key, label, months: zero() };
      const m = ym(c.chargedOn ?? c.periodDate);
      if (line.months[m] !== undefined) line.months[m] = r2(line.months[m] + num(c.amount));
      byKind.set(key, line);
    }
    for (const l of byKind.values()) if (nonZero(l)) section('OTHER_INCOME', 'income').lines.push(l);
  }
  for (const l of rentLines.values()) if (nonZero(l)) section('RENT', 'income').lines.push(l);
  section('RENT', 'income').lines.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));

  // Utilities paid back: invoices (billed) or their payments (paid), and utilities billed with the rent.
  const reimb = section('REIMBURSEMENTS', 'income');
  if (basis === 'paid') {
    const pays = await db.reimbursementPayment.findMany({ where: { leaseId: { in: leases.map(l => l.id) }, paidDate: { gte: start, lt: end } }, select: { leaseId: true, amount: true, paidDate: true } });
    const by = new Map<string, PnlLine>();
    for (const p of pays) {
      const l = leases.find(x => x.id === p.leaseId)!;
      const line = by.get(l.id) ?? { key: `reimb:${l.id}`, label: leaseName(l), months: zero() };
      line.months[ym(p.paidDate)] = r2(line.months[ym(p.paidDate)] + num(p.amount));
      by.set(l.id, line);
    }
    reimb.lines.push(...[...by.values()].filter(nonZero));
  } else {
    const invoices = await db.reimbursementInvoice.findMany({
      where: { reimbursement: { leaseId: { in: leases.map(l => l.id) } }, status: { notIn: ['DRAFT', 'VOID'] }, periodEnd: { gte: start, lt: end } },
      select: { total: true, creditApplied: true, periodEnd: true, reimbursement: { select: { leaseId: true } } },
    });
    const by = new Map<string, PnlLine>();
    for (const inv of invoices) {
      const l = leases.find(x => x.id === inv.reimbursement.leaseId)!;
      const line = by.get(l.id) ?? { key: `reimb:${l.id}`, label: leaseName(l), months: zero() };
      const m = ym(inv.periodEnd);
      line.months[m] = r2(line.months[m] + num(inv.total) + num(inv.creditApplied));
      by.set(l.id, line);
    }
    reimb.lines.push(...[...by.values()].filter(nonZero));
  }
  reimb.lines.push(...[...withRentUtil.values()].filter(nonZero));

  // ── Expenses: the cost ledger's lines ──
  const ledger = await buildLedger(userId, from, to, propertyId);
  const field = basis === 'paid' ? 'paid' : 'charged';
  const accountIds = ledger.lines.filter(l => l.source === 'account').map(l => l.key.slice('account:'.length));
  // The bills behind each account line: their charge kinds and their late fees and penalties, in the month each is named for.
  const escrowedAccounts = await db.utilityAccount.findMany({
    where: { propertyId, isPersonal: false, escrowLoanId: { not: null } }, select: { id: true, providerName: true, category: true, accountNumber: true, propertyId: true },
  });
  const statements = await db.statement.findMany({
    where: {
      utilityAccountId: { in: [...accountIds, ...escrowedAccounts.map(a => a.id)] }, isDownPayment: false,
      statementDate: { gte: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 2, 1)), lt: new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 2, 1)) },
    },
    select: { id: true, utilityAccountId: true, statementDate: true, amountDue: true, trueUpDeferred: true, paymentPlanAmount: true, penaltiesFees: true, rawDataJson: true },
  });
  const { of: monthOf } = await billMonthsFor([...new Set(statements.map(s => s.utilityAccountId))]);
  const chargesBy = new Map<string, Charges>();
  const chargesFor = (accountId: string) => { let c = chargesBy.get(accountId); if (!c) { c = new Charges(months); chargesBy.set(accountId, c); } return c; };
  for (const s of statements) {
    const m = monthOf.get(s.id)?.month || ym(s.statementDate);
    if (!months.includes(m)) continue;
    const c = chargesFor(s.utilityAccountId);
    const fees = num(s.penaltiesFees);
    if (fees > 0) c.add(FEE_LABEL, m, fees, true);
    const breakdown = (s.rawDataJson as any)?.chargeBreakdown;
    if (breakdown && typeof breakdown === 'object' && !Array.isArray(breakdown)) {
      for (const [label, v] of Object.entries(breakdown)) {
        const amount = Number(v);
        if (!Number.isFinite(amount) || !(Math.abs(amount) > 0.004)) continue;
        // The bill's late fee is already its penalties and fees; one only printed on a line is counted there.
        if (FEE_TEXT.test(label)) { if (!(fees > 0)) c.add(FEE_LABEL, m, amount, true); continue; }
        // Lines that are not this bill's charges.
        if (/previous balance|past due|balance forward|payment|credit|total|amount due|adjustment/i.test(label)) continue;
        c.add(label, m, amount);
      }
    }
  }
  // Fees paid on top of a bill (a card or convenience fee), on the paid basis.
  if (basis === 'paid' && accountIds.length) {
    const pays = await db.payment.findMany({ where: { utilityAccountId: { in: accountIds }, paymentDate: { gte: start, lt: end }, feeAmount: { gt: 0 }, status: { notIn: ['FAILED', 'PENDING'] } }, select: { utilityAccountId: true, feeAmount: true, paymentDate: true } });
    for (const p of pays) chargesFor(p.utilityAccountId).add('Card and payment fees', ym(p.paymentDate), num(p.feeAmount), true);
  }
  // Loans: each payment's late fee.
  const loanIds = ledger.lines.filter(l => l.source === 'loan').map(l => l.key.slice('loan:'.length));
  if (loanIds.length) {
    const lp = await db.loanPayment.findMany({ where: { loanId: { in: loanIds }, lateFee: { gt: 0 }, date: { gte: start, lt: end } }, select: { loanId: true, lateFee: true, date: true } });
    for (const p of lp) chargesFor(`loan:${p.loanId}`).add(FEE_LABEL, ym(p.date), num(p.lateFee), true);
  }
  // Property tax: what an installment was paid above its figure (a penalty, the processor's fee).
  const taxIds = ledger.lines.filter(l => l.source === 'tax' && l.key.startsWith('tax:')).map(l => l.key.slice('tax:'.length));
  if (taxIds.length && basis === 'paid') {
    const years = await db.taxAssessment.findMany({ where: { id: { in: taxIds } }, select: { id: true, annualTaxAmount: true, installment1Amount: true, installment2Amount: true } });
    const paid = await db.propertyTaxPayment.findMany({ where: { taxAssessmentId: { in: taxIds }, kind: 'INSTALLMENT', date: { gte: start, lt: end } }, select: { taxAssessmentId: true, installment: true, amount: true, fee: true, date: true } });
    for (const p of paid) {
      const t = years.find(y => y.id === p.taxAssessmentId); if (!t) continue;
      const figure = num(p.installment === 2 ? t.installment2Amount : t.installment1Amount) || num(t.annualTaxAmount) / 2;
      const extra = r2(num(p.amount) + num(p.fee) - figure);
      if (extra > 0.004) chargesFor(`tax:${p.taxAssessmentId}`).add('Tax penalties and fees', ym(p.date), extra, true);
    }
  }

  for (const l of ledger.lines) {
    const type = l.type;
    const line: PnlLine = {
      key: l.key, label: l.label, sub: l.sub, link: l.link,
      months: Object.fromEntries(months.map(m => [m, r2(l.months[m]?.[field] ?? 0)])),
    };
    const id = l.source === 'account' ? l.key.slice('account:'.length) : l.key;
    const c = chargesBy.get(id)?.list();
    if (c?.length) line.charges = c;
    if (nonZero(line)) section(type, 'expense').lines.push(line);
  }
  // Bills a loan's escrow pays: counted when debt service is left out, where nothing else holds them.
  for (const a of escrowedAccounts) {
    const type = typeOfAccount(a.category, a.providerName);
    if (!type || type === 'DEBT_SERVICE') continue;
    const line: PnlLine = { key: `account:${a.id}`, label: a.providerName, sub: 'paid from the loan’s escrow', link: `/properties/${a.propertyId}/utilities/${a.id}`, months: zero(), escrowed: true };
    for (const s of statements.filter(x => x.utilityAccountId === a.id)) {
      const m = monthOf.get(s.id)?.month || ym(s.statementDate);
      if (line.months[m] !== undefined) line.months[m] = r2(line.months[m] + operatingCharge(s));
    }
    const c = chargesBy.get(a.id)?.list();
    if (c?.length) line.charges = c;
    if (nonZero(line)) section(type, 'expense').lines.push(line);
  }

  const order = ['RENT', 'REIMBURSEMENTS', 'OTHER_INCOME', ...EXPENSE_ORDER];
  const raw: PnlRaw = {
    months,
    sections: order.map(k => sections.get(k)).filter((s): s is PnlSection => !!s && (s.lines.length > 0 || s.key === 'RENT')),
  };
  return { property: { id: property.id, name: property.nickname || property.address, address: [property.address, property.city, property.state].filter(Boolean).join(', ') }, raw };
}

/** The statement as the owner left it (or with the picks given, not saved). */
export async function pnlStatement(userId: string, propertyId: string, from: string, to: string, basis: Basis, picks?: PnlPicks) {
  const { property, raw } = await pnlRaw(userId, propertyId, from, to, basis);
  const p = picks ?? (await loadPicks(userId, propertyId));
  return { property, from, to, basis, ...applyPicks(raw, p) };
}

// ── Files ──

const money = (n: number) => `${n < -0.004 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthName = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
export const periodWords = (from: string, to: string) => (from === to ? monthName(from) : `${monthName(from)} – ${monthName(to)}`);
const basisWords = (b: Basis) => (b === 'paid' ? 'Cash basis (what was paid and received)' : 'Billed basis (what was billed and charged)');

/** What the statement leaves out, in words, for the file's notes. */
export function leftOutNotes(s: PickedStatement & { basis: Basis }): string[] {
  const out: string[] = [];
  const offLines = s.sections.flatMap(x => x.lines.filter(l => l.leftOutBy === 'owner').map(l => `${l.label} (${money(l.amount)})`));
  if (offLines.length) out.push(`Left out: ${offLines.join(', ')}.`);
  const offCharges = s.sections.flatMap(x => x.lines.flatMap(l => (l.charges ?? []).filter(c => c.off && l.included).map(c => `${c.label} on ${l.label} (${money(c.total)})`)));
  if (offCharges.length) out.push(`Charges left out: ${offCharges.join(', ')}.`);
  if (s.picks.reimbursements === 'offset' && s.offset) out.push(`Utilities paid back by tenants (${money(s.offset.total)}) are taken off the utility costs.`);
  if (s.picks.reimbursements === 'exclude') out.push('Utilities paid back by tenants are left out.');
  if (!s.picks.debtService) out.push('Debt service is left out (an operating statement).');
  if (!s.picks.capital) out.push('Capital improvements are left out.');
  return out;
}

export async function pnlPdf(s: Awaited<ReturnType<typeof pnlStatement>>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 54, AMT = W - M;
  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;
  const text = (t: string, x: number, size: number, font: PDFFont, color = rgb(0.1, 0.1, 0.1)) => page.drawText(printable(font, t), { x, y, size, font, color });
  const right = (t: string, xr: number, size: number, font: PDFFont, color = rgb(0.1, 0.1, 0.1)) => {
    const p = printable(font, t); page.drawText(p, { x: xr - font.widthOfTextAtSize(p, size), y, size, font, color });
  };
  const need = (h: number) => { if (y - h < M) { page = doc.addPage([W, H]); y = H - M; } };
  const rule = (weight = 0.5) => { page.drawLine({ start: { x: M, y: y + 9 }, end: { x: AMT, y: y + 9 }, thickness: weight, color: rgb(0.6, 0.6, 0.6) }); };

  text('Profit and loss statement', M, 16, bold); y -= 20;
  text(s.property.name, M, 11, bold); y -= 14;
  if (s.property.address && s.property.address !== s.property.name) { text(s.property.address, M, 9, regular, rgb(0.35, 0.35, 0.35)); y -= 12; }
  text(`${periodWords(s.from, s.to)} · ${basisWords(s.basis)}`, M, 9, regular, rgb(0.35, 0.35, 0.35)); y -= 24;

  const row = (label: string, amount: number | null, o: { indent?: number; bold?: boolean; size?: number; muted?: boolean } = {}) => {
    const size = o.size ?? 9.5; const font = o.bold ? bold : regular; const color = o.muted ? rgb(0.45, 0.45, 0.45) : rgb(0.1, 0.1, 0.1);
    const lines = wrap(font, label, size, AMT - M - 110 - (o.indent ?? 0));
    need(lines.length * (size + 3) + 2);
    lines.forEach((ln, i) => { text(ln, M + (o.indent ?? 0), size, font, color); if (i === 0 && amount != null) right(money(amount), AMT, size, font, color); y -= size + 3; });
  };
  const sectionBlock = (sec: PickedStatement['sections'][number], label: string) => {
    if (!sec.included && sec.key !== 'REIMBURSEMENTS') return;
    const shown = sec.lines.filter(l => l.included);
    if (!shown.length && !(sec.key === 'UTILITIES' && s.offset)) return;
    row(label, null, { bold: true, size: 10 });
    for (const l of shown) {
      row(`${l.label}${l.sub ? ` (${l.sub})` : ''}`, l.amount, { indent: 12 });
      if (l.chargesOff > 0.004) row(`less charges left out: ${(l.charges ?? []).filter(c => c.off).map(c => c.label).join(', ')}`, null, { indent: 24, size: 8, muted: true });
    }
    if (sec.key === 'UTILITIES' && s.offset && s.offset.total) row('Less: paid back by tenants', -s.offset.total, { indent: 12 });
    y -= 1; rule(); row(`Total ${label.toLowerCase()}`, sec.total, { bold: true }); y -= 8;
  };

  row('INCOME', null, { bold: true, size: 11 }); y -= 2;
  for (const sec of s.sections.filter(x => x.kind === 'income')) if (sec.included) sectionBlock(sec, sec.label);
  rule(1); row('Total income', s.totals.income, { bold: true, size: 10.5 }); y -= 14;

  row('OPERATING EXPENSES', null, { bold: true, size: 11 }); y -= 2;
  for (const sec of s.sections.filter(x => x.kind === 'expense' && x.key !== 'CAPITAL' && x.key !== 'DEBT_SERVICE')) sectionBlock(sec, sec.label);
  rule(1); row('Total operating expenses', s.totals.operating, { bold: true, size: 10.5 }); y -= 14;
  rule(1.2); row('Net operating income', s.totals.noi, { bold: true, size: 11.5 }); y -= 14;

  const cap = s.sections.find(x => x.key === 'CAPITAL'), debt = s.sections.find(x => x.key === 'DEBT_SERVICE');
  if (s.picks.capital && cap) sectionBlock(cap, cap.label);
  if (s.picks.debtService && debt) sectionBlock(debt, debt.label);
  if (s.picks.capital || s.picks.debtService) { rule(1.2); row('Net cash flow', s.totals.net, { bold: true, size: 11.5 }); y -= 14; }

  const notes = leftOutNotes(s);
  if (notes.length) { y -= 4; row('Notes', null, { bold: true, size: 9 }); for (const n of notes) row(n, null, { size: 8.5, muted: true }); }
  y -= 6; row(`Prepared ${new Date().toISOString().slice(0, 10)} from Sollux records.`, null, { size: 8, muted: true });
  return doc.save();
}

/** The statement as a spreadsheet: one row per line, a column per month and the total. */
export function pnlCsv(s: Awaited<ReturnType<typeof pnlStatement>>): string {
  const q = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const rows: string[][] = [['Section', 'Line', 'Counted', ...s.months.map(monthName), 'Total']];
  const fig = (n: number) => n.toFixed(2);
  for (const sec of s.sections) {
    for (const l of sec.lines) {
      rows.push([sec.label, l.label + (l.sub ? ` (${l.sub})` : ''), l.included ? 'yes' : `no (${l.leftOutBy})`, ...s.months.map(m => fig(l.counted[m] ?? 0)), fig(l.amount)]);
      for (const c of l.charges ?? []) if (c.off) rows.push([sec.label, `  ${c.label} (left out of ${l.label})`, 'no', ...s.months.map(m => fig(-(c.months[m] ?? 0))), fig(-c.total)]);
    }
    if (sec.key === 'UTILITIES' && s.offset) rows.push([sec.label, 'Less: paid back by tenants', 'yes', ...s.months.map(m => fig(-(s.offset!.months[m] ?? 0))), fig(-s.offset.total)]);
    rows.push([sec.label, `Total ${sec.label.toLowerCase()}`, sec.included ? 'yes' : 'no', ...s.months.map(m => fig(sec.months[m] ?? 0)), fig(sec.total)]);
  }
  const t = s.totals;
  rows.push(['', 'Total income', '', ...s.months.map(m => fig(t.months.income[m])), fig(t.income)]);
  rows.push(['', 'Total operating expenses', '', ...s.months.map(m => fig(t.months.operating[m])), fig(t.operating)]);
  rows.push(['', 'Net operating income', '', ...s.months.map(m => fig(t.months.noi[m])), fig(t.noi)]);
  if (s.picks.capital || s.picks.debtService) rows.push(['', 'Net cash flow', '', ...s.months.map(m => fig(t.months.net[m])), fig(t.net)]);
  return rows.map(r => r.map(q).join(',')).join('\n') + '\n';
}

export function pnlFileName(s: { property: { name: string }; from: string; to: string }, ext: 'pdf' | 'csv') {
  return `P&L ${s.property.name} ${s.from}${s.to !== s.from ? ` to ${s.to}` : ''}.${ext}`.replace(/[\\/:*?"<>|]/g, '-');
}
