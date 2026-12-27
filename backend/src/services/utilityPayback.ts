/**
 * Rent & tenants → Utility reimbursements: a property's utility bills, month by month, against what its tenants paid
 * back for them, and who paid what (rules in lib/utilityPayback.ts). It reads what is already on record: utility
 * payments (a rent payment's extra over the rent among them), utilities billed with the rent, and payments kept on an
 * invoice from before each was logged. Which bills to compare and which month's bill the money pays are the owner's to
 * set, kept per property.
 */
import { db } from '../config/db';
import { billMonthsFor } from './billMonths';
import { usageChargeOf, ReimbursementError, type Rule } from './reimbursement';
import { homeToday } from '../lib/rentDueState';
import {
  addMonth, askedOf, comparedAccounts, PAYBACK_CATEGORIES, placeMoney, r2, utilitiesInRent, verdictOf, ymOf,
  type PaybackMoney, type PaybackVerdict,
} from '../lib/utilityPayback';

const num = (v: unknown) => Number(v ?? 0) || 0;
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : []);

interface Picks { accountIds: string[] | null; lag: 0 | 1 }
const picksKey = (userId: string, propertyId: string) => `utility-payback:${userId}:${propertyId}`;
async function getPicks(userId: string, propertyId: string): Promise<Picks> {
  const v = (await db.appSetting.findUnique({ where: { key: picksKey(userId, propertyId) } }))?.value;
  try {
    const p = typeof v === 'string' ? JSON.parse(v) : (v as any);
    return { accountIds: Array.isArray(p?.accountIds) ? strings(p.accountIds) : null, lag: p?.lag === 1 ? 1 : 0 };
  } catch { return { accountIds: null, lag: 0 }; }
}

export async function savePaybackPicks(userId: string, propertyId: string, input: { accountIds?: string[]; lag?: 0 | 1 }) {
  if (!await db.property.findFirst({ where: { id: propertyId, userId }, select: { id: true } })) throw new ReimbursementError('Property not found', 404);
  const now = await getPicks(userId, propertyId);
  const accountIds = input.accountIds
    ? (await db.utilityAccount.findMany({ where: { propertyId, id: { in: input.accountIds } }, select: { id: true } })).map(a => a.id) : now.accountIds;
  const key = picksKey(userId, propertyId), value = JSON.stringify({ accountIds, lag: input.lag ?? now.lag });
  await db.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

/** The month whose bill a payment is for, said by the owner; null puts it back to the day it came in. */
export async function setPaymentMonth(userId: string, paymentId: string, forMonth: string | null) {
  const p = await db.reimbursementPayment.findFirst({ where: { id: paymentId, lease: { unit: { property: { userId } } } }, select: { id: true } });
  if (!p) throw new ReimbursementError('Payment not found', 404);
  await db.reimbursementPayment.update({ where: { id: p.id }, data: { forMonth } });
}

/** The owner's properties for the picker: those where tenants pay utilities back first, the most money first. */
async function paybackProperties(userId: string, since: Date) {
  const props = await db.property.findMany({
    where: { userId }, select: {
      id: true, nickname: true, address: true,
      units: { select: { leases: { select: {
        utilityReimbursement: { select: { enabled: true } }, _count: { select: { utilityCharges: true } },
        reimbursementPayments: { where: { paidDate: { gte: since } }, select: { amount: true } },
      } } } },
    },
  });
  return props.map(p => {
    const leases = p.units.flatMap(u => u.leases);
    const paid = r2(leases.reduce((t, l) => t + l.reimbursementPayments.reduce((s, x) => s + num(x.amount), 0), 0));
    return { id: p.id, name: p.nickname || p.address, paid, paysBack: paid > 0 || leases.some(l => l.utilityReimbursement?.enabled || l._count.utilityCharges > 0) };
  }).sort((a, b) => Number(b.paysBack) - Number(a.paysBack) || b.paid - a.paid || a.name.localeCompare(b.name));
}

export interface PaybackBillRow { id: string; accountId: string; label: string; date: string; charge: number; leftOut: number; hasPdf: boolean; link: string }
export interface PaybackPaymentRow { id: string; amount: number; received: string; method: string; by: 'bill' | 'owner' | 'date'; from: 'payment' | 'rent' | 'invoice' }
export interface PaybackTenantRow { leaseId: string; tenantId: string | null; tenant: string; unit: string; rent: number; arrears: number; here: boolean; asked: number | null; paid: number; payments: PaybackPaymentRow[] }
export interface PaybackMonth { month: string; billed: number | null; paid: number; difference: number | null; verdict: PaybackVerdict; waiting: string[]; bills: PaybackBillRow[]; tenants: PaybackTenantRow[] }

export async function utilityPayback(userId: string, opts: { propertyId?: string; count?: number } = {}) {
  const thisMonth = homeToday().slice(0, 7);
  const count = Math.min(36, Math.max(1, opts.count ?? 12));
  const first = addMonth(thisMonth, 1 - count);
  const properties = await paybackProperties(userId, new Date(`${addMonth(thisMonth, -12)}-01T00:00:00Z`));
  if (opts.propertyId && !properties.some(p => p.id === opts.propertyId)) throw new ReimbursementError('Property not found', 404);
  const picked = opts.propertyId ? properties.find(p => p.id === opts.propertyId)! : properties.find(p => p.paysBack) ?? null;
  if (!picked) return { properties, thisMonth, property: null };
  const propertyId = picked.id;

  const [picks, accounts, leases] = await Promise.all([
    getPicks(userId, propertyId),
    db.utilityAccount.findMany({
      where: { propertyId, isPersonal: false, category: { in: PAYBACK_CATEGORIES as never[] } },
      select: { id: true, providerName: true, serviceLabel: true, category: true, unitId: true, isActive: true, billingCadence: true, unit: { select: { unitLabel: true } } },
      orderBy: [{ category: 'asc' }, { providerName: 'asc' }],
    }),
    db.lease.findMany({
      where: { unit: { propertyId } },
      select: {
        id: true, status: true, startDate: true, endDate: true, rentAmount: true, arrearsBalance: true, unitId: true, unit: { select: { unitLabel: true } },
        leaseTenants: { select: { tenant: { select: { id: true, fullName: true } } } }, utilityCharges: { select: { category: true, amount: true } },
        utilityReimbursement: { select: {
          id: true, enabled: true, rulesJson: true, accountIdsJson: true,
          invoices: { select: { id: true, paidAmount: true, paidAt: true, periodEnd: true, lines: { select: { statementId: true, category: true, amount: true, periodStart: true, sortKey: true }, orderBy: { sortKey: 'asc' } } } },
        } },
        reimbursementPayments: { select: { id: true, amount: true, paidDate: true, method: true, forMonth: true, invoiceId: true, allocations: { select: { statementId: true, utilityAccountId: true, category: true, periodDate: true, amount: true, invoiceId: true } } } },
      },
    }),
  ]);
  const byId = new Map(accounts.map(a => [a.id, { id: a.id, category: a.category as string, unitId: a.unitId }]));
  const nameOf = new Map(accounts.map(a => [a.id, [a.providerName, a.serviceLabel || (a.unit?.unitLabel ? `meter for ${a.unit.unitLabel}` : null)].filter(Boolean).join(' · ')]));

  // What to compare: the owner's pick, else what the set-ups, matched payments and rent charges point at.
  const evidence = { accountIds: new Set<string>(), categories: new Set<string>() };
  for (const l of leases) {
    const su = l.utilityReimbursement;
    if (su?.enabled) {
      const ids = strings(su.accountIdsJson);
      if (ids.length) ids.forEach(id => evidence.accountIds.add(id));
      else for (const r of (su.rulesJson as unknown as Rule[]) ?? []) evidence.categories.add(r.category);
    }
    l.utilityCharges.forEach(c => evidence.categories.add(c.category));
    for (const p of l.reimbursementPayments) for (const a of p.allocations) { if (a.utilityAccountId) evidence.accountIds.add(a.utilityAccountId); else evidence.categories.add(a.category); }
  }
  const { ids: compared, chosen } = comparedAccounts([...byId.values()], picks.accountIds, evidence);

  const { of: billMonth } = await billMonthsFor([...byId.keys()]);
  const statements = await db.statement.findMany({
    where: { utilityAccountId: { in: [...compared] }, isDownPayment: false, statementDate: { gte: new Date(`${addMonth(first, -2)}-01T00:00:00Z`) } },
    select: { id: true, utilityAccountId: true, statementDate: true, amountDue: true, paymentPlanAmount: true, penaltiesFees: true, pdfS3Key: true },
    orderBy: { statementDate: 'asc' },
  });
  const billsIn = new Map<string, PaybackBillRow[]>();
  for (const s of statements) {
    const month = billMonth.get(s.id)?.month || ymOf(s.statementDate);
    const charge = usageChargeOf(s);
    billsIn.set(month, [...(billsIn.get(month) ?? []), {
      id: s.id, accountId: s.utilityAccountId, label: nameOf.get(s.utilityAccountId) ?? '', date: s.statementDate.toISOString().slice(0, 10),
      charge, leftOut: r2(num(s.amountDue) - charge), hasPdf: !!s.pdfS3Key, link: `/properties/${propertyId}/utilities/${s.utilityAccountId}`,
    }]);
  }

  // Every dollar the tenants paid back, each to the month whose bill it is for.
  const ctx = { compared, categoryOf: new Map([...byId].map(([id, a]) => [id, a.category])), billMonth: new Map([...billMonth].map(([id, m]) => [id, m.month])), lag: picks.lag };
  const rentPays = leases.some(l => l.utilityCharges.length) ? await db.rentPayment.findMany({
    where: { leaseId: { in: leases.filter(l => l.utilityCharges.length).map(l => l.id) }, status: 'RECEIVED', method: { not: 'CREDIT' }, periodDate: { gte: new Date(`${addMonth(first, -1)}-01T00:00:00Z`) } },
    select: { id: true, leaseId: true, amount: true, appliedToArrears: true, periodDate: true, paidDate: true, method: true },
  }) : [];
  const paidIn = new Map<string, PaybackPaymentRow[]>(); // `${month}|${leaseId}`
  let otherBills = 0;
  const place = (m: PaybackMoney, method: string, from: PaybackPaymentRow['from']) => {
    const { parts, other } = placeMoney(m, ctx);
    if (ymOf(m.received) >= first) otherBills = r2(otherBills + other);
    for (const p of parts) {
      const key = `${p.month}|${p.leaseId}`, rows = paidIn.get(key) ?? [];
      const same = rows.find(x => x.id === p.paymentId && x.by === p.by);
      if (same) same.amount = r2(same.amount + p.amount);
      else rows.push({ id: p.paymentId, amount: p.amount, received: m.received.toISOString().slice(0, 10), method, by: p.by, from });
      paidIn.set(key, rows);
    }
  };
  for (const l of leases) {
    for (const p of l.reimbursementPayments) {
      place({ id: p.id, leaseId: l.id, amount: num(p.amount), received: p.paidDate, forMonth: p.forMonth,
        matched: p.allocations.map(a => ({ statementId: a.statementId, accountId: a.utilityAccountId, category: a.category, month: ymOf(a.periodDate), amount: num(a.amount) })) }, p.method, 'payment');
    }
    const charges = l.utilityCharges.map(c => ({ category: c.category, amount: num(c.amount) }));
    const mine = rentPays.filter(p => p.leaseId === l.id);
    for (const u of utilitiesInRent(num(l.rentAmount), charges, mine.map(p => ({ id: p.id, amount: num(p.amount), toArrears: num(p.appliedToArrears), month: ymOf(p.periodDate), paidDate: p.paidDate })))) {
      place({ id: u.id, leaseId: l.id, amount: r2(u.byCategory.reduce((t, c) => t + c.amount, 0)), received: u.received, forMonth: null,
        matched: u.byCategory.map(c => ({ statementId: null, accountId: null, category: c.category, month: addMonth(u.month, -picks.lag), amount: c.amount })) }, mine.find(p => p.id === u.id)!.method, 'rent');
    }
    // Paid on an invoice before payments were logged one by one: its lines, oldest first.
    for (const inv of l.utilityReimbursement?.invoices ?? []) {
      const logged = l.reimbursementPayments.reduce((t, p) => t + (p.invoiceId === inv.id ? num(p.amount) : p.allocations.filter(a => a.invoiceId === inv.id).reduce((s, a) => s + num(a.amount), 0)), 0);
      let left = r2(num(inv.paidAmount) - logged);
      if (!(left > 0.004)) continue;
      const amount = left;
      const matched = inv.lines.flatMap(line => {
        const take = r2(Math.min(left, num(line.amount)));
        if (take <= 0) return [];
        left = r2(left - take);
        return [{ statementId: line.statementId, accountId: null, category: line.category, month: ymOf(line.periodStart ?? line.sortKey), amount: take }];
      });
      place({ id: `invoice:${inv.id}`, leaseId: l.id, amount, received: inv.paidAt ?? inv.periodEnd, forMonth: null, matched }, 'OTHER', 'invoice');
    }
  }

  const ran = (l: typeof leases[number], month: string) => l.status !== 'PENDING' && (!l.startDate || ymOf(l.startDate) <= month)
    && (l.status === 'ACTIVE' || (l.endDate != null && ymOf(l.endDate) >= month));
  const setUps = new Map(leases.map(l => [l.id, {
    unitId: l.unitId, accountIds: l.utilityReimbursement?.enabled ? strings(l.utilityReimbursement.accountIdsJson) : [],
    rules: l.utilityReimbursement?.enabled ? ((l.utilityReimbursement.rulesJson as unknown as Rule[]) ?? []).map(r => ({ category: r.category, mode: r.mode, value: num(r.value) })) : [],
    withRent: l.utilityCharges.map(c => ({ category: c.category as string, amount: num(c.amount) })),
    invoiced: new Map((l.utilityReimbursement?.invoices ?? []).flatMap(i => i.lines.filter(x => x.statementId).map(x => [x.statementId!, num(x.amount)] as const))),
  }]));

  const months: PaybackMonth[] = [];
  for (let m = thisMonth; m >= first; m = addMonth(m, -1)) {
    const bills = billsIn.get(m) ?? [];
    const tenants: PaybackTenantRow[] = leases.flatMap(l => {
      const payments = (paidIn.get(`${m}|${l.id}`) ?? []).sort((a, b) => a.received.localeCompare(b.received));
      const here = ran(l, m);
      if (!here && !payments.length) return [];
      const su = setUps.get(l.id)!;
      return [{
        leaseId: l.id, tenantId: l.leaseTenants[0]?.tenant.id ?? null, tenant: l.leaseTenants.map(t => t.tenant.fullName).join(' & ') || 'Tenant', unit: l.unit.unitLabel ?? '', rent: num(l.rentAmount), arrears: num(l.arrearsBalance), here,
        asked: here ? askedOf(su, bills, byId, compared, su.invoiced) : null, paid: r2(payments.reduce((t, p) => t + p.amount, 0)), payments,
      }];
    }).sort((a, b) => a.unit.localeCompare(b.unit, undefined, { numeric: true }) || a.tenant.localeCompare(b.tenant));
    const billed = bills.length ? r2(bills.reduce((t, b) => t + b.charge, 0)) : null;
    const paid = r2(tenants.reduce((t, x) => t + x.paid, 0));
    // A monthly bill not here yet, this month or last: the month is not finished.
    const waiting = m < addMonth(thisMonth, -1) ? [] : accounts.filter(a => compared.has(a.id) && a.isActive && a.billingCadence === 'MONTHLY'
      && !bills.some(b => b.accountId === a.id) && [1, 2].some(n => (billsIn.get(addMonth(m, -n)) ?? []).some(b => b.accountId === a.id))).map(a => nameOf.get(a.id)!);
    months.push({ month: m, billed, paid, difference: billed == null ? null : r2(paid - billed), verdict: verdictOf(billed, paid), waiting, bills, tenants });
  }

  // A month still waiting for a bill is left out of the total: its money would read as too much.
  const counted = months.filter(x => !x.waiting.length);
  const total = { billed: r2(counted.reduce((t, x) => t + (x.billed ?? 0), 0)), paid: r2(counted.reduce((t, x) => t + x.paid, 0)) };

  return {
    properties, thisMonth,
    property: {
      id: propertyId, name: picked.name, lag: picks.lag, chosen, otherBills, count, total: { ...total, difference: r2(total.paid - total.billed) },
      accounts: accounts.filter(a => a.isActive || compared.has(a.id)).map(a => ({ id: a.id, label: nameOf.get(a.id)!, category: a.category as string, compared: compared.has(a.id) })),
      months,
    },
  };
}
