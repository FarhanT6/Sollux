/**
 * The bank check (Money → Where it went → Bank check): each connected checking and savings account's balance at the
 * start of a period and at its end, by the bank's own lines, and every line matched to what Sollux has or named from
 * the bank's words — so the money that left with no record in Sollux is listed, grouped, and the owner can say what
 * each was. Rules in lib/bankTrail.ts; lines kept by services/bankLines.ts.
 */
import { db } from '../config/db';
import {
  placeLines, accountBalances, summarizeTrail, kindOfGroup, payeeKey, OUT_CHOICES, IN_CHOICES, FROM_CASH, TO_CASH,
  type BankLineIn, type RecordIn, type DirectLink, type Known, type TrailLine, type AccountTrail, type TrailSummary, type LineKind,
} from '../lib/bankTrail';
import { billGroup, expenseGroup } from '../lib/moneyFlow';
import { refreshBankLines, type BankFeedNote } from './bankLines';

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const num = (v: unknown) => (v == null ? 0 : Number(v));
const r2 = (n: number) => Math.round(n * 100) / 100;
const at = (s: string) => new Date(`${s}T00:00:00.000Z`);
const placeName = (p: { nickname: string | null; address: string } | null | undefined) => (p ? p.nickname || p.address : null);
const isCheck = (m: string | null | undefined) => !!m && /check|money.?order/i.test(m);
const said = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

export interface BankTrail {
  from: string;
  to: string;
  /** Any checking or savings account Sollux reads from the bank. */
  connected: boolean;
  accounts: AccountTrail[];
  summary: TrailSummary & { betweenNet: number };
  lines: (TrailLine & { accountName: string })[];
  /** Accounts entered by hand, not read from a bank: not in the check. */
  notConnected: string[];
  notes: string[];
  feed: BankFeedNote[];
  pending: number;
  choices: { out: string[]; in: string[] };
}

/** Every record of money in or out that a bank line can stand for, between two days. */
export async function gatherRecords(userId: string, start: Date, end: Date): Promise<RecordIn[]> {
  const range = { gte: start, lt: end };
  const [rent, paidBack, other, bills, loanPays, cardPays, taxPays, expenses, transfers] = await Promise.all([
    db.rentPayment.findMany({
      where: { status: 'RECEIVED', OR: [{ paidDate: range }, { depositedAt: range }], lease: { unit: { property: { userId } } } },
      select: { id: true, amount: true, paidDate: true, depositedAt: true, method: true, bankAccountId: true, lease: { select: { unit: { select: { unitLabel: true, property: { select: { nickname: true, address: true } } } } } } },
    }),
    db.reimbursementPayment.findMany({ where: { paidDate: range, lease: { unit: { property: { userId } } } }, select: { id: true, amount: true, paidDate: true, method: true, bankAccountId: true } }),
    db.otherIncome.findMany({ where: { userId, receivedDate: range }, select: { id: true, amount: true, receivedDate: true, description: true, method: true } }),
    db.payment.findMany({
      where: { status: 'PAID', paymentDate: range, utilityAccount: { property: { userId } } },
      select: { id: true, amount: true, feeAmount: true, paymentDate: true, paymentMethod: true, bankAccountId: true, splitGroupId: true, utilityAccount: { select: { providerName: true, category: true } } },
    }),
    db.loanPayment.findMany({ where: { date: range, loan: { userId, utilityAccountId: null } }, select: { id: true, amount: true, date: true, method: true, loan: { select: { lender: true, payFromBankAccountId: true } } } }),
    db.cardPayment.findMany({ where: { date: range, card: { userId } }, select: { id: true, amount: true, date: true, method: true, fromBankAccountId: true, card: { select: { name: true, last4: true } } } }),
    db.propertyTaxPayment.findMany({ where: { date: range, property: { userId } }, select: { id: true, groupId: true, amount: true, fee: true, date: true, method: true, bankAccountId: true } }),
    db.expense.findMany({ where: { userId, date: range }, select: { id: true, amount: true, date: true, category: true, isPersonal: true, vendor: true, description: true } }),
    db.projectTransfer.findMany({ where: { date: range, project: { userId } }, select: { id: true, amountUsd: true, feeUsd: true, date: true, method: true, bankAccountId: true, recipient: true, project: { select: { name: true } } } }),
  ]);
  const out: RecordIn[] = [];
  for (const r of rent) {
    const u = r.lease.unit;
    out.push({ ref: `rent:${r.id}`, date: iso(r.depositedAt ?? r.paidDate), amount: num(r.amount), out: false, accountId: r.bankAccountId, group: 'Rent', kind: 'in',
      what: u ? `${placeName(u.property)}${u.unitLabel ? ` · ${u.unitLabel}` : ''}` : 'Rent', check: isCheck(r.method) && !r.depositedAt });
  }
  for (const r of paidBack) out.push({ ref: `reimb:${r.id}`, date: iso(r.paidDate), amount: num(r.amount), out: false, accountId: r.bankAccountId, group: 'Paid-back utilities', kind: 'in', what: 'Utilities paid back', check: isCheck(r.method) });
  for (const o of other) out.push({ ref: `income:${o.id}`, date: iso(o.receivedDate), amount: num(o.amount), out: false, accountId: null, group: 'Other income', kind: 'in', what: o.description || 'Other income', check: isCheck(o.method) });
  // A payment split over several bills left the bank as one.
  const splits = new Map<string, typeof bills>();
  for (const b of bills) {
    if (!b.splitGroupId) {
      const g = billGroup(b.utilityAccount.category);
      out.push({ ref: `payment:${b.id}`, date: iso(b.paymentDate), amount: r2(num(b.amount) + num(b.feeAmount)), out: true, accountId: b.bankAccountId, ...g, what: b.utilityAccount.providerName, check: isCheck(b.paymentMethod) });
    } else splits.set(b.splitGroupId, [...(splits.get(b.splitGroupId) ?? []), b]);
  }
  for (const [g, parts] of splits) {
    const first = parts[0];
    out.push({ ref: `paysplit:${g}`, date: iso(first.paymentDate), amount: r2(parts.reduce((t, p) => t + num(p.amount) + num(p.feeAmount), 0)), out: true, accountId: first.bankAccountId,
      ...billGroup(first.utilityAccount.category), what: first.utilityAccount.providerName, check: isCheck(first.paymentMethod) });
  }
  for (const l of loanPays) out.push({ ref: `loanpay:${l.id}`, date: iso(l.date), amount: num(l.amount), out: true, accountId: l.loan.payFromBankAccountId, group: 'Mortgages & loans', kind: 'regular', what: l.loan.lender, check: isCheck(l.method) });
  for (const c of cardPays) out.push({ ref: `cardpay:${c.id}`, date: iso(c.date), amount: num(c.amount), out: true, accountId: c.fromBankAccountId, group: 'Credit cards', kind: 'regular', what: `${c.card.name}${c.card.last4 ? ` ····${c.card.last4}` : ''}`, check: isCheck(c.method) });
  // One county checkout over several parcels left the bank as one.
  const taxGroups = new Map<string, typeof taxPays>();
  for (const t of taxPays) taxGroups.set(t.groupId, [...(taxGroups.get(t.groupId) ?? []), t]);
  for (const [g, parts] of taxGroups) {
    out.push({ ref: `taxgroup:${g}`, date: iso(parts[0].date), amount: r2(parts.reduce((t, p) => t + num(p.amount) + num(p.fee), 0)), out: true, accountId: parts[0].bankAccountId,
      group: 'Property tax', kind: 'oneTime', what: parts.length > 1 ? `Property tax · ${parts.length} parcels` : 'Property tax', check: isCheck(parts[0].method) });
  }
  for (const e of expenses) out.push({ ref: `expense:${e.id}`, date: iso(e.date), amount: num(e.amount), out: true, accountId: null, ...expenseGroup(e.category, e.isPersonal), what: e.description || e.vendor || 'Expense' });
  for (const t of transfers) out.push({ ref: `transfer:${t.id}`, date: iso(t.date), amount: r2(num(t.amountUsd) + num(t.feeUsd)), out: true, accountId: t.bankAccountId, group: 'Projects', kind: 'oneTime', what: `${t.project.name}${t.recipient ? ` · to ${t.recipient}` : ''}`, check: isCheck(t.method) });
  return out;
}

/** The lines Sollux already tied to a record: logged by the sync, a deposit recorded, a pending item cleared, a wallet move. */
async function directLinks(userId: string, lineIds: string[]): Promise<Map<string, DirectLink>> {
  const map = new Map<string, DirectLink>();
  if (!lineIds.length) return map;
  const ids = new Set(lineIds);
  const [incoming, outgoing, moves, cleared] = await Promise.all([
    db.incomingTransaction.findMany({ where: { userId, plaidTransactionId: { in: lineIds }, status: 'APPLIED' }, select: { plaidTransactionId: true, rentPaymentId: true, appliedRefsJson: true, name: true } }),
    db.outgoingTransaction.findMany({ where: { userId, plaidTransactionId: { in: lineIds }, status: 'APPLIED' }, select: { plaidTransactionId: true, appliedType: true, appliedId: true, matchType: true, name: true } }),
    db.walletMovement.findMany({ where: { wallet: { userId }, OR: [{ sourceRef: { in: lineIds.map(i => `plaid:${i}`) } }, { seenRefs: { hasSome: lineIds.map(i => `plaid:${i}`) } }] }, select: { id: true, type: true, sourceRef: true, seenRefs: true, wallet: { select: { kind: true } } } }),
    db.pendingOutflow.findMany({ where: { bankAccount: { userId }, cleared: true, clearedBy: { startsWith: 'plaid:' } }, select: { clearedBy: true, sourceRef: true, direction: true, description: true } }),
  ]);
  for (const t of incoming) {
    const refs = t.appliedRefsJson as { rent?: string[]; utilities?: string[] } | null;
    const all = [...(t.rentPaymentId ? [`rent:${t.rentPaymentId}`] : []), ...(refs?.rent ?? []).map(id => `rent:${id}`), ...(refs?.utilities ?? []).map(id => `reimb:${id}`)];
    map.set(t.plaidTransactionId, { refs: [...new Set(all)], group: refs?.utilities?.length && !refs?.rent?.length ? 'Paid-back utilities' : 'Rent', kind: 'in', what: t.name });
  }
  for (const t of outgoing) {
    const ref = t.appliedType === 'LOAN_PAYMENT' ? `loanpay:${t.appliedId}` : t.appliedType === 'EXPENSE' ? `expense:${t.appliedId}` : null;
    const group = t.matchType === 'LOAN' ? 'Mortgages & loans' : t.matchType === 'HARDWARE' ? 'Materials & supplies' : 'Utilities';
    map.set(t.plaidTransactionId, { refs: ref ? [ref] : [], group, kind: kindOfGroup(group, true), what: t.name });
  }
  for (const m of moves) {
    const app = m.wallet.kind === 'CASH' ? 'Cash' : m.wallet.kind.charAt(0) + m.wallet.kind.slice(1).toLowerCase().replace('_', ' ');
    const group = m.type === 'TO_BANK' ? FROM_CASH : TO_CASH;
    for (const ref of [m.sourceRef, ...m.seenRefs]) {
      const id = ref?.startsWith('plaid:') ? ref.slice(6) : null;
      if (id && ids.has(id)) map.set(id, { refs: [`wallet:${m.id}`], group, kind: 'move', what: m.type === 'TO_BANK' ? `From ${app}` : `To ${app}` });
    }
  }
  for (const p of cleared) {
    const lines = p.clearedBy!.slice(6).split('+').filter(id => ids.has(id));
    if (!lines.length || !p.sourceRef) continue;
    const src = p.sourceRef;
    let link: DirectLink | null = null;
    if (src.startsWith('rent:')) link = { refs: [`rent:${src.slice(5)}`], group: 'Rent', kind: 'in', what: p.description || 'Rent deposited' };
    else if (src.startsWith('slip:')) link = { refs: src.slice(5).split(',').filter(t => t.startsWith('r:')).map(t => `rent:${t.slice(2)}`), group: 'Rent', kind: 'in', what: p.description || 'Checks deposited' };
    else if (src.startsWith('loanpay:')) link = { refs: [src], group: 'Mortgages & loans', kind: 'regular', what: p.description || 'Loan payment' };
    else if (src.startsWith('billpay:')) link = { refs: [`paysplit:${src.slice(8)}`, `payment:${src.slice(8)}`], group: 'Utilities', kind: 'regular', what: p.description || 'Bill payment' };
    else if (src.startsWith('taxpay:')) link = { refs: [`taxgroup:${src.slice(7)}`], group: 'Property tax', kind: 'oneTime', what: p.description || 'Property tax' };
    else if (src.startsWith('refi:')) link = { refs: [], group: 'Loan money in', kind: 'in', what: p.description || 'Cash from a refinance' };
    if (link) for (const id of lines) map.set(id, link);
  }
  return map;
}

async function namesOf(userId: string): Promise<Pick<Known, 'bills' | 'lenders' | 'cards' | 'places' | 'learned'>> {
  const [accounts, loans, cards, props, said] = await Promise.all([
    db.utilityAccount.findMany({ where: { property: { userId } }, select: { providerName: true, category: true } }),
    db.loan.findMany({ where: { userId }, select: { lender: true } }),
    db.creditCard.findMany({ where: { userId }, select: { name: true, issuer: true, last4: true } }),
    db.property.findMany({ where: { userId }, select: { city: true, county: true } }),
    // What the owner said of each payee's lines, the latest first: the next line from them is the same.
    db.bankLine.findMany({ where: { userId, ownerKind: { not: null } }, orderBy: { updatedAt: 'desc' }, select: { name: true, merchantName: true, ownerKind: true } }),
  ]);
  const learned = new Map<string, string>();
  for (const l of said) {
    const key = payeeKey({ name: l.name, merchant: l.merchantName });
    if (key && !learned.has(key)) learned.set(key, l.ownerKind!);
  }
  const places = [...new Set(props.flatMap(p => [p.city, p.county]).filter((x): x is string => !!x))];
  const seen = new Set<string>();
  const bills = accounts.filter(a => !seen.has(a.providerName) && seen.add(a.providerName)).map(a => ({ name: a.providerName, ...billGroup(a.category), what: a.providerName }));
  const lenders = [...new Set(loans.map(l => l.lender).filter(Boolean))].map(n => ({ name: n.replace(/\(.*\)/, '').trim(), what: n.replace(/\(.*\)/, '').trim() }));
  return { bills, lenders, places, learned, cards: cards.map(c => ({ name: `${c.issuer ?? ''} ${c.name}`.trim(), what: `${c.name}${c.last4 ? ` ····${c.last4}` : ''}` })) };
}

const accountLabel = (a: { name: string; nickname: string | null; last4: string | null; bank: string | null }) =>
  `${a.nickname || a.name}${a.last4 ? ` ····${a.last4}` : ''}`;

export async function bankTrail(userId: string, from: string, to: string, opts: { refresh?: boolean } = {}): Promise<BankTrail> {
  const connectedWhere = { OR: [{ plaidItemId: { not: null } }, { bankLines: { some: {} } }] };
  const [cash, cards, handTyped] = await Promise.all([
    db.bankAccount.findMany({
      where: { userId, isActive: true, accountType: { in: ['CHECKING', 'SAVINGS'] }, ...connectedWhere },
      select: { id: true, name: true, nickname: true, last4: true, bank: true, plaidItemId: true, balances: { orderBy: { asOfDate: 'desc' }, take: 1, select: { balance: true, asOfDate: true } } },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    }),
    db.bankAccount.findMany({ where: { userId, isActive: true, accountType: 'CREDIT_CARD', ...connectedWhere }, select: { id: true, name: true, nickname: true, last4: true, bank: true } }),
    db.bankAccount.findMany({ where: { userId, isActive: true, accountType: { in: ['CHECKING', 'SAVINGS'] }, plaidItemId: null, bankLines: { none: {} } }, select: { name: true, nickname: true, last4: true, bank: true } }),
  ]);
  const base = { from, to, choices: { out: OUT_CHOICES, in: IN_CHOICES }, notConnected: handTyped.map(accountLabel) };
  const feed = await refreshBankLines(userId, from, { force: opts.refresh }).catch(() => [] as BankFeedNote[]);
  const empty: TrailSummary & { betweenNet: number } = { start: null, end: null, in: 0, out: 0, between: 0, betweenNet: 0, toCash: 0, fromCash: 0,
    outRecorded: { total: 0, groups: [] }, outUnrecorded: { total: 0, groups: [] }, inRecorded: { total: 0, groups: [] }, inUnrecorded: { total: 0, groups: [] } };
  if (!cash.length) return { ...base, connected: false, accounts: [], summary: empty, lines: [], notes: [], feed, pending: 0 };

  const cashIds = cash.map(a => a.id);
  const start = at(from);
  const end = new Date(at(to).getTime() + DAY);
  const [rows, pending, cardRows, firsts] = await Promise.all([
    db.bankLine.findMany({ where: { userId, bankAccountId: { in: cashIds }, pending: false, date: { gte: start } }, orderBy: { date: 'desc' } }),
    db.bankLine.count({ where: { userId, bankAccountId: { in: cashIds }, pending: true, date: { gte: start, lt: end } } }),
    cards.length ? db.bankLine.findMany({ where: { userId, bankAccountId: { in: cards.map(c => c.id) }, pending: false, amount: { lt: 0 }, date: { gte: new Date(start.getTime() - 5 * DAY), lt: new Date(end.getTime() + 5 * DAY) } } }) : Promise.resolve([]),
    db.bankLine.groupBy({ by: ['bankAccountId'], where: { userId, bankAccountId: { in: cashIds }, pending: false }, _min: { date: true } }),
  ]);
  const all: BankLineIn[] = rows.map(r => ({
    id: r.plaidTransactionId, accountId: r.bankAccountId, date: iso(r.date), amount: Math.abs(num(r.amount)), out: num(r.amount) > 0,
    name: r.name, merchant: r.merchantName, category: r.category, detailed: r.detailedCategory, check: r.checkNumber, ownerKind: r.ownerKind, ownerNote: r.ownerNote,
  }));
  const period = all.filter(l => l.date <= to);
  const cardName = new Map(cards.map(c => [c.id, accountLabel(c)]));
  const [records, direct, names] = await Promise.all([
    gatherRecords(userId, new Date(start.getTime() - 45 * DAY), new Date(end.getTime() + 3 * DAY)),
    directLinks(userId, period.map(l => l.id)),
    namesOf(userId),
  ]);
  const known: Known = {
    direct, ...names,
    cardCredits: cardRows.map(r => ({ id: r.plaidTransactionId, accountId: r.bankAccountId, accountName: cardName.get(r.bankAccountId) ?? 'Card', date: iso(r.date), amount: Math.abs(num(r.amount)) })),
  };
  const { lines } = placeLines(period, records, known);

  const firstOf = new Map(firsts.map(f => [f.bankAccountId, f._min.date ? iso(f._min.date) : null]));
  const accounts: AccountTrail[] = cash.map(a => {
    const bal = a.balances[0];
    const acctIn = { id: a.id, name: accountLabel(a), balance: bal ? num(bal.balance) : null, balanceOn: bal ? iso(bal.asOfDate) : null };
    return { ...acctIn, ...accountBalances(acctIn, all.filter(l => l.accountId === a.id), from, to), firstLine: firstOf.get(a.id) ?? null };
  });
  const summary = summarizeTrail(lines, accounts);
  const betweenNet = r2(lines.filter(l => l.group === 'Between your accounts').reduce((t, l) => t + (l.out ? -l.amount : l.amount), 0));

  const notes: string[] = [];
  // A quiet account (savings) has few lines; the bank's history falls short only when none of its accounts reach back.
  const loginOf = new Map(cash.map(a => [a.id, a.plaidItemId ?? '']));
  const reachOf = new Map<string, string>();
  for (const a of accounts) {
    const k = loginOf.get(a.id) ?? '';
    if (a.firstLine && (!reachOf.has(k) || a.firstLine < reachOf.get(k)!)) reachOf.set(k, a.firstLine);
  }
  const short = iso(new Date(start.getTime() + 3 * DAY));
  const warned = new Set<string>();
  for (const a of accounts) {
    const k = loginOf.get(a.id) ?? '';
    const reach = reachOf.get(k);
    if (a.balance == null) notes.push(`No balance from the bank for ${a.name} yet — Refresh from the bank reads it.`);
    else if (!reach) notes.push(`No lines from the bank for ${a.name} yet.`);
    else if (reach > short && !warned.has(k)) {
      warned.add(k);
      const same = accounts.filter(x => (loginOf.get(x.id) ?? '') === k).map(x => x.name);
      notes.push(`The bank's lines for ${same.join(', ')} begin ${said(reach)}, so the start balance${same.length > 1 ? 's are' : ' is'} the one that day — money that moved before then is not here.`);
    }
  }
  if (Math.abs(betweenNet) > 0.005) notes.push(`Lines you marked as between your accounts don't pair up: ${betweenNet > 0 ? 'more came in than went out' : 'more went out than came in'} by ${Math.abs(betweenNet).toFixed(2)}.`);
  const names2 = new Map(cash.map(a => [a.id, accountLabel(a)]));
  return {
    ...base, connected: true, accounts, feed, pending, notes,
    summary: { ...summary, betweenNet },
    lines: lines.sort((a, b) => b.date.localeCompare(a.date) || b.amount - a.amount).map(l => ({ ...l, accountName: names2.get(l.accountId) ?? '' })),
  };
}

/** What the owner says a line was, and a note; null clears it. */
export async function labelBankLine(userId: string, plaidTransactionId: string, d: { kind?: string | null; note?: string | null }) {
  const row = await db.bankLine.findFirst({ where: { userId, plaidTransactionId }, select: { id: true, amount: true } });
  if (!row) return null;
  const out = num(row.amount) > 0;
  if (d.kind && !(out ? OUT_CHOICES : IN_CHOICES).includes(d.kind)) throw Object.assign(new Error('Choose one of the listed kinds.'), { status: 400 });
  return db.bankLine.update({
    where: { id: row.id },
    data: { ...(d.kind !== undefined ? { ownerKind: d.kind || null } : {}), ...(d.note !== undefined ? { ownerNote: d.note?.trim() || null } : {}) },
  });
}

export type { LineKind };
