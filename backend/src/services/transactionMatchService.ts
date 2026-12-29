/**
 * Transaction Match Service
 *
 * Syncs Plaid transactions for bank accounts the user has opted into
 * watching and sorts them into two candidate queues:
 *  - Incoming: Zelle/Venmo/PayPal/Cash App/Apple Cash-style credits,
 *    fuzzy-matched against active tenants (rent payments).
 *  - Outgoing: hardware-store purchases and utility bill payments,
 *    matched against properties/utility accounts.
 *
 * Plaid's /transactions/sync cursor is scoped per Item (one access
 * token), not per account — an Item can cover several of the user's
 * accounts, only some of which may be watched, and for different
 * reasons. So every sync pass fetches the whole Item once and checks
 * each added transaction against whichever watch flags that specific
 * account has, rather than running separate passes that would each
 * advance (and partially consume) the same shared cursor.
 */
import { walletLineOf } from '../lib/walletLines';
import { returnedItemLine } from '../lib/returnedItem';
import { breakNameTie, closeNameMatch } from '../lib/nameMatch';
import { recordWalletLine } from './walletBankLines';
import { plaidClient } from '../config/plaid';
import { db } from '../config/db';
import { clearPendingByTransaction, settlePending, checkPendingWithBank } from './pendingMoney';
import { emailTwin } from './outgoingP2PEmails';
import { decrypt } from '../crypto/encrypt';
import { recordRentPayment } from './rentPaymentService';
import { findTwin, findLoggedPayment, sureOfSender, descriptorMemo } from './p2pPaymentEmails';
import { autoLogIncoming } from './incomingRent';
import { findLoanCandidates, confidentLoan, logLoanPaymentFromTransaction } from './loanPaymentMatcher';

// ─── Incoming (rent via P2P) ──────────────────────────────────────────────

type Channel =
  | 'ZELLE' | 'VENMO' | 'PAYPAL' | 'CASH_APP' | 'APPLE_CASH'
  | 'CHECK' | 'ACH' | 'DEPOSIT' | 'OTHER';

// Ordered — the first pattern to match wins, so the specific P2P brands are
// tested before the generic deposit wording that often accompanies them.
const CHANNEL_PATTERNS: [RegExp, Channel][] = [
  [/zelle/i, 'ZELLE'],
  [/venmo/i, 'VENMO'],
  [/paypal/i, 'PAYPAL'],
  [/cash ?app|square cash|sq \*cash/i, 'CASH_APP'],
  [/apple cash|apple pay cash/i, 'APPLE_CASH'],
  [/\bche?ck\b|\bchk\b|e-?check/i, 'CHECK'],
  [/\bach\b|direct\s*dep|dir\s*dep|electronic\s*dep/i, 'ACH'],
  [/mobile\s*dep|remote\s*dep|branch\s*dep|counter\s*credit|teller|\bdeposit\b/i, 'DEPOSIT'],
];

// Brand-name channels carry the payer's name in the descriptor, so a credit on
// a watched account is worth queueing on the strength of the channel alone.
// Bank channels don't — "MOBILE DEPOSIT" says nothing about who paid — so those
// need corroboration from a tenant name or a rent amount before they earn a
// place in the review queue, or every payroll deposit and transfer would land
// there too.
const SELF_IDENTIFYING: Channel[] = ['ZELLE', 'VENMO', 'PAYPAL', 'CASH_APP', 'APPLE_CASH'];

// What to record when one of these is applied as a rent payment.
export const CHANNEL_TO_METHOD: Record<Channel, string> = {
  ZELLE: 'ZELLE',
  VENMO: 'VENMO',
  PAYPAL: 'PAYPAL',
  CASH_APP: 'CASH_APP',
  APPLE_CASH: 'APPLE_CASH',
  CHECK: 'CHECK',
  ACH: 'ACH',
  DEPOSIT: 'BANK_DEPOSIT',
  OTHER: 'OTHER',
};

export function detectChannel(name: string): Channel | null {
  for (const [re, channel] of CHANNEL_PATTERNS) {
    if (re.test(name)) return channel;
  }
  return null;
}

// Strips the payment-app boilerplate off a transaction name to get at the
// human name, e.g. "ZELLE FROM JOHN SMITH" -> "JOHN SMITH", "VENMO PAYMENT J SMITH" -> "J SMITH"
export function extractCounterpartyName(name: string): string {
  return name
    // "ZELLE FROM JANE SAMPLE ON 10/07 REF # ABC123 AUGUST RENT": the payer ends at "ON <date>" or "REF".
    .replace(/\s+(ON\s+\d{1,2}\/\d{1,2}\b|REF\b|CONF\b|CONFIRMATION\b|MEMO\b).*$/i, '')
    .replace(/zelle|venmo|paypal|cash ?app|square cash|sq \*cash|apple cash|apple pay cash/gi, '')
    .replace(/\bfrom\b|\bpayment\b|\btransfer\b|\bmoney\b|\breceived\b|\bdes:?\b|\bindn:?\b/gi, '')
    .replace(/[*#0-9]{4,}/g, '')
    .replace(/[^a-zA-Z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeWords(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim().split(' ').filter(w => w.length > 1);
}

export interface LeaseMatch {
  leaseId: string;
  /** True when the descriptor matched a payer name the owner entered by hand. */
  viaAlias: boolean;
  /** True when every word of the tenant's (or alias's) name is in the payer name. */
  exact: boolean;
  /**
   * Found only by breaking a tie (the name the payer's covers best, or the one at the property the rest of a deposit
   * is from) or by a close spelling (lib/nameMatch.ts): offered to the owner, never logged on its own.
   */
  weak?: 'tie' | 'close';
}

/**
 * Fuzzy-match a counterparty name against a user's active tenants, and against
 * the payer names they listed for each lease. Returns a match only when exactly
 * one lease fits — two tenants sharing a surname must stay ambiguous.
 */
export async function matchLease(counterpartyName: string, userId: string, opts: { prefer?: string[] | null } = {}): Promise<LeaseMatch | null> {
  const words = normalizeWords(counterpartyName);
  if (words.length === 0) return null;

  const activeLeases = await db.lease.findMany({
    where: { status: 'ACTIVE', unit: { property: { userId } } },
    include: { leaseTenants: { include: { tenant: true } }, paymentAliases: true, unit: { select: { propertyId: true } } },
  });

  const fits = (candidate: string) => {
    const candidateWords = normalizeWords(candidate);
    if (candidateWords.length === 0) return false;
    const overlap = candidateWords.filter(w => words.includes(w)).length;
    // At least one strong word (e.g. a surname) plus decent overall overlap.
    return overlap >= 1 && overlap / candidateWords.length >= 0.5;
  };

  // An alias is something the owner typed specifically to be recognised, so it
  // is the stronger signal and is tested first.
  const whole = (candidate: string) => normalizeWords(candidate).every(w => words.includes(w));
  // A whole name beats a partial one: "Elizabeth Estrada" is hers, though
  // "Estrada" alone also fits Valeshka Estrada's and Javier Estrada's leases.
  // Two leases fitting the same way is a tie, and a tie is not guessed.
  // A name Sollux learned from an applied payment does not outrank a tenant's
  // own name on another lease: that sender is a tenant (or manager) paying for
  // someone else, and their own rent is theirs.
  const tenantWholeAny = activeLeases.filter(l => l.leaseTenants.some(lt => normalizeWords(lt.tenant.fullName).length >= 2 && whole(lt.tenant.fullName)));
  const counts = (l: typeof activeLeases[number], a: { name: string; note: string | null }) =>
    !(a.note?.startsWith('Learned') && tenantWholeAny.some(t => t.id !== l.id));
  const aliasWhole = activeLeases.filter(l => l.paymentAliases.some(a => whole(a.name) && counts(l, a)));
  if (aliasWhole.length === 1) return { leaseId: aliasWhole[0].id, viaAlias: true, exact: true };
  const aliasMatches = activeLeases.filter(l => l.paymentAliases.some(a => fits(a.name) && counts(l, a)));
  if (aliasWhole.length === 0 && aliasMatches.length === 1) return { leaseId: aliasMatches[0].id, viaAlias: true, exact: false };

  const tenantWhole = tenantWholeAny;
  if (tenantWhole.length === 1) return { leaseId: tenantWhole[0].id, viaAlias: false, exact: true };
  if (tenantWhole.length > 1 || aliasWhole.length > 1 || aliasMatches.length > 1) return null;
  const tenantMatches = activeLeases.filter(l => l.leaseTenants.some(lt => fits(lt.tenant.fullName)));
  if (tenantMatches.length === 1) return { leaseId: tenantMatches[0].id, viaAlias: false, exact: false };
  // Still not one: the tenant whose name the payer's covers best ("Marco" over "Marco Ortiz" for Marco T Vela), else the
  // one at the property preferred; with none fitting, a name spelled almost the same (Leondo for Leonardo).
  const nameWordsOf = (l: typeof activeLeases[number], aliases: boolean) => ({
    id: l.id, propertyId: l.unit.propertyId,
    names: [...l.leaseTenants.map(lt => lt.tenant.fullName), ...(aliases ? l.paymentAliases.map(a => a.name) : [])],
  });
  if (tenantMatches.length > 1) {
    const pick = breakNameTie(words, tenantMatches.map(l => nameWordsOf(l, false)), opts.prefer);
    return pick ? { leaseId: pick, viaAlias: false, exact: false, weak: 'tie' } : null;
  }
  if (aliasMatches.length) return null;
  const close = closeNameMatch(words, activeLeases.map(l => nameWordsOf(l, true)), opts.prefer);
  return close ? { leaseId: close, viaAlias: false, exact: false, weak: 'close' } : null;
}

/** The unit a memo names: "RENT FOR NUMBER 7", "apt 4", "Unit 12B", "Spc 4" → "7", "4", "12b", "4". */
export function unitInMemo(memo: string | null | undefined): string | null {
  const m = memo && /\b(?:unit|apt|apartment|number|num|no|space|spc|sp|suite|ste|room|rm)\.?\s*#?\s*(\d+[a-z]?)\b/i.exec(memo);
  return m ? m[1].toLowerCase() : null;
}

const unitNumbers = (label: string | null | undefined): string[] => (label ?? '').toLowerCase().match(/\d+[a-z]?/g) ?? [];

/**
 * The tenant a payment is for: the payer's name (matchLease) — unless the
 * memo names another unit at the same property. A property manager who is
 * also a tenant there sends rent for other tenants ("RENT FOR NUMBER 7"):
 * that is unit 7's rent, not hers. Only a unit at the payer's property whose
 * label carries that number, and only one, is taken.
 */
export async function matchPayer(counterpartyName: string, memo: string | null | undefined, userId: string, opts: { prefer?: string[] | null } = {}): Promise<(LeaseMatch & { viaUnit?: boolean }) | null> {
  const m = await matchLease(counterpartyName, userId, opts);
  const unit = unitInMemo(memo);
  if (!m || !unit) return m;
  const own = await db.lease.findUnique({ where: { id: m.leaseId }, select: { unit: { select: { propertyId: true, unitLabel: true } } } });
  if (!own || unitNumbers(own.unit.unitLabel).includes(unit)) return m;
  const there = await db.lease.findMany({
    where: { status: 'ACTIVE', unit: { propertyId: own.unit.propertyId } },
    select: { id: true, unit: { select: { unitLabel: true } } },
  });
  const named = there.filter(l => unitNumbers(l.unit.unitLabel).includes(unit));
  return named.length === 1 ? { ...m, leaseId: named[0].id, viaUnit: true } : m;
}

/**
 * Match on amount alone, for deposits whose descriptor names no one. A credit
 * equal to exactly one active lease's rent is a strong signal; if two leases
 * share that rent there is no way to tell them apart, so it stays unmatched
 * rather than guessing wrong.
 */
export async function matchLeaseByAmount(amount: number, userId: string): Promise<string | null> {
  const leases = await db.lease.findMany({
    where: { status: 'ACTIVE', unit: { property: { userId } } },
    select: { id: true, rentAmount: true },
  });
  const exact = leases.filter(l => Math.abs(Number(l.rentAmount) - amount) < 0.005);
  return exact.length === 1 ? exact[0].id : null;
}

// ─── Outgoing (hardware-store expenses, utility payments) ────────────────

const HARDWARE_STORE_PATTERN = /home depot|lowe'?s|ace hardware|menards|harbor freight|tractor supply|floor\s*(&|and)\s*decor|sherwin.?williams/i;

// When the same provider (e.g. SDGE) has accounts on more than one
// property, a bank descriptor alone can't say which one a payment is for
// — so candidates are cross-referenced against every unpaid statement's
// amount. A candidate within this many dollars of the payment is
// considered plausible; the property is used as the "does exactly one
// property have a plausible statement" check.
const UTILITY_MATCH_TOLERANCE = 20;

export interface UtilityCandidate {
  utilityAccountId: string;
  propertyId: string;
  propertyLabel: string;
  providerName: string;
  statementId: string;
  statementDate: Date;
  amountDue: number;
  diff: number;
  withinTolerance: boolean;
}

/**
 * Every unpaid statement on a provider-name-matched utility account,
 * annotated with how close its amount is to the payment. Returned
 * regardless of tolerance (sorted closest-first) so a manual reviewer
 * always has something to pick from, even for an odd/partial payment.
 */
export async function findUtilityCandidates(merchantName: string, amount: number, userId: string): Promise<UtilityCandidate[]> {
  const words = normalizeWords(merchantName);
  if (words.length === 0) return [];

  const accounts = await db.utilityAccount.findMany({
    where: { property: { userId }, isActive: true },
    select: {
      id: true, propertyId: true, providerName: true,
      property: { select: { address: true, nickname: true } },
      statements: {
        // Open: by the owner's mark, else nothing printed as paid on it.
        where: { amountDue: { not: null }, OR: [{ paidOverride: 'UNPAID' }, { paidOverride: null, amountPaid: null }] },
        select: { id: true, statementDate: true, amountDue: true },
      },
    },
  });

  const providerMatches = accounts.filter(a => {
    const providerWords = normalizeWords(a.providerName);
    if (providerWords.length === 0) return false;
    const overlap = providerWords.filter(w => words.includes(w)).length;
    return overlap >= 1 && overlap / providerWords.length >= 0.5;
  });

  const candidates: UtilityCandidate[] = [];
  for (const acct of providerMatches) {
    for (const stmt of acct.statements) {
      const amountDue = Number(stmt.amountDue);
      const diff = Math.abs(amountDue - amount);
      candidates.push({
        utilityAccountId: acct.id,
        propertyId: acct.propertyId,
        propertyLabel: acct.property.nickname || acct.property.address,
        providerName: acct.providerName,
        statementId: stmt.id,
        statementDate: stmt.statementDate,
        amountDue,
        diff,
        withinTolerance: diff <= UTILITY_MATCH_TOLERANCE,
      });
    }
  }

  return candidates.sort((a, b) => a.diff - b.diff);
}

interface ExpenseMatch {
  matchType: 'HARDWARE' | 'UTILITY';
  propertyId: string | null;
  utilityAccountId: string | null;
  category: string | null;
  statementId: string | null;
}

async function detectExpenseMatch(name: string, amount: number, userId: string): Promise<ExpenseMatch | null> {
  if (HARDWARE_STORE_PATTERN.test(name)) {
    return { matchType: 'HARDWARE', propertyId: null, utilityAccountId: null, category: 'REPAIRS_MAINTENANCE', statementId: null };
  }

  const candidates = await findUtilityCandidates(name, amount, userId);
  if (candidates.length === 0) return null; // no provider-name match at all — not a utility payment

  const plausible = candidates.filter(c => c.withinTolerance);
  const distinctAccounts = new Set(plausible.map(c => c.utilityAccountId));

  if (distinctAccounts.size === 1) {
    // Exactly one property has a statement in the right ballpark — within
    // that property, pay down the OLDEST unpaid statement first (real
    // arrears get caught up in order), not just whichever amount is closest.
    const winner = plausible.reduce((oldest, c) => c.statementDate < oldest.statementDate ? c : oldest);
    return {
      matchType: 'UTILITY',
      propertyId: winner.propertyId,
      utilityAccountId: winner.utilityAccountId,
      category: 'UTILITIES',
      statementId: winner.statementId,
    };
  }

  // Either no statement is close enough, or more than one property's
  // account has one — genuinely ambiguous. Flag it as a utility payment
  // so the review UI offers the candidate picker, but leave the specific
  // property/statement for a human to confirm.
  return { matchType: 'UTILITY', propertyId: null, utilityAccountId: null, category: 'UTILITIES', statementId: null };
}

// ─── Sync ──────────────────────────────────────────────────────────────────

/**
 * A credit card's balance as the bank gives it with its transactions, so it moves with each purchase rather than once
 * a night. Only for a card something happened on, and not over a balance asked for in the last hour (Refresh asks the
 * bank itself; this one is the bank's last word to Plaid).
 */
async function keepCardBalances(accounts: { id: string; plaidAccountId: string | null; accountType: string }[], reported: { account_id: string; balances: { current: number | null; available: number | null; limit: number | null } }[], moved: Set<string | undefined>) {
  const now = new Date(), day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  for (const r of reported) {
    const a = accounts.find(x => x.plaidAccountId === r.account_id && x.accountType === 'CREDIT_CARD');
    if (!a || r.balances.current == null || !moved.has(r.account_id)) continue;
    const last = await db.bankBalance.findFirst({ where: { bankAccountId: a.id, syncedAt: { not: null } }, orderBy: { asOfDate: 'desc' }, select: { syncedAt: true } });
    if (last?.syncedAt && now.getTime() - last.syncedAt.getTime() < 3_600_000) continue;
    const fields = { balance: r.balances.current, available: r.balances.available, creditLimit: r.balances.limit, source: 'plaid', syncedAt: now };
    await db.bankBalance.upsert({ where: { bankAccountId_asOfDate: { bankAccountId: a.id, asOfDate: day } }, update: fields, create: { bankAccountId: a.id, asOfDate: day, ...fields } });
  }
}

export async function syncTransactionsForItem(plaidItemId: string) {
  const plaidItem = await db.plaidItem.findUnique({
    where: { id: plaidItemId },
    // Every account of the login: one a loan is paid from, so an autopay shows up in the loan tracker; one with money
    // pending (a check written, checks deposited), so it clears when the bank has it; checking and savings for money
    // moving to and from the wallets (a Venmo cash-out, an ATM withdrawal); and a credit card, whose lines are kept for
    // its card in Personal (a login with only a card on it was never read).
    include: { user: { select: { isDemo: true } }, accounts: { where: { isActive: true }, include: { _count: { select: { loansPaidFrom: true } } } } },
  });
  if (!plaidItem || plaidItem.user.isDemo || plaidItem.accounts.length === 0) return { added: 0 };

  const bankAccountByPlaidId = new Map(plaidItem.accounts.map(a => [a.plaidAccountId, a]));
  // The accounts with money pending, re-read as items clear.
  const pendingIn = async () => new Set((await db.pendingOutflow.findMany({ where: { bankAccountId: { in: plaidItem.accounts.map(a => a.id) }, cleared: false }, select: { bankAccountId: true }, distinct: ['bankAccountId'] })).map(p => p.bankAccountId));
  let withPending = await pendingIn();

  const accessToken = decrypt(plaidItem.accessTokenEnc);
  let cursor = plaidItem.plaidTxCursor ?? undefined;
  let added = 0;
  let hasMore = true;
  // Every line is kept as well (services/bankLines.ts), on every account of the login — not only the ones matched
  // below — so Where it went can square each account and find the money that left with no record in Sollux.
  const { keepBankLines } = await import('./bankLines');
  const everyAccount = new Map((await db.bankAccount.findMany({ where: { plaidItemId: plaidItem.id, plaidAccountId: { not: null } }, select: { id: true, plaidAccountId: true } })).map(a => [a.plaidAccountId!, a.id]));

  while (hasMore) {
    const resp = await plaidClient.transactionsSync({ access_token: accessToken, cursor });
    await keepBankLines(plaidItem.userId, everyAccount, [...resp.data.added, ...resp.data.modified] as any,
      resp.data.removed.map(r => r.transaction_id).filter((id): id is string => !!id))
      .catch(err => console.warn('[BankLines] not kept:', err instanceof Error ? err.message : err));

    // A transfer is reported twice: pending, then posted under a new id
    // (pending_transaction_id points back), and the pending one is then
    // listed as removed. Both were kept and both logged as rent, so one $1,000
    // Zelle read as two. Pending ones wait until they post; a posted one takes
    // over a row stored from its pending self; removed ones not yet logged go.
    const removedIds = resp.data.removed.map(r => r.transaction_id).filter((id): id is string => !!id);
    if (removedIds.length) {
      await db.incomingTransaction.deleteMany({ where: { plaidTransactionId: { in: removedIds }, status: { not: 'APPLIED' } } });
      await db.outgoingTransaction.deleteMany({ where: { plaidTransactionId: { in: removedIds }, status: { not: 'APPLIED' } } });
    }

    // A returned item's fee line after the return itself, so the fee finds the return it is for.
    const feeLast = (t: { name?: string | null; merchant_name?: string | null; amount: number }) => (t.amount > 0 && returnedItemLine(`${t.name ?? ''} ${t.merchant_name ?? ''}`) === 'FEE' ? 1 : 0);
    for (const tx of [...resp.data.added].sort((a, b) => feeLast(a) - feeLast(b))) {
      const bankAccount = bankAccountByPlaidId.get(tx.account_id);
      if (!bankAccount) continue;
      // A check the owner deposited that came back ("DEPOSITED ITEM RETURNED") and the bank's fee for it: marked bounced
      // on the tenant's payment when it is sure whose, else waiting (services/bouncedRent.ts). Never a pending deposit
      // cleared, a loan payment or an expense. A fee with no return to go on is read as any other line.
      const returned = bankAccount.accountType !== 'CREDIT_CARD' && tx.amount > 0 ? returnedItemLine(`${tx.name ?? ''} ${tx.merchant_name ?? ''}`) : null;
      if (returned) {
        if (tx.pending) continue;
        const { noteReturnedLine } = await import('./bouncedRent');
        const taken = await noteReturnedLine(plaidItem.userId, bankAccount.id, { id: tx.transaction_id, amount: tx.amount, date: tx.date, name: tx.name || tx.merchant_name || '' }, returned)
          .catch(err => { console.warn('[Bounced] bank line not kept:', err instanceof Error ? err.message : err); return false; });
        if (taken || returned === 'RETURN') continue;
      }
      // A check written or deposited and waiting: the bank has it now (pending or posted), so it is no longer pending here.
      if (withPending.has(bankAccount.id)) {
        const cleared = await clearPendingByTransaction(bankAccount.id, { id: tx.transaction_id, amount: tx.amount, date: tx.date, name: tx.name || tx.merchant_name || '', pendingOf: tx.pending_transaction_id, merchant: tx.merchant_name, category: tx.personal_finance_category?.primary, detailed: tx.personal_finance_category?.detailed, check: tx.check_number }).catch(() => null);
        if (cleared) withPending = await pendingIn();
      }
      if (tx.pending) continue;
      // Money to or from a wallet on Cash, checks & apps — the owner's own money moving, so never rent or a bill:
      // a "VENMO CASHOUT" read as a Venmo rent payment before.
      const line = bankAccount.accountType !== 'CREDIT_CARD'
        ? walletLineOf({ name: `${tx.name ?? ''} ${tx.merchant_name ?? ''}`.trim(), amount: tx.amount, category: tx.personal_finance_category?.detailed ?? null })
        : null;
      if (line) {
        await recordWalletLine(plaidItem.userId, bankAccount, { id: tx.transaction_id, amount: tx.amount, date: new Date(tx.date), name: tx.name || tx.merchant_name || '' }, line)
          .catch(err => console.warn('[Wallets] bank line not recorded:', err instanceof Error ? err.message : err));
        continue;
      }
      // Read only for its pending money (or its wallet moves): nothing else is matched on it.
      if (!bankAccount.watchForRentPayments && !bankAccount.watchForExpenses && bankAccount._count.loansPaidFrom === 0) continue;
      if (tx.pending_transaction_id) {
        const fromPending = await db.incomingTransaction.findUnique({ where: { plaidTransactionId: tx.pending_transaction_id }, select: { id: true } });
        if (fromPending) { await db.incomingTransaction.update({ where: { id: fromPending.id }, data: { plaidTransactionId: tx.transaction_id } }); continue; }
        const outPending = await db.outgoingTransaction.findUnique({ where: { plaidTransactionId: tx.pending_transaction_id }, select: { id: true } });
        if (outPending) { await db.outgoingTransaction.update({ where: { id: outPending.id }, data: { plaidTransactionId: tx.transaction_id } }); continue; }
      }
      const name = tx.merchant_name || tx.name;

      // Plaid: negative amount = money moving INTO the account (a credit).
      if (bankAccount.watchForRentPayments && tx.amount < 0) {
        const channel = detectChannel(name);
        if (channel) {
          // Already seen — /transactions/sync can replay, and applying twice
          // would double-credit the tenant.
          const seen = await db.incomingTransaction.findUnique({
            where: { plaidTransactionId: tx.transaction_id }, select: { id: true },
          });
          if (seen) continue;

          const amount = Math.abs(tx.amount);
          // Already read from the Zelle / Venmo email: the bank feed adds the
          // account it landed in, not a second payment.
          const fromEmail = await findTwin(plaidItem.userId, amount, new Date(tx.date), 'email', bankAccount.id, /\bREF\s*#?\s*(\S+)/i.exec(name)?.[1] ?? null);
          if (fromEmail) {
            if (!fromEmail.bankAccountId) await db.incomingTransaction.update({ where: { id: fromEmail.id }, data: { bankAccountId: bankAccount.id } });
            continue;
          }
          const counterparty = extractCounterpartyName(name);
          // Name first — it identifies the payer. Fall back to the rent amount,
          // which is all a bare "MOBILE DEPOSIT" gives us to go on.
          const nameMatch = await matchPayer(counterparty, descriptorMemo(name), plaidItem.userId);
          const matchedLeaseId = nameMatch?.leaseId ?? await matchLeaseByAmount(amount, plaidItem.userId);

          // A check deposit ("DEPOSIT ID NUMBER …"): its total, no names — kept and worked out from the tenants who
          // pay by check (services/checkDeposits.ts), recorded on its own when one set of them makes it exactly.
          if (!matchedLeaseId && channel === 'DEPOSIT') {
            const { keepCheckDeposit } = await import('./checkDeposits');
            const status = await keepCheckDeposit(plaidItem.userId, { bankAccountId: bankAccount.id, plaidTransactionId: tx.transaction_id, amount, date: new Date(tx.date), name })
              .catch(err => { console.warn('[CheckDeposits] not kept:', err instanceof Error ? err.message : err); return null; });
            if (status) added += 1;
            continue;
          }
          // Any other bank-channel credit we can't tie to a tenant is far more
          // likely to be payroll or a transfer than rent, so leave it out entirely.
          if (!matchedLeaseId && !SELF_IDENTIFYING.includes(channel)) continue;

          const created = await db.incomingTransaction.create({
            data: {
              userId: plaidItem.userId,
              bankAccountId: bankAccount.id,
              plaidTransactionId: tx.transaction_id,
              amount,
              date: new Date(tx.date),
              name,
              channel,
              matchedLeaseId,
              status: matchedLeaseId ? 'SUGGESTED' : 'UNMATCHED',
            },
          });
          added += 1;

          // Logged without asking on the same rule as a payment email
          // (sureOfTenant): the tenant's name or a saved payer name, for an
          // amount they plausibly owe. Anything less certain waits for review,
          // because a wrongly applied payment moves a balance.
          const logged = nameMatch ? await findLoggedPayment(nameMatch.leaseId, amount, new Date(tx.date), { source: 'bank', reference: /\bREF\s*#?\s*(\S+)/i.exec(name)?.[1] ?? null }) : null;
          if (logged) {
            await db.incomingTransaction.update({ where: { id: created.id }, data: { status: 'APPLIED', rentPaymentId: logged.id } });
          } else if (nameMatch) {
            // An open utility invoice it pays exactly, or rent: the month
            // ("OCTOBER RENT 2026" sent Sep 30 is October's) and any amount over
            // it (next month, or the owner's choice) are incomingRent's.
            await autoLogIncoming({
              txId: created.id, userId: plaidItem.userId, leaseId: nameMatch.leaseId,
              amount, date: new Date(tx.date), memo: descriptorMemo(name),
              method: CHANNEL_TO_METHOD[channel] ?? 'OTHER', bankAccountId: bankAccount.id,
              notes: `Auto-logged — "${name}" ${nameMatch.viaAlias ? 'matches an expected payer name' : 'names the tenant'}`,
            }, sureOfSender(nameMatch, descriptorMemo(name)));
          }
          continue;
        }
      }

      // Positive amount = money moving OUT of the account. A loan payment first:
      // it goes to the loan tracker, logged on its own when the match is sure.
      if ((bankAccount.watchForExpenses || bankAccount._count.loansPaidFrom > 0) && tx.amount > 0) {
        const cands = await findLoanCandidates(name, tx.amount, plaidItem.userId, bankAccount.id, {
          name: tx.name, merchant: tx.merchant_name, category: tx.personal_finance_category?.primary, detailed: tx.personal_finance_category?.detailed, check: tx.check_number,
        });
        // Already read from its "you sent" email: that row becomes the bank's, applied now if it waited and this match is sure.
        const twin = await emailTwin(plaidItem.userId, bankAccount.id, tx.amount, new Date(tx.date));
        if (twin) {
          const sureNow = cands.length ? confidentLoan(cands) : null;
          await db.outgoingTransaction.update({ where: { id: twin.id }, data: { plaidTransactionId: tx.transaction_id } });
          if (twin.status !== 'APPLIED' && sureNow) {
            const paymentId = await logLoanPaymentFromTransaction({ ...twin, plaidTransactionId: tx.transaction_id } as any, sureNow.loanId, plaidItem.userId);
            await db.outgoingTransaction.update({ where: { id: twin.id }, data: { status: 'APPLIED', appliedType: 'LOAN_PAYMENT', appliedId: paymentId, loanId: sureNow.loanId } });
          }
          continue;
        }
        if (cands.length) {
          const seen = await db.outgoingTransaction.findUnique({ where: { plaidTransactionId: tx.transaction_id }, select: { id: true } });
          if (seen) continue;
          const sure = confidentLoan(cands);
          const pick = sure ?? cands[0];
          const created = await db.outgoingTransaction.create({
            data: {
              userId: plaidItem.userId, bankAccountId: bankAccount.id, plaidTransactionId: tx.transaction_id,
              amount: tx.amount, date: new Date(tx.date), name, matchType: 'LOAN', loanId: pick.loanId, propertyId: pick.propertyId,
              category: null, status: 'SUGGESTED',
            },
          });
          if (sure) {
            const paymentId = await logLoanPaymentFromTransaction(created, sure.loanId, plaidItem.userId);
            await db.outgoingTransaction.update({ where: { id: created.id }, data: { status: 'APPLIED', appliedType: 'LOAN_PAYMENT', appliedId: paymentId } });
          }
          added += 1;
          continue;
        }
      }
      if (bankAccount.watchForExpenses && tx.amount > 0) {
        const match = await detectExpenseMatch(name, tx.amount, plaidItem.userId);
        if (match) {
          await db.outgoingTransaction.upsert({
            where: { plaidTransactionId: tx.transaction_id },
            update: {},
            create: {
              userId: plaidItem.userId,
              bankAccountId: bankAccount.id,
              plaidTransactionId: tx.transaction_id,
              amount: tx.amount,
              date: new Date(tx.date),
              name,
              matchType: match.matchType,
              propertyId: match.propertyId,
              utilityAccountId: match.utilityAccountId,
              category: match.category,
              statementId: match.statementId,
              status: match.propertyId ? 'SUGGESTED' : 'UNMATCHED',
            },
          });
          added += 1;
        }
      }
    }

    const moved = new Set([...resp.data.added, ...resp.data.modified, ...resp.data.removed].map(t => t.account_id));
    await keepCardBalances(plaidItem.accounts, resp.data.accounts ?? [], moved).catch(err => console.warn('[Cards] balance not kept:', err instanceof Error ? err.message : err));

    cursor = resp.data.next_cursor;
    hasMore = resp.data.has_more;
  }

  await db.plaidItem.update({ where: { id: plaidItem.id }, data: { plaidTxCursor: cursor } });
  // The cards in Personal: a connected card's new purchases, and payments that left checking for a card.
  const { syncCardsQuietly } = await import('./cardFeed');
  await syncCardsQuietly(plaidItem.userId);
  return { added };
}

/**
 * Banks linked before PLAID_WEBHOOK_URL was set send no "new transactions" webhook: point each at
 * it once (kept in app_settings per bank and address), so its transactions sync within minutes.
 */
export async function ensurePlaidWebhooks(): Promise<number> {
  const url = process.env.PLAID_WEBHOOK_URL?.trim();
  if (!url) return 0;
  const items = await db.plaidItem.findMany({ where: { isActive: true, user: { isDemo: false } }, select: { id: true, accessTokenEnc: true } });
  let set = 0;
  for (const item of items) {
    const key = `plaid-webhook:${item.id}`;
    const had = await db.appSetting.findUnique({ where: { key } });
    if (had?.value === url) continue;
    try {
      await plaidClient.itemWebhookUpdate({ access_token: decrypt(item.accessTokenEnc), webhook: url });
      await db.appSetting.upsert({ where: { key }, create: { key, value: url }, update: { value: url } });
      set++;
    } catch (err) { console.warn('[Plaid] webhook not set for a bank:', err instanceof Error ? err.message : err); }
  }
  return set;
}

export async function syncAllWatchedAccounts(userId: string) {
  // Pending items the bank has surely taken by now (a split payment posts as one debit; older ones were never matched).
  await settlePending(userId).catch(() => 0);
  const items = await db.plaidItem.findMany({
    where: {
      userId, isActive: true,
      accounts: { some: { isActive: true } },
    },
  });
  let totalAdded = 0;
  const errors: string[] = [];
  for (const item of items) {
    try {
      const { added } = await syncTransactionsForItem(item.id);
      totalAdded += added;
    } catch (err) {
      errors.push(`${item.institutionName}: ${err instanceof Error ? err.message : 'sync failed'}`);
    }
  }
  // Pending items against the bank's recent lines too: one recorded after the bank showed it, or posted check by check.
  await checkPendingWithBank(userId).catch(err => console.warn('[Pending] check with bank:', err instanceof Error ? err.message : err));
  return { itemsSynced: items.length - errors.length, added: totalAdded, errors };
}
