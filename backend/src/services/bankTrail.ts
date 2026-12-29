/**
 * The bank check (Money → Where it went → Bank check): each connected checking and savings account's balance at the
 * start of a period and at its end, by the bank's own lines, and every line matched to what Sollux has or named from
 * the bank's words — so the money that left with no record in Sollux is listed by category, and the owner can say what
 * each was. Rules in lib/bankTrail.ts; the records in services/bankRecords.ts; lines kept by services/bankLines.ts.
 * Accounts the owner leaves out (`bank-check:excluded:<userId>`) are not listed or counted: money to and from them
 * only moved.
 */
import { db } from '../config/db';
import {
  placeLines, accountBalances, summarizeTrail, kindOfGroup, FROM_CASH, TO_CASH,
  type BankLineIn, type DirectLink, type Known, type TrailLine, type AccountTrail, type TrailSummary, type LineKind,
} from '../lib/bankTrail';
import { OUT_CHOICES, IN_CHOICES, OUT_CATEGORIES, IN_CATEGORIES, isChoice, subOf, type Category } from '../lib/spendCategories';
import { mixedPayee, payeeKey, payeeName } from '../lib/lineWords';
import { billGroup } from '../lib/moneyFlow';
import { refreshBankLines, type BankFeedNote } from './bankLines';
import { gatherRecords, lenderNames, loansCollected, managerNames } from './bankRecords';
import { FROM_BANK } from './loanPaymentMatcher';

const DAY = 86_400_000;
/** Lines before the period are placed too, so a record from the end of last month is the line it paid then, not one of this month's. */
const LEAD_DAYS = 45;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const num = (v: unknown) => (v == null ? 0 : Number(v));
const r2 = (n: number) => Math.round(n * 100) / 100;
const at = (s: string) => new Date(`${s}T00:00:00.000Z`);
const said = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const excludedKey = (userId: string) => `bank-check:excluded:${userId}`;

export class BankCheckError extends Error { constructor(message: string, public status = 400) { super(message); } }

export interface BankTrail {
  from: string;
  to: string;
  /** Any checking or savings account Sollux reads from the bank. */
  connected: boolean;
  accounts: (AccountTrail & { leftOut: boolean })[];
  summary: TrailSummary & { betweenNet: number };
  lines: (TrailLine & { accountName: string })[];
  /** Checks written that the bank has not shown yet. */
  uncashed: { id: string; date: string; amount: number; what: string; account: string }[];
  /** Accounts entered by hand, not read from a bank: not in the check. */
  notConnected: string[];
  notes: string[];
  feed: BankFeedNote[];
  pending: number;
  /** The categories in their order, and what a line can be said to be. */
  categories: { out: Category[]; in: Category[] };
  choices: { out: Category[]; in: Category[] };
  /** Projects a line can be logged to when it is said to be one. */
  projects: { id: string; name: string }[];
}

/** The accounts left out of the bank check. */
export async function leftOutAccounts(userId: string): Promise<Set<string>> {
  const row = await db.appSetting.findUnique({ where: { key: excludedKey(userId) } });
  try { const v = JSON.parse(row?.value ?? '[]'); return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []); } catch { return new Set(); }
}
/** Leave an account out of the bank check, or put it back. */
export async function setLeftOut(userId: string, accountId: string, out: boolean) {
  if (!(await db.bankAccount.findFirst({ where: { id: accountId, userId }, select: { id: true } }))) return null;
  const set = await leftOutAccounts(userId);
  if (out) set.add(accountId); else set.delete(accountId);
  const value = JSON.stringify([...set]);
  await db.appSetting.upsert({ where: { key: excludedKey(userId) }, create: { key: excludedKey(userId), value }, update: { value } });
  return { leftOut: [...set] };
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
  // Payments Sollux made from the line itself (not ones logged by hand that it was only linked to).
  const madeHere = new Set((await db.loanPayment.findMany({
    where: { id: { in: outgoing.filter(t => t.appliedType === 'LOAN_PAYMENT' && t.appliedId).map(t => t.appliedId!) }, notes: { startsWith: FROM_BANK } }, select: { id: true },
  })).map(p => p.id));
  for (const t of outgoing) {
    const ref = t.appliedType === 'LOAN_PAYMENT' ? `loanpay:${t.appliedId}` : t.appliedType === 'EXPENSE' ? `expense:${t.appliedId}` : null;
    const group = t.matchType === 'LOAN' ? 'Mortgages & loans' : t.matchType === 'HARDWARE' ? 'Materials & supplies' : 'Utilities';
    map.set(t.plaidTransactionId, { refs: ref ? [ref] : [], group, kind: kindOfGroup(group, true), what: t.name, logged: t.appliedType === 'LOAN_PAYMENT' && madeHere.has(t.appliedId ?? '') });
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

type Names = Pick<Known, 'bills' | 'lenders' | 'cards' | 'places' | 'learned' | 'loans'>;

export async function namesOf(userId: string): Promise<Names> {
  const [accounts, loans, cards, props, managers, said] = await Promise.all([
    db.utilityAccount.findMany({ where: { property: { userId } }, select: { providerName: true, category: true, isPersonal: true } }),
    db.loan.findMany({ where: { userId }, select: { id: true, lender: true, isActive: true, monthlyPayment: true, escrowAmount: true, property: { select: { nickname: true, address: true } } } }),
    db.creditCard.findMany({ where: { userId }, select: { name: true, issuer: true, last4: true } }),
    db.property.findMany({ where: { userId }, select: { city: true, county: true } }),
    db.reconciliationProfile.findMany({ where: { userId }, select: { name: true, loanIds: true, lineRules: true } }),
    // What the owner said of each payee's lines, the latest first: the next line from them is the same.
    db.bankLine.findMany({ where: { userId, ownerKind: { not: null } }, orderBy: { updatedAt: 'desc' }, select: { name: true, merchantName: true, checkNumber: true, ownerKind: true, ownerAll: true } }),
  ]);
  const learned = new Map<string, string>();
  for (const l of said) {
    const line = { name: l.name, merchant: l.merchantName, check: l.checkNumber };
    if (!(l.ownerAll ?? !mixedPayee(line))) continue;
    const key = payeeKey(line);
    // "Living costs" from before it had subcategories says less than the shop's own name does.
    if (key && !learned.has(key) && l.ownerKind !== 'Living costs') learned.set(key, subOf(l.ownerKind!, payeeName(line)));
  }
  const places = [...new Set(props.flatMap(p => [p.city, p.county]).filter((x): x is string => !!x))];
  const seen = new Set<string>();
  const bills = accounts.filter(a => !seen.has(a.providerName) && seen.add(a.providerName)).map(a => {
    const g = billGroup(a.category);
    return { name: a.providerName, ...g, group: a.isPersonal && g.group === 'Utilities' ? 'Personal bills' : g.group, what: a.providerName };
  });
  const lenders = new Map<string, string>();
  for (const l of loans) { const names = lenderNames(l.lender); for (const n of names) if (!lenders.has(n)) lenders.set(n, names[0]); }
  // A debit that names the property manager: the loans it pays for the owner, or its own costs.
  for (const m of managers) {
    const pays = loansCollected(m).length > 0;
    for (const n of managerNames(m.name)) {
      if (pays) { if (!lenders.has(n)) lenders.set(n, `${n} (property manager)`); }
      else bills.push({ name: n, group: 'Property management', kind: 'regular', what: n });
    }
  }
  return {
    bills, places, learned,
    lenders: [...lenders].map(([name, what]) => ({ name, what })),
    // What a month's payment comes to: the payment on file, and with its escrow where that is kept apart.
    loans: loans.filter(l => l.isActive && num(l.monthlyPayment) > 0).flatMap(l => [...new Set([r2(num(l.monthlyPayment)), r2(num(l.monthlyPayment) + num(l.escrowAmount))])].map(monthly => ({
      id: l.id, monthly, what: `${lenderNames(l.lender)[0] ?? l.lender}${l.property ? ` (${l.property.nickname || l.property.address})` : ''}`,
    }))),
    cards: cards.map(c => ({ name: `${c.issuer ?? ''} ${c.name}`.trim(), what: `${c.name}${c.last4 ? ` ····${c.last4}` : ''}`, last4: c.last4 })),
  };
}

const accountLabel = (a: { name: string; nickname: string | null; last4: string | null; bank: string | null }) =>
  `${a.nickname || a.name}${a.last4 ? ` ····${a.last4}` : ''}`;

export async function bankTrail(userId: string, from: string, to: string, opts: { refresh?: boolean } = {}): Promise<BankTrail> {
  const connectedWhere = { OR: [{ plaidItemId: { not: null } }, { bankLines: { some: {} } }] };
  const [cash, cards, handTyped, leftOut, projects] = await Promise.all([
    db.bankAccount.findMany({
      where: { userId, isActive: true, accountType: { in: ['CHECKING', 'SAVINGS'] }, ...connectedWhere },
      select: { id: true, name: true, nickname: true, last4: true, bank: true, plaidItemId: true, balances: { orderBy: { asOfDate: 'desc' }, take: 1, select: { balance: true, asOfDate: true } } },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    }),
    db.bankAccount.findMany({ where: { userId, isActive: true, accountType: 'CREDIT_CARD', ...connectedWhere }, select: { id: true, name: true, nickname: true, last4: true, bank: true } }),
    db.bankAccount.findMany({ where: { userId, isActive: true, accountType: { in: ['CHECKING', 'SAVINGS'] }, plaidItemId: null, bankLines: { none: {} } }, select: { name: true, nickname: true, last4: true, bank: true } }),
    leftOutAccounts(userId),
    db.developmentProject.findMany({ where: { userId }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
  ]);
  const start = at(from);
  const end = new Date(at(to).getTime() + DAY);
  const lead = new Date(start.getTime() - LEAD_DAYS * DAY);
  const base = {
    from, to, projects, categories: { out: OUT_CATEGORIES, in: IN_CATEGORIES }, choices: { out: OUT_CHOICES, in: IN_CHOICES }, notConnected: handTyped.map(accountLabel),
  };
  const feed = await refreshBankLines(userId, iso(lead), { force: opts.refresh }).catch(() => [] as BankFeedNote[]);
  if (!cash.length) return { ...base, connected: false, accounts: [], summary: { ...summarizeTrail([], []), betweenNet: 0 }, lines: [], uncashed: [], notes: [], feed, pending: 0 };

  const cashIds = cash.map(a => a.id);
  const counted = cash.filter(a => !leftOut.has(a.id));
  const [rows, pending, cardRows, firsts, checks] = await Promise.all([
    db.bankLine.findMany({ where: { userId, bankAccountId: { in: cashIds }, pending: false, date: { gte: lead } }, orderBy: { date: 'desc' } }),
    db.bankLine.count({ where: { userId, bankAccountId: { in: counted.map(a => a.id) }, pending: true, date: { gte: start, lt: end } } }),
    cards.length ? db.bankLine.findMany({ where: { userId, bankAccountId: { in: cards.map(c => c.id) }, pending: false, amount: { lt: 0 }, date: { gte: new Date(lead.getTime() - 5 * DAY), lt: new Date(end.getTime() + 5 * DAY) } } }) : Promise.resolve([]),
    db.bankLine.groupBy({ by: ['bankAccountId'], where: { userId, bankAccountId: { in: cashIds }, pending: false }, _min: { date: true } }),
    db.pendingOutflow.findMany({ where: { userId, cleared: false, direction: 'OUT', kind: 'CHECK', bankAccountId: { notIn: [...leftOut] } }, orderBy: { createdAt: 'desc' }, select: { id: true, amount: true, description: true, expectedDate: true, createdAt: true, bankAccount: { select: { name: true, nickname: true, last4: true, bank: true } } } }),
  ]);
  const all: BankLineIn[] = rows.map(r => ({
    id: r.plaidTransactionId, accountId: r.bankAccountId, date: iso(r.date), amount: Math.abs(num(r.amount)), out: num(r.amount) > 0,
    name: r.name, merchant: r.merchantName, category: r.category, detailed: r.detailedCategory, check: r.checkNumber, ownerKind: r.ownerKind, ownerNote: r.ownerNote, ownerRef: r.ownerRef, notRefs: r.notRefs,
  }));
  const upTo = all.filter(l => l.date <= to);
  const cardName = new Map(cards.map(c => [c.id, accountLabel(c)]));
  const [{ records, drafts }, direct, names] = await Promise.all([
    gatherRecords(userId, new Date(lead.getTime() - 60 * DAY), new Date(end.getTime() + 20 * DAY)),
    directLinks(userId, upTo.map(l => l.id)),
    namesOf(userId),
  ]);
  const known: Known = {
    direct, ...names, drafts, leftOut,
    cardCredits: cardRows.map(r => ({ id: r.plaidTransactionId, accountId: r.bankAccountId, accountName: cardName.get(r.bankAccountId) ?? 'Card', date: iso(r.date), amount: Math.abs(num(r.amount)) })),
  };
  const lines = placeLines(upTo, records, known).lines.filter(l => l.date >= from && !leftOut.has(l.accountId));

  const firstOf = new Map(firsts.map(f => [f.bankAccountId, f._min.date ? iso(f._min.date) : null]));
  const accounts = cash.map(a => {
    const bal = a.balances[0];
    const acctIn = { id: a.id, name: accountLabel(a), balance: bal ? num(bal.balance) : null, balanceOn: bal ? iso(bal.asOfDate) : null };
    return { ...acctIn, ...accountBalances(acctIn, all.filter(l => l.accountId === a.id), from, to), firstLine: firstOf.get(a.id) ?? null, leftOut: leftOut.has(a.id) };
  });
  const inCheck = accounts.filter(a => !a.leftOut);
  const summary = summarizeTrail(lines, inCheck);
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
  for (const a of inCheck) {
    const k = loginOf.get(a.id) ?? '';
    const reach = reachOf.get(k);
    if (a.balance == null) notes.push(`No balance from the bank for ${a.name} yet — Refresh from the bank reads it.`);
    else if (!reach) notes.push(`No lines from the bank for ${a.name} yet.`);
    else if (reach > short && !warned.has(k)) {
      warned.add(k);
      const same = inCheck.filter(x => (loginOf.get(x.id) ?? '') === k).map(x => x.name);
      notes.push(`The bank's lines for ${same.join(', ')} begin ${said(reach)}, so the start balance${same.length > 1 ? 's are' : ' is'} the one that day — money that moved before then is not here.`);
    }
  }
  if (Math.abs(betweenNet) > 0.005) notes.push(`Lines you marked as between your accounts don't pair up: ${betweenNet > 0 ? 'more came in than went out' : 'more went out than came in'} by ${Math.abs(betweenNet).toFixed(2)}.`);
  const names2 = new Map(cash.map(a => [a.id, accountLabel(a)]));
  return {
    ...base, connected: true, accounts, feed, pending, notes,
    summary: { ...summary, betweenNet },
    lines: lines.sort((a, b) => b.date.localeCompare(a.date) || b.amount - a.amount).map(l => ({ ...l, accountName: names2.get(l.accountId) ?? '' })),
    uncashed: checks.map(c => ({ id: c.id, date: iso(c.expectedDate ?? c.createdAt), amount: num(c.amount), what: c.description, account: accountLabel(c.bankAccount) })),
  };
}

export interface LabelIn {
  kind?: string | null;
  note?: string | null;
  /** Every line from this payee, or this one only. */
  all?: boolean | null;
  /** Said to be a project's: logged as money sent to it. */
  projectId?: string | null;
}

/** Take back the transfer logged when a line was said to be a project's. */
async function dropMade(userId: string, ref: string | null) {
  if (ref?.startsWith('transfer:')) await db.projectTransfer.deleteMany({ where: { id: ref.slice(9), project: { userId } } });
}

/** What the owner says lines were (one, or several ticked together); a null kind clears it. Returns how many of them are the owner's. */
export async function labelBankLines(userId: string, plaidTransactionIds: string[], d: LabelIn): Promise<number> {
  const rows = await db.bankLine.findMany({ where: { userId, plaidTransactionId: { in: plaidTransactionIds.slice(0, 500) } } });
  if (!rows.length) return 0;
  for (const r of rows) if (d.kind && !isChoice(d.kind, num(r.amount) > 0)) throw new BankCheckError('Choose one of the listed categories.');
  const project = d.kind === 'Projects' && d.projectId ? await db.developmentProject.findFirst({ where: { id: d.projectId, userId }, select: { id: true } }) : null;
  if (d.projectId && !project) throw new BankCheckError('Project not found.', 404);
  for (const r of rows) {
    const note = d.note === undefined ? r.ownerNote : d.note?.trim() || null;
    let ownerRef = r.ownerRef;
    if (d.kind !== undefined && ownerRef && (d.kind !== 'Projects' || project)) { await dropMade(userId, ownerRef); ownerRef = null; }
    if (project && num(r.amount) > 0) {
      const line = { name: r.name, merchant: r.merchantName, check: r.checkNumber };
      const t = await db.projectTransfer.create({
        data: {
          projectId: project.id, date: r.date, amountUsd: num(r.amount), method: /zelle/i.test(r.name) ? 'Zelle' : r.checkNumber ? 'Check' : payeeName(line).slice(0, 60), recipient: payeeName(line).replace(/^Zelle to /, '').slice(0, 120),
          bankAccountId: r.bankAccountId, notes: note ? `${note} — from the bank check` : 'From the bank check',
        },
      });
      ownerRef = `transfer:${t.id}`;
    }
    await db.bankLine.update({
      where: { id: r.id },
      data: { ...(d.kind !== undefined ? { ownerKind: d.kind || null, ownerRef } : {}), ...(d.note !== undefined ? { ownerNote: note } : {}), ...(d.all !== undefined ? { ownerAll: d.all } : {}) },
    });
  }
  return rows.length;
}

/** The owner says a line is the record after all (a loan payment Sollux logged from it that its words did not seem to be). */
export async function isThisRecord(userId: string, plaidTransactionId: string, ref: string) {
  const row = await db.bankLine.findFirst({ where: { userId, plaidTransactionId }, select: { id: true, notRefs: true } });
  if (!row || !ref.startsWith('loanpay:') || !(await db.loanPayment.findFirst({ where: { id: ref.slice(8), loan: { userId } }, select: { id: true } }))) return null;
  await db.bankLine.update({ where: { id: row.id }, data: { ownerRef: ref, notRefs: row.notRefs.filter(x => x !== ref) } });
  return { ok: true, removed: false };
}

/**
 * The owner says a line is not the record it was matched to. When it is a payment Sollux logged from the line itself,
 * `takeOff` deletes that payment too (the month is owed again) and the bank's line no longer counts as it.
 */
export async function notThisRecord(userId: string, plaidTransactionId: string, ref: string, takeOff = false) {
  const row = await db.bankLine.findFirst({ where: { userId, plaidTransactionId }, select: { id: true, notRefs: true, ownerRef: true } });
  if (!row) return null;
  await db.bankLine.update({ where: { id: row.id }, data: { notRefs: [...new Set([...row.notRefs, ref])], ...(row.ownerRef === ref ? { ownerRef: null } : {}) } });
  let removed = false;
  if (takeOff && ref.startsWith('loanpay:')) {
    const id = ref.slice(8);
    const tx = await db.outgoingTransaction.findFirst({ where: { userId, plaidTransactionId, appliedType: 'LOAN_PAYMENT', appliedId: id }, select: { id: true } });
    if (tx) {
      // Only one Sollux made from this line: a payment logged by hand that was linked to it stays.
      removed = (await db.loanPayment.deleteMany({ where: { id, loan: { userId }, notes: { startsWith: FROM_BANK } } })).count > 0;
      if (removed) await db.pendingOutflow.deleteMany({ where: { userId, cleared: false, sourceRef: ref } });
      await db.outgoingTransaction.update({ where: { id: tx.id }, data: { status: 'IGNORED', appliedType: null, appliedId: null } });
    }
  }
  return { ok: true, removed };
}

export type { LineKind };
