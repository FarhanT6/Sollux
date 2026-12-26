/**
 * Shut-off, past-due and cancellation notices, tracked until resolved.
 *
 * A notice used to be folded into the account's newest bill (its date as
 * the bill's penalty date, a line in its alerts) and nothing else: no alert,
 * no countdown, and when the account had no bill yet it was rejected. Now
 * each notice is its own record that:
 *  - is kept even before it is matched to an account;
 *  - alerts the owner the moment it arrives (in Sollux, by email and text);
 *  - is reminded about daily as the cut-off nears or passes;
 *  - closes itself once payments on the account since the notice cover what
 *    it demands, a newer notice on the account takes its place, a
 *    reinstatement notice arrives, or the owner marks it.
 */
import { db } from '../config/db';
import { downPaymentDue } from '../lib/planDownPayment';
import { ownSender, TENANT_NOTICE, noticeAccountKind, replacedNotices } from '../lib/noticeFacts';
import type { ExtractedBillData } from './pdfImportService';
import { emailConfigured, smsConfigured, sendAlertEmail, sendAlertSMS } from './notificationService';

const DAY = 24 * 60 * 60 * 1000;
const day = (s?: string | null) => (s && /^\d{4}-\d{2}-\d{2}/.test(s) ? new Date(`${s.slice(0, 10)}T00:00:00Z`) : null);
const money = (n: number | null) => (n == null ? '' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const fmt = (d: Date | null) => (d ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '');

export type NoticeKind = 'DISCONNECTION' | 'CANCELLATION' | 'PAST_DUE';

export function noticeKind(ex: ExtractedBillData, subject = ''): NoticeKind {
  const text = `${subject} ${(ex.alerts ?? []).join(' ')}`;
  if (/cancell?ation|nonrenewal|coverage ends|policy.*(cancel|lapse)/i.test(text) || ex.insurance?.policyNumber) return 'CANCELLATION';
  if (/disconnect|shut.?off|service (will be )?(interrupt|terminat|suspend)|lock.?up|discontinu/i.test(text)) return 'DISCONNECTION';
  return 'PAST_DUE';
}

const isReinstatement = (ex: ExtractedBillData) => (ex.alerts ?? []).some(a => /^Reinstated/i.test(a));

/** The sender read is the owner: their company, a property's address as a company, the payee, their name (lib/noticeFacts.ts). */
async function isOwnSender(userId: string, provider: string | null | undefined): Promise<boolean> {
  if (!provider) return false;
  const [me, props] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { fullName: true, rentPayableToJson: true } }),
    db.property.findMany({ where: { userId }, select: { id: true, address: true, nickname: true, ownerEntity: true } }),
  ]);
  return !!ownSender(provider, {
    fullName: me?.fullName ?? null, payableTo: (me?.rentPayableToJson as { name?: string } | null)?.name ?? null,
    properties: props.map(p => ({ id: p.id, label: p.nickname || p.address, address: p.address, ownerEntity: p.ownerEntity })),
  });
}

/**
 * Saves the notice (or updates the same one read again) and alerts the owner
 * when it is new. A reinstatement notice closes the open cancellation instead.
 */
export async function recordNotice(userId: string, utilityAccountId: string | null, ex: ExtractedBillData, opts: { subject?: string; pdfS3Key?: string | null; source?: string; quiet?: boolean } = {}) {
  // A landlord's notice to a tenant (a 3-day notice to pay rent or quit) is the owner's own paper: never a notice
  // to them (one read from an upload or an email it was attached to showed as "Past due · Shut-off today").
  if (TENANT_NOTICE.test(`${ex.providerName ?? ''} ${(ex.alerts ?? []).join(' ')} ${opts.subject ?? ''}`)) return null;
  // The sender read is the owner's own name or company (the addressee read as the sender): kept for them to look
  // at and put on the right account, without an alert in their name.
  if (!utilityAccountId && !opts.quiet && await isOwnSender(userId, ex.providerName)) opts = { ...opts, quiet: true };
  if (isReinstatement(ex)) {
    if (utilityAccountId) {
      await db.serviceNotice.updateMany({
        where: { userId, utilityAccountId, status: 'OPEN', kind: 'CANCELLATION' },
        data: { status: 'RESOLVED', resolvedAt: new Date(), resolvedReason: 'Reinstatement notice received' },
      });
    }
    return null;
  }
  const kind = noticeKind(ex, opts.subject);
  const noticeDate = day(ex.statementDate) ?? new Date();
  const cutoffDate = day(ex.penaltyDate) ?? day(ex.dueDate);
  const amount = [ex.statedTotalDue, ex.previousBalance, ex.amountDue].find((v): v is number => typeof v === 'number' && v > 0) ?? null;
  const last4 = (ex.accountNumber ?? '').replace(/\D/g, '').slice(-4) || null;
  const provider = ex.providerName ?? null;
  const summary = (ex.alerts ?? []).slice(0, 4).join(' · ').slice(0, 500) || null;

  // The same notice read again (both inboxes, a re-import, a second email
  // for one notice): same account (or provider and last four), same cut-off.
  const same = await db.serviceNotice.findFirst({
    where: {
      userId, kind,
      ...(cutoffDate ? { cutoffDate } : { noticeDate }),
      OR: [
        ...(utilityAccountId ? [{ utilityAccountId }] : []),
        ...(last4 ? [{ accountLast4: last4 }] : []),
        ...(!utilityAccountId && !last4 && provider ? [{ provider }] : []),
      ],
    },
  });
  if (same) {
    // The same notice read again after Sollux closed it as paid: open again if the payments no longer cover it.
    if (same.status === 'RESOLVED' && same.utilityAccountId) await reopenUncoveredNotices(same.utilityAccountId).catch(() => 0);
    return db.serviceNotice.update({
      where: { id: same.id },
      data: {
        utilityAccountId: same.utilityAccountId ?? utilityAccountId,
        amountDemanded: amount ?? same.amountDemanded, summary: summary ?? same.summary,
        pdfS3Key: same.pdfS3Key ?? opts.pdfS3Key ?? null,
      },
    });
  }
  const notice = await db.serviceNotice.create({
    data: { userId, utilityAccountId, kind, provider, accountLast4: last4, noticeDate, cutoffDate, amountDemanded: amount, summary, pdfS3Key: opts.pdfS3Key ?? null, source: opts.source ?? null },
  });
  // The account's earlier notice is replaced by this one — or this is the earlier one, read late.
  await retireReplaced(userId).catch(err => console.warn('[Notices] replaced ones not closed:', err instanceof Error ? err.message : err));
  // What the notice demands is the account's balance on its date: fees charged since the last bill show up against it.
  if (utilityAccountId) await import('./carriedFees').then(m => m.settleCarriedFees(utilityAccountId)).catch(() => null);
  // A shut-off notice while an arrangement stands: the provider may have cancelled it (services/planCheck.ts).
  if (utilityAccountId && !opts.quiet) await import('./planCheck').then(m => m.settlePlanCheck(utilityAccountId)).catch(() => null);
  // Already covered by payments made since the notice: nothing to alert about.
  if (await resolveIfPaid(notice.id)) return db.serviceNotice.findUniqueOrThrow({ where: { id: notice.id } });
  // An old notice found again (services/noticesAsBills.ts) is history, not news; so is one a newer one replaced.
  const now = await db.serviceNotice.findUniqueOrThrow({ where: { id: notice.id } });
  if (opts.quiet || now.status !== 'OPEN') return now;
  await alertOwner(notice.id, 'new').catch(err => console.warn('[Notices] alert failed:', err instanceof Error ? err.message : err));
  return notice;
}

/** How a notice the owner opened again is marked, so it is not closed again by a newer one. */
export const REOPENED = 'Reopened';

/** Close the open notices a newer one on the same account has replaced (lib/noticeFacts.ts replacedNotices). */
export async function retireReplaced(userId: string): Promise<number> {
  const open = await db.serviceNotice.findMany({
    where: { userId, status: 'OPEN' },
    select: { id: true, utilityAccountId: true, provider: true, accountLast4: true, kind: true, noticeDate: true, cutoffDate: true, createdAt: true, resolvedReason: true },
  });
  let n = 0;
  for (const { id, by } of replacedNotices(open)) {
    if (open.find(o => o.id === id)?.resolvedReason === REOPENED) continue;
    const said = `Replaced by the newer notice of ${fmt(by.noticeDate)}${by.cutoffDate ? ` (${fmt(by.cutoffDate)})` : ''}`;
    await db.serviceNotice.update({ where: { id }, data: { status: 'RESOLVED', resolvedAt: new Date(), resolvedReason: said } });
    await clearNoticeAlert(id);
    n++;
  }
  return n;
}

/** Closes a notice when payments on its account since the notice cover what it demands. */
/**
 * An active payment arrangement made since the notice: the provider agreed to take the balance in installments
 * (SDG&E's "Need More Time To Pay", set up after a disconnection notice). Null when there is none.
 */
export async function coveringPlan(n: { utilityAccountId: string | null; noticeDate: Date }) {
  if (!n.utilityAccountId) return null;
  const plan = await db.paymentPlan.findUnique({ where: { utilityAccountId: n.utilityAccountId } });
  if (!plan || plan.status !== 'ACTIVE' || plan.startDate.getTime() < n.noticeDate.getTime() - 3 * DAY) return null;
  return plan;
}

const COVERED = 'Covered by the payment arrangement';

export async function resolveIfPaid(noticeId: string): Promise<boolean> {
  const n = await db.serviceNotice.findUnique({ where: { id: noticeId } });
  if (!n || n.status !== 'OPEN' || !n.utilityAccountId) return false;
  // An arrangement made since the notice, its down payment paid (or none asked): the provider keeps service on while
  // the installments are paid — the notice is answered, not still "pay $600.00 by the cut-off". With the down payment still
  // due it stays open, and the list says that paying it is what keeps service on.
  const plan = await coveringPlan(n);
  if (plan && !downPaymentDue(plan)) {
    const paid = plan.downPaymentPaidAt && Number(plan.downPayment ?? 0) > 0 ? `, its ${money(Number(plan.downPayment))} down payment paid ${fmt(plan.downPaymentPaidAt)}` : '';
    await db.serviceNotice.update({ where: { id: n.id }, data: { status: 'RESOLVED', resolvedAt: new Date(), resolvedReason: `${COVERED} made ${fmt(plan.startDate)}${paid}` } });
    await clearNoticeAlert(n.id);
    return true;
  }
  if (n.amountDemanded == null) return false;
  const paid = await db.payment.aggregate({
    where: { utilityAccountId: n.utilityAccountId, status: { in: ['PAID', 'PARTIAL'] }, paymentDate: { gte: new Date(n.noticeDate.getTime() - 2 * DAY) } },
    _sum: { amount: true },
  });
  const total = Number(paid._sum.amount ?? 0);
  if (total + 0.01 < Number(n.amountDemanded)) return false;
  await db.serviceNotice.update({ where: { id: n.id }, data: { status: 'RESOLVED', resolvedAt: new Date(), resolvedReason: `Paid ${money(total)} since the notice` } });
  await clearNoticeAlert(n.id);
  return true;
}

async function describe(noticeId: string) {
  const n = await db.serviceNotice.findUnique({ where: { id: noticeId } });
  if (!n) return null;
  const acct = n.utilityAccountId ? await db.utilityAccount.findUnique({ where: { id: n.utilityAccountId }, select: { providerName: true, propertyId: true, category: true, serviceLabel: true, loan: { select: { loanType: true } }, property: { select: { address: true, nickname: true } } } }) : null;
  const who = acct?.providerName ?? n.provider ?? 'A provider';
  const where = acct ? (acct.property.nickname || acct.property.address) : n.accountLast4 ? `account ending ${n.accountLast4}` : 'an account not yet matched';
  // Said the way its kind of debt works: a loan or a card is missed, not shut off (lib/noticeFacts.ts).
  const kind = noticeAccountKind(acct ? { category: acct.category, providerName: acct.providerName, serviceLabel: acct.serviceLabel, loanType: acct.loan?.loanType ?? null } : null);
  const debt = ['MORTGAGE', 'STUDENT_LOAN', 'LOAN', 'CREDIT_CARD', 'HOA', 'TAXES'].includes(kind);
  const what = ({ MORTGAGE: 'missed mortgage payment', STUDENT_LOAN: 'missed student loan payment', LOAN: 'missed loan payment', CREDIT_CARD: 'missed card payment', HOA: 'past-due HOA dues', TAXES: 'delinquent property tax' } as Record<string, string>)[kind]
    ?? (n.kind === 'DISCONNECTION' ? 'disconnection' : n.kind === 'CANCELLATION' ? 'cancellation' : 'past-due notice');
  const days = n.cutoffDate ? Math.ceil((n.cutoffDate.getTime() - Date.now()) / DAY) : null;
  const when = n.cutoffDate ? (days! < 0 ? `was ${fmt(n.cutoffDate)} (${-days!} day${days === -1 ? '' : 's'} ago)` : days === 0 ? 'is today' : `${fmt(n.cutoffDate)} (${days} day${days === 1 ? '' : 's'})`) : 'date not stated';
  // Not on an account yet: the Overview, where the notice opens to what it says and can be put on its account.
  const path = acct ? `/properties/${acct.propertyId}/utilities/${n.utilityAccountId}` : '/';
  return { n, who, where, what, when, days, path, debt, propertyId: acct?.propertyId ?? null };
}

/** In Sollux, by email and by text — unless the owner turned shut-off alerts off. */
async function alertOwner(noticeId: string, reason: 'new' | 'reminder') {
  const d = await describe(noticeId);
  if (!d) return;
  const { n, who, where, what, when, path, debt } = d;
  const headline = `${who} ${where}: ${what}${n.cutoffDate ? ` ${when}` : ''}`;
  const lines = [
    n.amountDemanded != null ? `Amount to pay: ${money(Number(n.amountDemanded))}` : '',
    n.cutoffDate ? `${n.kind === 'CANCELLATION' ? 'Coverage ends' : debt ? 'Pay by' : 'Service cut-off'}: ${when}` : '',
    n.summary ?? '',
    reason === 'reminder' ? 'Sollux will remind you daily until it is paid or marked resolved.' : '',
  ].filter(Boolean);

  // In Sollux: an alert on the property's insights, refreshed rather than repeated.
  if (d.propertyId) {
    const key = `notice:${n.id}`;
    const existing = await db.aIInsight.findFirst({ where: { dedupeKey: key }, select: { id: true } });
    const data = { insightType: 'REMINDER' as const, severity: 'ALERT' as const, title: headline.slice(0, 190), body: lines.join(' '), recommendation: 'Pay it now, or log the payment if it was already made.', isDismissed: false, isRead: false };
    if (existing) await db.aIInsight.update({ where: { id: existing.id }, data });
    else await db.aIInsight.create({ data: { ...data, propertyId: d.propertyId, utilityAccountId: n.utilityAccountId, dedupeKey: key } });
  }

  // The owner and everyone they share Sollux with.
  const people = await db.user.findMany({ where: { OR: [{ id: n.userId }, { ownerUserId: n.userId }] }, select: { email: true, phone: true } });
  const prefs = await db.notificationPreference.findMany({ where: { userId: n.userId, eventType: 'SHUTOFF_NOTICE' } });
  // On unless the owner switched it off: these are the alerts that matter most.
  const wants = (channel: 'EMAIL' | 'SMS') => prefs.find(p => p.channel === channel)?.isEnabled ?? true;
  const subject = `${n.kind === 'DISCONNECTION' ? '⚠ Disconnection' : n.kind === 'CANCELLATION' ? '⚠ Cancellation' : '⚠ Past due'}: ${who}, ${where}`;
  const body = `Sollux: ${headline}${n.amountDemanded != null ? ` — pay ${money(Number(n.amountDemanded))}` : ''}.`;
  for (const person of people) {
    if (person.email && wants('EMAIL') && emailConfigured()) {
      await sendAlertEmail({ to: person.email, subject, headline, lines, path }).catch(e => console.warn('[Notices] email failed:', e?.message ?? e));
    }
    if (person.phone && wants('SMS') && smsConfigured()) {
      await sendAlertSMS({ to: person.phone, body: body.slice(0, 300) }).catch(e => console.warn('[Notices] SMS failed:', e?.message ?? e));
    }
  }
  await db.serviceNotice.update({ where: { id: n.id }, data: reason === 'new' ? { alertedAt: new Date() } : { lastRemindedAt: new Date() } });
}

/**
 * Daily: close notices that payments now cover; remind about the rest once a
 * day from a week before the cut-off (or straight away if it has no date),
 * and after it has passed.
 */
export async function runNoticeReminders(): Promise<{ resolved: number; reminded: number }> {
  let resolved = 0, reminded = 0;
  for (const u of await db.serviceNotice.findMany({ where: { status: 'OPEN' }, select: { userId: true }, distinct: ['userId'] })) resolved += await retireReplaced(u.userId).catch(() => 0);
  const open = await db.serviceNotice.findMany({ where: { status: 'OPEN' } });
  const startOfDay = new Date(); startOfDay.setUTCHours(0, 0, 0, 0);
  for (const n of open) {
    if (await resolveIfPaid(n.id)) { resolved++; continue; }
    const due = !n.cutoffDate || n.cutoffDate.getTime() - Date.now() <= 7 * DAY;
    const already = n.lastRemindedAt && n.lastRemindedAt >= startOfDay;
    const justAlerted = n.alertedAt && n.alertedAt >= startOfDay;
    if (due && !already && !justAlerted) {
      await alertOwner(n.id, 'reminder').catch(err => console.warn('[Notices] reminder failed:', err instanceof Error ? err.message : err));
      reminded++;
    }
  }
  return { resolved, reminded };
}

/** Clears the in-Sollux alert for a notice that is closed. */
export async function clearNoticeAlert(noticeId: string) {
  await db.aIInsight.updateMany({ where: { dedupeKey: `notice:${noticeId}` }, data: { isDismissed: true } });
}

/** After a payment is logged on an account: close the notices it now covers. */
export async function resolveAccountNotices(utilityAccountId: string): Promise<void> {
  const open = await db.serviceNotice.findMany({ where: { utilityAccountId, status: 'OPEN' }, select: { id: true } });
  for (const n of open) await resolveIfPaid(n.id);
}

/**
 * After a payment is removed or changed: a notice closed because payments covered it opens again when
 * they no longer do. Marking two bills paid "paid" a shut-off notice; taking the marks off left it
 * closed, and the account showed no shut-off two days before it. Only notices Sollux closed itself
 * ("Paid … since the notice"), whose cut-off is not long past.
 */
export async function reopenUncoveredNotices(utilityAccountId: string): Promise<number> {
  const closed = await db.serviceNotice.findMany({
    where: { utilityAccountId, status: 'RESOLVED', resolvedReason: { startsWith: 'Paid ' }, amountDemanded: { not: null },
      OR: [{ cutoffDate: null }, { cutoffDate: { gte: new Date(Date.now() - 14 * DAY) } }] },
  });
  let reopened = 0;
  // Closed as covered by an arrangement that no longer covers it (cancelled, removed, its down payment due again).
  const covered = await db.serviceNotice.findMany({
    where: { utilityAccountId, status: 'RESOLVED', resolvedReason: { startsWith: COVERED },
      OR: [{ cutoffDate: null }, { cutoffDate: { gte: new Date(Date.now() - 14 * DAY) } }] },
  });
  for (const n of covered) {
    const plan = await coveringPlan(n);
    if (plan && !downPaymentDue(plan)) continue;
    await db.serviceNotice.update({ where: { id: n.id }, data: { status: 'OPEN', resolvedAt: null, resolvedReason: null } });
    reopened++;
  }
  for (const n of closed) {
    const paid = await db.payment.aggregate({
      where: { utilityAccountId, status: { in: ['PAID', 'PARTIAL'] }, paymentDate: { gte: new Date(n.noticeDate.getTime() - 2 * DAY) } },
      _sum: { amount: true },
    });
    if (Number(paid._sum.amount ?? 0) + 0.01 >= Number(n.amountDemanded)) continue;
    await db.serviceNotice.update({ where: { id: n.id }, data: { status: 'OPEN', resolvedAt: null, resolvedReason: null } });
    reopened++;
  }
  return reopened;
}

/** A payment removed or changed: notices it had closed open again, and ones now covered close. */
export async function recheckAccountNotices(utilityAccountId: string): Promise<void> {
  await reopenUncoveredNotices(utilityAccountId);
  await resolveAccountNotices(utilityAccountId);
}

/**
 * Notices read before notices were tracked (#244) were only folded into the
 * bill they arrived against: a "Past-due notice <date>" line in its alerts and
 * the shut-off date as its penalty date. Those are brought into the tracker,
 * once: recent ones only (a cut-off within the last 60 days or still ahead),
 * closed straight away where payments since already cover them. No email or
 * text goes out for them here; the next morning's run reminds about any
 * still open within a week of the cut-off.
 */
export async function importEarlierNotices(): Promise<{ created: number; open: number }> {
  const since = new Date(Date.now() - 60 * DAY);
  const statements = await db.statement.findMany({
    where: { OR: [{ penaltyDate: { gte: since } }, { statementDate: { gte: since } }] },
    select: {
      id: true, utilityAccountId: true, statementDate: true, penaltyDate: true, amountDue: true, pastDueCarried: true, agingBuckets: true, rawDataJson: true,
      utilityAccount: { select: { providerName: true, property: { select: { userId: true } } } },
    },
  });
  let created = 0, open = 0;
  for (const s of statements) {
    const alerts: string[] = Array.isArray((s.rawDataJson as any)?.alerts) ? (s.rawDataJson as any).alerts : [];
    const marker = alerts.find(a => /^Past-due notice|^Notice of cancell?ation|^Notice of nonrenewal/i.test(a));
    if (!marker) continue;
    const cutoff = s.penaltyDate;
    if (cutoff && cutoff < since) continue;
    const userId = s.utilityAccount.property.userId;
    const kind = noticeKind({ alerts } as unknown as ExtractedBillData);
    const noticeDate = day(marker.match(/\d{4}-\d{2}-\d{2}/)?.[0]) ?? s.statementDate;
    const exists = await db.serviceNotice.findFirst({
      where: { userId, utilityAccountId: s.utilityAccountId, ...(cutoff ? { cutoffDate: cutoff } : { noticeDate }) },
      select: { id: true },
    });
    if (exists) continue;
    // What it demanded: the aging buckets it printed, else the bill's open total.
    const aging = (s.agingBuckets ?? {}) as Record<string, number>;
    const agingTotal = Object.values(aging).reduce((t, v) => t + (Number(v) || 0), 0);
    const amount = agingTotal > 0 ? agingTotal : Number(s.amountDue ?? 0) + Number(s.pastDueCarried ?? 0) || null;
    const n = await db.serviceNotice.create({
      data: {
        userId, utilityAccountId: s.utilityAccountId, kind, provider: s.utilityAccount.providerName,
        noticeDate, cutoffDate: cutoff, amountDemanded: amount, summary: alerts.slice(0, 4).join(' · ').slice(0, 500),
        source: 'earlier import', alertedAt: new Date(),
      },
    });
    created++;
    if (!(await resolveIfPaid(n.id))) open++;
  }
  return { created, open };
}
