/**
 * Personal's Overview (GET /api/personal): what the household owes and what
 * is due, from the records the rest of the app reads — a card's position
 * (services/creditCards.ts), the loan tracker, and each personal bill's
 * figure from payment priorities — so a figure here is the one on its page.
 */
import { db } from '../config/db';
import { cardPosition } from './creditCards';
import { trackerMonth } from './loanTracker';
import { getPaymentPriorities } from './paymentPriority';
import { asUrl, cardIssuerSite } from '../lib/cardIssuerSites';
import { websiteFor } from '../lib/providerDirectory';
import { billDue, cardDue, cardPastDue, dueLines, loanDue, plusDays, type DueItem } from '../lib/personalDue';

const num = (v: unknown) => (v == null ? null : Number(v));
const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const last4Of = (s: string | null | undefined) => String(s ?? '').replace(/\D/g, '').slice(-4) || null;
const addMonth = (month: string, k: number) => { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + k, 1)).toISOString().slice(0, 7); };

/** How far ahead "next" looks. */
export const AHEAD_DAYS = 30;

export async function personalOverview(userId: string, today: string) {
  const month = today.slice(0, 7);
  const [cards, loans, bills, banks, homes, priorities, months] = await Promise.all([
    db.creditCard.findMany({
      where: { userId, status: { not: 'CLOSED' } },
      include: { statements: { orderBy: { closingDate: 'desc' }, take: 13 }, payments: { orderBy: { date: 'desc' }, take: 60 } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    }),
    db.loan.findMany({
      where: { userId, isPersonal: true, isActive: true },
      select: { id: true, lender: true, loanType: true, accountLast4: true, currentBalance: true, interestRate: true, monthlyPayment: true, memberId: true, utilityAccountId: true, propertyId: true },
      orderBy: { lender: 'asc' },
    }),
    db.utilityAccount.findMany({
      where: { property: { userId }, isPersonal: true, isActive: true },
      select: {
        id: true, propertyId: true, providerName: true, providerSlug: true, loginUrl: true, category: true, accountNumber: true, memberId: true, serviceLabel: true,
        autopay: true, autopayBankAccountId: true, statements: { where: { isDownPayment: false }, orderBy: { statementDate: 'desc' }, take: 1, select: { id: true } },
      },
      orderBy: { providerName: 'asc' },
    }),
    db.bankAccount.findMany({
      where: { userId, isActive: true, accountType: { in: ['CHECKING', 'SAVINGS'] } },
      select: { id: true, name: true, nickname: true, bank: true, last4: true, isPersonal: true, memberId: true, balances: { orderBy: { asOfDate: 'desc' }, take: 1, select: { balance: true, asOfDate: true } } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    }),
    db.property.findMany({ where: { userId, type: 'PRIMARY', status: { not: 'SOLD' } }, select: { id: true, address: true, nickname: true }, orderBy: { createdAt: 'asc' } }),
    getPaymentPriorities(userId),
    Promise.all([addMonth(month, -1), month, addMonth(month, 1)].map(m => trackerMonth(userId, m, today))),
  ]);

  const positions = cards.map(c => ({ c, p: cardPosition(c) }));
  const cardLines = positions.flatMap(({ c, p }) => cardDue({
    id: c.id, memberId: c.memberId, name: c.name, last4: c.last4, autopay: c.autopay, autopayAmount: num(c.autopayAmount),
    fromBankAccountId: c.autopayFromBankAccountId, payUrl: asUrl(c.loginUrl) ?? cardIssuerSite(c),
    minimumRemaining: p.minimumRemaining, minimumUnknown: p.minimumUnknown, statementRemaining: p.statementRemaining, due: day(p.nextDueDate), lastStatement: day(p.latestClosingDate),
    pastDue: cardPastDue(c.statements.map(s => ({ closing: day(s.closingDate)!, due: day(s.dueDate), pastDue: Number(s.pastDueAmount ?? 0) })), c.payments.map(x => ({ date: day(x.date)!, amount: Number(x.amount) })), p.paidSinceClose),
  }, today));

  const loanBy = new Map(loans.map(l => [l.id, l]));
  const loanLines = months.flatMap((t, i) => t.rows.flatMap(r => {
    const l = loanBy.get(r.loanId);
    // One billed through an account is that account's bill, not a payment of its own.
    if (!l || r.utilityAccountId) return [];
    // Last month is only asked about on a loan whose payments are logged here; on one that never had any, this month says it once.
    if (i === 0 && !r.lastPayment) return [];
    return [loanDue({
      id: r.loanId, memberId: l.memberId, lender: r.lender, last4: l.accountLast4, loanType: String(r.loanType), month: t.month,
      dueDate: r.dueDate, graceEnds: r.graceEnds, remaining: r.remaining, autopay: r.paymentMethods.includes('AUTOPAY'),
      everPaid: !!r.lastPayment, fromBankAccountId: r.payFromBankAccountId, payUrl: asUrl(r.paymentUrl),
    }, today)];
  }));

  const owedBy = new Map(priorities.map(p => [p.accountId, p]));
  const billLines = bills.map(b => {
    const p = owedBy.get(b.id);
    return p ? billDue({
      accountId: b.id, propertyId: b.propertyId, memberId: b.memberId, provider: b.providerName, last4: last4Of(b.accountNumber), category: b.category,
      amount: p.payThisMonth, pastDue: p.pastDue, due: day(p.dueDate), statementId: b.statements[0]?.id ?? null, autopay: b.autopay,
      fromBankAccountId: b.autopayBankAccountId, payUrl: websiteFor(b)?.url ?? null,
    }, today) : null;
  });

  // A loan that is an account's bills is listed once, as the loan.
  const billedLoans = new Set(loans.map(l => l.utilityAccountId).filter(Boolean));
  const personalBanks = banks.filter(b => b.isPersonal);
  return {
    today, through: plusDays(today, AHEAD_DAYS),
    due: dueLines([...cardLines, ...loanLines, ...billLines] as (DueItem | null)[], plusDays(today, AHEAD_DAYS)),
    cards: positions.map(({ c, p }) => ({
      id: c.id, memberId: c.memberId, name: c.name, last4: c.last4, status: c.status, autopay: c.autopay, balance: p.balance, limit: p.limit, utilization: p.utilization,
      apr: p.apr, monthlyInterest: p.monthlyInterest, hasStatement: c.statements.length > 0, promoEndsInDays: p.promoEndsInDays, statementStatus: p.statementStatus,
    })),
    loans: loans.map(l => ({
      id: l.id, memberId: l.memberId, lender: l.lender, last4: l.accountLast4, loanType: l.loanType, balance: num(l.currentBalance), rate: num(l.interestRate),
      monthly: num(l.monthlyPayment), href: `/loans/${l.id}`,
    })),
    bills: bills.filter(b => !billedLoans.has(b.id)).map(b => ({
      id: b.id, memberId: b.memberId, provider: b.providerName, label: b.serviceLabel, last4: last4Of(b.accountNumber), category: b.category, autopay: b.autopay,
      amount: owedBy.get(b.id)?.payThisMonth ?? null, due: day(owedBy.get(b.id)?.dueDate), href: `/properties/${b.propertyId}/utilities/${b.id}`,
    })),
    banks: personalBanks.map(b => ({
      id: b.id, memberId: b.memberId, name: b.nickname || b.name, bank: b.bank, last4: b.last4, balance: num(b.balances[0]?.balance), asOf: day(b.balances[0]?.asOfDate),
    })),
    /** Checking and savings accounts, for naming the one a payment comes from; and how many are not marked anyone's. */
    accounts: banks.map(b => ({ id: b.id, name: b.nickname || b.name, last4: b.last4 })),
    banksNotMarked: banks.length - personalBanks.length,
    /** The home the owner lives in: its mortgage and bills are the property's, a click away. */
    homes: homes.map(h => ({ id: h.id, name: h.nickname || h.address, address: h.address })),
  };
}
