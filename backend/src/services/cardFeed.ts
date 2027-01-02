/**
 * A card kept current between statements, from what the banks report.
 *
 * - A connected card (its account in Settings → Banking) is tied to the card on file by its last four, and its lines
 *   since the last statement become the card's transactions and payments: one already on file — typed in by the owner,
 *   or on a statement — is that record, never a second.
 * - A payment leaving a connected checking or savings account is put on the card it paid: a payment on file gets the
 *   account it came from (one read from a statement said "log it to add the bank account"), one not on file is logged.
 *
 * When the next statement is read, its lines take these over (cardPayments.ts `saveStatementLines`). A line whose record
 * the owner deleted is not made again (`notRefs` CARD_OFF). Reads only what is stored; the bank sync brings the lines.
 */
import { db } from '../config/db';
import { cardsPaid, feedCategory, feedKind, pairUp, sameCard, type FeedLine, type OnFile } from '../lib/cardFeed';

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const back = (d: Date, n: number) => new Date(d.getTime() - n * DAY);

/** How a payment Sollux logged itself says where it was seen; one the owner logs for the same amount fills it in. */
export const FROM_CARD = 'Seen on the card';
export const FROM_BANK = 'Seen at the bank';
/** On a bank line: the owner deleted what was made from it. */
export const CARD_OFF = 'card:off';

/** Someone else made the same line's record first (the API and the worker sync at once): the unique line id refused this one. */
const already = (err: unknown) => (err as { code?: string })?.code === 'P2002';

/** Connected card accounts tied to the cards on file they are: the same last four, one card only, and no entry of its own yet. */
export async function linkConnectedCards(userId: string): Promise<number> {
  const accounts = await db.bankAccount.findMany({
    where: { userId, accountType: 'CREDIT_CARD', isActive: true, plaidAccountId: { not: null }, plaidItem: { isActive: true } },
    select: { id: true, last4: true, bank: true, name: true },
  });
  if (!accounts.length) return 0;
  const cards = await db.creditCard.findMany({ where: { userId, status: { not: 'CLOSED' } }, select: { id: true, name: true, issuer: true, last4: true, bankAccountId: true } });
  const live = new Set(accounts.map(a => a.id));
  let linked = 0;
  for (const a of accounts) {
    if (cards.some(c => c.bankAccountId === a.id)) continue;
    // A card pointing at an entry typed in by hand is free for its connected one; one connected already is not.
    const fits = cards.filter(c => (!c.bankAccountId || !live.has(c.bankAccountId)) && sameCard(a, c));
    if (fits.length !== 1) continue;
    await db.creditCard.update({ where: { id: fits[0].id }, data: { bankAccountId: a.id } });
    fits[0].bankAccountId = a.id;
    linked++;
  }
  return linked;
}

/** The connected card's lines since its last statement, as its transactions and payments. */
async function feedCard(card: { id: string; bankAccountId: string | null; isBusiness: boolean }, now: Date): Promise<number> {
  if (!card.bankAccountId) return 0;
  const st = await db.cardStatement.findFirst({ where: { cardId: card.id, fromEmail: false }, orderBy: { closingDate: 'desc' }, select: { closingDate: true, _count: { select: { transactions: true } } } });
  const close = st ? iso(st.closingDate) : null;
  const from = st && st.closingDate > back(now, 120) ? back(st.closingDate, 7) : back(now, 60);
  const [lines, loose, pays] = await Promise.all([
    db.bankLine.findMany({ where: { bankAccountId: card.bankAccountId, date: { gte: from } }, orderBy: { date: 'asc' } }),
    db.cardTransaction.findMany({ where: { cardId: card.id, date: { gte: back(from, 10) } } }),
    db.cardPayment.findMany({ where: { cardId: card.id, date: { gte: back(from, 12) } } }),
  ]);
  const byId = new Map(lines.map(l => [l.plaidTransactionId, l]));

  // What the bank took back (a pending charge that never posted) goes; what changed as it posted (a tip) follows.
  const tied = [...loose, ...pays].filter(r => r.cardLineId).map(r => r.cardLineId!);
  const missing = new Set(tied.filter(x => !byId.has(x)));
  if (missing.size) for (const l of await db.bankLine.findMany({ where: { plaidTransactionId: { in: [...missing] } }, select: { plaidTransactionId: true } })) missing.delete(l.plaidTransactionId);
  for (const t of loose) {
    if (!t.cardLineId) continue;
    const l = byId.get(t.cardLineId);
    if (missing.has(t.cardLineId)) {
      if (t.statementId || t.ownerEdited || t.expenseId || t.notes || t.propertyId) await db.cardTransaction.update({ where: { id: t.id }, data: { cardLineId: null, pending: false } });
      else await db.cardTransaction.delete({ where: { id: t.id } });
    } else if (l && !t.statementId) {
      const moved = !t.ownerEdited && (Number(t.amount) !== Number(l.amount) || t.date.getTime() !== l.date.getTime()) ? { amount: l.amount, date: l.date } : {};
      if (t.pending !== l.pending || Object.keys(moved).length) await db.cardTransaction.update({ where: { id: t.id }, data: { pending: l.pending, ...moved } });
    }
  }
  for (const p of pays) {
    if (!p.cardLineId) continue;
    const l = byId.get(p.cardLineId);
    if (missing.has(p.cardLineId)) {
      if (p.method === FROM_CARD && !p.paidLineId && !p.postedStatementId) await db.cardPayment.delete({ where: { id: p.id } });
      else await db.cardPayment.update({ where: { id: p.id }, data: { cardLineId: null, pending: false } });
    } else if (l && p.pending !== l.pending) await db.cardPayment.update({ where: { id: p.id }, data: { pending: l.pending } });
  }

  const have = new Set(tied);
  const news = lines.filter(l => !have.has(l.plaidTransactionId) && !l.notRefs.includes(CARD_OFF)).map(l => ({
    id: l.plaidTransactionId, day: iso(l.date), amount: Number(l.amount), name: l.name, merchant: l.merchantName, category: l.category, detailed: l.detailedCategory, pending: l.pending, date: l.date,
  }));
  const kinds = new Map(news.map(l => [l.id, feedKind(l as FeedLine)]));
  const words = (l: (typeof news)[number]) => `${l.merchant ?? ''} ${l.name}`;
  const payLines = news.filter(l => kinds.get(l.id) === 'PAYMENT'), txnLines = news.filter(l => kinds.get(l.id) !== 'PAYMENT');
  const freePays: OnFile[] = pays.filter(p => !p.cardLineId).map(p => ({ id: p.id, day: iso(p.date), amount: -Number(p.amount) }));
  const freeTxns: OnFile[] = loose.filter(t => !t.cardLineId && t.kind !== 'PAYMENT').map(t => ({ id: t.id, day: iso(t.date), postDay: t.postDate ? iso(t.postDate) : null, amount: Number(t.amount), what: `${t.merchant ?? ''} ${t.description}` }));
  // A payment is made up to ten days before the card shows it; a purchase posts within five days, either side.
  const payOf = pairUp(payLines, freePays, 10, 3), txnOf = pairUp(txnLines.map(l => ({ ...l, what: words(l) })), freeTxns, 5, 5);
  let made = 0;
  // Posted by the closing day: it is on that statement, whatever the statement's own words for it.
  const covered = (l: (typeof news)[number]) => !!close && !l.pending && l.day <= close;
  for (const l of news) {
    const isPay = kinds.get(l.id) === 'PAYMENT';
    const hit = (isPay ? payOf : txnOf).get(l.id);
    try {
      if (isPay) {
        if (hit) await db.cardPayment.update({ where: { id: hit }, data: { cardLineId: l.id, pending: l.pending } });
        else if (!covered(l)) { await db.cardPayment.create({ data: { cardId: card.id, date: l.date, amount: -l.amount, method: FROM_CARD, notes: l.name.slice(0, 200), cardLineId: l.id, pending: l.pending, statementId: await statementBefore(card.id, l.date) } }); made++; }
      } else if (hit) {
        const t = loose.find(x => x.id === hit)!;
        await db.cardTransaction.update({ where: { id: hit }, data: { cardLineId: l.id, ...(t.statementId ? {} : { pending: l.pending, category: t.category && t.category !== 'Other' ? t.category : feedCategory(l as FeedLine) ?? t.category }) } });
      } else if (!covered(l)) {
        await db.cardTransaction.create({ data: { cardId: card.id, date: l.date, description: l.name, merchant: l.merchant, amount: l.amount, kind: kinds.get(l.id)!, category: feedCategory(l as FeedLine), isBusiness: card.isBusiness, cardLineId: l.id, pending: l.pending } });
        made++;
      }
    } catch (err) { if (!already(err)) throw err; }
  }
  return made;
}

/** The statement a payment pays: the newest that closed before it. */
export async function statementBefore(cardId: string, date: Date): Promise<string | null> {
  return (await db.cardStatement.findFirst({ where: { cardId, closingDate: { lt: date } }, orderBy: { closingDate: 'desc' }, select: { id: true } }))?.id ?? null;
}

/** Card payments leaving the owner's connected checking and savings accounts since `from`. */
async function payFromBanks(userId: string, from: Date): Promise<number> {
  const cards = await db.creditCard.findMany({
    where: { userId }, select: { id: true, name: true, issuer: true, last4: true, status: true, bankAccountId: true, currentBalance: true, statements: { where: { fromEmail: false }, orderBy: { closingDate: 'desc' }, take: 1, select: { closingDate: true, _count: { select: { transactions: true } } } } },
  });
  if (!cards.length) return 0;
  const [rows, pays, props] = await Promise.all([
    db.bankLine.findMany({
      where: { userId, amount: { gt: 0 }, pending: false, date: { gte: from }, bankAccount: { accountType: { in: ['CHECKING', 'SAVINGS'] } } },
      select: { plaidTransactionId: true, bankAccountId: true, date: true, amount: true, name: true, merchantName: true, category: true, detailedCategory: true, checkNumber: true, notRefs: true, ownerKind: true }, orderBy: { date: 'asc' },
    }),
    db.cardPayment.findMany({ where: { card: { userId }, amount: { gt: 0 }, date: { gte: back(from, 10) } } }),
    db.property.findMany({ where: { userId }, select: { city: true } }),
  ]);
  const used = new Set(pays.map(p => p.paidLineId).filter(Boolean));
  const places = new Set(props.flatMap(p => (p.city ?? '').toLowerCase().match(/[a-z]{3,}/g) ?? []));
  const names = cards.map(c => ({ id: c.id, name: c.name, issuer: c.issuer, last4: c.last4 }));
  let logged = 0;
  for (const r of rows) {
    if (used.has(r.plaidTransactionId) || r.notRefs.includes(CARD_OFF)) continue;
    // The owner said what it was, and it was not a card payment.
    if (r.ownerKind && r.ownerKind !== 'Credit cards') continue;
    const fits = cardsPaid({ name: r.name, merchant: r.merchantName, category: r.category, detailed: r.detailedCategory, check: r.checkNumber }, names, places);
    if (!fits.length) continue;
    const ids = new Set(fits.map(c => c.id));
    const line: OnFile = { id: r.plaidTransactionId, day: iso(r.date), amount: Number(r.amount) };
    // One on file: made up to a week before it left the bank, on the card up to five days after. Of two cards of one
    // bank, the one with a payment of this amount.
    const mine = pays.filter(p => ids.has(p.cardId) && !p.paidLineId && (!p.fromBankAccountId || p.fromBankAccountId === r.bankAccountId));
    const near = mine.filter(p => pairUp([line], [{ id: p.id, day: iso(p.date), amount: Number(p.amount) }], 7, 5).size);
    const hit = new Set(near.map(p => p.cardId)).size === 1 ? near.sort((a, b) => Math.abs(+a.date - +r.date) - Math.abs(+b.date - +r.date))[0] : null;
    try {
      if (hit) {
        await db.cardPayment.update({ where: { id: hit.id }, data: { paidLineId: r.plaidTransactionId, fromBankAccountId: r.bankAccountId } });
        hit.paidLineId = r.plaidTransactionId;
        continue;
      }
      if (near.length || fits.length !== 1) continue;
      // Not on file: logged, when no statement covers its day (one that does would list it; one that left the bank in
      // the statement's last three days and is not among its lines reached the card after it closed).
      const card = cards.find(c => c.id === fits[0].id)!;
      const st = card.statements[0];
      // A card with no statement, balance or connection has nothing for a payment to come off.
      if (!st && !card.bankAccountId && card.currentBalance == null) continue;
      const covers = st ? back(st.closingDate, st._count.transactions ? 3 : 0) : null;
      if (card.status === 'CLOSED' || r.date < back(new Date(), 45) || (covers && iso(r.date) <= iso(covers))) continue;
      await db.cardPayment.create({ data: { cardId: card.id, date: r.date, amount: r.amount, method: FROM_BANK, notes: r.name.slice(0, 200), fromBankAccountId: r.bankAccountId, paidLineId: r.plaidTransactionId, statementId: await statementBefore(card.id, r.date) } });
      logged++;
    } catch (err) { if (!already(err)) throw err; }
  }
  return logged;
}

/** Every card of an account brought up to what the banks have reported; safe to run again. `from`: payments leaving the bank since then (400 days by default). */
export async function syncCards(userId: string, opts: { from?: Date; now?: Date } = {}): Promise<{ linked: number; lines: number; payments: number }> {
  const now = opts.now ?? new Date();
  const linked = await linkConnectedCards(userId);
  const cards = await db.creditCard.findMany({ where: { userId, bankAccountId: { not: null }, status: { not: 'CLOSED' } }, select: { id: true, bankAccountId: true, isBusiness: true } });
  let lines = 0;
  for (const c of cards) lines += await feedCard(c, now);
  const payments = await payFromBanks(userId, opts.from ?? back(now, 400));
  // The bill payments logged without their account, now that the bank's lines and the cards' are in.
  const { fillPaidFromQuietly } = await import('./paidFrom');
  await fillPaidFromQuietly(userId);
  // Payments the bank showed may settle a to-do: checked the next time a list is opened.
  await import('./todos').then(m => m.todosToCheck(userId)).catch(() => {});
  return { linked, lines, payments };
}

/** The same, never failing what called it. */
export const syncCardsQuietly = (userId: string, opts: { from?: Date } = {}) =>
  syncCards(userId, opts).catch(err => { console.warn('[Cards] not brought up to date:', err instanceof Error ? err.message : err); return null; });

/** Every owner's cards, once when the worker starts: a card connected before this existed gets its lines back to the last statement. */
export async function syncEveryCard(): Promise<void> {
  const owners = await db.creditCard.findMany({ distinct: ['userId'], select: { userId: true } });
  const { refreshBankLines } = await import('./bankLines');
  for (const { userId } of owners) {
    const connected = await db.bankAccount.count({ where: { userId, accountType: 'CREDIT_CARD', isActive: true, plaidItem: { isActive: true } } });
    if (connected) await refreshBankLines(userId, iso(back(new Date(), 60))).catch(() => []);
    await syncCardsQuietly(userId);
  }
}
