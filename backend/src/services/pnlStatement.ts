/**
 * A property's profit and loss (operating) statement, built from Sollux's records and the owner's picks
 * (lib/pnlStatement.ts does the arithmetic):
 *
 * - Income: rent by lease, named by its unit (collected, or the rent roll on the billed basis, with fees charged to
 *   tenants; each lease's rent roll is kept too, for counting from one month), and the utilities tenants pay back
 *   (reimbursement invoices, and utilities billed with the rent), which the owner counts as income, takes off the
 *   utility costs, leaves out, or leaves out with the accounts tenants pay back.
 * - Expenses: the cost ledger's lines (lib/costLedger.ts) by type — each bill account, logged expense, tax year,
 *   policy and loan — on the paid or billed basis. A bill account lists the kinds of charge its bills printed (a
 *   hauler's contamination charge, an environmental fee…), and every line its late fees and penalties: the bills'
 *   penalties and fees, a tax installment paid with a penalty, a loan payment's late fee, a card fee on a payment.
 *   Any can be left out on its own, or every late fee and penalty at once.
 * - Accounts a loan's escrow pays are counted only when debt service is left out (otherwise the loan payment holds them).
 *
 * The picks are kept per property (`app_settings` `pnl-picks:<userId>:<propertyId>`), so the statement opens the way
 * it was left. PDF and CSV are the same statement as files, made for a lender or buyer: units, never tenants' names;
 * what each cost is, never who bills it or an account's number; nothing about what the owner left out; plain or on the
 * Sollux letterhead; the period with a month of it beside, those with each line's share of income, a column per month
 * (a T-12), or the first with the months after it.
 */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { db } from '../config/db';
import { buildLedger } from '../lib/costLedger';
import { typeOfAccount, operatingCharge, monthsBetween } from '../lib/costTypes';
import { billMonthsFor } from './billMonths';
import { billCharges, isFeeLikeCharge } from './chargeAnalytics';
import { groupCharges } from '../lib/chargeNames';
import { IN_BILL_FEES, lateFeesOf } from '../lib/billFees';
import { grossCharge, ownCharges } from '../lib/ownCharges';
import { monthRentDue } from '../lib/rentDue';
import {
  applyPicks, cleanPicks, DEFAULT_PICKS, EXPENSE_ORDER, INCOME_ORDER, SECTION_LABELS, fileSections, statementTitle,
  type Basis, type PnlCharge, type PnlLine, type PnlPicks, type PnlRaw, type PnlSection, type FileSection,
} from '../lib/pnlStatement';
import { printable, wrap } from './rentLedger';
import { designPnlPdf, figureHeads, type DesignInput } from './pnlPdfDesign';
import { FEE_KEY, backTaxLine, taxCoverage, insuranceCoverage, taxYearMonths, type PolicyTermIn } from '../lib/pnlCoverage';
import { paidLatePenalty, yearInstallments } from '../lib/propertyTaxRules';
import { sameTaxYear } from '../lib/taxLookupReport';
import { assessmentCap, annualFromPolicy } from '../lib/propertyOutlook';

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v == null ? 0 : Number(v));
const ym = (d: Date) => d.toISOString().slice(0, 7);
const picksKey = (userId: string, propertyId: string) => `pnl-picks:${userId}:${propertyId}`;
const FEE_LABEL = 'Late fees and penalties';
/** A charge line that is a late fee or penalty (counted with the bill's penalties and fees, not on its own). */
const FEE_TEXT = /\blate\b|penalt|\bfinance charge\b|\binterest charge\b|returned (check|payment)|\bnsf\b|reconnect|disconnect|door ?hanger|(?<!(?:trash|refuse|waste|garbage|recycling|organics|debris)\s)collection fee/i;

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

/**
 * Each kind of charge, by month: added up from the bills (and payments, loans, tax) that printed it, one kind however
 * each bill worded it (lib/chargeNames.ts), with each time it was charged.
 */
class Charges {
  private items: { label: string; amount: number; bill: string; month: string; date: string; fee: boolean }[] = [];
  constructor(private months: string[], private provider = '') {}
  add(label: string, month: string, amount: number, o: { bill: string; date: Date; fee?: boolean }) {
    if (!this.months.includes(month) || !(Math.abs(amount) > 0.004) || !label.trim()) return;
    this.items.push({ label: label.trim(), amount, bill: o.bill, month, date: o.date.toISOString().slice(0, 10), fee: !!o.fee });
  }
  list(): PnlCharge[] {
    const fees = this.items.filter(i => i.fee);
    const kinds = groupCharges(this.items.filter(i => !i.fee), this.provider).map(k => ({ keys: k.keys.map(x => `kind:${x}`), name: k.name, items: k.items,
      // A penalty by another name (contamination, a service interrupt): left out with every late fee and penalty.
      fee: k.items.some(i => IN_BILL_FEES.test(i.label) && isFeeLikeCharge(i.label)) }));
    if (fees.length) kinds.push({ keys: [FEE_KEY], name: FEE_LABEL, items: fees, fee: true });
    return kinds.map((k): PnlCharge => {
      const months = Object.fromEntries(this.months.map(m => [m, 0])) as Record<string, number>;
      for (const i of k.items) months[i.month] = r2(months[i.month] + i.amount);
      return {
        key: k.keys[0], keys: k.keys, label: k.name, months, total: r2(k.items.reduce((t, i) => t + i.amount, 0)), bills: k.items.length, ...(k.fee ? { fee: true } : {}),
        times: [...k.items].sort((a, b) => b.date.localeCompare(a.date) || b.month.localeCompare(a.month)).map(i => ({ date: i.date, month: i.month, label: i.label.slice(0, 160), amount: r2(i.amount) })),
      };
    }).filter(c => Math.abs(c.total) > 0.004).sort((a, b) => Number(b.key === FEE_KEY) - Number(a.key === FEE_KEY) || Number(!!b.fee) - Number(!!a.fee) || b.total - a.total);
  }
}

/** The statement's figures before the picks: every section and line with its months. */
export async function pnlRaw(userId: string, propertyId: string, from: string, to: string, basis: Basis) {
  const property = await db.property.findFirst({ where: { id: propertyId, userId }, select: { id: true, nickname: true, address: true, city: true, state: true, _count: { select: { units: true } } } });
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
  // Rent is named by its unit: the files go to lenders and buyers, so never by the tenant. Two leases of one unit in
  // the months shown are told apart by when each ran.
  const sameUnit = new Map<string, number>();
  for (const l of leases) { const u = l.unit.unitLabel?.trim() || 'Rent'; sameUnit.set(u, (sameUnit.get(u) ?? 0) + 1); }
  const span = (l: typeof leases[number]) => {
    const mon = (d: Date) => `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    const a = l.startDate ? mon(l.startDate) : null;
    const b = l.status === 'ACTIVE' || !l.endDate ? 'now' : mon(l.endDate);
    return a ? `${a} – ${b}` : b;
  };
  const unitName = (l: typeof leases[number]) => {
    const u = l.unit.unitLabel?.trim() || 'Rent';
    return (sameUnit.get(u) ?? 0) > 1 ? `${u} (${span(l)})` : u;
  };
  const who = (l: typeof leases[number]) => l.leaseTenants.map(t => t.tenant.fullName).join(' & ') || null;
  // Utilities billed with the rent: their share of what the tenant pays.
  const utilShare = (l: typeof leases[number]) => { const rent = num(l.rentAmount); const u = l.utilityCharges.reduce((t, c) => t + num(c.amount), 0); return rent > 0 && u > 0 ? Math.min(1, u / rent) : 0; };
  // What the rent roll asks of each lease each month it ran (the part month at move-in).
  const rentDue = (l: typeof leases[number], m: string) => {
    const mStart = new Date(`${m}-01T00:00:00.000Z`);
    const [y, mo] = m.split('-').map(Number);
    const mEnd = new Date(Date.UTC(y, mo, 1));
    if (l.status === 'PENDING') return 0;
    if (l.startDate && l.startDate >= mEnd) return 0;
    if (l.status !== 'ACTIVE' && l.endDate && l.endDate < mStart) return 0;
    return monthRentDue({ rentAmount: l.rentAmount, startDate: l.startDate, firstMonthRent: l.firstMonthRent, proratedNextMonth: l.proratedNextMonth } as any, mStart) || 0;
  };
  const rentLines = new Map<string, PnlLine>(), withRentUtil = new Map<string, PnlLine>();
  const rentLine = (l: typeof leases[number]) => {
    let line = rentLines.get(l.id);
    if (!line) { line = { key: `rent:${l.id}`, label: unitName(l), who: who(l), sub: l.status === 'ACTIVE' ? null : l.status.toLowerCase(), link: `/tenants/ledger/${l.id}`, months: zero(), due: zero() }; rentLines.set(l.id, line); }
    return line;
  };
  const utilLine = (l: typeof leases[number]) => {
    let line = withRentUtil.get(l.id);
    if (!line) { line = { key: `rentutil:${l.id}`, label: `${unitName(l)} — utilities billed with rent`, who: who(l), months: zero(), due: zero() }; withRentUtil.set(l.id, line); }
    return line;
  };
  // The rent roll, for counting from one month (whatever the basis).
  for (const l of leases) {
    const share = utilShare(l);
    for (const m of months) {
      const due = rentDue(l, m);
      if (!due) continue;
      const util = r2(due * share);
      rentLine(l).due![m] = r2(due - util);
      if (util) utilLine(l).due![m] = util;
    }
  }
  if (basis === 'paid') {
    const pays = await db.rentPayment.findMany({ where: { leaseId: { in: leases.map(l => l.id) }, status: 'RECEIVED', paidDate: { gte: start, lt: end } }, select: { leaseId: true, amount: true, paidDate: true } });
    for (const p of pays) {
      const l = leases.find(x => x.id === p.leaseId)!; const m = ym(p.paidDate); const share = utilShare(l);
      const util = r2(num(p.amount) * share);
      rentLine(l).months[m] = r2((rentLine(l).months[m] ?? 0) + num(p.amount) - util);
      if (util) utilLine(l).months[m] = r2((utilLine(l).months[m] ?? 0) + util);
    }
  } else {
    // The rent roll: each month a lease ran, its rent for that month, none ahead of today.
    for (const line of [...rentLines.values(), ...withRentUtil.values()]) {
      for (const m of months) if (m <= thisMonth) line.months[m] = line.due![m] ?? 0;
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
  const hasDue = (l: PnlLine) => Object.values(l.due ?? {}).some(v => Math.abs(v) > 0.004);
  for (const l of rentLines.values()) if (nonZero(l) || hasDue(l)) section('RENT', 'income').lines.push(l);
  section('RENT', 'income').lines.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));

  // Utilities paid back: invoices (billed) or their payments (paid), and utilities billed with the rent.
  const reimb = section('REIMBURSEMENTS', 'income');
  if (basis === 'paid') {
    const pays = await db.reimbursementPayment.findMany({ where: { leaseId: { in: leases.map(l => l.id) }, paidDate: { gte: start, lt: end } }, select: { leaseId: true, amount: true, paidDate: true } });
    const by = new Map<string, PnlLine>();
    for (const p of pays) {
      const l = leases.find(x => x.id === p.leaseId)!;
      const line = by.get(l.id) ?? { key: `reimb:${l.id}`, label: unitName(l), who: who(l), months: zero() };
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
      const line = by.get(l.id) ?? { key: `reimb:${l.id}`, label: unitName(l), who: who(l), months: zero() };
      const m = ym(inv.periodEnd);
      line.months[m] = r2(line.months[m] + num(inv.total) + num(inv.creditApplied));
      by.set(l.id, line);
    }
    reimb.lines.push(...[...by.values()].filter(nonZero));
  }
  reimb.lines.push(...[...withRentUtil.values()].filter(l => nonZero(l) || hasDue(l)));
  reimb.lines.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));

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
  const providerOf = new Map((await db.utilityAccount.findMany({ where: { id: { in: [...new Set(statements.map(s => s.utilityAccountId))] } }, select: { id: true, providerName: true } })).map(a => [a.id, a.providerName]));
  const chargesFor = (accountId: string) => { let c = chargesBy.get(accountId); if (!c) { c = new Charges(months, providerOf.get(accountId)); chargesBy.set(accountId, c); } return c; };
  for (const s of statements) {
    const m = monthOf.get(s.id)?.month || ym(s.statementDate);
    if (!months.includes(m)) continue;
    const c = chargesFor(s.utilityAccountId);
    const on = { bill: s.id, date: s.statementDate };
    const fees = num(s.penaltiesFees);
    const breakdown = (s.rawDataJson as any)?.chargeBreakdown;
    const printed = breakdown && typeof breakdown === 'object' && !Array.isArray(breakdown)
      ? Object.entries(breakdown).map(([label, v]) => [label, Number(v)] as const).filter(([, v]) => Number.isFinite(v) && Math.abs(v) > 0.004) : [];
    // The bill's late fees: its penalties and fees less the other fees they hold (contamination, a service interrupt),
    // which are charges of their own below.
    // Only what is in the bill's own charge can be taken off it: never more than it charged (a balance carried in).
    const charge = operatingCharge(s), most = grossCharge(printed, charge) + 0.01, its = ownCharges(printed, charge);
    const lateLines = its.filter(([label]) => FEE_TEXT.test(label));
    const late = lateFeesOf(fees, printed, label => lateLines.some(([l]) => l === label));
    if (late <= most) c.add(lateLines.map(([label]) => label).join(', ') || FEE_LABEL, m, late, { ...on, fee: true });
    // Its own charges, less the credits, the totals and a loan's payment.
    const own = its.filter(([label]) => !FEE_TEXT.test(label) && !/payment|credit|total|amount due|adjustment/i.test(label));
    for (const [label, v] of Object.entries(billCharges(providerOf.get(s.utilityAccountId) ?? '', Object.fromEntries(own)))) if (v <= most) c.add(label, m, v, on);
  }
  // Fees paid on top of a bill (a card or convenience fee), on the paid basis.
  if (basis === 'paid' && accountIds.length) {
    const pays = await db.payment.findMany({ where: { utilityAccountId: { in: accountIds }, paymentDate: { gte: start, lt: end }, feeAmount: { gt: 0 }, status: { notIn: ['FAILED', 'PENDING'] } }, select: { id: true, utilityAccountId: true, feeAmount: true, paymentDate: true } });
    for (const p of pays) chargesFor(p.utilityAccountId).add('Card or convenience fee on a payment', ym(p.paymentDate), num(p.feeAmount), { bill: p.id, date: p.paymentDate, fee: true });
  }
  // Loans: each payment's late fee.
  const loanIds = ledger.lines.filter(l => l.source === 'loan').map(l => l.key.slice('loan:'.length));
  if (loanIds.length) {
    const lp = await db.loanPayment.findMany({ where: { loanId: { in: loanIds }, lateFee: { gt: 0 }, date: { gte: start, lt: end } }, select: { id: true, loanId: true, lateFee: true, date: true } });
    for (const p of lp) chargesFor(`loan:${p.loanId}`).add('Late fee paid with the payment', ym(p.date), num(p.lateFee), { bill: p.id, date: p.date, fee: true });
  }
  // Property tax: what an installment was paid above its figure (a penalty, the processor's fee).
  const taxIds = ledger.lines.filter(l => l.source === 'tax' && l.key.startsWith('tax:')).map(l => l.key.slice('tax:'.length));
  if (taxIds.length && basis === 'paid') {
    const years = await db.taxAssessment.findMany({ where: { id: { in: taxIds } }, select: { id: true, annualTaxAmount: true, installment1Amount: true, installment2Amount: true, installment1Penalty: true, installment2Penalty: true, installment1Paid: true, installment2Paid: true, installment1Delinquent: true, installment2Delinquent: true, payments: { where: { kind: 'INSTALLMENT' }, select: { installment: true } } } });
    const paid = await db.propertyTaxPayment.findMany({ where: { taxAssessmentId: { in: taxIds }, kind: 'INSTALLMENT', date: { gte: start, lt: end } }, select: { id: true, taxAssessmentId: true, installment: true, amount: true, fee: true, date: true } });
    for (const p of paid) {
      const t = years.find(y => y.id === p.taxAssessmentId); if (!t) continue;
      const figure = num(p.installment === 2 ? t.installment2Amount : t.installment1Amount) || num(t.annualTaxAmount) / 2;
      const extra = r2(num(p.amount) + num(p.fee) - figure);
      if (extra > 0.004) chargesFor(`tax:${p.taxAssessmentId}`).add('Tax penalties and fees', ym(p.date), extra, { bill: p.id, date: p.date, fee: true });
    }
    // Only marked paid: the late penalty on file.
    for (const t of years) for (const i of [1, 2] as const) {
      const at = i === 1 ? t.installment1Paid : t.installment2Paid, late = paidLatePenalty(t, i);
      if (at && at >= start && at < end && late > 0 && !t.payments.some(p => (p.installment ?? 1) === i)) chargesFor(`tax:${t.id}`).add('Tax penalties and fees', ym(at), late, { bill: `${t.id}:${i}`, date: at, fee: true });
    }
  }

  // Each account's kind (the files' totals by kind), and the accounts tenants pay back: those their reimbursement
  // set-ups name, else every account on the property of the kinds they share, and any whose bills went on an invoice.
  const propAccounts = await db.utilityAccount.findMany({ where: { propertyId, isPersonal: false }, select: { id: true, category: true } });
  const kindOf = new Map(propAccounts.map(a => [a.id, a.category as string]));
  const setups = await db.utilityReimbursement.findMany({ where: { leaseId: { in: leases.map(l => l.id) }, enabled: true }, select: { rulesJson: true, accountIdsJson: true } });
  const billedBack = new Set<string>();
  for (const su of setups) {
    const ids = Array.isArray(su.accountIdsJson) ? (su.accountIdsJson as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    if (ids.length) { ids.forEach(id => billedBack.add(id)); continue; }
    const cats = new Set((Array.isArray(su.rulesJson) ? su.rulesJson as any[] : []).map(r => r?.category).filter(Boolean));
    for (const a of propAccounts) if (cats.has(a.category)) billedBack.add(a.id);
  }
  const invoiced = await db.reimbursementInvoiceLine.findMany({
    where: { statementId: { not: null }, invoice: { status: { notIn: ['DRAFT', 'VOID'] }, reimbursement: { leaseId: { in: leases.map(l => l.id) } } } },
    select: { statementId: true },
  });
  if (invoiced.length) {
    const st = await db.statement.findMany({ where: { id: { in: invoiced.map(i => i.statementId!) } }, select: { utilityAccountId: true }, distinct: ['utilityAccountId'] });
    st.forEach(x => billedBack.add(x.utilityAccountId));
  }

  for (const l of ledger.lines) {
    const type = l.type;
    const accountId = l.source === 'account' ? l.key.slice('account:'.length) : null;
    const line: PnlLine = {
      key: l.key, label: l.label, sub: l.sub, link: l.link,
      months: Object.fromEntries(months.map(m => [m, r2(l.months[m]?.[field] ?? 0)])),
      ...(accountId ? { kind: kindOf.get(accountId) ?? null, ...(type === 'UTILITIES' && billedBack.has(accountId) ? { billedBack: true } : {}) } : {}),
    };
    const id = accountId ?? l.key;
    const c = chargesBy.get(id)?.list();
    if (c?.length) line.charges = c;
    if (nonZero(line)) section(type, 'expense').lines.push(line);
  }
  // Bills a loan's escrow pays: counted when debt service is left out, where nothing else holds them.
  for (const a of escrowedAccounts) {
    const type = typeOfAccount(a.category, a.providerName);
    if (!type || type === 'DEBT_SERVICE') continue;
    const line: PnlLine = { key: `account:${a.id}`, label: a.providerName, sub: 'paid from the loan’s escrow', link: `/properties/${a.propertyId}/utilities/${a.id}`, months: zero(), escrowed: true, kind: a.category };
    for (const s of statements.filter(x => x.utilityAccountId === a.id)) {
      const m = monthOf.get(s.id)?.month || ym(s.statementDate);
      if (line.months[m] !== undefined) line.months[m] = r2(line.months[m] + operatingCharge(s));
    }
    const c = chargesBy.get(a.id)?.list();
    if (c?.length) line.charges = c;
    if (nonZero(line)) section(type, 'expense').lines.push(line);
  }

  // ── Property tax and insurance by the months each tax year and policy covers (lib/pnlCoverage.ts) ──
  const cover = await coverage(propertyId, months, start);
  const order = [...INCOME_ORDER, ...EXPENSE_ORDER];
  const covered: Record<string, PnlLine[]> = {};
  if (cover.tax) covered.PROPERTY_TAX = [...cover.tax.lines, ...(sections.get('PROPERTY_TAX')?.lines ?? []).filter(l => !/^(tax|taxpay|taxdefault):/.test(l.key))];
  if (cover.insurance) covered.INSURANCE = [...cover.insurance.lines, ...(sections.get('INSURANCE')?.lines ?? []).filter(l => !cover.insurance!.stands.has(l.key))];
  for (const k of Object.keys(covered)) if (!sections.has(k)) section(k, 'expense');
  const raw: PnlRaw = {
    months,
    sections: order.map(k => sections.get(k)).filter((s): s is PnlSection => !!s && (s.lines.length > 0 || s.key === 'RENT' || !!covered[s.key])),
    units: await db.unit.count({ where: { propertyId } }),
    covered, gaps: [...(cover.tax?.gaps ?? []), ...(cover.insurance?.gaps ?? [])],
    // On the billed basis a year's tax and a policy's premium belong to the months they cover.
    ...(basis === 'billed' ? { defaultCount: Object.fromEntries(Object.keys(covered).map(k => [k, 'covered' as const])) } : {}),
  };
  return { property: { id: property.id, name: property.nickname || property.address, address: [property.address, property.city, property.state].filter(Boolean).join(', '), units: property._count.units }, raw };
}

const DAY = 86_400_000;
const POLICY_KIND: Record<string, string> = { PROPERTY: 'Property', LIABILITY: 'Liability', FLOOD: 'Flood', EARTHQUAKE: 'Earthquake', UMBRELLA: 'Umbrella', WIND: 'Wind', OTHER: 'Other' };
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const yearOn = (d: Date) => new Date(Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), d.getUTCDate()));
/** A premium finance agreement's charge, as its loan's notes print it ("finance charge $212.40 over the term"). */
const financeChargeOf = (notes: string | null | undefined) => { const m = String(notes ?? '').match(/finance charge\s*(?:of\s*)?\$\s?([\d,]+(?:\.\d{1,2})?)/i); return m ? Number(m[1].replace(/,/g, '')) : null; };

/**
 * The property's tax years and policy terms, counted by the months each covers in the months shown: null for a
 * section with nothing to count that way (no tax year with a figure; no policy or premium finance loan with a term).
 * Months before the property was bought are not missing.
 */
async function coverage(propertyId: string, months: string[], start: Date) {
  const prop = await db.property.findUnique({ where: { id: propertyId }, select: { state: true, acquisitionDate: true } });
  const since = prop?.acquisitionDate && prop.acquisitionDate > start ? isoDay(prop.acquisitionDate) : null;
  const taxRows = await db.taxAssessment.findMany({
    where: { propertyId },
    select: {
      id: true, taxYear: true, annualTaxAmount: true, escrowLoanId: true, status: true, penaltiesOwed: true, balanceOwed: true, lookedUpAt: true,
      installment1Amount: true, installment1Delinquent: true, installment1Paid: true, installment2Amount: true, installment2Delinquent: true, installment2Paid: true,
      installment1Penalty: true, installment2Penalty: true,
      payments: { where: { kind: 'INSTALLMENT' }, select: { installment: true, amount: true, fee: true } },
    },
  });
  const defaults = await db.taxDefault.findMany({
    where: { propertyId },
    select: { taxYear: true, coversYears: true, status: true, redeemedOn: true, taxAmount: true, penalties: true, costs: true, amountToRedeem: true, redeemGoodThrough: true, payPlanJson: true, payments: { select: { date: true, amount: true, fee: true } } },
  });
  const asOf = isoDay(new Date());
  const day = (d: Date | null) => (d ? isoDay(d) : null), figure = (v: unknown) => (v == null ? null : num(v as any));
  /** The year's installments, the late penalty on each and what was left unpaid (lib/propertyTaxRules.ts). */
  const yearIn = (y: typeof taxRows[number]) => {
    const logged = (i: 1 | 2) => { const of = y.payments.filter(p => (p.installment ?? 1) === i); return of.length ? r2(of.reduce((t, p) => t + num(p.amount) + num(p.fee), 0)) : null; };
    const own = defaults.find(d => [d.taxYear, ...d.coversYears].some(n => sameTaxYear(n, y.taxYear)));
    const f = yearInstallments(prop?.state, {
      taxYear: y.taxYear, status: y.status, annual: num(y.annualTaxAmount),
      amounts: [figure(y.installment1Amount), figure(y.installment2Amount)],
      delinquent: [day(y.installment1Delinquent), day(y.installment2Delinquent)],
      paid: [day(y.installment1Paid), day(y.installment2Paid)],
      logged: [logged(1), logged(2)],
      penalty: [figure(y.installment1Penalty), figure(y.installment2Penalty)],
      penaltiesOwed: figure(y.penaltiesOwed), balanceOwed: figure(y.balanceOwed), lookedUpAt: day(y.lookedUpAt),
      default: own ? { redeemedOn: day(own.redeemedOn) } : null,
    }, asOf);
    return { id: y.id, taxYear: y.taxYear, escrowed: !!y.escrowLoanId, ...f };
  };
  let tax: ReturnType<typeof taxCoverage> | null = null;
  if (taxRows.some(y => num(y.annualTaxAmount) > 0)) {
    const fiscal = taxRows.some(y => taxYearMonths(y.taxYear)?.fiscal) || (!taxRows.some(y => taxYearMonths(y.taxYear)) && prop?.state === 'CA');
    const years = taxRows.map(yearIn), link = `/portfolio/${propertyId}?tab=Tax`;
    tax = taxCoverage(years, months, { fiscal, capPct: assessmentCap(prop?.state ?? '', false).pct, since, link });
    // What the county adds each month to tax left unpaid after June 30.
    const interest = backTaxLine(years.filter(y => !y.escrowed), String(prop?.state ?? '').toUpperCase().startsWith('CA') ? defaults.map(d => ({
      taxYear: d.taxYear, covers: d.coversYears, status: d.status, redeemedOn: day(d.redeemedOn),
      taxAmount: figure(d.taxAmount), penalties: d.penalties != null || d.costs != null ? r2(num(d.penalties) + num(d.costs)) : null,
      toRedeem: figure(d.amountToRedeem), goodThrough: day(d.redeemGoodThrough), planBalance: (d.payPlanJson as { balance?: number | null } | null)?.balance ?? null,
      payments: d.payments.map(p => ({ date: isoDay(p.date), amount: r2(num(p.amount) + num(p.fee)) })),
    })) : [], months, { asOf, since, link });
    if (interest) tax.lines.push(interest);
  }
  // Policies, and premium finance agreements on the insurance accounts (a policy with no premium on file takes its loan's).
  const accounts = (await db.utilityAccount.findMany({ where: { propertyId, isPersonal: false }, select: { id: true, category: true, providerName: true, escrowLoanId: true } }))
    .filter(a => typeOfAccount(a.category, a.providerName) === 'INSURANCE');
  const policies = await db.insurancePolicy.findMany({
    where: { propertyId, isPersonal: false },
    select: { id: true, carrier: true, policyType: true, premiumAmount: true, premiumFrequency: true, termPremium: true, effectiveDate: true, expirationDate: true, utilityAccountId: true, utilityAccount: { select: { escrowLoanId: true } } },
  });
  const loans = accounts.length ? await db.loan.findMany({ where: { utilityAccountId: { in: accounts.map(a => a.id) } }, select: { id: true, utilityAccountId: true, originalAmount: true, originationDate: true, notes: true } }) : [];
  const terms: PolicyTermIn[] = [];
  const used = new Set<string>();
  for (const p of policies) {
    const loan = p.utilityAccountId ? loans.find(l => l.utilityAccountId === p.utilityAccountId) : undefined;
    const from = p.effectiveDate ?? loan?.originationDate ?? null;
    if (!from) continue;
    const to = p.expirationDate && p.expirationDate > from ? p.expirationDate : yearOn(from);
    const annual = annualFromPolicy(p);
    let premium = num(p.termPremium) > 0 ? num(p.termPremium) : annual && annual > 0 ? r2(annual * Math.round((to.getTime() - from.getTime()) / DAY) / 365) : 0;
    if (!(premium > 0) && loan && num(loan.originalAmount) > 0) premium = num(loan.originalAmount);
    if (!(premium > 0)) continue;
    if (loan) used.add(loan.id);
    terms.push({
      key: p.id, label: p.carrier, from: isoDay(from), to: isoDay(to), premium, financeCharge: loan ? financeChargeOf(loan.notes) : null,
      escrowed: !!p.utilityAccount?.escrowLoanId, link: `/portfolio/${propertyId}?tab=Insurance`,
      stands: [`policy:${p.id}`, ...(p.utilityAccountId ? [`account:${p.utilityAccountId}`] : [])],
      kind: p.policyType, kindLabel: POLICY_KIND[p.policyType] ?? String(p.policyType).toLowerCase(),
    });
  }
  for (const l of loans) {
    if (used.has(l.id) || !l.originationDate || !(num(l.originalAmount) > 0)) continue;
    const a = accounts.find(x => x.id === l.utilityAccountId)!;
    terms.push({
      key: `loan-${l.id}`, label: a.providerName, from: isoDay(l.originationDate), to: isoDay(yearOn(l.originationDate)), premium: num(l.originalAmount),
      financeCharge: financeChargeOf(l.notes), escrowed: !!a.escrowLoanId, link: `/properties/${propertyId}/utilities/${a.id}`, stands: [`account:${a.id}`],
      kind: 'PROPERTY', kindLabel: POLICY_KIND.PROPERTY,
    });
  }
  const insurance = terms.length ? { ...insuranceCoverage(terms, months, { since, link: `/portfolio/${propertyId}?tab=Insurance` }), stands: new Set(terms.flatMap(x => x.stands)) } : null;
  return { tax, insurance };
}

/** The statement as the owner left it (or with the picks given, not saved). */
export async function pnlStatement(userId: string, propertyId: string, from: string, to: string, basis: Basis, picks?: PnlPicks) {
  const { property, raw } = await pnlRaw(userId, propertyId, from, to, basis);
  const p = picks ?? (await loadPicks(userId, propertyId));
  return { property, from, to, basis, ...applyPicks(raw, p) };
}

// ── Files: what a lender or buyer reads — units, not tenants; what each cost is, not who bills it or what was left out ──

const money = (n: number, cents = true) => `${n < -0.004 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 })}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthName = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
const shortMonth = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(2, 4)}`;
export const periodWords = (from: string, to: string) => (from === to ? monthName(from) : `${monthName(from)} – ${monthName(to)}`);
const basisWords = (b: Basis) => (b === 'paid' ? 'Cash basis (what was paid and received)' : 'Billed basis (what was billed and charged)');
const today = () => { const d = new Date(); return `${monthName(d.toISOString().slice(0, 7)).replace(/ \d{4}$/, '')} ${d.getUTCDate()}, ${d.getUTCFullYear()}`; };

type Statement = Awaited<ReturnType<typeof pnlStatement>>;

/** The rows the files print, in order: headings, lines, section totals, the statement's totals. */
interface Row { kind: 'heading' | 'section' | 'single' | 'line' | 'subtotal' | 'total' | 'grand'; label: string; months?: Record<string, number>; amount?: number }
function fileRows(s: Statement): Row[] {
  const secs = fileSections(s);
  const rows: Row[] = [];
  const block = (list: FileSection[]) => {
    for (const sec of list) {
      // One line named for its section ("Insurance", "Vacancy and credit loss (5% of rent)") is the section's own row.
      const only = sec.lines.length === 1 ? sec.lines[0] : null;
      if (only && only.label.toLowerCase().startsWith(sec.label.toLowerCase())) { rows.push({ kind: 'single', label: only.label, months: sec.months, amount: sec.total }); continue; }
      rows.push({ kind: 'section', label: sec.label });
      for (const l of sec.lines) rows.push({ kind: 'line', label: l.label, months: l.months, amount: l.amount });
      if (sec.lines.length > 1) rows.push({ kind: 'subtotal', label: `Total ${sec.label.toLowerCase()}`, months: sec.months, amount: sec.total });
    }
  };
  const t = s.totals;
  rows.push({ kind: 'heading', label: 'Income' });
  block(secs.filter(x => x.kind === 'income'));
  rows.push({ kind: 'total', label: 'Total income', months: t.months.income, amount: t.income });
  rows.push({ kind: 'heading', label: 'Operating expenses' });
  block(secs.filter(x => x.kind === 'expense' && x.key !== 'CAPITAL' && x.key !== 'DEBT_SERVICE'));
  rows.push({ kind: 'total', label: 'Total operating expenses', months: t.months.operating, amount: t.operating });
  rows.push({ kind: 'grand', label: 'Net operating income', months: t.months.noi, amount: t.noi });
  const below = secs.filter(x => (x.key === 'CAPITAL' && s.picks.capital) || (x.key === 'DEBT_SERVICE' && s.picks.debtService));
  if (below.length) {
    block(below);
    rows.push({ kind: 'grand', label: 'Net cash flow', months: t.months.net, amount: t.net });
  }
  return rows;
}

const INK = rgb(0.11, 0.13, 0.19), MUTED = rgb(0.42, 0.45, 0.5), RULE = rgb(0.85, 0.83, 0.8);

export async function pnlPdf(s: Statement): Promise<Uint8Array> {
  // The Sollux letterhead and the owner summary are drawn to the owner's templates (services/pnlPdfDesign.ts);
  // plain stays the bare statement below.
  if (s.picks.style !== 'plain') return designedPdf(s);
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const columns of partsShown(s)) plainPart(s, doc, regular, bold, columns);
  return doc.save();
}

/** What the file shows, in order: the period's figures, a column per month (twelve at most), or one after the other. */
function partsShown(s: Statement): ('total' | 'monthly' | 'months')[] {
  const c = s.picks.columns;
  const byMonth = s.months.length > 1 && s.months.length <= 12;
  if (c === 'both') return byMonth ? ['total', 'months'] : ['total'];
  return [c === 'months' && !byMonth ? 'total' : c];
}

function plainPart(s: Statement, doc: PDFDocument, regular: PDFFont, bold: PDFFont, columns: 'total' | 'monthly' | 'months') {
  const landscape = columns === 'months';
  const W = landscape ? 792 : 612, H = landscape ? 612 : 792, M = landscape ? 36 : 54, AMT = W - M;
  const n = s.months.length;
  const income = s.totals.income;
  // The figure columns: [heading, width, value of a row].
  type Col = { head: string; width: number; value: (r: Row) => string };
  const cols: Col[] = columns === 'months'
    ? [...s.months.map(m => ({ head: shortMonth(m), width: 0, value: (r: Row) => (r.months ? money(r.months[m] ?? 0, false) : '') })),
      { head: n === 12 ? 'T-12' : 'Total', width: 0, value: (r: Row) => (r.amount != null ? money(r.amount, false) : '') }]
    : figureHeads(s, columns).map((head, i) => ({
      head, width: i === 2 ? 62 : 88,
      value: (r: Row) => (r.amount == null ? '' : i === 0 ? money(r.amount) : i === 1 ? money(r.amount / n) : Math.abs(income) > 0.004 && r.kind !== 'heading' ? `${((r.amount / income) * 100).toFixed(1)}%` : ''),
    }));
  const labelW = landscape ? 150 : W - 2 * M - cols.reduce((t, c) => t + c.width, 0) - 8;
  if (landscape) { const each = (W - 2 * M - labelW) / cols.length; cols.forEach(c => { c.width = each; }); }
  const figSize = landscape ? 6.6 : 9.5;

  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;
  const text = (t: string, x: number, size: number, font: PDFFont, color = INK) => page.drawText(printable(font, t), { x, y, size, font, color });
  const right = (t: string, xr: number, size: number, font: PDFFont, color = INK) => {
    const p = printable(font, t); page.drawText(p, { x: xr - font.widthOfTextAtSize(p, size), y, size, font, color });
  };
  const rule = (weight = 0.5, color = RULE, from = M) => page.drawLine({ start: { x: from, y: y + (landscape ? 7 : 9) }, end: { x: AMT, y: y + (landscape ? 7 : 9) }, thickness: weight, color });

  // ── Header ──
  const title = statementTitle(s);
  const metaLine = `${periodWords(s.from, s.to)} · ${basisWords(s.basis)}`;
  text(title, M, 16, bold); y -= 20;
  text(s.property.name, M, 11, bold); y -= 14;
  if (s.property.address && s.property.address !== s.property.name) { text(s.property.address, M, 9, regular, MUTED); y -= 12; }
  text(metaLine, M, 9, regular, MUTED); y -= 22;

  const colHeads = () => {
    if (cols.length === 1) return;
    let x = M + labelW;
    for (const c of cols) { x += c.width; right(c.head, x - 2, landscape ? 6.6 : 8, bold, MUTED); }
    page.drawLine({ start: { x: M, y: y - 4 }, end: { x: AMT, y: y - 4 }, thickness: 0.6, color: RULE });
    y -= landscape ? 16 : 20;
  };
  const need = (h: number) => {
    if (y - h >= M) return;
    page = doc.addPage([W, H]); y = H - M;
    text(`${s.property.name} · ${title}`, M, 8, regular, MUTED); y -= 16;
    colHeads();
  };
  colHeads();

  const rowsOut = fileRows(s);
  for (const [ri, r] of rowsOut.entries()) {
    const size = r.kind === 'grand' ? (landscape ? 8 : 11) : r.kind === 'heading' ? (landscape ? 8.5 : 11) : r.kind === 'total' ? (landscape ? 7.5 : 10) : landscape ? 7 : 9.5;
    const font = r.kind === 'line' ? regular : bold;
    const indent = r.kind === 'line' ? 12 : 0;
    const lines = wrap(font, r.label, size, labelW - indent - 6);
    const h = lines.length * (size + 3) + (r.kind === 'heading' ? 6 : r.kind === 'grand' || r.kind === 'total' ? 6 : 1);
    need(h + 4);
    if (r.kind === 'heading') { y -= 2; text(r.label.toUpperCase(), M, size, bold, INK); y -= size + 5; continue; }
    if (r.kind === 'section') { text(r.label, M, size, bold); y -= size + 3; continue; }
    if (r.kind === 'total' || r.kind === 'grand') {
      y -= 4;
      page.drawLine({ start: { x: M, y: y + size + 4 }, end: { x: AMT, y: y + size + 4 }, thickness: r.kind === 'grand' ? 1.2 : 0.8, color: rgb(0.55, 0.55, 0.55) });
    } else if (r.kind === 'subtotal') rule(0.4);
    lines.forEach((ln, i) => {
      text(ln, M + indent, size, font, r.kind === 'subtotal' ? MUTED : INK);
      if (i === 0) {
        let x = M + labelW;
        for (const c of cols) { x += c.width; right(c.value(r), x - 2, r.kind === 'line' ? figSize : Math.min(size, landscape ? 7 : size), font, r.kind === 'subtotal' ? MUTED : INK); }
      }
      y -= size + 3;
    });
    // A section's last line, with no total under it, ends the section.
    const endsSection = r.kind === 'line' && !['line', 'subtotal'].includes(rowsOut[ri + 1]?.kind ?? '');
    y -= r.kind === 'grand' || r.kind === 'total' ? 9 : r.kind === 'subtotal' || r.kind === 'single' || endsSection ? 6 : 0;
  }

  y -= 6; need(12); text(`Prepared ${today()}.`, M, 8, regular, MUTED);
}

/** The statement on the Sollux templates: the same rows and title the plain file prints. */
function designedPdf(s: Statement): Promise<Uint8Array> {
  const below = s.picks.debtService && s.picks.capital ? 'Financing and capital' : s.picks.debtService ? 'Financing' : s.picks.capital ? 'Capital spending' : '';
  const base = {
    title: statementTitle(s), property: s.property,
    months: s.months, from: s.from, to: s.to, basis: s.basis,
    rows: fileRows(s), income: s.totals.income, noiMonths: s.totals.months.noi,
    belowLabel: below || null, prepared: today(),
  };
  return designPnlPdf(partsShown(s).map((c): DesignInput => ({
    ...base, columns: c === 'monthly' ? 'monthly' : 'total',
    // The owner summary keeps its look whatever its columns; the months after it are the month-by-month table.
    layout: s.picks.style === 'summary' && !(c === 'months' && s.picks.columns === 'both') ? 'summary' : c === 'months' ? 'months' : 'classic',
  })));
}

/** The statement as a spreadsheet: one row per line (no tenants, nothing left out), a column per month and the total. */
export function pnlCsv(s: Statement): string {
  const q = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const fig = (n: number) => n.toFixed(2);
  const rows: string[][] = [
    [statementTitle(s)], [s.property.name], ...(s.property.address && s.property.address !== s.property.name ? [[s.property.address]] : []),
    [`${periodWords(s.from, s.to)} · ${basisWords(s.basis)}`], [],
    ['Section', 'Line', ...s.months.map(monthName), 'Total', ...(s.months.length > 1 ? ['Per month'] : [])],
  ];
  let section = '';
  for (const r of fileRows(s)) {
    if (r.kind === 'heading') { section = ''; continue; }
    if (r.kind === 'section') { section = r.label; continue; }
    rows.push([r.kind === 'line' || r.kind === 'subtotal' ? section : '', r.label, ...s.months.map(m => fig(r.months?.[m] ?? 0)), fig(r.amount ?? 0), ...(s.months.length > 1 ? [fig((r.amount ?? 0) / s.months.length)] : [])]);
    if (r.kind === 'single' || r.kind === 'subtotal') section = '';
  }
  return rows.map(r => r.map(q).join(',')).join('\n') + '\n';
}

export function pnlFileName(s: { property: { name: string }; from: string; to: string }, ext: 'pdf' | 'csv') {
  return `P&L ${s.property.name} ${s.from}${s.to !== s.from ? ` to ${s.to}` : ''}.${ext}`.replace(/[\\/:*?"<>|]/g, '-');
}

