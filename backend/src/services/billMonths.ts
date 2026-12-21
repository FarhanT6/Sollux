/**
 * Each bill's month (lib/billMonths.ts assignBillMonths) for a set of accounts, worked out over each account's whole
 * history so a bill's neighbours are always known — the lists that name or place bills (the Bills page, an account's
 * page, a property's cards, Costs, a property's documents, Needs you) all read it from here.
 */
import { db } from '../config/db';
import { assignBillMonths } from '../lib/billMonths';

export interface BillMonthOf { month: string; nth: number | null; movedFrom: string | null }

export async function billMonthsFor(accountIds: string[]): Promise<{ of: Map<string, BillMonthOf>; doubled: Map<string, string[]> }> {
  const of = new Map<string, BillMonthOf>();
  const doubled = new Map<string, string[]>();
  if (!accountIds.length) return { of, doubled };
  const rows = await db.statement.findMany({
    where: { utilityAccountId: { in: [...new Set(accountIds)] } },
    select: { id: true, utilityAccountId: true, statementDate: true, billingPeriodEnd: true, dueDate: true, isDownPayment: true },
  });
  const byAccount = new Map<string, typeof rows>();
  for (const r of rows) byAccount.set(r.utilityAccountId, [...(byAccount.get(r.utilityAccountId) ?? []), r]);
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
