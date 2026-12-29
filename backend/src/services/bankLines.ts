/**
 * Every line of the owner's connected bank accounts, kept (bank_lines): the bank sync keeps each line it is told of
 * (keepBankLines, from syncTransactionsForItem), and the history the bank still holds is fetched once a period is
 * asked about (refreshBankLines: back to the period's start the first time, the last two weeks at most every half
 * hour). The sync itself keeps only the lines it can match to rent, a loan or a wallet; the rest were dropped, so
 * nothing could say where money that left with no record in Sollux went (Money → Where it went → Bank check).
 */
import { db } from '../config/db';

const DAY = 86_400_000;
const day = (d: Date) => d.toISOString().slice(0, 10);
/** Plaid keeps two years at most; most banks give about 90 days unless more was asked for when linked. */
const MAX_BACK_DAYS = 730;
const RECENT_DAYS = 14;
const RECENT_EVERY_MS = 30 * 60_000;

export interface PlaidLine {
  transaction_id: string;
  account_id: string;
  amount: number;
  date: string;
  name?: string | null;
  merchant_name?: string | null;
  personal_finance_category?: { primary?: string | null; detailed?: string | null } | null;
  payment_channel?: string | null;
  check_number?: string | null;
  pending: boolean;
  pending_transaction_id?: string | null;
}

/** The lines the bank reported, kept or brought up to date; a posted line takes over its pending self (and what the owner said of it). */
export async function keepBankLines(userId: string, accountByPlaid: Map<string, string>, lines: PlaidLine[], removedIds: string[] = []): Promise<number> {
  if (removedIds.length) await db.bankLine.deleteMany({ where: { userId, plaidTransactionId: { in: removedIds } } });
  let kept = 0;
  for (const t of lines) {
    const bankAccountId = accountByPlaid.get(t.account_id);
    if (!bankAccountId) continue;
    let carried: { ownerKind: string | null; ownerNote: string | null; ownerAll: boolean | null; ownerRef: string | null; notRefs: string[] } | null = null;
    if (t.pending_transaction_id) {
      const was = await db.bankLine.findUnique({ where: { plaidTransactionId: t.pending_transaction_id }, select: { id: true, ownerKind: true, ownerNote: true, ownerAll: true, ownerRef: true, notRefs: true } });
      if (was) { const { id: _id, ...said } = was; carried = said; await db.bankLine.delete({ where: { id: was.id } }); }
      // A card's purchase or payment made from the pending line is the posted one's (services/cardFeed.ts).
      const to = { cardLineId: t.transaction_id }, from = { cardLineId: t.pending_transaction_id };
      await Promise.all([db.cardTransaction.updateMany({ where: from, data: to }), db.cardPayment.updateMany({ where: from, data: to })]).catch(() => {});
    }
    const fields = {
      bankAccountId,
      date: new Date(`${t.date}T00:00:00.000Z`),
      amount: t.amount,
      name: (t.name || t.merchant_name || '').slice(0, 300) || 'Bank line',
      merchantName: t.merchant_name ?? null,
      category: t.personal_finance_category?.primary ?? null,
      detailedCategory: t.personal_finance_category?.detailed ?? null,
      channel: t.payment_channel ?? null,
      checkNumber: t.check_number ?? null,
      pending: !!t.pending,
    };
    await db.bankLine.upsert({
      where: { plaidTransactionId: t.transaction_id },
      create: { userId, plaidTransactionId: t.transaction_id, ...fields, ...(carried ?? {}) },
      update: { ...fields, ...(carried?.ownerKind ? carried : {}) },
    });
    kept++;
  }
  return kept;
}

/** Every account of a bank login, by Plaid's account id. */
async function accountsOf(plaidItemId: string): Promise<Map<string, string>> {
  const rows = await db.bankAccount.findMany({ where: { plaidItemId, plaidAccountId: { not: null } }, select: { id: true, plaidAccountId: true } });
  return new Map(rows.map(r => [r.plaidAccountId!, r.id]));
}

/** Lines from a bank login between two days, page by page (500 a page). */
async function fetchLines(accessToken: string, start: string, end: string): Promise<PlaidLine[]> {
  const { plaidClient } = await import('../config/plaid');
  const out: PlaidLine[] = [];
  let offset = 0;
  for (let page = 0; page < 40; page++) {
    // Plaid gives its spending categories on /transactions/get only when asked (the sync always gives them).
    const resp = await plaidClient.transactionsGet({ access_token: accessToken, start_date: start, end_date: end, options: { count: 500, offset, include_personal_finance_category: true } });
    out.push(...(resp.data.transactions as unknown as PlaidLine[]));
    offset += resp.data.transactions.length;
    if (!resp.data.transactions.length || offset >= resp.data.total_transactions) break;
  }
  return out;
}

export interface BankFeedNote { bank: string; ok: boolean; message?: string }

/**
 * The lines a period needs, fetched from each bank login when not kept yet: back to `from` the first time a period
 * reaches further back than before, and the last two weeks at most every half hour (or when asked, `force`).
 * Never for the demo account or a login with no token. Says which banks could not be read and why.
 */
export async function refreshBankLines(userId: string, from: string, opts: { force?: boolean; now?: Date } = {}): Promise<BankFeedNote[]> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { isDemo: true } });
  if (user?.isDemo) return [];
  const items = await db.plaidItem.findMany({ where: { userId, isActive: true }, select: { id: true, institutionName: true, accessTokenEnc: true } });
  if (!items.length) return [];
  const now = opts.now ?? new Date();
  const earliest = day(new Date(now.getTime() - MAX_BACK_DAYS * DAY));
  const want = from < earliest ? earliest : from;
  const { decrypt } = await import('../crypto/encrypt');
  const notes: BankFeedNote[] = [];
  for (const item of items) {
    // v2: the first backfill did not ask for Plaid's categories, so its lines are fetched again with them.
    const backKey = `bank-lines:from:v2:${item.id}`;
    const recentKey = `bank-lines:recent:${item.id}`;
    const [back, recent] = await Promise.all([db.appSetting.findUnique({ where: { key: backKey } }), db.appSetting.findUnique({ where: { key: recentKey } })]);
    const needBack = !back || back.value > want;
    const needRecent = opts.force || !recent || now.getTime() - new Date(recent.value).getTime() > RECENT_EVERY_MS;
    if (!needBack && !needRecent) continue;
    try {
      const token = decrypt(item.accessTokenEnc);
      const accounts = await accountsOf(item.id);
      const start = needBack ? want : day(new Date(now.getTime() - RECENT_DAYS * DAY));
      const lines = await fetchLines(token, start, day(now));
      // A line kept as pending that the bank no longer lists has posted under another id or dropped: what was fetched replaces it.
      await db.bankLine.deleteMany({ where: { userId, pending: true, bankAccountId: { in: [...accounts.values()] }, date: { gte: new Date(`${start}T00:00:00.000Z`) }, plaidTransactionId: { notIn: lines.map(l => l.transaction_id) } } });
      await keepBankLines(userId, accounts, lines);
      const stamp = now.toISOString();
      if (needBack) await db.appSetting.upsert({ where: { key: backKey }, create: { key: backKey, value: want }, update: { value: want } });
      await db.appSetting.upsert({ where: { key: recentKey }, create: { key: recentKey, value: stamp }, update: { value: stamp } });
      notes.push({ bank: item.institutionName, ok: true });
    } catch (err: any) {
      const plaid = err?.response?.data;
      const message = plaid?.error_code === 'ITEM_LOGIN_REQUIRED'
        ? 'The bank wants you to sign in again (Settings → Banking → Reconnect).'
        : plaid?.error_code === 'PRODUCT_NOT_READY'
          ? 'The bank is still sending its history — try again in a few minutes.'
          : plaid?.display_message || plaid?.error_message || (err instanceof Error ? err.message : 'The bank did not answer.');
      console.warn(`[BankLines] ${item.institutionName}: ${message}`);
      notes.push({ bank: item.institutionName, ok: false, message });
    }
  }
  return notes;
}
