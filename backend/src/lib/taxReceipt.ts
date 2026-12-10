/**
 * A county's property tax payment receipt — a confirmation page, its email, a
 * screenshot — read into lines (services/taxPayments.ts reads it with the
 * model) and each line matched to the parcel and the year or unpaid year it
 * paid, so one checkout over several parcels is logged on each of them.
 * Pure: matched against what is on file, passed in.
 */
import { sameTaxYear, sameStreetAddress } from './taxLookupReport';
import type { TaxPaymentKind } from './taxPayment';

export interface ReceiptLine {
  apn: string | null;
  address: string | null;
  taxYear: string | null;
  /** 1, 2, both, or not said. */
  installment: 1 | 2 | 'both' | null;
  /** What the receipt says it paid, when it says. */
  kind: 'installment' | 'plan' | 'redeem' | null;
  defaultNumber: string | null;
  amount: number;
}
export interface ReceiptRead {
  date: string | null;
  total: number | null;
  confirmation: string | null;
  method: 'ECHECK' | 'CARD' | 'CHECK' | 'CASH' | 'OTHER' | null;
  /** A convenience or service fee the processor added. */
  fee: number | null;
  /** Last 4 of the account or card it was paid from. */
  paidFromLast4: string | null;
  lines: ReceiptLine[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? r2(n) : null;
};
const str = (v: unknown, max = 120): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const isoDay = (v: unknown): string | null => {
  const s = str(v, 40);
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (us) { const y = us[3].length === 2 ? `20${us[3]}` : us[3]; return `${y}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`; }
  return null;
};
const METHODS = ['ECHECK', 'CARD', 'CHECK', 'CASH', 'OTHER'] as const;

/** The model's answer, checked: lines with an amount, figures as numbers, dates as days. */
export function cleanReceipt(raw: any): ReceiptRead {
  const lines: ReceiptLine[] = [];
  for (const l of Array.isArray(raw?.lines) ? raw.lines : []) {
    const amount = money(l?.amount);
    if (amount == null || amount <= 0) continue;
    const inst = l?.installment === 1 || l?.installment === '1' ? 1 : l?.installment === 2 || l?.installment === '2' ? 2 : l?.installment === 'both' ? 'both' : null;
    const kind = ['installment', 'plan', 'redeem'].includes(l?.kind) ? l.kind : null;
    lines.push({ apn: str(l?.apn, 40), address: str(l?.address), taxYear: str(l?.taxYear, 20), installment: inst, kind, defaultNumber: str(l?.defaultNumber, 60), amount });
  }
  const method = METHODS.includes(raw?.method) ? raw.method : null;
  const last4 = str(raw?.paidFromLast4, 10)?.replace(/\D/g, '').slice(-4) || null;
  return { date: isoDay(raw?.date), total: money(raw?.total), confirmation: str(raw?.confirmation, 80), method, fee: money(raw?.fee), paidFromLast4: last4, lines };
}

/** Two parcel numbers are one when their digits agree — one may carry trailing zeros the other leaves off ("012-345-678" / "012345678000"). */
export function sameApn(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? '').replace(/\D/g, ''), y = (b ?? '').replace(/\D/g, '');
  if (x.length < 6 || y.length < 6) return false;
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return long.startsWith(short) && /^0+$/.test(long.slice(short.length));
}

export interface OnFile {
  properties: { id: string; address: string; apn: string | null }[];
  years: {
    id: string; propertyId: string; taxYear: string; apn: string | null;
    installment1Amount: number | null; installment2Amount: number | null; annualTaxAmount: number | null;
    installment1Paid: string | null; installment2Paid: string | null; hasSecond: boolean;
  }[];
  defaults: { id: string; propertyId: string; taxYear: string; status: string; defaultNumber: string | null; planBalance: number | null; planInstallment: number | null }[];
}

export interface DraftPart {
  propertyId: string;
  kind: TaxPaymentKind;
  taxYear: string;
  taxAssessmentId: string | null;
  installment: 1 | 2 | null;
  taxDefaultId: string | null;
  amount: number;
  /** Already marked paid before this receipt (logged by hand, or an older receipt). */
  alreadyPaid?: boolean;
  /** What the matcher could not settle, said to the owner. */
  note?: string;
}

const near = (a: number, b: number | null | undefined, tol = 1) => b != null && Math.abs(a - b) <= tol;
/** An installment paid late carries California's 10% penalty (and $10 cost on the 2nd); Florida's are smaller. */
const nearWithPenalty = (a: number, inst: number | null | undefined) => inst != null && (near(a, inst) || near(a, inst * 1.1) || near(a, inst * 1.1 + 10));

/** Each line of the receipt as the part of the payment it is, on the parcel and year it paid; the lines no parcel matched, with why. */
export function matchReceipt(read: ReceiptRead, onFile: OnFile): { parts: DraftPart[]; unmatched: { line: ReceiptLine; why: string }[] } {
  const parts: DraftPart[] = [];
  const unmatched: { line: ReceiptLine; why: string }[] = [];
  for (const line of read.lines) {
    const prop = onFile.properties.find(p => sameApn(p.apn, line.apn) || onFile.years.some(y => y.propertyId === p.id && sameApn(y.apn, line.apn)))
      ?? (line.address ? onFile.properties.find(p => sameStreetAddress(p.address, line.address)) : undefined);
    if (!prop) { unmatched.push({ line, why: line.apn ? `Parcel ${line.apn} is not on any of your properties` : 'No parcel number or address to match' }); continue; }

    // An unpaid (defaulted) year: by its default number, else its year when the receipt says plan or redeem, or no year record would take it.
    const defs = onFile.defaults.filter(d => d.propertyId === prop.id);
    const def = defs.find(d => line.defaultNumber && d.defaultNumber && d.defaultNumber.replace(/\W/g, '') === line.defaultNumber.replace(/\W/g, ''))
      ?? (line.taxYear ? defs.find(d => sameTaxYear(d.taxYear, line.taxYear!)) : undefined);
    const year = line.taxYear ? onFile.years.find(y => y.propertyId === prop.id && sameTaxYear(y.taxYear, line.taxYear!)) : undefined;
    const toDefault = def && line.kind !== 'installment' && (line.kind === 'plan' || line.kind === 'redeem' || !!line.defaultNumber || !year || (def.status === 'OPEN' || def.status === 'PLAN'));
    if (def && toDefault) {
      const kind: TaxPaymentKind = line.kind === 'redeem' ? 'REDEEM'
        : line.kind === 'plan' ? 'PLAN'
        : def.status === 'PLAN' ? (def.planBalance != null && line.amount >= def.planBalance - 1 ? 'REDEEM' : 'PLAN')
        : 'REDEEM';
      parts.push({ propertyId: prop.id, kind, taxYear: def.taxYear, taxAssessmentId: null, installment: null, taxDefaultId: def.id, amount: line.amount,
        ...(def.status === 'REDEEMED' ? { alreadyPaid: true, note: `${def.taxYear} is already marked redeemed` } : {}) });
      continue;
    }
    if (!year) {
      parts.push({ propertyId: prop.id, kind: 'OTHER', taxYear: line.taxYear ?? 'Year not given', taxAssessmentId: null, installment: null, taxDefaultId: null, amount: line.amount,
        note: `${line.taxYear ?? 'The year'} is not on file for this property: logged as a payment; add the year to mark its installments` });
      continue;
    }
    const i1 = year.installment1Amount ?? (year.annualTaxAmount != null ? (year.hasSecond ? r2(year.annualTaxAmount / 2) : year.annualTaxAmount) : null);
    const i2 = year.hasSecond ? (year.installment2Amount ?? (year.annualTaxAmount != null ? r2(year.annualTaxAmount - (i1 ?? 0)) : null)) : null;
    const inst = (n: 1 | 2, amount: number): DraftPart => ({
      propertyId: prop.id, kind: 'INSTALLMENT', taxYear: year.taxYear, taxAssessmentId: year.id, installment: n, taxDefaultId: null, amount,
      ...((n === 1 ? year.installment1Paid : year.installment2Paid) ? { alreadyPaid: true, note: `${n === 1 ? '1st' : '2nd'} installment is already marked paid` } : {}),
    });
    const both = line.installment === 'both' || (line.installment == null && year.hasSecond && i1 != null && i2 != null && near(line.amount, i1 + i2) && !near(line.amount, i1));
    if (both && year.hasSecond) {
      // Each installment its own figure; what is over them (a penalty) on the 1st.
      const second = i2 != null && i2 < line.amount ? i2 : r2(line.amount / 2);
      parts.push(inst(1, r2(line.amount - second)), inst(2, second));
      continue;
    }
    if (line.installment === 1 || line.installment === 2) { parts.push(inst(line.installment === 2 && year.hasSecond ? 2 : 1, line.amount)); continue; }
    // Not said: the unpaid installment whose figure it is (penalty or not), else the first unpaid.
    const unpaid = ([1, 2] as const).filter(n => (n === 1 || year.hasSecond) && !(n === 1 ? year.installment1Paid : year.installment2Paid));
    const n = unpaid.find(k => nearWithPenalty(line.amount, k === 1 ? i1 : i2)) ?? unpaid[0] ?? 1;
    parts.push(inst(n, line.amount));
  }
  return { parts, unmatched };
}
