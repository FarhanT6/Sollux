import { Router } from 'express';
import { downPaymentDue, planInstallments } from '../lib/planDownPayment';
import { recheckAccountNotices } from '../services/noticeTracker';
import { nextBillExpected } from '../services/nextFetch';
import { websiteFor, isLookupPage, isLookupAccount, lookupStartFor } from '../lib/providerDirectory';
import { allocateAccountPayments } from '../lib/paymentAllocation';
import { submitPortalCode } from '../scrapers/portalAgent';
import { z } from 'zod';
import { db } from '../config/db';
import { PREMIUM_FINANCE_COMPANIES } from '../services/pdfImportService';
import { attachDbUser } from '../middleware/requireAuth';
import { encryptOptional, decryptOptional } from '../crypto/encrypt';
import { scrapeQueue } from '../workers/queues';
import { syncLoanFromComponents } from '../services/loanComponents';
import { markEscrowedStatements, unmarkEscrowedStatements } from '../services/escrow';
import { dropStatementTwins } from '../services/statementPaymentTwins';
import { reviewAutopay } from '../services/autopay';
import { syncRunStatus, CUT_OFF_MS } from '../lib/syncRun';
import { laddersFor } from '../services/fetchLadder';
import { latestOutcomes } from '../services/fetchOutcomes';
import { billMonthsFor, withBillMonth } from '../services/billMonths';

const router = Router();
router.use(attachDbUser);

// Keeps an INSURANCE-category utility account's linked InsurancePolicy (shown
// under Portfolio → Insurance) in sync: carrier name, policy number (from the
// utility account's "Account number" field — that's the policy number for an
// insurance account), policy type, and active status flow from the utility
// account here; premium/dates/documents stay editable only on the policy
// itself. Called after every utility create/update so adding, renaming, or
// (de)activating an insurance account under Utilities is reflected on the
// Portfolio side without the user re-entering it there.
// A policy's premium frequency and the account's billing cadence describe the
// same fact from two sides, so keep them agreed rather than letting a user set
// "annual" in one place and "monthly" in the other. Only the three cadences
// the policy can express map across; TERM/ONE_TIME/IRREGULAR have no
// equivalent and leave the policy's own value alone.
const CADENCE_TO_PREMIUM_FREQUENCY: Record<string, 'MONTHLY' | 'ANNUAL' | 'SEMI_ANNUAL'> = {
  MONTHLY: 'MONTHLY',
  ANNUAL: 'ANNUAL',
  SEMI_ANNUAL: 'SEMI_ANNUAL',
};

async function syncInsurancePolicyForUtility(
  account: {
    id: string; propertyId: string; providerName: string; category: string; isActive: boolean;
    billingCadence?: string | null; expectedAmount?: any;
  },
  opts: { policyNumber?: string; policyType?: string } = {},
) {
  if (account.category !== 'INSURANCE') {
    // No longer an insurance account — unlink any existing policy but keep
    // it (and its real premium/date data) intact for manual management.
    await db.insurancePolicy.updateMany({
      where: { utilityAccountId: account.id },
      data: { utilityAccountId: null },
    });
    return;
  }

  const frequency = account.billingCadence
    ? CADENCE_TO_PREMIUM_FREQUENCY[account.billingCadence]
    : undefined;
  // A premium finance company's account number is its agreement's, never the policy's.
  if (PREMIUM_FINANCE_COMPANIES.test(account.providerName)) opts = { ...opts, policyNumber: undefined };

  const existing = await db.insurancePolicy.findUnique({ where: { utilityAccountId: account.id } });
  if (existing) {
    await db.insurancePolicy.update({
      where: { id: existing.id },
      data: {
        carrier: account.providerName,
        isActive: account.isActive,
        ...(opts.policyNumber !== undefined && { policyNumber: opts.policyNumber }),
        ...(opts.policyType !== undefined && { policyType: opts.policyType as any }),
        ...(frequency && { premiumFrequency: frequency }),
        // Only fill a premium the policy doesn't have. A figure entered on the
        // policy itself is the more considered one and must not be overwritten.
        ...(account.expectedAmount != null && Number(existing.premiumAmount) === 0 && {
          premiumAmount: account.expectedAmount,
        }),
      },
    });
  } else {
    await db.insurancePolicy.create({
      data: {
        propertyId: account.propertyId,
        utilityAccountId: account.id,
        carrier: account.providerName,
        policyNumber: opts.policyNumber || null,
        policyType: (opts.policyType as any) || 'PROPERTY',
        premiumAmount: account.expectedAmount ?? 0,
        ...(frequency && { premiumFrequency: frequency }),
        isActive: account.isActive,
      },
    });
  }
}

// The loan an account is escrowed under must be the owner's own.
async function assertEscrowLoanOwned(escrowLoanId: string | null | undefined, userId: string) {
  if (!escrowLoanId) return;
  const loan = await db.loan.findFirst({ where: { id: escrowLoanId, userId }, select: { id: true } });
  if (!loan) { const err: any = new Error('Loan not found'); err.status = 404; throw err; }
}

// Keeps a linked Loan (created via the "Link a loan" flow — see
// PUT /:id/loan below, the "This is also a loan" option on other
// categories, or automatically via the LOAN category below) in sync with
// its utility account's active status, the same way insurance policies
// stay in sync.
async function syncLoanActiveForUtility(account: { id: string; isActive: boolean }) {
  await db.loan.updateMany({
    where: { utilityAccountId: account.id },
    data: { isActive: account.isActive },
  });
}

// Auto-links a LOAN- or CREDIT_CARD-category utility account (auto loan,
// student loan, credit card, etc.) to a Portfolio → Loans entry, the same
// way INSURANCE auto-links to a policy. If an unlinked Loan on this
// property already has a matching lender name (e.g. it was entered
// manually under Portfolio first), link to that one instead of creating a
// duplicate; otherwise create a new one. Switching category away from
// LOAN/CREDIT_CARD unlinks (not deletes) any existing link.
async function syncLoanForUtility(
  account: { id: string; propertyId: string; providerName: string; category: string; isActive: boolean },
  userId: string,
  opts: { loanType?: string } = {},
) {
  if (account.category !== 'LOAN' && account.category !== 'CREDIT_CARD') {
    await db.loan.updateMany({
      where: { utilityAccountId: account.id },
      data: { utilityAccountId: null },
    });
    return;
  }

  const existing = await db.loan.findUnique({ where: { utilityAccountId: account.id } });
  if (existing) {
    await db.loan.update({
      where: { id: existing.id },
      data: {
        lender: account.providerName,
        isActive: account.isActive,
        ...(opts.loanType !== undefined && { loanType: opts.loanType as any }),
      },
    });
    return;
  }

  // Look for an unlinked loan on this property with a matching lender name
  // (e.g. added directly under Portfolio → Loans before this utility
  // account existed) and link to it instead of creating a duplicate.
  const candidate = await db.loan.findFirst({
    where: {
      propertyId: account.propertyId,
      utilityAccountId: null,
      lender: { equals: account.providerName, mode: 'insensitive' },
    },
  });
  if (candidate) {
    await db.loan.update({
      where: { id: candidate.id },
      data: { utilityAccountId: account.id, isActive: account.isActive },
    });
    return;
  }

  await db.loan.create({
    data: {
      userId,
      propertyId: account.propertyId,
      utilityAccountId: account.id,
      lender: account.providerName,
      loanType: (opts.loanType as any) || (account.category === 'CREDIT_CARD' ? 'CREDIT_LINE' : 'OTHER'),
      isActive: account.isActive,
      isPersonal: false,
    },
  });
}

/**
 * A meter can only serve a unit of the property it belongs to. Without this a
 * unit id from another property would be accepted and the meter would show up
 * labelled with a unit that isn't there.
 */
async function assertUnitBelongsToProperty(unitId: string | null | undefined, propertyId: string) {
  if (!unitId) return;
  const unit = await db.unit.findFirst({ where: { id: unitId, propertyId }, select: { id: true } });
  if (!unit) {
    const err: any = new Error('That unit belongs to a different property.');
    err.status = 400;
    throw err;
  }
}

/**
 * How a lookup account (bills found without signing in) is looked up: the
 * page, and what it asks for beside the account number — a customer ID
 * (Tyler Munis self service) or the name on the bill (InvoiceCloud).
 */
function lookupInfo(a: Parameters<typeof isLookupAccount>[0]): { lookupPage: boolean; lookupKind: 'customer' | 'name' | 'zip' | null; lookupUrl: string | null } {
  if (!isLookupAccount(a)) return { lookupPage: false, lookupKind: null, lookupUrl: null };
  const url = a.usernameEnc ? websiteFor(a)?.url ?? null : lookupStartFor(a);
  // The FAIR Plan's make-payment page finds a policy by its number and the mailing ZIP.
  const kind = /cfpnet\.com/i.test(url ?? '') ? 'zip' : a.lookupCustomerId || /munisselfservice\.com/i.test(url ?? '') ? 'customer' : 'name';
  return { lookupPage: true, lookupKind: kind, lookupUrl: url };
}

const UtilitySchema = z.object({
  propertyId: z.string(),
  providerName: z.string().min(1),
  providerSlug: z.string().min(1),
  accountNumber: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  loginUrl: z.union([z.string().url(), z.literal('')]).optional().transform(v => v === '' ? null : v),
  lookupName: z.string().max(120).nullable().optional().transform(v => (v == null ? v : v.trim() || null)),
  lookupCustomerId: z.string().max(60).nullable().optional().transform(v => (v == null ? v : v.trim() || null)),
  // The mailing ZIP a lookup page asks for (California FAIR Plan); the property's when not set.
  lookupZip: z.string().max(10).nullable().optional().transform(v => (v == null ? v : v.trim() || null))
    .refine(v => v == null || /^\d{5}(-\d{4})?$/.test(v), 'Enter a 5-digit ZIP code'),
  category: z.enum(['ELECTRIC', 'GAS', 'WATER', 'SEWER', 'TRASH', 'SOLAR',
    'INTERNET', 'PHONE', 'INSURANCE', 'HOA', 'TAXES', 'LOAN', 'CREDIT_CARD', 'OTHER']),
  notes: z.string().optional(),
  isActive: z.boolean().optional(),
  // Fetching turned back on for an active account (it is turned off with the account when it is deactivated).
  syncEnabled: z.boolean().optional(),
  // Which unit this meter serves. Empty string clears the link — a plain
  // `undefined` can't, and a meter does get reassigned.
  unitId: z.string().nullable().optional().transform(v => v === '' ? null : v),
  serviceLabel: z.string().optional().transform(v => v === '' ? null : v),
  // How often this account bills, and what one bill looks like. Needed for
  // anything that costs a month: an annual premium is not a monthly expense.
  billingCadence: z.enum(['MONTHLY','BIMONTHLY','QUARTERLY','SEMI_ANNUAL','ANNUAL','TERM','ONE_TIME','IRREGULAR']).optional(),
  // Payment rules you know and the statements do not state. These override
  // what billing history infers — see paymentPriority.ts.
  graceDays: z.number().int().min(0).max(365).nullable().optional(),
  lateFeeFixed: z.number().nonnegative().nullable().optional(),
  lateFeePercent: z.number().min(0).max(100).nullable().optional(),
  shutoffAfterDays: z.number().int().min(0).max(730).nullable().optional(),
  paymentRuleNotes: z.string().nullable().optional(),
  // Paid by the lender from the mortgage escrow (home insurance, property
  // tax): the loan that carries it. Null clears it.
  escrowLoanId: z.string().nullable().optional().transform(v => v === '' ? null : v),
  // The share of each mortgage payment that goes toward this account.
  escrowMonthlyAmount: z.number().nonnegative().nullable().optional(),
  // Net-metering (solar) account with an annual true-up. Set on import when
  // a bill shows a net-metering summary; editable by hand.
  hasTrueUp: z.boolean().optional(),
  trueUpDate: z.union([z.string(), z.null()]).optional().transform(v => (v === undefined ? undefined : v ? new Date(v) : null)),
  termMonths: z.number().int().positive().max(600).optional(),
  expectedAmount: z.number().nonnegative().optional(),
  // Only relevant when category is INSURANCE — passed through to the linked
  // InsurancePolicy's policyType, not stored on the utility account itself.
  insuranceType: z.enum(['PROPERTY', 'AUTO', 'RENTERS', 'LIABILITY', 'FLOOD', 'UMBRELLA', 'HEALTH', 'DENTAL', 'VISION', 'LIFE', 'BUSINESS', 'OTHER']).optional(),
  // Only relevant when category is LOAN — passed through to the linked
  // Loan's loanType, not stored on the utility account itself.
  loanType: z.enum(['MORTGAGE', 'HELOC', 'AUTO', 'PERSONAL', 'STUDENT', 'INSTALLMENT_PLAN',
    'CREDIT_LINE', 'SELLER_FINANCING', 'DSCR', 'COMMERCIAL', 'HARD_MONEY', 'OTHER']).optional(),
});

// GET /api/utilities?propertyId=xxx
router.get('/', async (req, res, next) => {
  try {
    const { propertyId } = req.query;

    // Verify property belongs to user
    const where: any = {};
    // ?personal=1: only the owner's personal bills (the Bills page's Personal section).
    if (req.query.personal === '1') where.isPersonal = true;
    if (propertyId) {
      const property = await db.property.findFirst({
        where: { id: String(propertyId), userId: req.dbUserId! },
      });
      if (!property) return res.status(404).json({ error: 'Property not found' });
      where.propertyId = String(propertyId);
    } else {
      // All utilities across all user properties
      const userProperties = await db.property.findMany({
        where: { userId: req.dbUserId! },
        select: { id: true },
      });
      where.propertyId = { in: userProperties.map(p => p.id) };
    }

    const accounts = await db.utilityAccount.findMany({
      where,
      include: {
        statements: { orderBy: { statementDate: 'desc' }, take: 1 },
        payments: { orderBy: { paymentDate: 'desc' }, take: 1 },
        unit: { select: { id: true, unitLabel: true } },
        property: { select: { id: true, address: true, nickname: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Never return encrypted credential fields
    const sanitized = accounts.map(({ accountNumberEnc, usernameEnc, passwordEnc, mfaCodeEnc, ...rest }) => ({
      ...rest,
      hasCredentials: !!usernameEnc,
    }));
    res.json(sanitized);
  } catch (err) {
    next(err);
  }
});

// POST /api/utilities/personal { ids, personal } — move accounts to Personal
// (the owner's own bills, left out of the property's costs) or back. They keep
// their property for the address, fetching and payments.
router.post('/personal', async (req, res, next) => {
  try {
    const { ids, personal } = z.object({ ids: z.array(z.string()).min(1).max(200), personal: z.boolean() }).parse(req.body);
    const r = await db.utilityAccount.updateMany({ where: { id: { in: ids }, property: { userId: req.dbUserId! } }, data: { isPersonal: personal } });
    res.json({ moved: r.count });
  } catch (err) { next(err); }
});

// POST /api/utilities — add new account (encrypts credentials)
router.post('/', async (req, res, next) => {
  try {
    const { propertyId, username, password, accountNumber, insuranceType, loanType, ...rest } = UtilitySchema.parse(req.body);

    // Verify property belongs to user
    const property = await db.property.findFirst({
      where: { id: propertyId, userId: req.dbUserId! },
    });
    if (!property) return res.status(403).json({ error: 'Property not found' });

    await assertUnitBelongsToProperty(rest.unitId, propertyId);
    await assertEscrowLoanOwned(rest.escrowLoanId, req.dbUserId!);

    // A property can legitimately hold two accounts with the same provider and
    // category — two water meters, a second trash bin — so the guard is the
    // account number, not the provider. Same provider, same category, same
    // number is the same account, and creating it again is a double submit
    // (or a client retrying a request that failed after the write landed).
    if (accountNumber) {
      const duplicate = await db.utilityAccount.findFirst({
        where: {
          propertyId,
          providerSlug: rest.providerSlug,
          category: rest.category,
          accountNumber: `****${accountNumber.slice(-4)}`,
        },
        select: { id: true, providerName: true },
      });
      if (duplicate) {
        return res.status(409).json({
          error: `${duplicate.providerName} with that account number is already connected to this property.`,
          existingId: duplicate.id,
        });
      }
    }

    const account = await db.utilityAccount.create({
      data: {
        propertyId,
        ...rest,
        // Store only last 4 of account number for display
        accountNumber: accountNumber ? `****${accountNumber.slice(-4)}` : null,
        accountNumberEnc: encryptOptional(accountNumber),
        usernameEnc: encryptOptional(username),
        passwordEnc: encryptOptional(password),
      },
    });

    await syncInsurancePolicyForUtility(account, { policyNumber: accountNumber, policyType: insuranceType });
    await syncLoanForUtility(account, req.dbUserId!, { loanType });

    // Queue an initial scrape, but never let that failure undo the request.
    // The account is already created; if Redis is unreachable or over quota,
    // enqueueing throws and the client sees "Internal server error" for an
    // account that exists — so retrying creates a duplicate. A missed initial
    // sync is recoverable from the Sync button; a phantom failure is not.
    try {
      // A Gmail-read account has no portal; its bills arrive with the mail.
      if (account.providerSlug !== 'gmail-fallback' || account.usernameEnc) await scrapeQueue.add('scrape', { utilityAccountId: account.id }, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 120000 },
      });
    } catch (err) {
      console.error('[Utilities] Account created but initial scrape could not be queued:', err instanceof Error ? err.message : err);
    }

    res.status(201).json(account);
  } catch (err) {
    next(err);
  }
});

// GET /api/utilities/:id — single utility account detail
router.get('/:id', async (req, res, next) => {
  try {
    // A bill's "Payments Received" copy of a payment the owner logged by hand goes (statementPaymentTwins.ts).
    const own = await db.utilityAccount.findFirst({ where: { id: req.params.id, property: { userId: req.dbUserId! } }, select: { id: true } });
    if (own) await dropStatementTwins(own.id).catch(() => {});
    // On autopay: a bill whose autopay day has come is recorded paid before the page shows it (services/autopay.ts),
    // and each one it leaves is said with why, so the page can say why a bill on autopay reads unpaid.
    const autopaySkipped = own ? (await reviewAutopay(own.id).catch(err => {
      console.warn('[Autopay] account page:', err instanceof Error ? err.message : err);
      return { lines: [], skipped: [] };
    })).skipped.filter(k => k.reason !== 'covered' && k.reason !== 'marked-paid') : [];
    // A payment arrangement the provider may have cancelled (an installment missed, a shut-off notice since): marked
    // when a notice said so, else asked about once (services/planCheck.ts) — before the plan is read for the page.
    const planChecks = own ? await import('../services/planCheck') : null;
    if (own) await planChecks!.settlePlanCheck(own.id).catch(() => null);
    const account = await db.utilityAccount.findFirst({
      where: { id: req.params.id, property: { userId: req.dbUserId! } },
      include: {
        property: { select: { id: true, address: true, nickname: true, city: true, state: true } },
        unit: { select: { id: true, unitLabel: true } },
        // Was capped at 84 (seven years of monthly bills), which silently
        // truncated a longer history — and the page's totals are computed from
        // this array, so the stat cards were wrong too, not just the list.
        // A decade of monthly bills is ~120 rows; this is a sanity guard, not
        // a display limit.
        statements: { orderBy: { statementDate: 'desc' }, take: 600 },
        payments: {
          orderBy: { paymentDate: 'desc' }, take: 200,
          include: {
            statement: { select: { id: true, statementDate: true, billingPeriodEnd: true, amountDue: true } },
            bankAccount: { select: { id: true, name: true, bank: true, last4: true } },
          },
        },
        loan: { include: { components: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] } } },
        escrowLoan: { select: { id: true, lender: true, loanType: true, monthlyPayment: true, escrowAmount: true } },
        autopayBankAccount: { select: { id: true, name: true, last4: true } },
        // Credits the provider promised (services/promisedCredits.ts): pending ones come off Owed now.
        promisedCredits: { orderBy: [{ promisedOn: 'desc' }, { createdAt: 'desc' }] },
      },
    });
    if (!account) return res.status(404).json({ error: 'Not found' });
    const { accountNumberEnc, usernameEnc, passwordEnc, mfaCodeEnc, ...rest } = account;
    // Where each payment went (fees, past due, installment, current) — the same
    // breakdown /api/payments gives. The account page lists these payments, and
    // without it a late fee a payment covered ("incl. $6.07 late fee") was not shown.
    const breakdowns = allocateAccountPayments(
      account.statements.filter(s => !s.isDownPayment).map(s => ({ id: s.id, utilityAccountId: s.utilityAccountId, statementDate: s.statementDate, billingPeriodEnd: s.billingPeriodEnd, amountDue: s.amountDue, pastDueCarried: s.pastDueCarried, penaltiesFees: s.penaltiesFees, paymentPlanAmount: s.paymentPlanAmount })),
      account.payments.map(p => ({ id: p.id, utilityAccountId: p.utilityAccountId, paymentDate: p.paymentDate, amount: p.amount, feeAmount: p.feeAmount, status: p.status, statementId: p.statementId, lateFeeAdded: p.lateFeeAdded, feesAddedJson: p.feesAddedJson })),
    );
    // Each bill's month (the month billed, two in one month told apart), on the bills and on the bill each payment was for.
    const { of: monthOf } = await billMonthsFor([account.id]);
    const payments = rest.payments.map(p => ({ ...p, breakdown: breakdowns.get(p.id) ?? null, ...((p as any).statement ? { statement: withBillMonth((p as any).statement, monthOf) } : {}) }));
    (rest as any).statements = rest.statements.map(s => withBillMonth(s, monthOf));
    // The provider's website: the address the owner saved or a bill printed,
    // else the provider directory's.
    // When the schedule fetches next: the day its bills usually come out (services/nextFetch.ts).
    const next = await nextBillExpected(account.id, account.billingCadence, account.termMonths).catch(() => null);
    const nextFetch = next?.on ? { on: next.on.toISOString().slice(0, 10), cycleDays: next.cycleDays, learned: next.learned } : null;
    // How its bills come in and what to fall back on (services/fetchLadder.ts), with the last fetch's outcome.
    const fetchLadder = (await laddersFor(req.dbUserId!, [account.id]).catch(() => new Map())).get(account.id) ?? null;
    const lastOutcome = (await latestOutcomes([account.id]).catch(() => new Map())).get(account.id) ?? null;
    const planCheck = planChecks ? await planChecks.planCheckFor(account.id).catch(() => null) : null;
    res.json({ ...rest, payments, hasCredentials: !!usernameEnc, website: websiteFor(account), ...lookupInfo({ ...account, usernameEnc }), nextFetch, fetchLadder, lastOutcome, planCheck, autopaySkipped });
  } catch (err) { next(err); }
});

// GET /api/utilities/:id/account-number — decrypt and reveal the full
// account number on explicit user request (not included in normal list/
// detail responses, which only carry the masked "****1234" display value).
router.get('/:id/account-number', async (req, res, next) => {
  try {
    const account = await db.utilityAccount.findFirst({
      where: { id: req.params.id, property: { userId: req.dbUserId! } },
      select: { accountNumberEnc: true },
    });
    if (!account) return res.status(404).json({ error: 'Not found' });
    res.json({ accountNumber: decryptOptional(account.accountNumberEnc) });
  } catch (err) { next(err); }
});

// GET /api/utilities/:id/username — decrypted login username, fetched by the
// Edit form on open so it's always visible there (lower-sensitivity than the
// password, so no explicit reveal click needed).
router.get('/:id/username', async (req, res, next) => {
  try {
    const account = await db.utilityAccount.findFirst({
      where: { id: req.params.id, property: { userId: req.dbUserId! } },
      select: { usernameEnc: true },
    });
    if (!account) return res.status(404).json({ error: 'Not found' });
    res.json({ username: decryptOptional(account.usernameEnc) });
  } catch (err) { next(err); }
});

// GET /api/utilities/:id/password — decrypt and reveal the login password on
// explicit user request only (never included in normal responses or
// auto-fetched, unlike the username above).
router.get('/:id/password', async (req, res, next) => {
  try {
    const account = await db.utilityAccount.findFirst({
      where: { id: req.params.id, property: { userId: req.dbUserId! } },
      select: { passwordEnc: true },
    });
    if (!account) return res.status(404).json({ error: 'Not found' });
    res.json({ password: decryptOptional(account.passwordEnc) });
  } catch (err) { next(err); }
});

// POST /api/utilities/:id/sync — trigger manual scrape
router.post('/:id/sync', async (req, res, next) => {
  try {
    const account = await db.utilityAccount.findFirst({
      where: {
        id: req.params.id,
        property: { userId: req.dbUserId! },
      },
    });
    if (!account) return res.status(404).json({ error: 'Utility account not found' });

    // A Gmail-read account with no portal login has nothing to sync: its
    // bills come with the mail. With a login, the portal agent fetches the
    // statements themselves.
    if (account.providerSlug === 'gmail-fallback' && !account.usernameEnc) {
      return res.json({ message: 'Add your portal login (Edit on the account) and Sollux will fetch the statements from the provider\'s website. Until then, bills come from your Gmail.' });
    }
    if (!account.usernameEnc && !isLookupAccount(account)) {
      // Mark as failed immediately with a clear message rather than queuing a job that will fail
      await db.utilityAccount.update({
        where: { id: account.id },
        data: {
          lastSyncStatus: 'FAILED',
          lastSyncError: 'No credentials — open Edit to add your username and password for this provider.',
        },
      });
      return res.json({ message: 'No credentials set up' });
    }

    // One run at a time: a press while one is going follows that one (a second would fight it over the login).
    const going = await db.syncJob.findFirst({
      where: { utilityAccountId: account.id, status: 'PENDING', createdAt: { gte: new Date(Date.now() - CUT_OFF_MS) } },
      orderBy: { createdAt: 'desc' }, select: { id: true },
    });
    if (going) return res.json({ jobId: going.id, syncJobId: going.id, already: true, message: 'A fetch is already running for this account.' });
    // The run exists from the moment Sync is pressed, so the page shows "queued" at once and follows it to the
    // end — it used to look for the account's own status two seconds later, find the last run's, and stop.
    const run = await db.syncJob.create({ data: { utilityAccountId: account.id, status: 'PENDING', progress: 'Queued — waiting for the background worker' } });
    const job = await scrapeQueue.add('scrape', { utilityAccountId: account.id, manual: true, syncJobId: run.id }, {
      // Someone is waiting on this one: the front of the queue, not behind scheduled work.
      lifo: true,
      attempts: 3,
      backoff: { type: 'exponential', delay: 120000 },
    });

    res.json({ jobId: job.id, syncJobId: run.id, message: 'Sync queued' });
  } catch (err) {
    next(err);
  }
});

// GET /api/utilities/:id/sync-status — where the account's latest fetch stands (lib/syncRun.ts), and a
// code the site is waiting for: light enough to poll every couple of seconds while Sync runs.
router.get('/:id/sync-status', async (req, res, next) => {
  try {
    const a = await db.utilityAccount.findFirst({
      where: { id: req.params.id, property: { userId: req.dbUserId! } },
      select: { id: true, lastSyncStatus: true, lastSyncError: true, lastSyncedAt: true, mfaPrompt: true, mfaRequestedAt: true },
    });
    if (!a) return res.status(404).json({ error: 'Not found' });
    // A run under way wins over a newer press still waiting behind it.
    const running = await db.syncJob.findFirst({ where: { utilityAccountId: a.id, status: 'PENDING', startedAt: { not: null, gte: new Date(Date.now() - CUT_OFF_MS) } }, orderBy: { startedAt: 'desc' } });
    const last = running ?? await db.syncJob.findFirst({ where: { utilityAccountId: a.id }, orderBy: { createdAt: 'desc' } });
    res.json({ run: last ? syncRunStatus(last) : null, lastSyncStatus: a.lastSyncStatus, lastSyncError: a.lastSyncError, lastSyncedAt: a.lastSyncedAt, mfaPrompt: a.mfaPrompt, mfaRequestedAt: a.mfaRequestedAt });
  } catch (err) { next(err); }
});

// POST /api/utilities/:id/cancel-fetch — stop a fetch that is queued or running.
// The worker checks every few seconds and closes the browser; one still in
// the queue is taken off it. (Cancelling a deploy on Render does not do this:
// the running worker keeps going until the new one replaces it.)
router.post('/:id/cancel-fetch', async (req, res, next) => {
  try {
    const account = await db.utilityAccount.findFirst({ where: { id: req.params.id, property: { userId: req.dbUserId! } }, select: { id: true } });
    if (!account) return res.status(404).json({ error: 'Utility account not found' });
    const why = 'Cancelled by you.';
    const { count } = await db.syncJob.updateMany({ where: { utilityAccountId: account.id, status: 'PENDING' }, data: { status: 'FAILED', completedAt: new Date(), error: why, progress: null } });
    await db.utilityAccount.update({ where: { id: account.id }, data: { lastSyncStatus: 'FAILED', lastSyncError: why, mfaPrompt: null, mfaRequestedAt: null, mfaCodeEnc: null } });
    try {
      const queued = await scrapeQueue.getJobs(['waiting', 'prioritized', 'delayed', 'paused'], 0, 500);
      await Promise.all(queued.filter(j => j.data?.utilityAccountId === account.id).map(j => j.remove().catch(() => {})));
    } catch { /* Redis unreachable: the worker skips a cancelled job when it gets to it */ }
    res.json({ cancelled: count });
  } catch (err) { next(err); }
});

// PATCH /api/utilities/:id
router.patch('/:id', async (req, res, next) => {
  try {
    const { username, password, accountNumber, insuranceType, loanType, ...rest } = UtilitySchema.partial().parse(req.body);

    const existing = await db.utilityAccount.findFirst({
      where: { id: req.params.id, property: { userId: req.dbUserId! } },
    });
    if (!existing) return res.status(404).json({ error: 'Utility account not found' });

    await assertUnitBelongsToProperty(rest.unitId, existing.propertyId);
    await assertEscrowLoanOwned(rest.escrowLoanId, req.dbUserId!);

    const updated = await db.utilityAccount.update({
      where: { id: req.params.id },
      data: {
        ...rest,
        ...(accountNumber !== undefined && {
          accountNumber: `****${accountNumber.slice(-4)}`,
          accountNumberEnc: encryptOptional(accountNumber),
        }),
        ...(username !== undefined && { usernameEnc: encryptOptional(username) }),
        ...(password !== undefined && { passwordEnc: encryptOptional(password) }),
        // Deactivating pauses the auto-scraper too (no point syncing an account
        // you've marked as no longer in use); reactivating resumes it.
        ...(rest.isActive === false && { syncEnabled: false }),
        ...(rest.isActive === true && { syncEnabled: true }),
      },
    });
    // A new website is a new route: the saved one (a recipe recorded from the
    // old start page — City of Imperial's sign-in) would take the agent back there.
    if ('loginUrl' in rest && (rest.loginUrl ?? null) !== (existing.loginUrl ?? null)) {
      await db.portalRecipe.deleteMany({ where: { key: `acct:${existing.id}` } }).catch(() => {});
    }

    await syncInsurancePolicyForUtility(updated, { policyNumber: accountNumber, policyType: insuranceType });
    await syncLoanForUtility(updated, req.dbUserId!, { loanType });
    await syncLoanActiveForUtility(updated);
    if (rest.escrowLoanId !== undefined) {
      if (updated.escrowLoanId) await markEscrowedStatements(updated.id);
      else if (existing.escrowLoanId) await unmarkEscrowedStatements(updated.id);
    }

    const { accountNumberEnc, usernameEnc, passwordEnc, mfaCodeEnc, ...sanitized } = updated;
    res.json(sanitized);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/utilities/:id
router.delete('/:id', async (req, res, next) => {
  try {
    const existing = await db.utilityAccount.findFirst({
      where: { id: req.params.id, property: { userId: req.dbUserId! } },
    });
    if (!existing) return res.status(404).json({ error: 'Not found' });

    await db.utilityAccount.delete({ where: { id: req.params.id } });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// ─── PAYMENT PLAN ROUTES ─────────────────────────────────

const PaymentPlanSchema = z.object({
  totalAmount:    z.number().positive(),
  monthlyAmount:  z.number().positive(),
  // Charged with each installment; paid every month, never off the balance.
  installmentFee: z.number().min(0).optional().nullable(),
  // Paid up front; off the balance from the start — unless it is due on a date and not paid yet.
  downPayment:    z.number().min(0).optional().nullable(),
  // When the down payment is due (YYYY-MM-DD), and whether it has been paid already.
  downPaymentDue: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional().nullable(),
  downPaymentPaid: z.boolean().optional(),
  startDate:      z.string(),        // ISO date string
  description:    z.string().optional(),
  // Installments already made before the plan was entered here, so the
  // remaining balance starts where the arrangement actually stands.
  installmentsMade: z.number().int().min(0).optional(),
  // Where the leftover goes when the amount is not a whole number of installments (lib/planDownPayment.ts planInstallments).
  remainderOn: z.string().regex(/^(LAST|FIRST|OWN|\d{1,3})$/).optional().nullable(),
});

/** Verify the utility account belongs to the requesting user. */
async function requireOwnedAccount(accountId: string, userId: string) {
  return db.utilityAccount.findFirst({
    where: { id: accountId, property: { userId } },
  });
}

// GET /api/utilities/:id/payment-plan
router.get('/:id/payment-plan', async (req, res, next) => {
  try {
    const account = await requireOwnedAccount(req.params.id, req.dbUserId!);
    if (!account) return res.status(404).json({ error: 'Not found' });

    // Most accounts have no payment plan, and that is the normal case rather
    // than an error. Answering 404 made every utility page log a failed request
    // to the console, which buries the failures that do matter.
    const plan = await db.paymentPlan.findUnique({ where: { utilityAccountId: req.params.id } });
    res.json(plan ?? null);
  } catch (err) { next(err); }
});

// POST /api/utilities/:id/payment-plan  — create or replace
router.post('/:id/payment-plan', async (req, res, next) => {
  try {
    const account = await requireOwnedAccount(req.params.id, req.dbUserId!);
    if (!account) return res.status(404).json({ error: 'Not found' });

    const body = PaymentPlanSchema.parse(req.body);
    const existing = await db.paymentPlan.findUnique({ where: { utilityAccountId: req.params.id } });
    // A down payment due on a date and not paid yet stays on the plan until a payment pays it
    // (services/planApplication.ts); with no due date it was paid when the plan was made, as before.
    const down = body.downPayment ?? 0;
    const downDue = down > 0 && body.downPaymentDue ? new Date(`${body.downPaymentDue.slice(0, 10)}T00:00:00.000Z`) : null;
    const downPaid = down <= 0 || !downDue || body.downPaymentPaid === true;
    // The installments already made, as the schedule has them (the first may carry the leftover).
    const schedule = planInstallments({ totalAmount: body.totalAmount, downPayment: down, monthlyAmount: body.monthlyAmount, remainderOn: body.remainderOn ?? null });
    const madeSum = schedule.slice(0, body.installmentsMade ?? 0).reduce((t, a) => t + a, 0);
    const remaining = Math.max(0, Number((body.totalAmount - (downPaid ? down : 0) - madeSum).toFixed(2)));
    // Marked unpaid again: the payment that had paid it no longer did.
    if (!downPaid && existing?.downPaymentPaymentId) {
      await db.payment.updateMany({ where: { id: existing.downPaymentPaymentId, utilityAccountId: req.params.id }, data: { planApplied: null } });
    }
    const fields = {
      totalAmount:      body.totalAmount,
      remainingBalance: remaining,
      monthlyAmount:    body.monthlyAmount,
      installmentFee:   body.installmentFee ?? null,
      downPayment:      body.downPayment ?? null,
      downPaymentDue:   downDue,
      downPaymentPaidAt: downDue && downPaid ? existing?.downPaymentPaidAt ?? new Date() : null,
      downPaymentPaymentId: downDue && downPaid ? existing?.downPaymentPaymentId ?? null : null,
      startDate:        new Date(body.startDate),
      description:      body.description,
      remainderOn:      body.remainderOn ?? null,
      status:           remaining <= 0 ? 'COMPLETED' as const : 'ACTIVE' as const,
      // Entered or edited: a plan in force (a cancelled one is reinstated from its card, not by editing).
      cancelledAt: null, cancelledBy: null, cancelReason: null,
    };
    const plan = await db.paymentPlan.upsert({
      where: { utilityAccountId: req.params.id },
      create: { utilityAccountId: req.params.id, ...fields },
      update: fields,
    });
    // A shut-off notice the arrangement answers is closed (or opens again when it no longer does).
    await recheckAccountNotices(req.params.id).catch(() => {});
    res.json(plan);
  } catch (err) { next(err); }
});

// POST /api/utilities/:id/payment-plan/still-on — the owner says the arrangement is still in force: the signs that it
// was cancelled (services/planCheck.ts) are not asked about again; new ones are.
router.post('/:id/payment-plan/still-on', async (req, res, next) => {
  try {
    const account = await requireOwnedAccount(req.params.id, req.dbUserId!);
    if (!account) return res.status(404).json({ error: 'Not found' });
    const ok = await (await import('../services/planCheck')).planStillOn(req.params.id);
    res.json({ ok });
  } catch (err) { next(err); }
});

// PATCH /api/utilities/:id/payment-plan  — update fields (including apply a payment)
router.patch('/:id/payment-plan', async (req, res, next) => {
  try {
    const account = await requireOwnedAccount(req.params.id, req.dbUserId!);
    if (!account) return res.status(404).json({ error: 'Not found' });

    const plan = await db.paymentPlan.findUnique({ where: { utilityAccountId: req.params.id } });
    if (!plan) return res.status(404).json({ error: 'No payment plan' });

    const { applyPayment, remainingBalance, status, monthlyAmount, installmentFee, description, downPaymentPaid } = req.body;

    // Ended before it was paid off — the owner stopped it, or the provider cancelled it for missed installments: kept
    // as history, and what it deferred is owed again (the account page and payment priorities read only an active
    // plan). Reinstated: active again.
    const cancel = z.object({ by: z.enum(['OWNER', 'PROVIDER']), reason: z.string().max(300).optional().nullable(), on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable() }).optional().parse(req.body?.cancel);
    if (cancel || req.body?.reinstate === true) {
      const updated = await db.paymentPlan.update({
        where: { utilityAccountId: req.params.id },
        data: cancel
          ? { status: 'CANCELLED', cancelledAt: cancel.on ? new Date(`${cancel.on}T00:00:00.000Z`) : new Date(), cancelledBy: cancel.by, cancelReason: cancel.reason?.trim() || null }
          : { status: Number(plan.remainingBalance) <= 0.005 ? 'COMPLETED' : 'ACTIVE', cancelledAt: null, cancelledBy: null, cancelReason: null },
      });
      await recheckAccountNotices(req.params.id).catch(() => {});
      await (await import('../services/planCheck')).closePlanQuestions(plan.id, cancel ? 'Marked cancelled' : 'Reinstated').catch(() => {});
      return res.json(updated);
    }

    let newRemaining = Number(plan.remainingBalance);
    // The down payment still due, marked paid by hand (a payment not logged here): off the plan from now.
    const down = downPaymentPaid === true ? downPaymentDue(plan) : null;

    if (down) {
      newRemaining = Math.max(0, Number((newRemaining - down.amount).toFixed(2)));
    } else if (typeof applyPayment === 'number' && applyPayment > 0) {
      newRemaining = Math.max(0, newRemaining - applyPayment);
    } else if (typeof remainingBalance === 'number') {
      newRemaining = Math.max(0, remainingBalance);
    }

    const newStatus = newRemaining <= 0 ? 'COMPLETED'
      : (status === 'CANCELLED' ? 'CANCELLED' : plan.status);

    const updated = await db.paymentPlan.update({
      where: { utilityAccountId: req.params.id },
      data: {
        remainingBalance: newRemaining,
        status:           newStatus,
        ...(typeof monthlyAmount === 'number' ? { monthlyAmount } : {}),
        ...(installmentFee !== undefined ? { installmentFee: typeof installmentFee === 'number' ? installmentFee : null } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(down ? { downPaymentPaidAt: new Date() } : {}),
      },
    });
    await recheckAccountNotices(req.params.id).catch(() => {});
    res.json(updated);
  } catch (err) { next(err); }
});

// DELETE /api/utilities/:id/payment-plan
router.delete('/:id/payment-plan', async (req, res, next) => {
  try {
    const account = await requireOwnedAccount(req.params.id, req.dbUserId!);
    if (!account) return res.status(404).json({ error: 'Not found' });

    await db.paymentPlan.deleteMany({ where: { utilityAccountId: req.params.id } });
    await recheckAccountNotices(req.params.id).catch(() => {});
    res.status(204).send();
  } catch (err) { next(err); }
});

// PUT /api/utilities/:id/code-from — who gives the website's verification code, set by the owner:
// OWNER (texted, or to an inbox Sollux cannot read: not fetched at night, waits in Needs you when due),
// EMAIL (Sollux reads it from the inbox), or null to let the runs learn it again (portalAgent learnCodeFrom).
router.put('/:id/code-from', async (req, res, next) => {
  try {
    const { codeFrom } = z.object({ codeFrom: z.enum(['OWNER', 'EMAIL']).nullable() }).parse(req.body);
    const acct = await db.utilityAccount.findFirst({ where: { id: req.params.id, property: { userId: req.dbUserId! } }, select: { id: true } });
    if (!acct) return res.status(404).json({ error: 'Account not found' });
    await db.utilityAccount.update({ where: { id: acct.id }, data: { codeFrom, codeFromSetBy: codeFrom ? 'owner' : null } });
    res.json({ codeFrom, codeFromSetBy: codeFrom ? 'owner' : null });
  } catch (err) { next(err); }
});

// POST /api/utilities/:id/recheck — { includeOwnerEdited? }: the account's bills checked against
// their PDFs now with the free readers, and a report of what changed and what was left.
// ─── AUTOPAY ─────────────────────────────────────────────
// The account is on the provider's autopay: each bill due from `since` is recorded paid on its autopay
// date (services/autopay.ts). `preview` says which bills that records now, without saving anything.
const AutopaySchema = z.object({
  autopay: z.boolean(),
  bankAccountId: z.string().nullable().optional(),
  daysBefore: z.number().int().min(0).max(10).optional(),
  since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  preview: z.boolean().optional(),
  /** Bills the owner says autopay paid although they marked them unpaid or deleted the record. */
  force: z.array(z.string()).max(60).optional(),
});
router.put('/:id/autopay', async (req, res, next) => {
  try {
    const body = AutopaySchema.parse(req.body);
    const existing = await db.utilityAccount.findFirst({ where: { id: req.params.id, property: { userId: req.dbUserId! } }, select: { id: true, autopaySince: true } });
    if (!existing) return res.status(404).json({ error: 'Utility account not found' });
    if (body.bankAccountId) {
      const bank = await db.bankAccount.findFirst({ where: { id: body.bankAccountId, userId: req.dbUserId! }, select: { id: true } });
      if (!bank) return res.status(404).json({ error: 'Bank account not found' });
    }
    const today = new Date();
    const since = body.since ? new Date(`${body.since}T00:00:00Z`) : existing.autopaySince ?? new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    const daysBefore = body.daysBefore ?? 0;
    if (body.preview) {
      const r = body.autopay ? await reviewAutopay(existing.id, { dryRun: true, override: { since, daysBefore }, force: body.force }) : { lines: [], skipped: [] };
      return res.json({ recorded: r.lines, skipped: r.skipped });
    }
    await db.utilityAccount.update({
      where: { id: existing.id },
      data: body.autopay
        ? { autopay: true, autopaySince: since, autopayDaysBefore: daysBefore, ...(body.bankAccountId !== undefined ? { autopayBankAccountId: body.bankAccountId } : {}) }
        // Off: what autopay recorded stays — those bills were paid.
        : { autopay: false },
    });
    const r = body.autopay ? await reviewAutopay(existing.id, { force: body.force }) : { lines: [], skipped: [] };
    res.json({ recorded: r.lines, skipped: r.skipped });
  } catch (err) { next(err); }
});

// Credits the provider promised (a charge waived), checked against the next bill (services/promisedCredits.ts).
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).transform(v => new Date(`${v}T00:00:00Z`));
const CreditSchema = z.object({
  amount: z.number().positive().max(1_000_000),
  reason: z.string().trim().min(1).max(200),
  promisedOn: day,
  expectedBy: day.nullable().optional(),
  forStatementId: z.string().nullable().optional(),
  reference: z.string().max(120).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
});
router.get('/:id/credits', async (req, res, next) => {
  try {
    const { listCredits } = await import('../services/promisedCredits');
    res.json(await listCredits(req.dbUserId!, req.params.id));
  } catch (err: any) { if (err?.status) return res.status(err.status).json({ error: err.message }); next(err); }
});
router.post('/:id/credits', async (req, res, next) => {
  try {
    const body = CreditSchema.parse(req.body);
    const { addCredit, listCredits } = await import('../services/promisedCredits');
    await addCredit(req.dbUserId!, req.params.id, body);
    res.status(201).json(await listCredits(req.dbUserId!, req.params.id));
  } catch (err: any) { if (err?.status) return res.status(err.status).json({ error: err.message }); next(err); }
});
router.patch('/:id/credits/:creditId', async (req, res, next) => {
  try {
    const body = CreditSchema.partial().extend({ status: z.enum(['PENDING', 'APPLIED', 'CANCELLED']).optional() }).parse(req.body);
    const { updateCredit, listCredits } = await import('../services/promisedCredits');
    const c = await db.promisedCredit.findFirst({ where: { id: req.params.creditId, utilityAccountId: req.params.id, userId: req.dbUserId! }, select: { id: true } });
    if (!c) return res.status(404).json({ error: 'Credit not found' });
    await updateCredit(req.dbUserId!, c.id, body);
    res.json(await listCredits(req.dbUserId!, req.params.id));
  } catch (err: any) { if (err?.status) return res.status(err.status).json({ error: err.message }); next(err); }
});
router.delete('/:id/credits/:creditId', async (req, res, next) => {
  try {
    const { deleteCredit, listCredits } = await import('../services/promisedCredits');
    const c = await db.promisedCredit.findFirst({ where: { id: req.params.creditId, utilityAccountId: req.params.id, userId: req.dbUserId! }, select: { id: true } });
    if (!c) return res.status(404).json({ error: 'Credit not found' });
    await deleteCredit(req.dbUserId!, c.id);
    res.json(await listCredits(req.dbUserId!, req.params.id));
  } catch (err: any) { if (err?.status) return res.status(err.status).json({ error: err.message }); next(err); }
});

router.post('/:id/recheck', async (req, res, next) => {
  try {
    const { recheckAccount } = await import('../services/accountRecheck');
    const r = await recheckAccount(req.dbUserId!, req.params.id, { includeOwnerEdited: req.body?.includeOwnerEdited === true });
    if (!r) return res.status(404).json({ error: 'Utility account not found' });
    res.json(r);
  } catch (err) { next(err); }
});

// POST /api/utilities/:id/insurer-records/read { files: [{ fileData (base64), filename }], installmentFee? }
// — the insurer's Policy Installments and Payments Made pages read, and the plan to line the
// account up with them; nothing is changed (services/insurerLedger.ts).
router.post('/:id/insurer-records/read', async (req, res, next) => {
  try {
    const { z } = await import('zod');
    const { files, installmentFee } = z.object({
      files: z.array(z.object({ fileData: z.string().min(1), filename: z.string().max(200).default('page.png') })).min(1).max(8),
      installmentFee: z.number().min(0).max(100).optional(),
    }).parse(req.body);
    const bufs = files.map(f => ({ buf: Buffer.from(f.fileData, 'base64'), name: f.filename }));
    if (bufs.reduce((s, f) => s + f.buf.length, 0) > 20 * 1024 * 1024) return res.status(400).json({ error: 'Those files are over 20 MB together — send fewer or smaller screenshots.' });
    const { detectContentType } = await import('../services/s3Service');
    for (const f of bufs) if (!/^(application\/pdf|image\/)/.test(detectContentType(f.buf, f.name))) return res.status(400).json({ error: `${f.name}: send screenshots or a PDF of the insurer's pages.` });
    const ledger = await import('../services/insurerLedger');
    const read = await ledger.readInsurerLedger(bufs);
    const plan = await ledger.planLineUp(req.dbUserId!, req.params.id, read, { installmentFee });
    if (!plan) return res.status(404).json({ error: 'Utility account not found' });
    res.json({ read, plan });
  } catch (err: any) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// POST /api/utilities/:id/insurer-records/plan { read, installmentFee } — the plan again (a fee changed), nothing read or changed.
// POST /api/utilities/:id/insurer-records/apply { read, installmentFee } — the account lined up with the records.
const LedgerBody = async (body: unknown) => {
  const { z } = await import('zod');
  const row = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), amount: z.number() });
  return z.object({
    read: z.object({
      policyNumber: z.string().nullable(),
      installments: z.array(row.extend({ label: z.string().max(60) })).min(1).max(60),
      fees: z.array(row.extend({ label: z.string().max(60) })).max(60),
      payments: z.array(row.extend({ status: z.string().max(30).nullable() })).max(80),
    }),
    installmentFee: z.number().min(0).max(100).optional(),
  }).parse(body);
};
router.post('/:id/insurer-records/plan', async (req, res, next) => {
  try {
    const { read, installmentFee } = await LedgerBody(req.body);
    const plan = await (await import('../services/insurerLedger')).planLineUp(req.dbUserId!, req.params.id, read, { installmentFee });
    if (!plan) return res.status(404).json({ error: 'Utility account not found' });
    res.json({ plan });
  } catch (err: any) { if (err?.status) return res.status(err.status).json({ error: err.message }); next(err); }
});
router.post('/:id/insurer-records/apply', async (req, res, next) => {
  try {
    const { read, installmentFee } = await LedgerBody(req.body);
    const account = await db.utilityAccount.findFirst({ where: { id: req.params.id, property: { userId: req.dbUserId! } }, select: { providerName: true } });
    if (!account) return res.status(404).json({ error: 'Utility account not found' });
    const r = await (await import('../services/insurerLedger')).applyLineUp(req.dbUserId!, req.params.id, read, { installmentFee, insurer: account.providerName });
    res.json(r);
  } catch (err: any) { if (err?.status) return res.status(err.status).json({ error: err.message }); next(err); }
});

// POST /api/utilities/:id/provider-activity { files?: [{ fileData (base64), filename }], text?, owedNow? } — the
// provider's account activity page read (one model call) and set against the bills and payments on file: a payment
// put on a newer charge or not credited, a fee after it, payments either side lacks, and what each says is open
// (services/providerActivity.ts). A payment on the wrong charge or not credited alerts the owner and makes a to-do.
router.post('/:id/provider-activity', async (req, res, next) => {
  try {
    const { z } = await import('zod');
    const { files, text, owedNow } = z.object({
      files: z.array(z.object({ fileData: z.string().min(1), filename: z.string().max(200).default('page.png') })).max(8).default([]),
      text: z.string().max(60_000).optional(),
      owedNow: z.number().nullable().optional(),
    }).parse(req.body);
    if (!files.length && !text?.trim()) return res.status(400).json({ error: 'Upload the account activity page, or paste it.' });
    const account = await db.utilityAccount.findFirst({ where: { id: req.params.id, property: { userId: req.dbUserId! } }, select: { providerName: true } });
    if (!account) return res.status(404).json({ error: 'Utility account not found' });
    const bufs = files.map(f => ({ buf: Buffer.from(f.fileData, 'base64'), name: f.filename }));
    if (bufs.reduce((s, f) => s + f.buf.length, 0) > 20 * 1024 * 1024) return res.status(400).json({ error: 'Those files are over 20 MB together — send fewer or smaller screenshots.' });
    const { detectContentType } = await import('../services/s3Service');
    for (const f of bufs) if (!/^(application\/pdf|image\/)/.test(detectContentType(f.buf, f.name))) return res.status(400).json({ error: `${f.name}: send screenshots or a PDF of the page.` });
    const svc = await import('../services/providerActivity');
    const activity = await svc.readProviderActivity(account.providerName, { files: bufs, text });
    const result = await svc.checkProviderActivity(req.dbUserId!, req.params.id, activity, { owedNow: owedNow ?? null });
    res.json({ activity, ...result });
  } catch (err: any) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// ── Loan linked to this utility account ──────────────────────────────────────

// PUT /api/utilities/:id/loan  — create or update the linked loan
router.put('/:id/loan', async (req, res, next) => {
  try {
    const account = await requireOwnedAccount(req.params.id, req.dbUserId!);
    if (!account) return res.status(404).json({ error: 'Not found' });

    const {
      loanType, lender, accountLast4, originalAmount, downPayment, interestRate,
      originationDate, maturityDate, monthlyPayment, currentBalance, notes,
    } = req.body;

    const existing = await db.loan.findUnique({ where: { utilityAccountId: req.params.id } });

    if (existing) {
      const updated = await db.loan.update({
        where: { id: existing.id },
        data: {
          loanType:       loanType       ?? existing.loanType,
          lender:         lender         ?? existing.lender,
          accountLast4:   accountLast4   ?? existing.accountLast4,
          originalAmount: originalAmount != null ? originalAmount : existing.originalAmount,
          downPayment:    downPayment    !== undefined ? downPayment : existing.downPayment,
          interestRate:   interestRate   != null ? interestRate   : existing.interestRate,
          originationDate: originationDate ? new Date(originationDate) : existing.originationDate,
          maturityDate:   maturityDate   ? new Date(maturityDate)   : existing.maturityDate,
          monthlyPayment: monthlyPayment != null ? monthlyPayment : existing.monthlyPayment,
          currentBalance: currentBalance != null ? currentBalance : existing.currentBalance,
          notes:          notes          ?? existing.notes,
        },
      });
      // Once the account lists its individual loans, the totals are theirs.
      await syncLoanFromComponents(updated.id);
      const withParts = await db.loan.findUnique({ where: { id: updated.id }, include: { components: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] } } });
      return res.json(withParts ?? updated);
    }

    const created = await db.loan.create({
      data: {
        userId:          req.dbUserId!,
        propertyId:      account.propertyId,
        utilityAccountId: req.params.id,
        loanType:        loanType || 'OTHER',
        lender:          lender   || account.providerName,
        accountLast4,
        originalAmount,
        downPayment: downPayment ?? null,
        interestRate,
        originationDate: originationDate ? new Date(originationDate) : null,
        maturityDate:    maturityDate    ? new Date(maturityDate)    : null,
        monthlyPayment,
        currentBalance,
        notes,
        isPersonal: false,
      },
    });
    return res.json(created);
  } catch (err) { next(err); }
});

// DELETE /api/utilities/:id/loan
router.delete('/:id/loan', async (req, res, next) => {
  try {
    const account = await requireOwnedAccount(req.params.id, req.dbUserId!);
    if (!account) return res.status(404).json({ error: 'Not found' });

    await db.loan.updateMany({
      where: { utilityAccountId: req.params.id },
      data: { utilityAccountId: null },
    });
    res.status(204).send();
  } catch (err) { next(err); }
});

// POST /api/utilities/:id/portal-code — the verification code a portal sent,
// for the portal agent waiting on it. Stored encrypted; cleared once typed.
router.post('/:id/portal-code', async (req, res, next) => {
  try {
    const code = String(req.body?.code ?? '').trim();
    if (!/^[A-Za-z0-9-]{3,12}$/.test(code)) return res.status(400).json({ error: 'Enter the code the provider sent.' });
    const account = await db.utilityAccount.findFirst({ where: { id: req.params.id, property: { userId: req.dbUserId! } }, select: { id: true, mfaPrompt: true } });
    if (!account) return res.status(404).json({ error: 'Utility account not found' });
    if (!account.mfaPrompt) return res.status(409).json({ error: 'Nothing is waiting for a code on this account.' });
    await submitPortalCode(account.id, code);
    res.status(204).send();
  } catch (err) { next(err); }
});

export default router;
