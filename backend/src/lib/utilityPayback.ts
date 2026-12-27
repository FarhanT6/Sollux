/**
 * Do the utilities tenants pay back add up to the bill? (Rent & tenants → Utility reimbursements,
 * services/utilityPayback.ts.) The owner of a trailer park pays one electric bill and every space pays part of it
 * back; the money sat in each tenant's own payment history, and nothing set it against the bill.
 *
 * Each month: the bills of that month, by the month every other page names them for, against the money that is for
 * them. Money matched to a bill is that bill's month whenever it came. Money logged as utilities and matched to
 * nothing is for the month the owner said, else for the bill of the month it came in — or the month before's, where
 * tenants pay after the bill comes (`lag`).
 */

export const r2 = (n: number) => Math.round(n * 100) / 100;
export const ymOf = (d: Date) => d.toISOString().slice(0, 7);
export const addMonth = (ym: string, n: number) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};

/** The kinds of bill a tenant pays back; the first five are taken to be shared until the owner says which are. */
export const PAYBACK_CATEGORIES = ['ELECTRIC', 'WATER', 'GAS', 'SEWER', 'TRASH', 'INTERNET', 'OTHER'];
const USUAL = PAYBACK_CATEGORIES.slice(0, 5);

export interface PaybackAccount { id: string; category: string; unitId: string | null }

/** What the bills are compared with: the owner's pick, else what tenants are set up to pay or have paid, else the usual kinds. */
export function comparedAccounts(accounts: PaybackAccount[], picked: string[] | null, evidence: { accountIds: Set<string>; categories: Set<string> }): { ids: Set<string>; chosen: boolean } {
  const known = new Set(accounts.map(a => a.id));
  const mine = (picked ?? []).filter(id => known.has(id));
  if (mine.length) return { ids: new Set(mine), chosen: true };
  const shown = accounts.filter(a => evidence.accountIds.has(a.id) || evidence.categories.has(a.category));
  return { ids: new Set((shown.length ? shown : accounts.filter(a => USUAL.includes(a.category))).map(a => a.id)), chosen: false };
}

export interface PaybackMoney {
  id: string; leaseId: string; amount: number; received: Date;
  /** The month the owner put it to, for money matched to no bill. */
  forMonth: string | null;
  matched: { statementId: string | null; accountId: string | null; category: string; month: string; amount: number }[];
}

export interface PaybackPart {
  paymentId: string; leaseId: string; month: string; amount: number;
  /** What put it in this month: a bill or charge it is matched to, the owner, or the day it came in. */
  by: 'bill' | 'owner' | 'date';
}

/** A payment's parts by the month whose bill each is for; `other` is what went to bills not compared here. */
export function placeMoney(p: PaybackMoney, ctx: { compared: Set<string>; categoryOf: Map<string, string>; billMonth: Map<string, string>; lag: number }): { parts: PaybackPart[]; other: number } {
  const kinds = new Set([...ctx.compared].map(id => ctx.categoryOf.get(id)));
  const parts: PaybackPart[] = [];
  let other = 0, matched = 0;
  for (const a of p.matched) {
    matched = r2(matched + a.amount);
    const mine = a.accountId ? ctx.compared.has(a.accountId) : kinds.has(a.category);
    if (!mine) { other = r2(other + a.amount); continue; }
    parts.push({ paymentId: p.id, leaseId: p.leaseId, month: (a.statementId && ctx.billMonth.get(a.statementId)) || a.month, amount: a.amount, by: 'bill' });
  }
  const rest = r2(p.amount - matched);
  if (rest > 0.004) {
    parts.push({ paymentId: p.id, leaseId: p.leaseId, amount: rest, ...(p.forMonth ? { month: p.forMonth, by: 'owner' as const } : { month: addMonth(ymOf(p.received), -ctx.lag), by: 'date' as const }) });
  }
  return { parts, other };
}

/**
 * The utilities in each rent payment of a lease that bills them with the rent, as the property page splits them:
 * what a payment put toward its month pays the rent first, then the utilities.
 */
export function utilitiesInRent(rentAmount: number, charges: { category: string; amount: number }[], pays: { id: string; amount: number; toArrears: number; month: string; paidDate: Date }[]): { id: string; month: string; received: Date; byCategory: { category: string; amount: number }[] }[] {
  const utilities = r2(charges.reduce((t, c) => t + c.amount, 0));
  if (!(utilities > 0)) return [];
  const byMonth = new Map<string, typeof pays>();
  for (const p of pays) byMonth.set(p.month, [...(byMonth.get(p.month) ?? []), p]);
  const out: ReturnType<typeof utilitiesInRent> = [];
  for (const list of byMonth.values()) {
    let rentLeft = Math.max(0, r2(rentAmount - utilities));
    const left = charges.map(c => ({ ...c }));
    for (const p of [...list].sort((a, b) => a.paidDate.getTime() - b.paidDate.getTime())) {
      let portion = Math.max(0, r2(p.amount - p.toArrears));
      const rent = Math.min(portion, rentLeft);
      rentLeft = r2(rentLeft - rent); portion = r2(portion - rent);
      const byCategory: { category: string; amount: number }[] = [];
      for (const c of left) {
        const take = r2(Math.min(portion, c.amount));
        if (take <= 0) continue;
        c.amount = r2(c.amount - take); portion = r2(portion - take);
        byCategory.push({ category: c.category, amount: take });
      }
      if (byCategory.length) out.push({ id: p.id, month: p.month, received: p.paidDate, byCategory });
    }
  }
  return out;
}

export interface PaybackRule { category: string; mode: 'PERCENT' | 'FULL' | 'FLAT_MONTHLY'; value: number }

/**
 * What a lease's set-up asks of it for a month: its share of each compared bill (as invoiced, once it was), its flat
 * charges, and the utilities billed with its rent. Null when nothing is set up: what it owes is not known.
 */
export function askedOf(lease: { unitId: string; rules: PaybackRule[]; accountIds: string[]; withRent: { category: string; amount: number }[] },
  bills: { id: string; accountId: string; charge: number }[], accounts: Map<string, PaybackAccount>, compared: Set<string>, invoiced: Map<string, number>): number | null {
  const kinds = new Set([...compared].map(id => accounts.get(id)?.category));
  const rules = lease.rules.filter(r => kinds.has(r.category));
  const withRent = lease.withRent.filter(c => kinds.has(c.category));
  if (!rules.length && !withRent.length) return null;
  let asked = withRent.reduce((t, c) => t + c.amount, 0);
  for (const r of rules) if (r.mode === 'FLAT_MONTHLY') asked += r.value;
  for (const b of bills) {
    const a = accounts.get(b.accountId);
    const onInvoice = invoiced.get(b.id);
    if (onInvoice != null) { asked += onInvoice; continue; }
    const rule = a && rules.find(r => r.category === a.category && r.mode !== 'FLAT_MONTHLY');
    if (!a || !rule) continue;
    // Another unit's own meter is never this tenant's to pay for.
    if (lease.accountIds.length ? !lease.accountIds.includes(a.id) : a.unitId && a.unitId !== lease.unitId) continue;
    asked += r2(b.charge * (rule.mode === 'FULL' ? 1 : rule.value / 100));
  }
  return r2(asked);
}

export type PaybackVerdict = 'even' | 'short' | 'over' | 'no-bill' | 'nothing';
/** Whether a month adds up: within a dollar is even (shares are rounded to the cent, tenant by tenant). */
export function verdictOf(billed: number | null, paid: number): PaybackVerdict {
  if (billed == null) return paid > 0.004 ? 'no-bill' : 'nothing';
  const diff = r2(paid - billed);
  return Math.abs(diff) <= 1 ? 'even' : diff < 0 ? 'short' : 'over';
}
