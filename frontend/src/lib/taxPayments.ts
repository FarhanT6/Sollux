/**
 * What can be paid to the county on each parcel, for Log a tax payment
 * (components/taxes/TaxPaymentDialog.tsx): each unpaid installment of a year
 * on file — with the penalty a delinquent one carries — and, for each year
 * left unpaid, the plan's next installment and what redeems it — not that
 * year's installments, which the redemption takes the place of. Escrowed
 * years are the lender's to pay and are left out. Pure.
 */
import type { TaxAssessment, TaxDefault } from '../types';
import type { TaxPaymentKind, TaxPaymentPart } from '../api/client';

export interface Payable {
  key: string;
  propertyId: string;
  kind: TaxPaymentKind;
  taxYear: string;
  taxAssessmentId: string | null;
  installment: 1 | 2 | null;
  taxDefaultId: string | null;
  /** What it takes, penalty included. */
  amount: number;
  label: string;
  /** Due date, delinquency and penalty, or the plan's terms. */
  sub: string;
  /** The day it is due (installments, plans), for ordering and "due" ticks. */
  due: string | null;
  late: boolean;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v == null || v === '' ? null : Number(v));
const d10 = (v?: string | null) => (v ? String(v).slice(0, 10) : null);

/** One key for a part whether it came from the list or from a receipt. */
export const partKey = (p: Pick<TaxPaymentPart, 'kind' | 'taxAssessmentId' | 'installment' | 'taxDefaultId' | 'propertyId' | 'taxYear'>) =>
  p.kind === 'INSTALLMENT' ? `I:${p.taxAssessmentId}:${p.installment}`
    : p.kind === 'PLAN' || p.kind === 'REDEEM' ? `${p.kind[0]}:${p.taxDefaultId}`
    : `O:${p.propertyId}:${p.taxYear}`;

/** "2026-2027", "2026-27" and "2026" are one tax year, by the first year they name. */
export const sameTaxYear = (a: string, b: string) => { const x = a.match(/(19|20)\d{2}/)?.[0]; return x != null && x === b.match(/(19|20)\d{2}/)?.[0]; };
/**
 * A year that went unpaid is paid by redeeming it (or its plan), no longer by its installments — the year that
 * defaulted, and the later years its redemption also pays (`coversYears`: California adds each to the default).
 */
export const defaultedYear = (t: Pick<TaxAssessment, 'propertyId' | 'taxYear'>, defaults: Pick<TaxDefault, 'propertyId' | 'taxYear' | 'coversYears' | 'status'>[]) =>
  defaults.some(d => d.propertyId === t.propertyId && (sameTaxYear(d.taxYear, t.taxYear)
    || (d.status !== 'REDEEMED' && (d.coversYears ?? []).some(y => sameTaxYear(y, t.taxYear)))));

export function taxPayables(taxes: TaxAssessment[], defaults: TaxDefault[], fmt: { money: (n: number) => string; date: (d: string) => string }): Payable[] {
  const out: Payable[] = [];
  for (const t of taxes) {
    if (t.escrowLoanId || t.status === 'PAID' || defaultedYear(t, defaults)) continue;
    const insts = t.computed?.installments?.length
      ? t.computed.installments
      : ([1, 2] as const).map(n => ({
          n, amount: num(n === 1 ? t.installment1Amount : t.installment2Amount) ?? (num(t.annualTaxAmount) != null ? r2(Number(t.annualTaxAmount) / 2) : null),
          due: d10(n === 1 ? t.installment1Due : t.installment2Due), delinquentAfter: null, paid: d10(n === 1 ? t.installment1Paid : t.installment2Paid),
          state: (n === 1 ? t.installment1Paid : t.installment2Paid) ? 'paid' as const : 'upcoming' as const, penalty: 0,
        }));
    const single = insts.length === 1;
    for (const i of insts) {
      if (i.paid || i.state === 'paid') continue;
      const base = i.amount ?? (single ? num(t.annualTaxAmount) : null);
      if (base == null) continue;
      const late = i.state === 'delinquent';
      const n = i.n as 1 | 2;
      out.push({
        key: partKey({ kind: 'INSTALLMENT', taxAssessmentId: t.id, installment: n, taxDefaultId: null, propertyId: t.propertyId, taxYear: t.taxYear }),
        propertyId: t.propertyId, kind: 'INSTALLMENT', taxYear: t.taxYear, taxAssessmentId: t.id, installment: n, taxDefaultId: null,
        amount: r2(base + (late ? i.penalty : 0)),
        label: `${t.taxYear} · ${single ? 'annual tax' : n === 1 ? '1st installment' : '2nd installment'}`,
        sub: [i.due ? `due ${fmt.date(i.due)}` : null, i.delinquentAfter ? `delinquent after ${fmt.date(i.delinquentAfter)}` : null,
          late && i.penalty ? `includes ${fmt.money(i.penalty)} penalty` : null].filter(Boolean).join(' · '),
        due: i.due ?? i.delinquentAfter, late,
      });
    }
  }
  for (const d of defaults) {
    if (d.status !== 'OPEN' && d.status !== 'PLAN') continue;
    const plan = d.payPlan;
    const base = { propertyId: d.propertyId, taxYear: d.taxYear, taxAssessmentId: null, installment: null, taxDefaultId: d.id };
    if (d.status === 'PLAN' && plan?.installment != null) {
      out.push({
        ...base, key: partKey({ ...base, kind: 'PLAN' }), kind: 'PLAN', amount: r2(plan.installment),
        label: `${d.taxYear} · plan installment`,
        sub: ['unpaid year on a plan', plan.nextDue ? `due ${fmt.date(d10(plan.nextDue)!)}` : null, plan.remaining != null ? `${plan.remaining} left` : null, plan.balance != null ? `${fmt.money(plan.balance)} balance` : null].filter(Boolean).join(' · '),
        due: d10(plan.nextDue), late: false,
      });
    }
    const redeem = d.status === 'PLAN' && plan?.balance != null ? plan.balance : d.computed?.stated ?? d.computed?.redemption?.total ?? num(d.amountToRedeem);
    out.push({
      ...base, key: partKey({ ...base, kind: 'REDEEM' }), kind: 'REDEEM', amount: redeem != null ? r2(redeem) : 0,
      label: `${d.taxYear} · ${d.status === 'PLAN' ? 'pay off the plan' : 'redeem the unpaid year'}`,
      sub: [d.defaultNumber ? `default ${d.defaultNumber}` : 'unpaid year', d.status === 'PLAN' ? 'plan balance' : d.computed?.stated != null ? "county's figure" : d.computed?.redemption ? 'estimate for today' : null].filter(Boolean).join(' · '),
      due: null, late: true,
    });
  }
  // By parcel, then installments by due date, unpaid years last.
  return out.sort((a, b) => a.propertyId.localeCompare(b.propertyId) || Number(a.taxDefaultId != null) - Number(b.taxDefaultId != null) || (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.label.localeCompare(b.label));
}
