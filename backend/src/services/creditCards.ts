/**
 * A credit card's position, worked out from what is on file: its terms, its
 * statements, and what happened since (lib/cardBalance.ts: purchases, credits
 * and payments, a balance the owner set, the card company's own balance for a
 * connected card). One place for the arithmetic so the list, the card page
 * and the personal overview agree: load the cards, `withLive` them, then
 * `cardPosition`.
 */
import { db } from '../config/db';
import { cardNow, usualPace, type CardLine } from '../lib/cardBalance';
import { homeToday } from '../lib/rentDueState';

const n = (v: unknown): number | null => (v == null ? null : Number(v));
const r2 = (v: number) => Number(v.toFixed(2));
const dayStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** The next date (today or later) that falls on this day of the month. */
export function nextDayOfMonth(dayOfMonth: number, from = new Date()): Date {
  const t = dayStart(from);
  const clamp = (y: number, m: number) => Math.min(dayOfMonth, new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
  let d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), clamp(t.getUTCFullYear(), t.getUTCMonth())));
  if (d < t) {
    const y = t.getUTCMonth() === 11 ? t.getUTCFullYear() + 1 : t.getUTCFullYear();
    const m = (t.getUTCMonth() + 1) % 12;
    d = new Date(Date.UTC(y, m, clamp(y, m)));
  }
  return d;
}

const isoDay = (d: Date | string) => (typeof d === 'string' ? d : d.toISOString()).slice(0, 10);
const DAY = 86_400_000;

/** What a card's balance now is worked out from, beside its statements and payments. */
export interface CardLive {
  /** Its transactions on no statement. */
  loose: { id: string; date: Date; amount: unknown; kind: string; description: string; merchant: string | null; pending: boolean; cardLineId: string | null; createdAt: Date }[];
  /** What the newest statement lists in its last two weeks, and whether its lines were read at all. */
  nearClose: { date: Date; amount: unknown }[];
  linesRead: boolean;
  /** The connected account's newest balance, and whether the bank gives its lines too. */
  bank: { amount: number; day: string; at: number; available: number | null; limit: number | null; lists: boolean; name: string } | null;
}

/** Each card with what happened on it since its last statement, in one round of queries. */
export async function withLive<T extends { id: string; bankAccountId: string | null; statements?: { id: string; closingDate: Date }[] }>(cards: T[]): Promise<(T & { live: CardLive })[]> {
  const newest = new Map(cards.map(c => [c.id, [...(c.statements ?? [])].sort((a, b) => +b.closingDate - +a.closingDate)[0] ?? null]));
  const sts = [...newest.values()].filter((s): s is { id: string; closingDate: Date } => !!s);
  const bankIds = cards.map(c => c.bankAccountId).filter((b): b is string => !!b);
  const [loose, counts, near, accounts, lined] = await Promise.all([
    db.cardTransaction.findMany({ where: { cardId: { in: cards.map(c => c.id) }, statementId: null, kind: { not: 'PAYMENT' } }, orderBy: { date: 'desc' }, select: { id: true, cardId: true, date: true, amount: true, kind: true, description: true, merchant: true, pending: true, cardLineId: true, createdAt: true } }),
    db.cardTransaction.groupBy({ by: ['statementId'], where: { statementId: { in: sts.map(s => s.id) } }, _count: { _all: true } }),
    sts.length ? db.cardTransaction.findMany({ where: { OR: sts.map(s => ({ statementId: s.id, date: { gte: new Date(s.closingDate.getTime() - 14 * DAY) } })) }, select: { statementId: true, date: true, amount: true } }) : Promise.resolve([]),
    bankIds.length ? db.bankAccount.findMany({ where: { id: { in: bankIds }, isActive: true }, select: { id: true, name: true, bank: true, plaidItem: { select: { isActive: true } }, balances: { orderBy: { asOfDate: 'desc' }, take: 1 } } }) : Promise.resolve([]),
    bankIds.length ? db.bankLine.groupBy({ by: ['bankAccountId'], where: { bankAccountId: { in: bankIds } }, _count: { _all: true } }) : Promise.resolve([]),
  ]);
  const byAccount = new Map(accounts.map(a => [a.id, a]));
  const lists = new Set(lined.map(l => l.bankAccountId));
  return cards.map(c => {
    const st = newest.get(c.id);
    const a = c.bankAccountId ? byAccount.get(c.bankAccountId) : undefined;
    const b = a?.balances[0];
    // The bank's word only (a balance typed on Settings → Banking counts as the owner's day-old figure all the same).
    const at = b ? b.syncedAt ?? b.createdAt : null;
    return {
      ...c,
      live: {
        loose: loose.filter(t => t.cardId === c.id),
        nearClose: st ? near.filter(t => t.statementId === st.id) : [],
        linesRead: !!st && counts.some(x => x.statementId === st.id && x._count._all > 0),
        bank: b && at ? { amount: Number(b.balance), day: b.syncedAt ? homeToday(b.syncedAt) : isoDay(b.asOfDate), at: at.getTime(), available: n(b.available), limit: n(b.creditLimit), lists: lists.has(a!.id), name: a!.bank ?? a!.name } : null,
      },
    };
  });
}

export type StatementStatus = 'PAID_IN_FULL' | 'MINIMUM_MET' | 'DUE' | 'PAST_DUE' | 'NO_BALANCE';

export function cardPosition(card: any) {
  const today = dayStart();
  const statements = [...(card.statements ?? [])].sort((a, b) => +new Date(b.closingDate) - +new Date(a.closingDate));
  const payments = card.payments ?? [];
  const latest = statements[0] ?? null;
  const live: CardLive = card.live ?? { loose: [], nearClose: [], linesRead: false, bank: null };

  // The balance now (lib/cardBalance.ts): the newest figure known and everything on the card since.
  // A payment a statement lists is in that statement's balance already, whatever date it was logged under.
  const lines: CardLine[] = [
    ...live.loose.map((t): CardLine => ({ id: t.id, type: 'CHARGE', day: isoDay(t.date), amount: Number(t.amount), kind: t.kind, what: t.merchant || t.description, pending: t.pending, fed: !!t.cardLineId, addedAt: +new Date(t.createdAt) })),
    ...payments.filter((p: any) => !p.postedStatementId).map((p: any): CardLine => ({ id: p.id, type: 'PAYMENT', day: isoDay(p.date), amount: -Number(p.amount), kind: 'PAYMENT', what: Number(p.amount) < 0 ? 'Payment returned' : 'Payment', pending: !!p.pending, fed: !!p.cardLineId, addedAt: +new Date(p.createdAt ?? p.date) })),
  ];
  const setAt = card.balanceSetAt ?? card.balanceAsOf;
  // Set before the day and the moment were kept apart: `balanceAsOf` was the moment.
  const enteredDay = card.balanceAsOf ? (card.balanceSetAt ? isoDay(card.balanceAsOf) : homeToday(new Date(card.balanceAsOf))) : isoDay(card.createdAt ?? today);
  const now = cardNow({
    statement: latest ? { day: isoDay(latest.closingDate), balance: Number(latest.newBalance), lines: live.nearClose.map(t => ({ day: isoDay(t.date), amount: Number(t.amount) })), linesRead: live.linesRead } : null,
    entered: card.currentBalance == null ? null : { amount: Number(card.currentBalance), day: enteredDay, setAt: setAt ? +new Date(setAt) : 0, setDay: setAt ? homeToday(new Date(setAt)) : enteredDay },
    bank: live.bank,
    lines,
  });
  const { balance, source: balanceSource } = now;
  // Toward this statement's payment: what was paid since it closed, the card showing it or not yet.
  const paidSinceClose = latest ? r2(-now.lines.filter(l => l.type === 'PAYMENT' && l.seen !== 'no').reduce((t, l) => t + l.amount, 0)) : 0;
  const homeDay = homeToday();
  // A card nobody lists the purchases of: what it usually has on it by now.
  const listedAfter = r2(now.lines.filter(l => l.type === 'CHARGE' && l.amount > 0 && (!now.asOf || l.day > now.asOf)).reduce((t, l) => t + l.amount, 0));
  const pace = balanceSource === 'STATEMENT' || balanceSource === 'ENTERED' ? usualPace(statements.filter((s: any) => s.purchases != null && !s.fromEmail).map((s: any) => Number(s.purchases)), now.asOf, homeDay, listedAfter) : null;
  /// A month and a week since the newest statement closed: another is out.
  const statementLate = latest ? (Date.parse(homeDay) - Date.parse(isoDay(latest.closingDate))) / DAY > 37 : false;

  // The newest statement: paid in full, minimum met, due, or past due.
  let statementStatus: StatementStatus | null = null;
  let minimumRemaining = 0, statementRemaining = 0;
  if (latest) {
    const newBal = Number(latest.newBalance);
    const min = n(latest.minimumPayment) ?? 0;
    statementRemaining = Math.max(0, r2(newBal - paidSinceClose));
    minimumRemaining = Math.max(0, r2(min - paidSinceClose));
    if (newBal <= 0.005) statementStatus = 'NO_BALANCE';
    else if (statementRemaining <= 0.01) statementStatus = 'PAID_IN_FULL';
    else if (minimumRemaining <= 0.01) statementStatus = 'MINIMUM_MET';
    else statementStatus = latest.dueDate && new Date(latest.dueDate) < today ? 'PAST_DUE' : 'DUE';
  }
  const openStatement = statementStatus === 'DUE' || statementStatus === 'PAST_DUE' || statementStatus === 'MINIMUM_MET';
  const nextDueDate = openStatement && latest?.dueDate ? new Date(latest.dueDate)
    : card.paymentDueDay ? nextDayOfMonth(card.paymentDueDay) : null;
  const nextClosingDate = card.statementClosingDay ? nextDayOfMonth(card.statementClosingDay) : null;

  const limit = n(card.creditLimit) ?? n(latest?.creditLimit) ?? live.bank?.limit ?? null;
  const utilization = limit && limit > 0 ? r2((Math.max(balance, 0) / limit) * 100) : null;
  const available = card.status === 'FROZEN' || card.status === 'CLOSED' ? 0
    : limit != null ? Math.max(0, r2(limit - Math.max(balance, 0))) : n(latest?.availableCredit);

  const introActive = card.introApr != null && card.introAprEndDate && new Date(card.introAprEndDate) >= today;
  const apr = introActive ? Number(card.introApr) : n(card.purchaseApr) ?? n(latest?.purchaseApr);
  // Paying the statement in full keeps the grace period: no interest.
  const revolving = statementStatus !== 'PAID_IN_FULL' && statementStatus !== 'NO_BALANCE' && balance > 0;
  const monthlyInterest = revolving && apr != null ? r2((balance * apr) / 100 / 12) : 0;
  const promoEndsInDays = introActive ? Math.round((+new Date(card.introAprEndDate) - +today) / 86400000) : null;

  let nextAnnualFee: Date | null = null;
  if (card.annualFee && Number(card.annualFee) > 0 && card.annualFeeMonth) {
    const m = Number(card.annualFeeMonth) - 1;
    nextAnnualFee = new Date(Date.UTC(today.getUTCFullYear(), m, 1));
    if (nextAnnualFee < new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1))) nextAnnualFee = new Date(Date.UTC(today.getUTCFullYear() + 1, m, 1));
  }

  const rewardsBalance = n(card.rewardsBalance) ?? n(latest?.rewardsBalance);
  const cents = n(card.rewardsCentsPerPoint) ?? (card.rewardsType === 'CASHBACK' ? 100 : card.rewardsType ? 1 : null);
  const rewardsValue = rewardsBalance != null && cents != null ? r2((rewardsBalance * cents) / 100) : null;

  const year = today.getUTCFullYear();
  const thisYear = statements.filter((s: any) => new Date(s.closingDate).getUTCFullYear() === year);
  const interestYtd = r2(thisYear.reduce((t: number, s: any) => t + Number(s.interestCharged ?? 0), 0));
  const feesYtd = r2(thisYear.reduce((t: number, s: any) => t + Number(s.feesCharged ?? 0), 0));
  const purchasesYtd = r2(thisYear.reduce((t: number, s: any) => t + Number(s.purchases ?? 0), 0));

  // The minimum a payoff plan must at least cover each month.
  const minimumPayment = n(latest?.minimumPayment) ?? (balance > 0 ? Math.max(25, r2(balance * 0.01 + monthlyInterest)) : 0);

  return {
    balance, balanceSource, now: { ...now, bankName: live.bank?.name ?? null, usual: pace, statementLate }, limit, available, utilization, apr, introActive: !!introActive, promoEndsInDays, monthlyInterest,
    statementStatus, statementRemaining, minimumRemaining, minimumPayment, paidSinceClose: r2(paidSinceClose),
    latestStatementId: latest?.id ?? null, latestClosingDate: latest?.closingDate ?? null,
    nextDueDate, nextClosingDate, nextAnnualFee, rewardsBalance, rewardsValue, interestYtd, feesYtd, purchasesYtd,
  };
}

/** Totals across every open card. */
export function portfolio(cards: { status: string; position: ReturnType<typeof cardPosition>; annualFee?: unknown }[]) {
  const open = cards.filter(c => c.status !== 'CLOSED');
  const debt = r2(open.reduce((t, c) => t + Math.max(0, c.position.balance), 0));
  const limits = r2(open.reduce((t, c) => t + (c.position.limit ?? 0), 0));
  const in30 = new Date(Date.now() + 30 * 86400000);
  return {
    cards: open.length,
    debt, limits, available: r2(open.reduce((sum, c) => sum + (c.position.available ?? 0), 0)),
    utilization: limits > 0 ? r2((debt / limits) * 100) : null,
    monthlyInterest: r2(open.reduce((t, c) => t + c.position.monthlyInterest, 0)),
    minimumsDue30d: r2(open.filter(c => c.position.nextDueDate && c.position.nextDueDate <= in30).reduce((t, c) => t + (c.position.minimumRemaining || 0), 0)),
    pastDue: open.filter(c => c.position.statementStatus === 'PAST_DUE').length,
    promosEnding60d: open.filter(c => c.position.promoEndsInDays != null && c.position.promoEndsInDays <= 60).length,
    annualFees: r2(open.reduce((t, c) => t + Number(c.annualFee ?? 0), 0)),
    rewardsValue: r2(open.reduce((t, c) => t + (c.position.rewardsValue ?? 0), 0)),
    interestYtd: r2(open.reduce((t, c) => t + c.position.interestYtd, 0)),
  };
}
