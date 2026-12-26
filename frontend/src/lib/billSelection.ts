/**
 * Bills and loan months picked on the Bills page to pay together (components/bills/BillSelectionPanel.tsx): each
 * account's picked bills, and each loan's picked months, are one payment — paid from one account, its amount spread
 * over its bills oldest first — and what they add up to: overdue, due within the week, not due yet, on autopay, by
 * kind and by property.
 */

export type PickState = 'overdue' | 'due' | 'upcoming';
interface PickBase { key: string; propertyId: string | null; propertyName: string; month: string; dueDate: string | null; owed: number; state: PickState }
export interface PickedBill extends PickBase {
  kind: 'bill'; accountId: string; statementId: string; provider: string; last4: string | null; category: string;
  autopay: boolean; website: string | null; usualMethod: string | null;
}
export interface PickedLoanMonth extends PickBase {
  kind: 'loan'; loanId: string; lender: string; expected: number; graceEnds: string | null;
  paymentMethods: string[]; mailingAddress: string | null; paymentUrl: string | null; paymentInstructions: string | null; payFromBankAccountId: string | null;
}
export type PickedItem = PickedBill | PickedLoanMonth;

/** One payment: an account's bills, or a loan's months. */
export interface Payee {
  /** The pay planner's key: utility:<account id> or loan:<loan id>. */
  key: string;
  kind: 'bill' | 'loan';
  id: string;
  label: string;
  propertyName: string;
  category: string;
  items: PickedItem[];
  owed: number;
  /** The earliest due date of its items (today when none is known). */
  dueDate: string;
  state: PickState;
  autopay: boolean;
  payUrl: string | null;
  /** How it is paid: the lender's methods and mailing address. */
  how: string | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const RANK: Record<PickState, number> = { overdue: 0, due: 1, upcoming: 2 };
const METHOD_SHORT: Record<string, string> = { AUTOPAY: 'Autopay', ONLINE: 'Online', CHECK: 'Check', CHECK_DROPPED: 'Check in person', ZELLE: 'Zelle', BANK_DEPOSIT: 'Deposit', CASH: 'Cash', WIRE: 'Wire', DEDUCTED: 'Deducted', OTHER: 'Other' };

/** The picked items as payments: an account's bills together, a loan's months together; overdue first, then by due date. */
export function payeesOf(items: PickedItem[], today: string): Payee[] {
  const by = new Map<string, Payee>();
  for (const it of items) {
    const key = it.kind === 'bill' ? `utility:${it.accountId}` : `loan:${it.loanId}`;
    let p = by.get(key);
    if (!p) {
      p = it.kind === 'bill'
        ? { key, kind: 'bill', id: it.accountId, label: `${it.provider}${it.last4 ? ` ••${it.last4}` : ''}`, propertyName: it.propertyName, category: it.category, items: [], owed: 0, dueDate: '', state: 'upcoming', autopay: it.autopay, payUrl: it.website, how: it.autopay ? 'Autopay' : null }
        : { key, kind: 'loan', id: it.loanId, label: it.lender, propertyName: it.propertyName, category: 'LOAN', items: [], owed: 0, dueDate: '', state: 'upcoming', autopay: it.paymentMethods.includes('AUTOPAY'), payUrl: it.paymentUrl,
            how: [it.paymentMethods.map(m => METHOD_SHORT[m] ?? m).join(' · ') || null, it.mailingAddress && it.paymentMethods.includes('CHECK') ? `mail to ${it.mailingAddress}` : null].filter(Boolean).join(' · ') || it.paymentInstructions || null };
      by.set(key, p);
    }
    p.items.push(it);
  }
  for (const p of by.values()) {
    p.items.sort((a, b) => (a.dueDate ?? a.month).localeCompare(b.dueDate ?? b.month));
    p.owed = r2(p.items.reduce((t, i) => t + i.owed, 0));
    p.dueDate = p.items.map(i => i.dueDate).filter((d): d is string => !!d).sort()[0] ?? today;
    p.state = p.items.reduce<PickState>((w, i) => (RANK[i.state] < RANK[w] ? i.state : w), 'upcoming');
  }
  return [...by.values()].sort((a, b) => RANK[a.state] - RANK[b.state] || a.dueDate.localeCompare(b.dueDate) || a.label.localeCompare(b.label));
}

/**
 * A payment's amount over its bills or months, oldest first, each up to what it owes; what is paid beyond them all
 * goes on the newest (the account's next bill takes it as a credit, as a single payment would).
 */
export function spreadOver(total: number, owed: number[]): number[] {
  let left = r2(Math.max(0, total));
  const out = owed.map(o => { const take = r2(Math.min(Math.max(0, o), left)); left = r2(left - take); return take; });
  if (left > 0.005 && out.length) out[out.length - 1] = r2(out[out.length - 1] + left);
  return out;
}

/** What kind of payment it is, for the breakdown. */
export function kindOf(category: string): string {
  switch (category) {
    case 'ELECTRIC': case 'GAS': case 'WATER': case 'SEWER': case 'TRASH': case 'SOLAR': return 'Utilities';
    case 'INTERNET': case 'PHONE': return 'Internet and phone';
    case 'INSURANCE': return 'Insurance';
    case 'TAXES': return 'Property tax';
    case 'HOA': return 'HOA';
    case 'LOAN': return 'Loans';
    case 'CREDIT_CARD': return 'Cards';
    default: return 'Other';
  }
}

const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** What the picked payments add up to, with `amount` each one's amount to pay (what it owes unless typed). */
export function pickFacts(payees: Payee[], amount: (p: Payee) => number, today: string) {
  const sum = (list: Payee[]) => r2(list.reduce((t, p) => t + amount(p), 0));
  const week = addDays(today, 7);
  const overdue = payees.filter(p => p.state === 'overdue');
  const soon = payees.filter(p => p.state !== 'overdue' && p.dueDate <= week);
  const later = payees.filter(p => p.state !== 'overdue' && p.dueDate > week);
  const autopay = payees.filter(p => p.autopay);
  const group = (keyOf: (p: Payee) => string) => {
    const m = new Map<string, { label: string; amount: number; n: number }>();
    for (const p of payees) { const k = keyOf(p); const g = m.get(k) ?? { label: k, amount: 0, n: 0 }; g.amount = r2(g.amount + amount(p)); g.n++; m.set(k, g); }
    return [...m.values()].sort((a, b) => b.amount - a.amount);
  };
  const next = [...payees].filter(p => p.state !== 'overdue' && p.dueDate >= today).sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0] ?? null;
  return {
    total: sum(payees), owed: r2(payees.reduce((t, p) => t + p.owed, 0)), payments: payees.length, items: payees.reduce((t, p) => t + p.items.length, 0),
    overdue: { n: overdue.length, amount: sum(overdue), names: overdue.map(p => p.label) },
    soon: { n: soon.length, amount: sum(soon) },
    later: { n: later.length, amount: sum(later) },
    autopay: { n: autopay.length, amount: sum(autopay), names: autopay.map(p => p.label) },
    byKind: group(p => kindOf(p.category)),
    byProperty: group(p => p.propertyName || 'No property'),
    next: next ? { label: next.label, date: next.dueDate, amount: amount(next) } : null,
  };
}
