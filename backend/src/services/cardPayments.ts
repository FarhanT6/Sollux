/**
 * A card's payments and the statements that list them.
 *
 * A payment the owner logs ("Log payment") later shows up as a line on the
 * next statement. The two are one payment: the statement's line is matched to
 * the logged payment (same amount, the logged date up to 10 days before the
 * line's or 3 after) and the payment is marked as posted on that statement,
 * so it is not counted against the statement's balance a second time. A line
 * with no logged payment becomes one (method "On statement"), so the
 * Payments tab shows every payment, and logging it afterwards fills in that
 * one rather than adding a second.
 */
import type { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { pairUp, type OnFile } from '../lib/cardFeed';
import { FROM_BANK, FROM_CARD } from './cardFeed';

export const ON_STATEMENT = 'On statement';
/** Logged by Sollux from what a statement or a bank showed: the owner logging the same payment fills it in. */
export const SEEN = [ON_STATEMENT, FROM_BANK, FROM_CARD];
const DAY = 86_400_000;

/** A statement's payment line: amount positive for a payment, negative for a payment reversed (returned check). */
export interface PayLine { date: Date; amount: number; reference?: string | null }
export interface LoggedPay { id: string; date: Date; amount: number; postedStatementId: string | null; method: string | null; confirmation?: string | null }

/** "P632139753156462" on the statement and "632139753156462" typed in are one confirmation. */
const refKey = (r: string | null | undefined) => (r ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const sameReference = (a: string | null | undefined, b: string | null | undefined) => {
  const x = refKey(a), y = refKey(b);
  if (x.length < 6 || y.length < 6) return false;
  return x === y || x.endsWith(y) || y.endsWith(x);
};

/** Each statement line's logged payment, or null. Pure; exported for tests. */
export function matchLines(lines: PayLine[], logged: LoggedPay[], statementId: string): (string | null)[] {
  const used = new Set<string>();
  const fits = (l: PayLine, p: LoggedPay) => Math.abs(p.amount - l.amount) < 0.005
    && (sameReference(l.reference, p.confirmation)
      ? Math.abs(p.date.getTime() - l.date.getTime()) <= 31 * DAY
      // One seen leaving the bank can leave it days after the card counted it.
      : p.date.getTime() >= l.date.getTime() - 10 * DAY && p.date.getTime() <= l.date.getTime() + (p.method === FROM_BANK ? 6 : 3) * DAY);
  return lines.map(l => {
    const cands = logged.filter(p => !used.has(p.id) && (p.postedStatementId == null || p.postedStatementId === statementId) && fits(l, p))
      // Already this statement's first, then the owner's own, then the nearest date.
      // The same confirmation number first, then already this statement's, then the owner's own, then the nearest date.
      .sort((a, b) => Number(sameReference(l.reference, b.confirmation)) - Number(sameReference(l.reference, a.confirmation))
        || Number(b.postedStatementId === statementId) - Number(a.postedStatementId === statementId)
        || Number(a.method === ON_STATEMENT) - Number(b.method === ON_STATEMENT)
        || Math.abs(a.date.getTime() - l.date.getTime()) - Math.abs(b.date.getTime() - l.date.getTime()));
    const hit = cands[0] ?? null;
    if (hit) used.add(hit.id);
    return hit?.id ?? null;
  });
}

/** Link a statement's payment lines to the card's payments; make the ones that are missing. */
export async function syncStatementPayments(statementId: string): Promise<{ linked: number; created: number }> {
  const st = await db.cardStatement.findUnique({ where: { id: statementId }, select: { id: true, cardId: true, closingDate: true } });
  if (!st) return { linked: 0, created: 0 };
  const rows = (await db.cardTransaction.findMany({ where: { statementId, kind: 'PAYMENT' }, orderBy: { date: 'asc' }, select: { date: true, amount: true, description: true, reference: true } }))
    .filter(r => Number(r.amount) !== 0);
  // A payment line takes the balance down (negative on the statement); a reversed one is a payment taken back.
  const lines = rows.map(r => ({ date: r.date, amount: -Number(r.amount), reference: r.reference }));
  const from = new Date(st.closingDate.getTime() - 75 * DAY), to = new Date(st.closingDate.getTime() + 10 * DAY);
  const logged = (await db.cardPayment.findMany({ where: { cardId: st.cardId, date: { gte: from, lte: to } }, select: { id: true, date: true, amount: true, postedStatementId: true, method: true, confirmation: true, printedDate: true, printedAmount: true } }))
    // One the owner changed is found by what the statement prints for it.
    .map(p => ({ ...p, date: p.printedDate ?? p.date, amount: Number(p.printedAmount ?? p.amount) }));
  const hits = matchLines(lines, logged, st.id);
  let linked = 0, created = 0;
  const keep = new Set<string>();
  const closed = st.closingDate.toISOString().slice(0, 10);
  for (let i = 0; i < lines.length; i++) {
    const id = hits[i];
    if (id) {
      keep.add(id);
      const p = logged.find(x => x.id === id)!;
      // The statement's reference fills in a confirmation the owner didn't type.
      const confirmation = !p.confirmation && lines[i].reference ? { confirmation: lines[i].reference } : {};
      if (p.postedStatementId !== st.id || Object.keys(confirmation).length) {
        await db.cardPayment.update({ where: { id }, data: { postedStatementId: st.id, pending: false, ...confirmation } });
        if (p.postedStatementId !== st.id) linked++;
      }
      continue;
    }
    // The statement before the payment is the one it pays.
    const pays = await db.cardStatement.findFirst({ where: { cardId: st.cardId, closingDate: { lt: lines[i].date } }, orderBy: { closingDate: 'desc' }, select: { id: true } });
    const made = await db.cardPayment.create({
      data: {
        cardId: st.cardId, date: lines[i].date, amount: lines[i].amount, method: ON_STATEMENT, confirmation: lines[i].reference ?? null,
        notes: `${lines[i].amount < 0 ? 'Payment reversed (returned): ' : ''}${rows[i].description} — on the ${closed} statement`, postedStatementId: st.id, statementId: pays?.id ?? null,
      },
    });
    keep.add(made.id);
    created++;
  }
  // A re-read statement whose lines changed: what it made and no longer lists goes; a payment the owner logged is only unlinked.
  const stale = await db.cardPayment.findMany({ where: { postedStatementId: st.id, id: { notIn: [...keep] } }, select: { id: true, method: true } });
  for (const p of stale) {
    if (p.method === ON_STATEMENT) await db.cardPayment.delete({ where: { id: p.id } });
    else await db.cardPayment.update({ where: { id: p.id }, data: { postedStatementId: null } });
  }
  return { linked, created };
}

/** A line as a statement prints it. */
export interface StatementLine {
  date: string; postDate?: string | null; description: string; merchant?: string | null; amount: number; kind: string;
  category?: string | null; cardholder?: string | null; reference?: string | null;
}
const iso = (d: Date) => d.toISOString().slice(0, 10);
const at = (s: string) => new Date(`${s.slice(0, 10)}T00:00:00Z`);
export const lineKey = (t: { date: Date | string; amount: unknown; description: string }) =>
  `${typeof t.date === 'string' ? t.date.slice(0, 10) : iso(t.date)}|${Number(t.amount).toFixed(2)}|${t.description}`;

/**
 * A statement's lines, saved. Read again, a line already there stays the same record with what the owner said of it
 * (its category, its property, a figure they changed) — they were deleted and made again, and every edit went with
 * them. A purchase the owner typed in since the last statement, or one the card's own account showed, becomes the
 * statement's line instead of a second one.
 */
export async function saveStatementLines(statementId: string, lines: StatementLine[]): Promise<number> {
  const st = await db.cardStatement.findUnique({ where: { id: statementId }, select: { id: true, cardId: true, closingDate: true, card: { select: { isBusiness: true } } } });
  if (!st) return 0;
  const [mine, loose] = await Promise.all([
    db.cardTransaction.findMany({ where: { statementId } }),
    db.cardTransaction.findMany({ where: { cardId: st.cardId, statementId: null, date: { gte: new Date(st.closingDate.getTime() - 75 * DAY), lte: new Date(st.closingDate.getTime() + 5 * DAY) } } }),
  ]);
  const byKey = new Map<string, typeof mine>();
  for (const t of mine) { const k = t.printedKey ?? lineKey(t); byKey.set(k, [...(byKey.get(k) ?? []), t]); }
  const fresh: { i: number; line: StatementLine }[] = [];
  const kept = new Set<string>();
  const updates: Prisma.PrismaPromise<unknown>[] = [];
  lines.forEach((line, i) => {
    const same = byKey.get(lineKey(line))?.shift();
    if (!same) { fresh.push({ i, line }); return; }
    kept.add(same.id);
    updates.push(db.cardTransaction.update({
      where: { id: same.id },
      data: { postDate: line.postDate ? at(line.postDate) : same.postDate, reference: same.reference ?? line.reference ?? null, category: same.category ?? line.category ?? null, merchant: same.merchant ?? line.merchant ?? null, ...(same.ownerEdited ? {} : { kind: line.kind }) },
    }));
  });
  // The new lines that are something already on the card with no statement: a purchase made up to five days off, either way.
  const asFile = ({ i, line }: { i: number; line: StatementLine }): OnFile => ({ id: String(i), day: line.date.slice(0, 10), postDay: line.postDate?.slice(0, 10) ?? null, amount: line.amount, what: `${line.merchant ?? ''} ${line.description}` });
  const free = loose.filter(t => t.kind !== 'PAYMENT').map((t): OnFile => ({ id: t.id, day: iso(t.date), amount: Number(t.amount), what: `${t.merchant ?? ''} ${t.description}` }));
  const taken = pairUp(fresh.filter(f => f.line.kind !== 'PAYMENT').map(asFile), free, 5, 5);
  const create: Prisma.CardTransactionCreateManyInput[] = [];
  for (const f of fresh) {
    const { line } = f, id = taken.get(String(f.i));
    const t = id ? loose.find(x => x.id === id)! : null;
    if (t) {
      updates.push(db.cardTransaction.update({
        where: { id: t.id },
        data: {
          statementId, pending: false, postDate: line.postDate ? at(line.postDate) : t.postDate, reference: line.reference ?? t.reference, printedKey: lineKey(line),
          // The statement's words for it, unless the owner put theirs right.
          ...(t.ownerEdited ? {} : { date: at(line.date), description: line.description, kind: line.kind }), merchant: t.merchant ?? line.merchant ?? null, category: t.category ?? line.category ?? null,
        },
      }));
    } else create.push({
      cardId: st.cardId, statementId, date: at(line.date), postDate: line.postDate ? at(line.postDate) : null, description: line.description, merchant: line.merchant ?? null,
      amount: line.amount, kind: line.kind, category: line.category ?? null, cardholder: line.cardholder ?? null, reference: line.reference ?? null, isBusiness: st.card.isBusiness,
    });
  }
  // Lines the statement no longer reads go, except one filed as an expense, changed by the owner or known to the card's own account.
  const stale = mine.filter(t => !kept.has(t.id) && !t.expenseId && !t.ownerEdited && !t.cardLineId).map(t => t.id);
  if (updates.length) await db.$transaction(updates);
  if (stale.length) await db.cardTransaction.deleteMany({ where: { id: { in: stale } } });
  if (create.length) await db.cardTransaction.createMany({ data: create });
  return create.length + taken.size;
}

/**
 * A payment the owner logs that a statement or a bank already showed: that
 * one is filled in (bank account, confirmation) instead of a second added.
 */
export async function statementPaymentFor(cardId: string, date: Date, amount: number, confirmation?: string | null) {
  const near = await db.cardPayment.findMany({
    where: { cardId, method: { in: SEEN }, amount, date: { gte: new Date(date.getTime() - 31 * DAY), lte: new Date(date.getTime() + 31 * DAY) } },
    orderBy: { date: 'asc' },
  });
  // The same confirmation number settles it; otherwise the statement's line from up to 3 days before to 10 after.
  return near.find(p => sameReference(p.confirmation, confirmation))
    ?? near.find(p => p.date.getTime() >= date.getTime() - 3 * DAY && p.date.getTime() <= date.getTime() + 10 * DAY) ?? null;
}

/** The card's cycle from its newest real statement (an email's date is not a closing date). */
export async function refreshCardCycle(cardId: string): Promise<void> {
  const newest = await db.cardStatement.findFirst({ where: { cardId, fromEmail: false }, orderBy: { closingDate: 'desc' }, select: { closingDate: true, dueDate: true } });
  if (!newest) return;
  await db.creditCard.update({
    where: { id: cardId },
    data: { statementClosingDay: newest.closingDate.getUTCDate(), ...(newest.dueDate ? { paymentDueDay: newest.dueDate.getUTCDate() } : {}) },
  });
}

/** Every card statement's payments linked, and every card's cycle from its newest statement. Idempotent; run at worker start. */
export async function backfillCardPayments(): Promise<void> {
  const sts = await db.cardStatement.findMany({ where: { transactions: { some: { kind: 'PAYMENT' } } }, select: { id: true } });
  for (const s of sts) { try { await syncStatementPayments(s.id); } catch (e) { console.warn('[cards] payment sync failed', s.id, e instanceof Error ? e.message : e); } }
  const cards = await db.creditCard.findMany({ where: { statements: { some: { fromEmail: false } } }, select: { id: true } });
  for (const c of cards) { try { await refreshCardCycle(c.id); } catch { /* next card */ } }
}
