import { Router } from 'express';
import { outcomeGroups } from '../services/fetchOutcomes';
import { isPlatformAdmin } from '../lib/plans';
import { workerStatus } from '../workers/heartbeat';
import { connectionAudit } from '../services/connectorLog';
import { readAwake } from '../services/apiAwake';
import { syncFailureKind } from '../lib/syncFailure';
import { timingSafeEqual } from 'crypto';
import { db } from '../config/db';

/**
 * The nightly auditor's window into the app.
 *
 * A deterministic quality report — no model involved — over what the app has
 * actually done: bills that came in wrong, imports that fell back to text,
 * duplicates, syncs that keep failing, accounts that went silent, payments
 * nobody filed, browser crashes. The auditor (a scheduled GitHub Action
 * running Claude Code) reads it, decides what is a code defect and what is a
 * data chore, and files "Proposed:" issues for the former. The owner turns a
 * proposal into work by relabelling it `claude-build`.
 *
 * Reached with a shared secret rather than a login, because the caller is a
 * job, not a person: `x-audit-token` must equal AUDIT_TOKEN. Returns figures
 * and provider names only — never credentials, never account numbers.
 */
const router = Router();

function tokenOk(given: string | undefined): boolean {
  const expected = process.env.AUDIT_TOKEN;
  if (!expected || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

router.get('/report', async (req, res, next) => {
  try {
    if (!tokenOk(req.header('x-audit-token'))) return res.status(401).json({ error: 'Unauthorized' });

    const now = new Date();
    const days = (n: number) => new Date(now.getTime() - n * 86400000);
    // Only the admin's own accounts (lib/plans.ts isPlatformAdmin): the
    // report becomes GitHub issues, and a customer's bills, accounts and
    // errors never leave the app.
    // Never the demo portfolio (src/demo): its problems are staged on purpose.
    const owners = await db.user.findMany({ where: { ownerUserId: null, isDemo: false }, select: { id: true, email: true, subscriptionTier: true } });
    const adminIds = owners.filter(isPlatformAdmin).map(u => u.id);
    const mineAcct = { property: { userId: { in: adminIds } } };
    const num = (v: unknown) => (v == null ? null : Number(v));

    // ── Bills imported in the last 30 days: how well were they read? ─────
    const recent = await db.statement.findMany({
      where: { createdAt: { gte: days(30) }, isDownPayment: false, utilityAccount: mineAcct },
      select: {
        id: true, statementDate: true, dueDate: true, billingPeriodStart: true, billingPeriodEnd: true,
        amountDue: true, pastDueCarried: true, penaltiesFees: true, carriedFee: true, balance: true, isScheduled: true, rawDataJson: true, sourceType: true,
        utilityAccount: { select: { id: true, providerName: true, providerSlug: true, category: true, billingCadence: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const sample = (rows: any[], n = 8) => rows.slice(0, n);
    const describe = (s: any) => ({
      statementId: s.id, provider: s.utilityAccount.providerName, category: s.utilityAccount.category,
      statementDate: s.statementDate, amountDue: num(s.amountDue), pastDueCarried: num(s.pastDueCarried),
      statedTotalDue: num((s.rawDataJson as any)?.statedTotalDue), extractedBy: (s.rawDataJson as any)?.extractedBy ?? null,
      // Which path wrote it (#278), and what the identity check did to it.
      source: (s.rawDataJson as any)?.source ?? null, identityFixed: (s.rawDataJson as any)?.identityFixed ?? null,
    });
    const textFallback = recent.filter(s => (s.rawDataJson as any)?.extractedBy === 'text');
    const nullAmount = recent.filter(s => s.amountDue == null && !s.isScheduled);
    const identityMismatch = recent.filter(s => {
      const stated = num((s.rawDataJson as any)?.statedTotalDue);
      if (stated == null || s.amountDue == null) return false;
      // A zero total (a paid bill) and stand-ins (an email's figures, a saved portal page) are not read figures.
      const raw = (s.rawDataJson ?? {}) as Record<string, unknown>;
      if (stated <= 0.005 || raw.emailNotice || raw.pageSaved || raw.ownerEditedAt) return false;
      const deferred = num((s.rawDataJson as any)?.netMetering?.deferred) ?? 0;
      // A late fee folded into the next bill is on this bill in Sollux, not on its PDF.
      const payable = Number(s.amountDue) - Number(s.carriedFee ?? 0) - deferred + Number(s.pastDueCarried ?? 0);
      return Math.abs(payable - stated) > 0.05;
    });
    // How long a period may run for the account's cadence: a bimonthly hauler's 60 days is no defect.
    const ALLOWED_DAYS: Record<string, number | null> = { MONTHLY: 45, BIMONTHLY: 75, QUARTERLY: 105, SEMI_ANNUAL: 200, ANNUAL: null, TERM: null, ONE_TIME: null };
    const spanDays = (s: any) => Math.round((new Date(s.billingPeriodEnd).getTime() - new Date(s.billingPeriodStart).getTime()) / 86400000);
    const longPeriod = recent.filter(s => {
      if (!s.billingPeriodStart || !s.billingPeriodEnd || s.isScheduled || s.utilityAccount.category === 'INSURANCE') return false;
      const allowed = ALLOWED_DAYS[String(s.utilityAccount.billingCadence ?? 'MONTHLY')] ?? null;
      return allowed != null && spanDays(s) > allowed;
    });
    const byDayKey = new Map<string, any[]>();
    for (const s of recent) {
      // Installments filed from one policy document legitimately share its
      // date; they are a schedule, not duplicates of one bill.
      if (s.isScheduled) continue;
      const k = `${s.utilityAccount.id}:${new Date(s.statementDate).toISOString().slice(0, 10)}`;
      byDayKey.set(k, [...(byDayKey.get(k) ?? []), s]);
    }
    const duplicates = [...byDayKey.values()].filter(g => g.length > 1).map(g => g.map(describe));
    const byProvider = new Map<string, { imported: number; textFallback: number; mismatches: number }>();
    for (const s of recent) {
      const k = s.utilityAccount.providerName;
      const row = byProvider.get(k) ?? { imported: 0, textFallback: 0, mismatches: 0 };
      row.imported++;
      if ((s.rawDataJson as any)?.extractedBy === 'text') row.textFallback++;
      if (identityMismatch.includes(s)) row.mismatches++;
      byProvider.set(k, row);
    }

    // ── Syncs that keep failing, by provider ─────────────────────────────
    const failedSyncs = await db.utilityAccount.findMany({
      where: { isActive: true, syncEnabled: true, lastSyncStatus: 'FAILED', ...mineAcct },
      select: { providerName: true, providerSlug: true, lastSyncError: true, lastSyncedAt: true },
    });
    // Not every failed sync is a defect (#279): a login the site rejected or none on file is the
    // owner's to fix (a data chore), a site that turns automated sign-in away is a site's choice,
    // and a run the owner cancelled is no failure at all. Only the rest are counted as failing.
    const ownerRows = failedSyncs.filter(a => syncFailureKind(a.lastSyncError) === 'needs-owner');
    const blockedRows = failedSyncs.filter(a => syncFailureKind(a.lastSyncError) === 'blocked-by-site');
    const defectRows = failedSyncs.filter(a => syncFailureKind(a.lastSyncError) === 'defect');
    const countBy = (rows: typeof failedSyncs) => Object.fromEntries([...rows.reduce((m, a) => m.set(a.providerSlug, (m.get(a.providerSlug) ?? 0) + 1), new Map<string, number>())]);
    const syncByProvider = new Map<string, { failing: number; errors: Set<string> }>();
    for (const a of defectRows) {
      const row = syncByProvider.get(a.providerSlug) ?? { failing: 0, errors: new Set<string>() };
      row.failing++;
      if (a.lastSyncError) row.errors.add(a.lastSyncError.slice(0, 160));
      syncByProvider.set(a.providerSlug, row);
    }

    // ── Accounts that went silent ────────────────────────────────────────
    const active = await db.utilityAccount.findMany({
      where: { isActive: true, escrowLoanId: null, billingCadence: { in: ['MONTHLY', 'BIMONTHLY'] }, ...mineAcct },
      select: {
        id: true, providerName: true, providerSlug: true, category: true, syncEnabled: true, createdAt: true,
        statements: { where: { isScheduled: false }, orderBy: { statementDate: 'desc' }, take: 1, select: { statementDate: true } },
      },
    });
    const silent = active
      .map(a => ({ provider: a.providerName, slug: a.providerSlug, category: a.category, syncEnabled: a.syncEnabled,
        lastBill: a.statements[0]?.statementDate ?? null,
        daysSince: Math.round((now.getTime() - new Date(a.statements[0]?.statementDate ?? a.createdAt).getTime()) / 86400000) }))
      .filter(a => a.daysSince > 60)
      .sort((a, b) => b.daysSince - a.daysSince);

    // ── Payments nobody filed against a bill ─────────────────────────────
    const unlinked = await db.payment.count({ where: { statementId: null, paymentDate: { lte: days(14) }, status: { in: ['PAID', 'PARTIAL'] }, utilityAccount: mineAcct } });

    // ── Scheduled installments past their date and still open ────────────
    const scheduledOverdue = await db.statement.count({ where: { isScheduled: true, dueDate: { lt: days(3) }, amountPaid: null, paidOverride: null, utilityAccount: mineAcct } });

    // ── Policies and loans with placeholder figures ──────────────────────
    const zeroPremium = await db.insurancePolicy.count({ where: { isActive: true, premiumAmount: 0, property: { userId: { in: adminIds } } } });
    const loans = await db.loan.findMany({ where: { isActive: true, userId: { in: adminIds } }, select: { originalAmount: true, currentBalance: true, originationDate: true } });
    const loanBalanceMissing = loans.filter(l => l.currentBalance == null).length;
    const loanBalanceUntouched = loans.filter(l => l.currentBalance != null && l.originalAmount != null
      && Math.abs(Number(l.currentBalance) - Number(l.originalAmount)) < 0.01
      && l.originationDate && (now.getTime() - new Date(l.originationDate).getTime()) / 86400000 > 45).length;

    // ── Browser crashes this week ────────────────────────────────────────
    const errors = await db.clientError.findMany({ where: { createdAt: { gte: days(7) }, userId: { in: adminIds } }, orderBy: { createdAt: 'desc' }, take: 300 });
    const byMessage = new Map<string, { count: number; lastUrl: string | null; lastAt: Date; stack: string | null }>();
    for (const e of errors) {
      const row = byMessage.get(e.message) ?? { count: 0, lastUrl: e.url, lastAt: e.createdAt, stack: e.stack };
      row.count++;
      byMessage.set(e.message, row);
    }
    const clientErrors = [...byMessage.entries()].map(([message, r]) => ({ message, count: r.count, lastUrl: r.lastUrl, lastAt: r.lastAt, stack: r.stack?.slice(0, 600) ?? null }))
      .sort((a, b) => b.count - a.count).slice(0, 15);

    res.json({
      generatedAt: now,
      window: { importsDays: 30, errorsDays: 7 },
      imports: {
        total: recent.length,
        textFallback: { count: textFallback.length, sample: sample(textFallback).map(describe) },
        nullAmount: { count: nullAmount.length, sample: sample(nullAmount).map(describe) },
        identityMismatch: { count: identityMismatch.length, note: 'amountDue − deferred + pastDueCarried ≠ statedTotalDue', sample: sample(identityMismatch).map(describe) },
        longBillingPeriod: { count: longPeriod.length, note: "non-insurance bill whose period runs longer than its account's cadence allows (monthly 45 days, bimonthly 75, quarterly 105, semi-annual 200)", sample: sample(longPeriod).map(s => ({ ...describe(s), cadence: s.utilityAccount.billingCadence ?? 'MONTHLY', spanDays: spanDays(s) })) },
        duplicates: { count: duplicates.length, sample: sample(duplicates, 5) },
        byProvider: Object.fromEntries(byProvider),
      },
      sync: {
        failingAccounts: defectRows.length,
        byProvider: Object.fromEntries([...syncByProvider.entries()].map(([k, v]) => [k, { failing: v.failing, errors: [...v.errors].slice(0, 3) }])),
        // Data chores and sites' choices, counted apart so they are not mistaken for defects.
        needsOwner: { count: ownerRows.length, note: 'the site rejected the saved login, or none is on file: the owner updates it (a data chore, not an issue)', byProvider: countBy(ownerRows) },
        blockedBySite: { count: blockedRows.length, note: 'the site turns automated sign-in away (captcha, bot check); these accounts come in by email or upload', byProvider: countBy(blockedRows) },
      },
      // Every fetch's checked outcome, grouped by kind and portal software (services/fetchOutcomes.ts): each
      // group is one problem to fix once for every utility on that software. Every owner's accounts are
      // counted too, as numbers only, so a problem that is wider than the admin's own shows its size.
      fetchOutcomes: {
        note: 'groups: Sollux’s own failures (NOT_FOUND, PAGE_ONLY, MISREAD, MISSING, ERROR) by portal software — file one issue per group; ownerOnly: logins and blocking sites, the owner’s (not issues)',
        mine: await outcomeGroups(mineAcct),
        allOwners: await outcomeGroups({ property: { user: { isDemo: false } } }, 14, false),
      },
      silentAccounts: { count: silent.length, sample: sample(silent, 12) },
      unlinkedPaymentsOlderThan14d: unlinked,
      scheduledInstallmentsOverdue: scheduledOverdue,
      placeholders: { zeroPremiumPolicies: zeroPremium, loanBalanceMissing, loanBalanceUntouched },
      clientErrors,
      // Whether anything processes queued jobs (statement fetching, insights,
      // the bookkeeper, autopay). Not 'ok' or 'busy' is a defect to file.
      workers: await workerStatus(),
      // The owners' connectors that kept dropping in the last day, as counts and reasons, and how often the API
      // itself started (a deploy, or a crash): drops that follow a start are the server's, not the computer's.
      connector: await connectionAudit(owners.map(o => o.id)).catch(() => null),
      // The worker's pings that keep the API awake: when it last answered and the stretches it did not, with
      // what it answered (a run of 503s is the server down or restarting over and over). No ping in 25 minutes
      // means nothing keeps it awake and every open waits for it to start — a defect to file.
      apiAwake: await readAwake().catch(() => null),
      // The one-time passes the workers run after a deploy: when each ran and what it changed. A pass
      // missing here never ran (the workers were down, or failed before it) — that is a defect.
      maintenance: Object.fromEntries((await db.appSetting.findMany({
        where: { key: { in: ['text-recheck:v1', 'email-totals:split-v1', 'carried-fees:history-v3', 'carried-fees:history-v4', 'rent-paid-ahead-to-utilities:v1', 'confirmed-payments:dedupe-v1', 'page-saved:mark-v1', 'page-saved:mark-v2', 'page-saved:known-pdf-v1', 'bill-identity:v1', 'bill-identity:v2', 'late-notices:v1', 'late-notices:v2', 'balance-ledger:v1', 'premium-finance-insurance:v1', 'tax-bills:own-year-v1', 'figure-check:last'] } },
        select: { key: true, value: true },
      })).map(r => { let v: unknown = r.value; try { v = JSON.parse(r.value); } catch { /* as stored */ } return [r.key, v]; })),
      queuedFetchesWaiting: await db.syncJob.count({ where: { status: 'PENDING', startedAt: null, createdAt: { lt: new Date(Date.now() - 10 * 60_000) }, utilityAccountId: { in: (await db.utilityAccount.findMany({ where: mineAcct, select: { id: true } })).map(a => a.id) } } }),
    });
  } catch (err) { next(err); }
});

export default router;
