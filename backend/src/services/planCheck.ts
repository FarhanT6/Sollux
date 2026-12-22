/**
 * Has the provider cancelled the account's payment arrangement? (lib/planCheck.ts planCancelCheck: what a notice or
 * bill says, a missed installment, a bill with no installment, a shut-off notice after the plan began.)
 *  - planCheckFor: the signs for the account page (GET /api/utilities/:id `planCheck`), nothing changed;
 *  - settlePlanCheck: after each bill filed and notice recorded — said plainly, the plan is marked cancelled by the
 *    provider on that day (Reinstate puts it back); likely, the owner is asked: an alert on the property and a to-do on
 *    the account, once for the same signs. "It's still on" (planStillOn) is not asked again for those signs.
 * A cancelled plan defers nothing: Owed now is all past due, payment priorities and the pay planner ask for all of it,
 * and a shut-off notice is no longer read as answered by it.
 */
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { planCancelCheck, type PlanCheck } from '../lib/planCheck';
import { recheckAccountNotices } from './noticeTracker';

const DAY = 86_400_000;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const stillOnKey = (planId: string) => `plan-still-on:${planId}`;
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The signs for an account's active arrangement, and whether the owner said it is still on for these same signs. */
export async function planCheckFor(accountId: string): Promise<(PlanCheck & { planId: string; dismissed: boolean }) | null> {
  const plan = await db.paymentPlan.findUnique({ where: { utilityAccountId: accountId } });
  if (!plan || plan.status !== 'ACTIVE') return null;
  const from = new Date(plan.startDate.getTime() - 3 * DAY);
  const [bills, notices, payments] = await Promise.all([
    db.statement.findMany({
      where: { utilityAccountId: accountId, statementDate: { gte: from }, isScheduled: false, isDownPayment: false },
      select: { id: true, statementDate: true, dueDate: true, paymentPlanAmount: true, rawDataJson: true, pdfS3Key: true },
    }),
    db.serviceNotice.findMany({ where: { utilityAccountId: accountId, noticeDate: { gte: from } }, select: { id: true, noticeDate: true, kind: true, summary: true } }),
    db.payment.findMany({ where: { utilityAccountId: accountId, paymentDate: { gte: from }, status: { in: ['PAID', 'PARTIAL'] } }, select: { paymentDate: true, amount: true } }),
  ]);
  const check = planCancelCheck(
    { startDate: dayOf(plan.startDate), monthlyAmount: Number(plan.monthlyAmount), installmentFee: plan.installmentFee != null ? Number(plan.installmentFee) : null },
    bills.map(b => {
      const raw = (b.rawDataJson ?? {}) as Record<string, unknown>;
      return {
        id: b.id, date: dayOf(b.statementDate), dueDate: b.dueDate ? dayOf(b.dueDate) : null,
        installment: b.paymentPlanAmount != null ? Number(b.paymentPlanAmount) : null,
        // Known only from its email (no breakdown): it cannot show an installment dropped.
        fromEmail: !!raw.emailNotice && !b.pdfS3Key,
        text: Array.isArray(raw.alerts) ? (raw.alerts as unknown[]).map(String).join(' ') : null,
      };
    }),
    notices.map(n => ({ id: n.id, date: dayOf(n.noticeDate), kind: n.kind, summary: n.summary })),
    payments.map(p => ({ date: dayOf(p.paymentDate), amount: Number(p.amount) })),
    dayOf(new Date()),
  );
  if (!check) return null;
  const said = await db.appSetting.findUnique({ where: { key: stillOnKey(plan.id) } }).catch(() => null);
  let saidKey: string | null = null;
  try { saidKey = said ? (JSON.parse(said.value) as { key?: string }).key ?? null : null; } catch { /* not ours */ }
  const dismissed = !check.sure && saidKey === check.key;
  return { ...check, planId: plan.id, dismissed };
}

/** After a bill is filed or a notice recorded: mark a plan the provider said it cancelled, or ask about a likely one. */
export async function settlePlanCheck(accountId: string): Promise<'cancelled' | 'asked' | null> {
  const check = await planCheckFor(accountId);
  if (!check || check.dismissed) return null;
  const account = await db.utilityAccount.findUnique({
    where: { id: accountId },
    select: { id: true, providerName: true, propertyId: true, property: { select: { userId: true } }, paymentPlan: { select: { remainingBalance: true } } },
  });
  if (!account) return null;
  const userId = account.property.userId;
  const left = Number(account.paymentPlan?.remainingBalance ?? 0);
  if (check.sure) {
    await db.paymentPlan.update({
      where: { utilityAccountId: accountId },
      data: { status: 'CANCELLED', cancelledAt: new Date(`${check.on}T00:00:00.000Z`), cancelledBy: 'PROVIDER', cancelReason: (check.quote ? `"${check.quote}"` : check.signs[0] ?? 'Cancelled by the provider').slice(0, 300) },
    });
    await recheckAccountNotices(accountId).catch(() => {});
  }
  const key = `plan-cancel:${check.planId}:${check.key}`.slice(0, 190);
  const title = check.sure
    ? `${account.providerName} cancelled your payment arrangement`
    : `${account.providerName} may have cancelled your payment arrangement`;
  const body = [
    ...check.signs,
    check.sure
      ? `Sollux marked it cancelled: the ${money(left)} it still deferred is past due again, and Owed now asks for all of it. Reinstate it on the account if ${account.providerName} puts it back.`
      : `If it was, the ${money(left)} it still deferred is past due again. Confirm it on the account (It was cancelled / It's still on).`,
  ].join(' ');
  const existing = await db.aIInsight.findFirst({ where: { dedupeKey: key }, select: { id: true } });
  if (existing) return check.sure ? 'cancelled' : null;
  await db.aIInsight.create({
    data: {
      propertyId: account.propertyId, utilityAccountId: accountId, dedupeKey: key, insightType: 'REMINDER', severity: 'ALERT',
      title: title.slice(0, 190), body: body.slice(0, 4000), isDismissed: false, isRead: false,
      recommendation: `Call ${account.providerName} to ask for the arrangement back or a new one, or pay the past due before any shut-off date.`,
    },
  }).catch(() => {});
  await db.propertyTask.createMany({
    skipDuplicates: true,
    data: [{
      userId, source: 'SOLLUX', sourceRef: key, category: 'BILL', priority: 'HIGH', propertyId: account.propertyId, utilityAccountId: accountId,
      title: (check.sure
        ? `${account.providerName} cancelled the payment arrangement — ask for it back or pay the past due`
        : `Check whether ${account.providerName} cancelled the payment arrangement`).slice(0, 200),
      detail: body.slice(0, 2000),
      dueDate: new Date(Date.now() + 3 * DAY),
      checkJson: Prisma.JsonNull,
    }],
  }).catch(() => {});
  return check.sure ? 'cancelled' : 'asked';
}

/** The owner says the arrangement is still on: these signs are not asked about again (new ones are). */
export async function planStillOn(accountId: string): Promise<boolean> {
  const check = await planCheckFor(accountId);
  if (!check) return false;
  const value = JSON.stringify({ key: check.key, at: new Date().toISOString() });
  await db.appSetting.upsert({ where: { key: stillOnKey(check.planId) }, create: { key: stillOnKey(check.planId), value }, update: { value } });
  // The question goes from the to-do list and the alerts.
  const key = `plan-cancel:${check.planId}:${check.key}`.slice(0, 190);
  await db.propertyTask.updateMany({ where: { sourceRef: key, status: { in: ['OPEN', 'REVIEW'] } }, data: { status: 'DISMISSED' } });
  await db.aIInsight.updateMany({ where: { dedupeKey: key }, data: { isDismissed: true } });
  return true;
}

/** The owner settled it (marked cancelled, or reinstated): the question about this plan is closed. */
export async function closePlanQuestions(planId: string, note: string): Promise<void> {
  const ref = { startsWith: `plan-cancel:${planId}:` };
  await db.propertyTask.updateMany({ where: { sourceRef: ref, status: { in: ['OPEN', 'REVIEW'] } }, data: { status: 'DONE', doneBy: 'OWNER', doneNote: note.slice(0, 300), doneAt: new Date() } });
  await db.aIInsight.updateMany({ where: { dedupeKey: ref, isDismissed: false }, data: { isDismissed: true } });
}
