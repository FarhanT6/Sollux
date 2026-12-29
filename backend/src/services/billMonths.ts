/**
 * Each bill's month (lib/billMonths.ts assignBillMonths) for a set of accounts, worked out over each account's whole
 * history so a bill's neighbours are always known — the lists that name or place bills (the Bills page, an account's
 * page, a property's cards, Costs, a property's documents, Needs you) all read it from here.
 */
import { db } from '../config/db';
import { assignBillMonths } from '../lib/billMonths';
import { isTermShare } from './termPremium';

export interface BillMonthOf { month: string; nth: number | null; movedFrom: string | null }

export async function billMonthsFor(accountIds: string[]): Promise<{ of: Map<string, BillMonthOf>; doubled: Map<string, string[]> }> {
  const of = new Map<string, BillMonthOf>();
  const doubled = new Map<string, string[]>();
  if (!accountIds.length) return { of, doubled };
  const rows = await db.statement.findMany({
    where: { utilityAccountId: { in: [...new Set(accountIds)] } },
    select: { id: true, utilityAccountId: true, statementDate: true, billingPeriodEnd: true, dueDate: true, isDownPayment: true, isScheduled: true },
  });
  // A term premium's monthly share (services/termPremium.ts) is its own month's, beside any bill of that month.
  const scheduled = rows.filter(r => r.isScheduled).map(r => r.id);
  const shares = new Set(scheduled.length
    ? (await db.statement.findMany({ where: { id: { in: scheduled } }, select: { id: true, rawDataJson: true } })).filter(r => isTermShare(r.rawDataJson)).map(r => r.id) : []);
  const byAccount = new Map<string, typeof rows>();
  for (const r of rows) if (shares.has(r.id)) of.set(r.id, { month: (r.dueDate ?? r.statementDate).toISOString().slice(0, 7), nth: null, movedFrom: null });
  for (const r of rows) if (!shares.has(r.id)) {
    const list = byAccount.get(r.utilityAccountId);
    if (list) list.push(r);
    else byAccount.set(r.utilityAccountId, [r]);
  }
  for (const [accountId, list] of byAccount) {
    const r = assignBillMonths(list);
    for (const s of list) of.set(s.id, { month: r.month.get(s.id) ?? '', nth: r.nth.get(s.id) ?? null, movedFrom: r.moved.get(s.id)?.from ?? null });
    if (r.doubled.length) doubled.set(accountId, r.doubled);
  }
  return { of, doubled };
}

/** A statement with its month put on it, for a list the page names bills from. */
export function withBillMonth<T extends { id: string }>(s: T, of: Map<string, BillMonthOf>): T & { billMonth?: string; billNth?: number | null } {
  const m = of.get(s.id);
  return m ? { ...s, billMonth: m.month, billNth: m.nth } : s;
}
