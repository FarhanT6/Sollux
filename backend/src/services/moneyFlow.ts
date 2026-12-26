/**
 * Where the money went over a period (Money → Where it went): everything Sollux has that came in — rent, utilities
 * paid back, other income (a large check, a sale, the appliance business) — and everything that went out, as regular
 * costs (loan payments, bill payments, card payments) or one-time costs (property tax payments, expenses logged by
 * hand or from receipts, cash and app spending, money sent to a project abroad). Read from the records; nothing is
 * counted twice: an expense made from a wallet entry is the expense, a wallet entry the loans or bills panel wrote
 * beside its payment is that payment, a loan billed through an account is that account's bill payments.
 */
import { db } from '../config/db';
import {
  summarizeFlow, billGroup, expenseGroup, walletSpendGroup, isPaymentEcho, monthsBack, paidByMonth,
  type FlowIn, type FlowOut, type FlowSummary, type FlowKind, type MonthLine,
} from '../lib/moneyFlow';
import { subOf } from '../lib/spendCategories';

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const num = (v: unknown) => (v == null ? 0 : Number(v));
const r2 = (n: number) => Math.round(n * 100) / 100;
const OTHER_INCOME_WORDS: Record<string, string> = {
  APPLIANCE_SERVICE: 'Appliance service call', APPLIANCE_DELIVERY: 'Appliance delivery', APPLIANCE_SALE: 'Appliance sale', GOVERNMENT_BENEFIT: 'Government benefit',
  INTERNATIONAL: 'Money from abroad', LOAN_RECEIVED: 'Loan received', SECURITY_DEPOSIT: 'Security deposit collected', DEPOSIT_REFUND_IN: 'Deposit returned to you',
  LAUNDRY: 'Laundry', HANDYMAN_SERVICE: 'Handyman work for others', OTHER: 'Other income',
};

export interface MoneyFlow extends FlowSummary {
  from: string;
  to: string;
  ins: FlowIn[];
  outs: FlowOut[];
  planned: { id: string; amount: number; dueDate: string; description: string; category: string | null; for: string | null; propertyId: string | null; projectId: string | null; personal: boolean; payee: string | null }[];
  /** Money that came in to start from: a large sum, and what came of it since. */
  sums: { id: string; date: string; amount: number; what: string }[];
}

export async function moneyFlow(userId: string, from: string, to: string, startId?: string | null): Promise<MoneyFlow> {
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(new Date(`${to}T00:00:00.000Z`).getTime() + DAY);
  const inRange = { gte: start, lt: end };
  const placeName = (p: { nickname: string | null; address: string } | null | undefined) => (p ? p.nickname || p.address : null);

  const [rent, paidBack, other, bills, loanPays, cardPays, taxPays, expenses, transfers, spends, planned, sumRows] = await Promise.all([
    db.rentPayment.findMany({
      where: { status: 'RECEIVED', paidDate: inRange, lease: { unit: { property: { userId } } } },
      select: { id: true, amount: true, paidDate: true, lease: { select: { unit: { select: { unitLabel: true, property: { select: { nickname: true, address: true } } } } } } },
    }),
    db.reimbursementPayment.findMany({
      where: { paidDate: inRange, lease: { unit: { property: { userId } } } },
      select: { id: true, amount: true, paidDate: true, lease: { select: { unit: { select: { unitLabel: true, property: { select: { nickname: true, address: true } } } } } } },
    }),
    db.otherIncome.findMany({ where: { userId, receivedDate: inRange }, select: { id: true, amount: true, receivedDate: true, description: true, category: true, isRecurring: true, method: true } }),
    db.payment.findMany({
      where: { status: 'PAID', paymentDate: inRange, utilityAccount: { property: { userId } } },
      select: { id: true, amount: true, feeAmount: true, paymentDate: true, paymentMethod: true, splitGroupId: true, utilityAccount: { select: { providerName: true, category: true, isPersonal: true, property: { select: { nickname: true, address: true } } } } },
    }),
    db.loanPayment.findMany({
      where: { date: inRange, loan: { userId, utilityAccountId: null } },
      select: { id: true, amount: true, date: true, method: true, loan: { select: { lender: true, isPersonal: true, property: { select: { nickname: true, address: true } } } } },
    }),
    db.cardPayment.findMany({ where: { date: inRange, card: { userId } }, select: { id: true, amount: true, date: true, method: true, card: { select: { name: true, last4: true } } } }),
    db.propertyTaxPayment.findMany({ where: { date: inRange, property: { userId } }, select: { id: true, amount: true, fee: true, date: true, property: { select: { nickname: true, address: true } } } }),
    db.expense.findMany({ where: { userId, date: inRange }, select: { id: true, amount: true, date: true, category: true, isPersonal: true, vendor: true, description: true, property: { select: { nickname: true, address: true } } } }),
    db.projectTransfer.findMany({ where: { date: inRange, project: { userId } }, select: { id: true, amountUsd: true, feeUsd: true, date: true, method: true, recipient: true, purpose: true, notes: true, project: { select: { name: true } } } }),
    db.walletMovement.findMany({
      where: { type: 'SPENT', expenseId: null, date: inRange, wallet: { userId } },
      select: { id: true, amount: true, date: true, category: true, description: true, note: true, propertyId: true, wallet: { select: { kind: true } } },
    }),
    db.plannedSpend.findMany({ where: { userId, paidAt: null }, orderBy: { dueDate: 'asc' } }),
    db.otherIncome.findMany({ where: { userId, amount: { gte: 1000 }, receivedDate: { gte: new Date(Date.now() - 730 * DAY) } }, orderBy: { receivedDate: 'desc' }, take: 40, select: { id: true, amount: true, receivedDate: true, description: true, category: true } }),
  ]);

  const unitName = (l: { unit: { unitLabel: string | null; property: { nickname: string | null; address: string } } | null }) =>
    l.unit ? `${placeName(l.unit.property)}${l.unit.unitLabel ? ` · ${l.unit.unitLabel}` : ''}` : 'Rent';
  const ins: FlowIn[] = [
    ...rent.map(r => ({ date: iso(r.paidDate), amount: num(r.amount), what: unitName(r.lease), group: 'Rent', regular: true, ref: `rent:${r.id}` })),
    ...paidBack.map(r => ({ date: iso(r.paidDate), amount: num(r.amount), what: unitName(r.lease), group: 'Paid-back utilities', regular: true, ref: `reimb:${r.id}` })),
    ...other.map(o => ({ date: iso(o.receivedDate), amount: num(o.amount), what: o.description || OTHER_INCOME_WORDS[o.category] || 'Other income', group: 'Other income', regular: o.isRecurring, ref: `income:${o.id}` })),
  ];

  const propertyNames = new Map((await db.property.findMany({ where: { userId }, select: { id: true, nickname: true, address: true } })).map(p => [p.id, placeName(p)]));
  const paymentsSeen = [
    ...bills.map(b => ({ amount: num(b.amount), date: iso(b.paymentDate) })),
    ...loanPays.map(l => ({ amount: num(l.amount), date: iso(l.date) })),
  ];
  const outs: FlowOut[] = [];
  const inParts = new Map<string, FlowOut>();
  for (const b of bills) {
    const g = billGroup(b.utilityAccount.category);
    // One payment kept in parts (over several bills, or a term premium's months) is one payment here.
    const whole = b.splitGroupId ? inParts.get(`${b.splitGroupId}|${iso(b.paymentDate)}`) : undefined;
    if (whole) { whole.amount = r2(whole.amount + num(b.amount) + num(b.feeAmount)); continue; }
    outs.push({ date: iso(b.paymentDate), amount: r2(num(b.amount) + num(b.feeAmount)), what: b.utilityAccount.providerName, ...g, for: b.utilityAccount.isPersonal ? 'Personal' : placeName(b.utilityAccount.property), how: b.paymentMethod, ref: `payment:${b.id}` });
    if (b.splitGroupId) inParts.set(`${b.splitGroupId}|${iso(b.paymentDate)}`, outs[outs.length - 1]);
  }
  for (const l of loanPays) outs.push({ date: iso(l.date), amount: num(l.amount), what: l.loan.lender, group: 'Mortgages & loans', kind: 'regular', for: l.loan.isPersonal ? 'Personal' : placeName(l.loan.property), how: l.method, ref: `loanpay:${l.id}` });
  for (const c of cardPays) outs.push({ date: iso(c.date), amount: num(c.amount), what: `${c.card.name}${c.card.last4 ? ` ····${c.card.last4}` : ''}`, group: 'Credit cards', kind: 'regular', for: 'Personal', how: c.method, ref: `cardpay:${c.id}` });
  for (const t of taxPays) outs.push({ date: iso(t.date), amount: r2(num(t.amount) + num(t.fee)), what: 'Property tax', group: 'Property tax', kind: 'oneTime', for: placeName(t.property), ref: `taxpay:${t.id}` });
  for (const e of expenses) {
    const g = expenseGroup(e.category, e.isPersonal);
    outs.push({ date: iso(e.date), amount: num(e.amount), what: e.description || e.vendor || 'Expense', ...g, for: e.isPersonal ? 'Personal' : placeName(e.property), how: e.description && e.vendor ? e.vendor : null, ref: `expense:${e.id}` });
  }
  for (const t of transfers) {
    const what = [t.purpose ? t.purpose.charAt(0) + t.purpose.slice(1).toLowerCase().replace(/_/g, ' ') : null, t.recipient ? `to ${t.recipient}` : null].filter(Boolean).join(' ') || t.notes || 'Money sent';
    outs.push({ date: iso(t.date), amount: r2(num(t.amountUsd) + num(t.feeUsd)), what, group: 'Projects', kind: 'oneTime', for: t.project.name, how: t.method, ref: `transfer:${t.id}` });
  }
  for (const s of spends) {
    const amount = Math.abs(num(s.amount));
    if (isPaymentEcho(s.description, amount, iso(s.date), paymentsSeen)) continue;
    const g = walletSpendGroup(s.category);
    outs.push({ date: iso(s.date), amount, what: s.note || s.description || 'Spent', ...g, for: s.propertyId ? propertyNames.get(s.propertyId) ?? null : g.group === 'Personal' ? 'Personal' : null, how: s.wallet.kind === 'CASH' ? 'Cash' : s.wallet.kind.charAt(0) + s.wallet.kind.slice(1).toLowerCase(), ref: `wallet:${s.id}` });
  }
  ins.sort((a, b) => b.date.localeCompare(a.date));
  outs.sort((a, b) => b.date.localeCompare(a.date));

  const sums = sumRows.map(o => ({ id: o.id, date: iso(o.receivedDate), amount: num(o.amount), what: o.description || OTHER_INCOME_WORDS[o.category] || 'Other income' }));
  const chosen = startId ? sums.find(s => s.id === startId) ?? null : null;
  const projects = new Map((await db.developmentProject.findMany({ where: { userId }, select: { id: true, name: true } })).map(p => [p.id, p.name]));

  return {
    from, to, ins, outs, sums,
    ...summarizeFlow(ins, outs, chosen ? { amount: chosen.amount, what: chosen.what, date: chosen.date } : null),
    planned: planned.map(p => ({
      id: p.id, amount: num(p.amount), dueDate: iso(p.dueDate), description: p.description, category: p.category,
      for: p.projectId ? projects.get(p.projectId) ?? 'Project' : p.propertyId ? propertyNames.get(p.propertyId) ?? null : p.personal ? 'Personal' : null,
      propertyId: p.propertyId, projectId: p.projectId, personal: p.personal, payee: p.payee,
    })),
  };
}

export class FlowError extends Error { constructor(message: string, public status = 400) { super(message); } }

/** A one-time cost to pay later must point at the owner's own property or project. */
async function checkRefs(userId: string, d: { propertyId?: string | null; projectId?: string | null }) {
  if (d.propertyId && !(await db.property.findFirst({ where: { id: d.propertyId, userId }, select: { id: true } }))) throw new FlowError('Property not found.', 404);
  if (d.projectId && !(await db.developmentProject.findFirst({ where: { id: d.projectId, userId }, select: { id: true } }))) throw new FlowError('Project not found.', 404);
}

export interface PlannedIn { amount: number; dueDate: string; description: string; category?: string | null; propertyId?: string | null; projectId?: string | null; personal?: boolean; payee?: string | null }

export async function addPlanned(userId: string, d: PlannedIn) {
  await checkRefs(userId, d);
  return db.plannedSpend.create({
    data: {
      userId, amount: d.amount, dueDate: new Date(`${d.dueDate}T00:00:00.000Z`), description: d.description.trim(), category: d.category ?? null,
      propertyId: d.projectId ? null : d.propertyId ?? null, projectId: d.projectId ?? null, personal: !d.projectId && !d.propertyId && !!d.personal, payee: d.payee?.trim() || null,
    },
  });
}

export async function updatePlanned(userId: string, id: string, d: Partial<PlannedIn>) {
  const row = await db.plannedSpend.findFirst({ where: { id, userId } });
  if (!row) throw new FlowError('Not found.', 404);
  await checkRefs(userId, d);
  return db.plannedSpend.update({
    where: { id },
    data: {
      ...(d.amount != null ? { amount: d.amount } : {}),
      ...(d.dueDate ? { dueDate: new Date(`${d.dueDate}T00:00:00.000Z`) } : {}),
      ...(d.description != null ? { description: d.description.trim() } : {}),
      ...(d.category !== undefined ? { category: d.category } : {}),
      ...(d.payee !== undefined ? { payee: d.payee?.trim() || null } : {}),
      ...(d.propertyId !== undefined || d.projectId !== undefined || d.personal !== undefined ? {
        propertyId: d.projectId ? null : d.propertyId ?? null, projectId: d.projectId ?? null, personal: !d.projectId && !d.propertyId && !!d.personal,
      } : {}),
    },
  });
}

export async function deletePlanned(userId: string, id: string) {
  const row = await db.plannedSpend.findFirst({ where: { id, userId } });
  if (!row) throw new FlowError('Not found.', 404);
  await db.plannedSpend.delete({ where: { id } });
}

/**
 * Paid: the record it is made — a project's transfer, else a property's or a personal expense — on the day paid,
 * and the plan marked paid with what it became.
 */
export async function payPlanned(userId: string, id: string, d: { date: string; amount?: number; method?: string | null }) {
  const row = await db.plannedSpend.findFirst({ where: { id, userId } });
  if (!row) throw new FlowError('Not found.', 404);
  if (row.paidAt) throw new FlowError('Already marked paid.');
  const date = new Date(`${d.date}T00:00:00.000Z`);
  const amount = d.amount ?? num(row.amount);
  let paidRef: string;
  if (row.projectId) {
    const t = await db.projectTransfer.create({
      data: { projectId: row.projectId, date, amountUsd: amount, method: d.method ?? null, recipient: row.payee, purpose: row.category, notes: row.description },
    });
    paidRef = `transfer:${t.id}`;
  } else {
    const e = await db.expense.create({
      data: {
        userId, propertyId: row.propertyId, category: (row.category as any) || 'OTHER', amount, date, vendor: row.payee, description: row.description,
        isCapEx: row.category === 'CAPITAL_IMPROVEMENT', isPersonal: !row.propertyId,
      },
    });
    paidRef = `expense:${e.id}`;
  }
  return db.plannedSpend.update({ where: { id }, data: { paidAt: date, paidRef } });
}

/**
 * Paid each month (Where it went → Month by month): the records' costs, and the bank lines with no record in Sollux
 * named by what they look like — so a month's utilities, insurance and card payments read whole even where a payment
 * was never logged. The bank keeps about 90 days of lines unless more was asked for when it was linked.
 */
export async function moneyByMonth(userId: string, count: number, through?: string | null) {
  const today = new Date().toISOString().slice(0, 10);
  const last = through && /^\d{4}-\d{2}$/.test(through) && through <= today.slice(0, 7) ? through : today.slice(0, 7);
  const months = monthsBack(last, Math.min(24, Math.max(1, count)));
  const from = `${months[0]}-01`;
  const [ly, lm] = last.split('-').map(Number);
  const monthEnd = new Date(Date.UTC(ly, lm, 0)).toISOString().slice(0, 10);
  const to = monthEnd < today ? monthEnd : today;
  const { bankTrail } = await import('./bankTrail');
  const [flow, trail] = await Promise.all([moneyFlow(userId, from, to), bankTrail(userId, from, to)]);
  const lines: MonthLine[] = [
    ...flow.outs.map(o => ({ ...o, group: subOf(o.group, `${o.what} ${o.how ?? ''}`), source: 'sollux' as const })),
    ...trail.lines
      .filter(l => l.out && !l.recorded && l.kind !== 'move' && l.kind !== 'in')
      .map(l => ({ date: l.date, amount: l.amount, what: l.what, group: l.group, kind: l.kind as FlowKind, for: l.accountName, how: 'From the bank — not in Sollux', source: 'bank' as const, ref: `bank:${l.id}` })),
  ].sort((a, b) => b.date.localeCompare(a.date));
  const firsts = trail.accounts.map(a => a.firstLine).filter((d): d is string => !!d).sort();
  return { months, from, to, ...paidByMonth(lines, months), lines, connected: trail.connected, bankFrom: firsts[0] ?? null };
}
