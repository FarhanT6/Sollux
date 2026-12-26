/**
 * What Sollux has that a bank line can stand for, gathered for the bank check (services/bankTrail.ts): every record of
 * money in or out between two days with every name it knows for who was paid (a lender and the name in its
 * parenthesis, the manager that collects its payment, a vendor, a recipient), how it was paid and from where; one
 * debit for several (a split payment, a county checkout, a manager's statement — what the owner paid in to it, what it
 * sent the owner, a line that paid several loans); and the statements still waiting for review, as hints.
 */
import { db } from '../config/db';
import type { DraftHint, RecordIn } from '../lib/bankTrail';
import { billGroup, expenseGroup } from '../lib/moneyFlow';
import { subOf } from '../lib/spendCategories';

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const num = (v: unknown) => (v == null ? 0 : Number(v));
const r2 = (n: number) => Math.round(n * 100) / 100;
export const placeName = (p: { nickname: string | null; address: string } | null | undefined) => (p ? p.nickname || p.address : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** A lender's names: "Harbor Home Loans (Sam Owner Trust)" is both the company and the person. */
export function lenderNames(lender: string): string[] {
  const inner = /\(([^)]+)\)/.exec(lender)?.[1];
  return [lender.replace(/\(.*?\)/g, '').trim(), ...(inner ? [inner.trim()] : [])].filter(Boolean);
}

/** A manager's names: one merged from two ("Sam Rivera · Bayline Realty") is known by either. */
export const managerNames = (name: string) => name.split(/\s*[·|/]\s*/).map(n => n.trim()).filter(n => n.length > 2);

/** The loans a manager collects the payments of: those on its profile, and those its statements' lines were said to pay. */
export function loansCollected(p: { loanIds: unknown; lineRules: unknown }): string[] {
  const rules = p.lineRules && typeof p.lineRules === 'object' && !Array.isArray(p.lineRules) ? Object.values(p.lineRules as Record<string, { kind?: string; loanId?: string | null; splits?: { parts?: { loanId?: string }[] }[] }>) : [];
  const fromRules = rules.filter(r => r?.kind === 'LOAN_PAYMENT').flatMap(r => [r.loanId, ...(r.splits ?? []).flatMap(x => (x.parts ?? []).map(y => y.loanId))]);
  return [...new Set([...strings(p.loanIds), ...fromRules.filter((x): x is string => typeof x === 'string')])];
}

interface StatementItem { type?: string; targetLabel?: string; description?: string | null; amount?: number; direction?: string; date?: string | null; bankAccountId?: string | null; include?: boolean }

export async function gatherRecords(userId: string, start: Date, end: Date): Promise<{ records: RecordIn[]; drafts: DraftHint[] }> {
  const range = { gte: start, lt: end };
  const [rent, paidBack, other, bills, loanPays, cardPays, taxPays, expenses, transfers, profiles, statements] = await Promise.all([
    db.rentPayment.findMany({
      where: { status: 'RECEIVED', OR: [{ paidDate: range }, { depositedAt: range }], lease: { unit: { property: { userId } } } },
      select: { id: true, amount: true, paidDate: true, depositedAt: true, method: true, bankAccountId: true, lease: { select: { unit: { select: { unitLabel: true, property: { select: { nickname: true, address: true } } } } } } },
    }),
    db.reimbursementPayment.findMany({ where: { paidDate: range, lease: { unit: { property: { userId } } } }, select: { id: true, amount: true, paidDate: true, method: true, bankAccountId: true } }),
    db.otherIncome.findMany({ where: { userId, receivedDate: range }, select: { id: true, amount: true, receivedDate: true, description: true, method: true } }),
    db.payment.findMany({
      where: { status: 'PAID', paymentDate: range, utilityAccount: { property: { userId } } },
      select: { id: true, amount: true, feeAmount: true, paymentDate: true, paymentMethod: true, confirmationNumber: true, bankAccountId: true, splitGroupId: true, utilityAccountId: true, utilityAccount: { select: { providerName: true, category: true, isPersonal: true } } },
    }),
    db.loanPayment.findMany({ where: { date: range, loan: { userId } }, select: { id: true, amount: true, date: true, method: true, confirmationNumber: true, loan: { select: { id: true, lender: true, loanType: true, utilityAccountId: true, payFromBankAccountId: true, property: { select: { nickname: true, address: true } } } } } }),
    db.cardPayment.findMany({ where: { date: range, card: { userId } }, select: { id: true, amount: true, date: true, method: true, fromBankAccountId: true, card: { select: { name: true, issuer: true, last4: true } } } }),
    db.propertyTaxPayment.findMany({ where: { date: range, property: { userId } }, select: { id: true, groupId: true, amount: true, fee: true, date: true, method: true, bankAccountId: true, property: { select: { county: true } } } }),
    db.expense.findMany({ where: { userId, date: range }, select: { id: true, amount: true, date: true, category: true, isPersonal: true, vendor: true, description: true } }),
    db.projectTransfer.findMany({ where: { date: range, project: { userId } }, select: { id: true, amountUsd: true, feeUsd: true, date: true, method: true, bankAccountId: true, recipient: true, notes: true, project: { select: { name: true } } } }),
    db.reconciliationProfile.findMany({ where: { userId }, select: { id: true, name: true, loanIds: true, lineRules: true } }),
    db.reconciliationStatement.findMany({ where: { userId, statementDate: { gte: new Date(start.getTime() - 40 * DAY), lt: new Date(end.getTime() + 40 * DAY) } }, select: { id: true, profileId: true, statementDate: true, status: true, lineItems: true, netAmount: true, createdRecordIds: true, profile: { select: { name: true } } } }),
  ]);
  const records: RecordIn[] = [];
  const add = (r: RecordIn) => records.push(r);
  for (const r of rent) {
    const u = r.lease.unit;
    add({ ref: `rent:${r.id}`, date: iso(r.depositedAt ?? r.paidDate), amount: num(r.amount), out: false, accountId: r.bankAccountId, group: 'Rent', kind: 'in',
      what: u ? `${placeName(u.property)}${u.unitLabel ? ` · ${u.unitLabel}` : ''}` : 'Rent', method: r.depositedAt ? null : r.method });
  }
  for (const r of paidBack) add({ ref: `reimb:${r.id}`, date: iso(r.paidDate), amount: num(r.amount), out: false, accountId: r.bankAccountId, group: 'Paid-back utilities', kind: 'in', what: 'Utilities paid back', method: r.method });
  for (const o of other) add({ ref: `income:${o.id}`, date: iso(o.receivedDate), amount: num(o.amount), out: false, accountId: null, group: 'Other income', kind: 'in', what: o.description || 'Other income', method: o.method });

  // A payment split over several bills left the bank as one.
  const billGroupOf = (b: (typeof bills)[number]) => { const g = billGroup(b.utilityAccount.category); return { ...g, group: b.utilityAccount.isPersonal && g.group === 'Utilities' ? 'Personal bills' : g.group }; };
  const splits = new Map<string, typeof bills>();
  const bill = (ref: string, b: (typeof bills)[number], amount: number) => add({
    ref, date: iso(b.paymentDate), amount, out: true, accountId: b.bankAccountId, ...billGroupOf(b), what: b.utilityAccount.providerName, names: [b.utilityAccount.providerName],
    method: b.paymentMethod, checkNo: /check/i.test(b.paymentMethod ?? '') ? b.confirmationNumber : null, family: `bill:${b.utilityAccount.providerName.toLowerCase()}`,
  });
  for (const b of bills) {
    if (b.splitGroupId) splits.set(b.splitGroupId, [...(splits.get(b.splitGroupId) ?? []), b]);
    else bill(`payment:${b.id}`, b, r2(num(b.amount) + num(b.feeAmount)));
  }
  for (const [g, parts] of splits) bill(`paysplit:${g}`, parts[0], r2(parts.reduce((t, p) => t + num(p.amount) + num(p.feeAmount), 0)));

  // Loans, with the manager or servicer that collects them: its name is the one the bank shows.
  const collectors = new Map<string, { id: string; name: string }>();
  for (const p of profiles) for (const id of loansCollected(p)) collectors.set(id, { id: p.id, name: p.name });
  const loanRecord = new Map<string, RecordIn>();
  for (const l of loanPays) {
    // A loan an account's bills pay, logged on both: the bill payment is the record.
    if (l.loan.utilityAccountId && bills.some(b => b.utilityAccountId === l.loan.utilityAccountId && Math.abs(num(b.amount) - num(l.amount)) < 0.01 && Math.abs(b.paymentDate.getTime() - l.date.getTime()) <= 5 * DAY)) continue;
    const via = collectors.get(l.loan.id);
    const names = [...lenderNames(l.loan.lender), ...(via ? managerNames(via.name) : [])];
    const where = placeName(l.loan.property);
    const r: RecordIn = {
      ref: `loanpay:${l.id}`, date: iso(l.date), amount: num(l.amount), out: true, accountId: null, usual: l.loan.payFromBankAccountId,
      group: l.loan.loanType === 'STUDENT' ? 'Student loans' : l.loan.loanType === 'AUTO' ? 'Car loans' : 'Mortgages & loans', kind: 'regular',
      what: `${names[0] ?? l.loan.lender}${where ? ` — ${where}` : ''}`, names, method: l.method, checkNo: /check/i.test(l.method ?? '') ? l.confirmationNumber : null,
      family: via ? `via:${via.id}` : `loan:${(names[0] ?? '').toLowerCase()}`,
    };
    loanRecord.set(l.id, r); add(r);
  }
  for (const c of cardPays) add({ ref: `cardpay:${c.id}`, date: iso(c.date), amount: num(c.amount), out: true, accountId: c.fromBankAccountId, group: 'Credit cards', kind: 'regular',
    what: `${c.card.name}${c.card.last4 ? ` ····${c.card.last4}` : ''}`, names: [`${c.card.issuer ?? ''} ${c.card.name}`.trim()], method: c.method, last4: c.card.last4 });
  // One county checkout over several parcels left the bank as one.
  const taxGroups = new Map<string, typeof taxPays>();
  for (const t of taxPays) taxGroups.set(t.groupId, [...(taxGroups.get(t.groupId) ?? []), t]);
  for (const [g, parts] of taxGroups) {
    add({ ref: `taxgroup:${g}`, date: iso(parts[0].date), amount: r2(parts.reduce((t, p) => t + num(p.amount) + num(p.fee), 0)), out: true, accountId: parts[0].bankAccountId,
      group: 'Property tax', kind: 'oneTime', what: parts.length > 1 ? `Property tax · ${parts.length} parcels` : 'Property tax', names: [parts[0].property?.county ? `${parts[0].property.county} county tax` : 'property tax'], method: parts[0].method });
  }
  for (const e of expenses) {
    if (!(num(e.amount) > 0)) continue;
    const g = expenseGroup(e.category, e.isPersonal);
    const names = [e.vendor, e.description].filter((x): x is string => !!x);
    add({ ref: `expense:${e.id}`, date: iso(e.date), amount: num(e.amount), out: true, accountId: null, group: subOf(g.group, names.join(' ')), kind: g.kind, what: e.description || e.vendor || 'Expense', names });
  }
  for (const t of transfers) add({ ref: `transfer:${t.id}`, date: iso(t.date), amount: r2(num(t.amountUsd) + num(t.feeUsd)), out: true, accountId: t.bankAccountId, group: 'Projects', kind: 'oneTime',
    what: `${t.project.name}${t.recipient ? ` · to ${t.recipient}` : ''}`, names: [t.recipient, t.method, t.notes], method: t.method });

  // Managers' statements: what the owner paid in, what was sent to the owner, a line that paid several loans, and the
  // whole when one side owed the other. Recorded ones are records; ones waiting for review only a hint.
  const drafts: DraftHint[] = [];
  const said = (d: Date) => d.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  for (const s of statements) {
    const items = (Array.isArray(s.lineItems) ? s.lineItems : []) as unknown as StatementItem[];
    const applied = s.status === 'APPLIED';
    const what = `${s.profile.name}'s ${said(s.statementDate)} statement`;
    const loanIds = strings((s.createdRecordIds as { loanPaymentIds?: unknown } | null)?.loanPaymentIds);
    const loans = loanIds.map(id => loanRecord.get(id)).filter((x): x is RecordIn => !!x);
    const names = [...managerNames(s.profile.name), ...new Set(loans.flatMap(l => (l.names ?? []).filter((n): n is string => !!n)))];
    const group = items.some(i => i.type === 'LOAN_PAYMENT') ? 'Mortgages & loans' : 'Property management';
    const day = (i: StatementItem) => (i.date && /^\d{4}-\d{2}-\d{2}/.test(i.date) ? i.date.slice(0, 10) : iso(s.statementDate));
    const composite = (key: string, date: string, amount: number, out: boolean, parts?: string[], accountId: string | null = null) => {
      if (!(amount > 0.005)) return;
      if (!applied) { drafts.push({ amount: r2(amount), date, out, names, what, link: '/finances?tab=income' }); return; }
      add({ ref: `mgr:${s.id}:${key}`, date, amount: r2(amount), out, accountId, group: out ? group : 'Rent', kind: out ? 'regular' : 'in', what, names, method: 'DEDUCTED', ...(parts?.length ? { parts } : {}) });
    };
    items.forEach((i, n) => {
      const amount = Math.abs(num(i.amount));
      if (i.targetLabel === 'OWNER_PAYMENT') composite(`in${n}`, day(i), amount, true, undefined, i.bankAccountId ?? null);
      else if (i.targetLabel === 'OWNER_DRAW') composite(`draw${n}`, day(i), amount, false);
      else if (i.type === 'LOAN_PAYMENT') {
        // A line that paid several loans, each part on its own loan.
        const parts = loans.filter(l => l.date === day(i) || !i.date);
        if (!applied || !parts.some(l => Math.abs(l.amount - amount) < 0.01)) composite(`loan${n}`, day(i), amount, true, partsAdding(parts, amount));
      }
    });
    const net = num(s.netAmount);
    if (Math.abs(net) >= 1 && !items.some(i => (i.targetLabel === 'OWNER_PAYMENT' || i.targetLabel === 'OWNER_DRAW') && Math.abs(Math.abs(num(i.amount)) - Math.abs(net)) < 0.01)) composite('net', iso(s.statementDate), Math.abs(net), net < 0);
    if (loans.length > 1) composite('loans', loans[0].date, loans.reduce((t, l) => t + l.amount, 0), true, loans.map(l => l.ref));
  }
  return { records, drafts };
}

/** The payments on a statement that make up one of its lines, when some do. */
function partsAdding(list: RecordIn[], amount: number): string[] | undefined {
  const want = Math.round(amount * 100);
  const xs = list.slice(0, 12);
  for (let mask = 1; mask < 1 << xs.length; mask++) {
    let sum = 0;
    const pick: string[] = [];
    xs.forEach((x, i) => { if (mask & (1 << i)) { sum += Math.round(x.amount * 100); pick.push(x.ref); } });
    if (pick.length > 1 && sum === want) return pick;
  }
  return undefined;
}
