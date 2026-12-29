/**
 * What was paid from each bank account and card (Bills → Payments → Paid from): the bill payments of a period with the
 * account each came from, when each account was last used, and the ones whose account nobody gave — found among the
 * bank's own lines (`fillPaidFrom`, after each bank sync and card statement, `lib/paidFrom.ts` `findAccounts`) or set
 * by the owner, several at once.
 */
import { db } from '../config/db';
import { findAccounts, joinSplits, mergeSources, type PaidRow } from '../lib/paidFrom';
import type { BankLineIn } from '../lib/bankTrail';
import { billGroup } from '../lib/moneyFlow';
import { namesOf } from './bankTrail';

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const at = (day: string) => new Date(`${day}T00:00:00.000Z`);
const num = (v: unknown) => (v == null ? 0 : Number(v));

/** Found by Sollux among the account's own lines; or the owner's word, which is never filled in over. */
export const BY_BANK = 'BANK', BY_OWNER = 'OWNER';
const CARD_LINE = 'cardtxn:';

const SELECT = {
  id: true, splitGroupId: true, paymentDate: true, createdAt: true, amount: true, feeAmount: true, status: true, paymentMethod: true, confirmationNumber: true, notes: true,
  bankAccountId: true, accountBy: true, utilityAccountId: true,
  statement: { select: { statementDate: true, billingPeriodEnd: true, dueDate: true } },
  utilityAccount: { select: { providerName: true, category: true, isPersonal: true, autopayBankAccountId: true, propertyId: true, property: { select: { nickname: true, address: true } } } },
} as const;
type Row = Awaited<ReturnType<typeof rowsOf>>[number];
const rowsOf = (userId: string, from: Date, end: Date) => db.payment.findMany({
  where: { paymentDate: { gte: from, lt: end }, utilityAccount: { property: { userId } } }, select: SELECT, orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
});
const groupOf = (r: Row) => billGroup(r.utilityAccount.category).group;
const asPaid = (r: Row): PaidRow & { row: Row } => ({
  id: r.id, splitGroupId: r.splitGroupId, date: iso(r.paymentDate), amount: num(r.amount), fee: num(r.feeAmount), method: r.paymentMethod, confirmation: r.confirmationNumber,
  company: r.utilityAccount.providerName, group: groupOf(r), utilityAccountId: r.utilityAccountId, accountId: r.bankAccountId, accountBy: r.accountBy, row: r,
});

export async function paidFrom(userId: string, from: string, to: string) {
  const [rows, accounts, last, lined] = await Promise.all([
    rowsOf(userId, at(from), new Date(at(to).getTime() + DAY)),
    db.bankAccount.findMany({
      where: { userId, OR: [{ isActive: true }, { utilityPayments: { some: {} } }] }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, name: true, nickname: true, last4: true, bank: true, accountType: true, ownerLabel: true, cardNetwork: true, isActive: true, plaidItemId: true, plaidItem: { select: { isActive: true } }, _count: { select: { utilityPayments: true } } },
    }),
    // The latest payment from each account, however long ago.
    db.payment.findMany({
      where: { bankAccountId: { not: null }, status: { not: 'FAILED' }, utilityAccount: { property: { userId } } }, orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }], distinct: ['bankAccountId'],
      select: { bankAccountId: true, paymentDate: true, createdAt: true, amount: true, feeAmount: true, splitGroupId: true, utilityAccount: { select: { providerName: true } } },
    }),
    db.bankLine.findFirst({ where: { userId }, select: { id: true } }),
  ]);
  const shown = mergeSources(accounts.map(a => ({ id: a.id, name: a.name, nickname: a.nickname, last4: a.last4, bank: a.bank, type: a.accountType, connected: !!a.plaidItem?.isActive, used: a._count.utilityPayments })));
  const one = (id: string | null) => (id ? shown.get(id) ?? id : null);

  // Where an account's bills are usually paid from, offered for one logged without it.
  const unset = [...new Set(rows.filter(r => !r.bankAccountId).map(r => r.utilityAccountId))];
  const usual = new Map((unset.length ? await db.payment.findMany({
    where: { utilityAccountId: { in: unset }, bankAccountId: { not: null } }, orderBy: { paymentDate: 'desc' }, distinct: ['utilityAccountId'], select: { utilityAccountId: true, bankAccountId: true },
  }) : []).map(p => [p.utilityAccountId, p.bankAccountId]));

  const payments = joinSplits(rows.map(asPaid)).map(p => {
    const first = p.rows[0].row, a = first.utilityAccount;
    return {
      id: p.ids[0], ids: p.ids, date: p.date, at: first.createdAt.toISOString(), amount: p.amount, fee: p.fee, status: first.status, accountId: one(p.accountId), byBank: p.accountBy === BY_BANK,
      company: p.company, group: p.group, category: a.category, personal: a.isPersonal, utilityAccountId: p.utilityAccountId, propertyId: a.propertyId, property: a.property.nickname || a.property.address,
      bills: p.rows.length, bill: first.statement ? { statementDate: first.statement.statementDate, billingPeriodEnd: first.statement.billingPeriodEnd, dueDate: first.statement.dueDate } : null,
      method: p.method, confirmation: p.confirmation, notes: first.notes?.replace(/\s*\[autopay:[^\]]*\]\s*/g, ' ').trim() || null,
      usual: p.accountId ? null : one(usual.get(p.utilityAccountId) ?? a.autopayBankAccountId),
    };
  });
  const latest = new Map<string, { date: string; at: string; company: string; amount: number }>();
  for (const l of last) {
    const id = one(l.bankAccountId)!, x = { date: iso(l.paymentDate), at: l.createdAt.toISOString(), company: l.utilityAccount.providerName, amount: Math.round((num(l.amount) + num(l.feeAmount)) * 100) / 100 };
    const was = latest.get(id);
    if (!was || `${x.date}${x.at}` > `${was.date}${was.at}`) latest.set(id, x);
  }
  return {
    from, to, payments,
    accounts: accounts.filter(a => shown.get(a.id) === a.id).map(a => ({
      id: a.id, /** Every entry this one stands for. */ ids: accounts.filter(b => shown.get(b.id) === a.id).map(b => b.id), name: a.nickname || a.name, last4: a.last4, bank: a.bank, accountType: a.accountType, ownerLabel: a.ownerLabel, cardNetwork: a.cardNetwork, isActive: a.isActive, connected: !!a.plaidItem?.isActive,
      last: latest.get(a.id) ?? null,
    })).sort((a, b) => `${b.last?.date ?? ''}${b.last?.at ?? ''}`.localeCompare(`${a.last?.date ?? ''}${a.last?.at ?? ''}`)),
    /** The bank's lines are kept, so a payment's account can be looked for there. */
    canLook: !!lined || accounts.some(a => a.plaidItem?.isActive),
  };
}

/** The account these payments came from, set or cleared by the owner — every part of one split over several bills. Null: the account is not theirs. */
export async function setPaidFrom(userId: string, items: { ids: string[]; accountId: string | null }[]): Promise<number | null> {
  const wanted = [...new Set(items.map(i => i.accountId).filter((x): x is string => !!x))];
  if (wanted.length && (await db.bankAccount.count({ where: { userId, id: { in: wanted } } })) !== wanted.length) return null;
  let set = 0;
  for (const i of items) {
    const mine = await db.payment.findMany({ where: { id: { in: i.ids }, utilityAccount: { property: { userId } } }, select: { id: true, splitGroupId: true } });
    const groups = [...new Set(mine.map(p => p.splitGroupId).filter((g): g is string => !!g))];
    if (!mine.length) continue;
    await db.payment.updateMany({
      where: { utilityAccount: { property: { userId } }, OR: [{ id: { in: mine.map(p => p.id) } }, ...(groups.length ? [{ splitGroupId: { in: groups } }] : [])] },
      data: { bankAccountId: i.accountId, accountBy: BY_OWNER, bankLineId: null },
    });
    set += new Set(mine.map(p => p.splitGroupId ?? p.id)).size;
  }
  return set;
}

/** The entry on Settings → Banking a card is picked by; one is made for a card kept only under Personal once a bill is found paid with it. */
async function entryFor(userId: string, cardId: string): Promise<string | null> {
  const c = await db.creditCard.findFirst({ where: { id: cardId, userId } });
  if (!c) return null;
  if (c.bankAccountId) return c.bankAccountId;
  const taken = new Set((await db.creditCard.findMany({ where: { userId, bankAccountId: { not: null } }, select: { bankAccountId: true } })).map(x => x.bankAccountId));
  const byLast4 = c.last4 ? (await db.bankAccount.findMany({ where: { userId, isActive: true, accountType: 'CREDIT_CARD', last4: c.last4 }, select: { id: true } })).filter(b => !taken.has(b.id)) : [];
  const id = byLast4.length === 1 ? byLast4[0].id
    : (await db.bankAccount.create({ data: { userId, name: c.name, bank: c.issuer, last4: c.last4, cardNetwork: c.network, cardExpiry: c.expiration, accountType: 'CREDIT_CARD' }, select: { id: true } })).id;
  await db.creditCard.update({ where: { id: c.id }, data: { bankAccountId: id } });
  return id;
}

/**
 * The bill payments with no account, looked for among the lines of the owner's accounts and cards and the purchases on
 * their card statements, and given the account they left from. The owner's own word is never changed. Reads what is
 * stored: the bank sync and the Bank check bring the lines.
 */
export async function fillPaidFrom(userId: string, opts: { now?: Date } = {}): Promise<number> {
  const now = opts.now ?? new Date();
  const from = new Date(now.getTime() - 730 * DAY);
  const oldest = await db.payment.findFirst({ where: { bankAccountId: null, OR: [{ accountBy: null }, { accountBy: BY_BANK }], paymentDate: { gte: from }, status: { not: 'FAILED' }, utilityAccount: { property: { userId } } }, orderBy: { paymentDate: 'asc' }, select: { paymentDate: true } });
  if (!oldest) return 0;
  const start = new Date(oldest.paymentDate.getTime() - 7 * DAY);
  const [rows, lines, cardLines, spoken, known] = await Promise.all([
    rowsOf(userId, new Date(start.getTime() - 60 * DAY), new Date(now.getTime() + 60 * DAY)),
    db.bankLine.findMany({ where: { userId, amount: { gt: 0 }, pending: false, date: { gte: start } } }),
    // A card connected to its bank has these as lines of its own.
    db.cardTransaction.findMany({ where: { card: { userId }, kind: 'PURCHASE', amount: { gt: 0 }, cardLineId: null, statementId: { not: null }, date: { gte: start } }, select: { id: true, cardId: true, date: true, amount: true, description: true, merchant: true } }),
    // Lines Sollux knows as something else: a loan payment or an expense, a card's own payment.
    Promise.all([
      db.outgoingTransaction.findMany({ where: { userId, status: 'APPLIED', appliedType: { in: ['LOAN_PAYMENT', 'EXPENSE'] }, date: { gte: start } }, select: { plaidTransactionId: true } }),
      db.cardPayment.findMany({ where: { card: { userId }, paidLineId: { not: null } }, select: { paidLineId: true } }),
    ]),
    namesOf(userId),
  ]);
  const elsewhere = new Set([...spoken[0].map(t => t.plaidTransactionId), ...spoken[1].map(p => p.paidLineId!)]);
  const all: BankLineIn[] = [
    ...lines.filter(l => !elsewhere.has(l.plaidTransactionId)).map(l => ({
      id: l.plaidTransactionId, accountId: l.bankAccountId, date: iso(l.date), amount: num(l.amount), out: true, name: l.name, merchant: l.merchantName, category: l.category, detailed: l.detailedCategory,
      check: l.checkNumber, ownerKind: l.ownerKind, ownerNote: null, notRefs: l.notRefs,
    })),
    ...cardLines.map(t => ({
      id: `${CARD_LINE}${t.id}`, accountId: `card:${t.cardId}`, date: iso(t.date), amount: num(t.amount), out: true, name: t.description, merchant: t.merchant, category: null, detailed: null, check: null, ownerKind: null, ownerNote: null, notRefs: [],
    })),
  ];
  if (!all.length) return 0;
  const cards = await db.creditCard.findMany({ where: { userId, bankAccountId: { not: null } }, select: { id: true, bankAccountId: true } });
  const entry = new Map(cards.map(c => [`card:${c.id}`, c.bankAccountId!]));
  for (const l of all) l.accountId = entry.get(l.accountId) ?? l.accountId;

  const payments = joinSplits(rows.filter(r => r.status !== 'FAILED').map(asPaid));
  const found = findAccounts(payments, all, known);
  let filled = 0;
  for (const p of payments) {
    const line = found.get(p.key);
    if (!line || p.accountId || p.accountBy === BY_OWNER) continue;
    const accountId = line.accountId.startsWith('card:') ? await entryFor(userId, line.accountId.slice(5)) : line.accountId;
    if (!accountId) continue;
    const r = await db.payment.updateMany({ where: { id: { in: p.ids }, bankAccountId: null }, data: { bankAccountId: accountId, accountBy: BY_BANK, bankLineId: line.id } });
    if (r.count) filled++;
  }
  return filled;
}

/** The same, never failing what called it. */
export const fillPaidFromQuietly = (userId: string) =>
  fillPaidFrom(userId).catch(err => { console.warn('[PaidFrom] accounts not found:', err instanceof Error ? err.message : err); return 0; });

/** Every owner's payments, once when the worker starts. */
export async function fillEveryPaidFrom(): Promise<void> {
  for (const { userId } of await db.bankAccount.findMany({ distinct: ['userId'], select: { userId: true } })) await fillPaidFromQuietly(userId);
}
