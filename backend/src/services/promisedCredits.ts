/**
 * Credits a provider promised on an account (lib/promisedCredits.ts has the rule): logged by the owner, taken off
 * what is owed while pending, and checked against each bill filed after them — confirmed with the bill that shows
 * them, or, when the bill they were due on does not, an alert and a to-do with the words to send.
 */
import { db } from '../config/db';
import { billMonthsFor } from './billMonths';
import { billMonthName } from '../lib/billMonths';
import { printedTotal } from '../lib/notOnBill';
import { decideCredits, missingCreditMessage, type CreditIn } from '../lib/promisedCredits';

const DAY = 86_400_000;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const usd = (n: number) => `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const watchRef = (id: string) => `promised-credit:${id}`;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

export interface CreditInput {
  amount: number;
  reason: string;
  promisedOn: Date;
  expectedBy?: Date | null;
  forStatementId?: string | null;
  reference?: string | null;
  notes?: string | null;
}

async function accountOf(userId: string, accountId: string) {
  const a = await db.utilityAccount.findFirst({ where: { id: accountId, property: { userId } }, select: { id: true, providerName: true, propertyId: true } });
  if (!a) throw fail(404, 'Account not found');
  return a;
}

export async function listCredits(userId: string, accountId: string) {
  await accountOf(userId, accountId);
  const rows = await db.promisedCredit.findMany({ where: { utilityAccountId: accountId }, orderBy: [{ promisedOn: 'desc' }, { createdAt: 'desc' }] });
  return rows.map(r => ({ ...r, amount: Number(r.amount) }));
}

/** The to-do that follows a credit until a bill shows it (no due date: Sollux closes it, or turns it into a request). */
async function watchTodo(userId: string, account: { id: string; providerName: string; propertyId: string }, c: { id: string; amount: unknown; reason: string; expectedBy: Date | null }) {
  const by = c.expectedBy ? ` (the bill around ${c.expectedBy.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })})` : '';
  const title = `Check ${account.providerName}'s next bill shows the ${usd(Number(c.amount))} credit for ${c.reason}`.slice(0, 200);
  const detail = `${account.providerName} agreed to take ${usd(Number(c.amount))} off for ${c.reason}. Sollux reads the next bill${by} and marks this done when the credit is on it, or tells you if it is not.`;
  await db.propertyTask.upsert({
    where: { userId_sourceRef: { userId, sourceRef: watchRef(c.id) } },
    create: { userId, source: 'SOLLUX', sourceRef: watchRef(c.id), category: 'BILL', priority: 'NORMAL', propertyId: account.propertyId, utilityAccountId: account.id, title, detail },
    update: { title, detail },
  });
}

export async function addCredit(userId: string, accountId: string, input: CreditInput) {
  const account = await accountOf(userId, accountId);
  if (!(input.amount > 0)) throw fail(400, 'Enter the amount of the credit.');
  if (input.forStatementId && !(await db.statement.findFirst({ where: { id: input.forStatementId, utilityAccountId: accountId }, select: { id: true } }))) throw fail(404, 'Bill not found');
  const c = await db.promisedCredit.create({
    data: {
      userId, utilityAccountId: accountId, amount: input.amount, reason: input.reason.trim().slice(0, 200), promisedOn: input.promisedOn,
      expectedBy: input.expectedBy ?? null, forStatementId: input.forStatementId ?? null, reference: input.reference?.trim() || null, notes: input.notes?.trim() || null,
    },
  });
  await watchTodo(userId, account, c);
  // A bill already on file printed after it may show it (logged late).
  await checkPromisedCredits(accountId).catch(e => console.warn('[Credits] check failed:', e?.message ?? e));
  return c;
}

/** Edit what was promised, mark it on the bill by hand (APPLIED), take it back (CANCELLED) or wait again (PENDING). */
export async function updateCredit(userId: string, creditId: string, patch: Partial<CreditInput> & { status?: 'PENDING' | 'APPLIED' | 'CANCELLED' }) {
  const c = await db.promisedCredit.findFirst({ where: { id: creditId, userId }, include: { utilityAccount: { select: { id: true, providerName: true, propertyId: true } } } });
  if (!c) throw fail(404, 'Credit not found');
  if (patch.amount != null && !(patch.amount > 0)) throw fail(400, 'Enter the amount of the credit.');
  const byHand = patch.status && patch.status !== c.status;
  // Waiting again after a bill was checked: that bill no longer decides it — the next one does — unless it is read
  // again and shows the credit (a corrected bill). Otherwise it was marked missing again at once.
  let waitPast: Date | null = null;
  if (byHand && patch.status === 'PENDING' && c.checkedStatementId) {
    const checked = await db.statement.findUnique({ where: { id: c.checkedStatementId }, select: { statementDate: true } });
    if (checked) {
      const after = new Date(checked.statementDate.getTime() + DAY);
      const asked = patch.expectedBy !== undefined ? patch.expectedBy : c.expectedBy;
      waitPast = !asked || asked < after ? after : asked;
    }
  }
  const updated = await db.promisedCredit.update({
    where: { id: c.id },
    data: {
      ...(patch.amount != null ? { amount: patch.amount } : {}),
      ...(patch.reason != null ? { reason: patch.reason.trim().slice(0, 200) } : {}),
      ...(patch.promisedOn ? { promisedOn: patch.promisedOn } : {}),
      ...(waitPast ? { expectedBy: waitPast } : patch.expectedBy !== undefined ? { expectedBy: patch.expectedBy } : {}),
      ...(patch.forStatementId !== undefined ? { forStatementId: patch.forStatementId } : {}),
      ...(patch.reference !== undefined ? { reference: patch.reference?.trim() || null } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes?.trim() || null } : {}),
      ...(byHand ? {
        status: patch.status,
        checkedAt: patch.status === 'PENDING' ? null : new Date(),
        checkedStatementId: patch.status === 'PENDING' ? null : c.checkedStatementId,
        checkNote: patch.status === 'APPLIED' ? 'Marked as credited by you' : patch.status === 'CANCELLED' ? 'Taken back by you' : null,
      } : {}),
    },
  });
  // The to-do follows: done when it is settled by hand, open again when it waits again.
  if (byHand) {
    if (patch.status === 'PENDING') {
      await db.propertyTask.updateMany({ where: { userId, sourceRef: watchRef(c.id) }, data: { status: 'OPEN', doneAt: null, doneBy: null, doneNote: null, priority: 'NORMAL' } });
      await watchTodo(userId, c.utilityAccount, updated);
      await db.aIInsight.updateMany({ where: { dedupeKey: `promised-credit-missing:${c.id}` }, data: { isDismissed: true } });
    } else {
      await db.propertyTask.updateMany({
        where: { userId, sourceRef: watchRef(c.id), status: { not: 'DONE' } },
        data: { status: 'DONE', doneAt: new Date(), doneBy: 'OWNER', doneNote: patch.status === 'APPLIED' ? 'You marked the credit as on the bill' : 'You took the credit back' },
      });
      await db.aIInsight.updateMany({ where: { dedupeKey: `promised-credit-missing:${c.id}` }, data: { isDismissed: true } });
    }
  } else if (updated.status === 'PENDING') {
    await watchTodo(userId, c.utilityAccount, updated);
  }
  if (updated.status === 'PENDING') await checkPromisedCredits(c.utilityAccountId).catch(() => {});
  return updated;
}

export async function deleteCredit(userId: string, creditId: string) {
  const c = await db.promisedCredit.findFirst({ where: { id: creditId, userId }, select: { id: true } });
  if (!c) throw fail(404, 'Credit not found');
  await db.promisedCredit.delete({ where: { id: c.id } });
  await db.propertyTask.deleteMany({ where: { userId, sourceRef: watchRef(c.id), status: { not: 'DONE' } } });
  await db.aIInsight.updateMany({ where: { dedupeKey: `promised-credit-missing:${c.id}` }, data: { isDismissed: true } });
}

/**
 * The account's pending credits against each bill printed after them, oldest bill first (run after every bill
 * filed, and when a credit is logged). Each is decided by the first bill that shows it, or marked missing on the
 * bill it was due on.
 */
export async function checkPromisedCredits(accountId: string): Promise<{ applied: number; missing: number }> {
  const pending = await db.promisedCredit.findMany({ where: { utilityAccountId: accountId, status: 'PENDING' } });
  if (!pending.length) return { applied: 0, missing: 0 };
  const account = await db.utilityAccount.findUnique({ where: { id: accountId }, select: { id: true, providerName: true, propertyId: true, property: { select: { userId: true } } } });
  if (!account) return { applied: 0, missing: 0 };
  const userId = account.property.userId;
  const earliest = pending.reduce((d, c) => (c.promisedOn < d ? c.promisedOn : d), pending[0].promisedOn);
  const bills = await db.statement.findMany({
    where: { utilityAccountId: accountId, isScheduled: false, isDownPayment: false },
    orderBy: { statementDate: 'asc' },
    select: { id: true, statementDate: true, amountDue: true, pastDueCarried: true, amountPaid: true, trueUpDeferred: true, carriedFee: true, rawDataJson: true },
  });
  const after = bills.filter(b => b.statementDate > earliest);
  if (!after.length) return { applied: 0, missing: 0 };
  const payments = await db.payment.findMany({
    where: { utilityAccountId: accountId, status: { not: 'FAILED' }, paymentDate: { gte: new Date(earliest.getTime() - 120 * DAY) } },
    select: { amount: true, paymentDate: true, statementId: true, status: true, lateFeeAdded: true, feesAddedJson: true },
  });
  const { of } = await billMonthsFor([accountId]);
  let open: CreditIn[] = pending.map(c => ({ id: c.id, amount: Number(c.amount), reason: c.reason, promisedOn: dayOf(c.promisedOn), expectedBy: c.expectedBy ? dayOf(c.expectedBy) : null, status: 'PENDING' }));
  let applied = 0, missing = 0;
  for (const bill of after) {
    if (!open.length) break;
    // The bill before it, at least ten days earlier (a corrected copy is not "the bill before").
    const prior = [...bills].reverse().find(b => b.statementDate.getTime() < bill.statementDate.getTime() - 10 * DAY) ?? null;
    const priorTotal = prior ? printedTotal(prior, payments, prior.id) : null;
    const paidSince = prior ? payments.filter(p => p.paymentDate > prior.statementDate && p.paymentDate <= bill.statementDate).reduce((t, p) => t + Number(p.amount), 0) : 0;
    const m = of.get(bill.id);
    const label = m ? billMonthName(m.month, m.nth) : dayOf(bill.statementDate);
    const raw = (bill.rawDataJson ?? {}) as Record<string, unknown>;
    const decisions = decideCredits(open, {
      id: bill.id, date: dayOf(bill.statementDate), label,
      chargeBreakdown: (raw.chargeBreakdown ?? null) as Record<string, number> | null,
      carried: bill.pastDueCarried != null ? Number(bill.pastDueCarried) : null,
    }, priorTotal != null ? { total: priorTotal } : null, Math.round(paidSince * 100) / 100);
    for (const d of decisions) {
      if (d.status === 'PENDING') continue;
      const c = pending.find(x => x.id === d.id)!;
      await db.promisedCredit.update({ where: { id: c.id }, data: { status: d.status, checkedStatementId: bill.id, checkedAt: new Date(), checkNote: d.note } });
      if (d.status === 'APPLIED') {
        applied++;
        await db.propertyTask.updateMany({ where: { userId, sourceRef: watchRef(c.id), status: { not: 'DONE' } }, data: { status: 'DONE', doneAt: new Date(), doneBy: 'SOLLUX', doneNote: d.note?.slice(0, 500) ?? null } });
      } else {
        missing++;
        const message = missingCreditMessage(account.providerName, { amount: Number(c.amount), reason: c.reason, promisedOn: dayOf(c.promisedOn), reference: c.reference }, label);
        const headline = `${account.providerName}'s ${label} bill does not show the ${usd(Number(c.amount))} credit for ${c.reason}`;
        const key = `promised-credit-missing:${c.id}`;
        const insight = {
          insightType: 'REMINDER' as const, severity: 'ALERT' as const, title: headline.slice(0, 190), body: (d.note ?? '').slice(0, 4000),
          recommendation: `Ask ${account.providerName} to apply it — the account's to-do has the words to send.`, isDismissed: false, isRead: false,
        };
        const had = await db.aIInsight.findFirst({ where: { dedupeKey: key }, select: { id: true } });
        if (had) await db.aIInsight.update({ where: { id: had.id }, data: insight });
        else await db.aIInsight.create({ data: { ...insight, propertyId: account.propertyId, dedupeKey: key } }).catch(() => {});
        // The to-do that was following it becomes the request to make.
        const todo = {
          title: `Ask ${account.providerName} to apply the ${usd(Number(c.amount))} credit for ${c.reason} — not on the ${label} bill`.slice(0, 200),
          detail: [d.note, `\nWhat to send them:\n${message}`].filter(Boolean).join('\n').slice(0, 2000),
          priority: 'HIGH', status: 'OPEN', dueDate: new Date(Date.now() + 7 * DAY), doneAt: null, doneBy: null, doneNote: null,
        };
        await db.propertyTask.upsert({
          where: { userId_sourceRef: { userId, sourceRef: watchRef(c.id) } },
          create: { userId, source: 'SOLLUX', sourceRef: watchRef(c.id), category: 'BILL', propertyId: account.propertyId, utilityAccountId: account.id, ...todo },
          update: todo,
        });
      }
    }
    const settled = new Set(decisions.filter(d => d.status !== 'PENDING').map(d => d.id));
    open = open.filter(c => !settled.has(c.id));
  }
  return { applied, missing };
}
