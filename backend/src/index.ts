import 'dotenv/config';
import './config/playwrightPath';
import express from 'express';
import { apiWindow } from './lib/runtimeWindow';
import { stripDataUrls } from './lib/dataUrl';
import { repairLeaseUploadsOnce } from './services/repairUploads';
import cors from 'cors';
import helmet from 'helmet';
import { getAuth } from '@clerk/express';
import rateLimit from 'express-rate-limit';

import propertiesRouter from './routes/properties';
import utilitiesRouter from './routes/utilities';
import statementsRouter from './routes/statements';
import paymentsRouter from './routes/payments';
import insightsRouter from './routes/insights';
import documentsRouter from './routes/documents';
import accountRouter from './routes/account';
import demoRouter from './routes/demo';
import dashboardRouter from './routes/dashboard';
import speedRouter from './routes/speed';
import depositsRouter from './routes/deposits';
import gmailRouter from './routes/gmail';
import driveRouter from './routes/drive';
import clickupRouter from './routes/clickup';
import reimbursementsRouter from './routes/reimbursements';
import notificationsRouter from './routes/notifications';
import authRouter from './routes/auth';
import settingsRouter from './routes/settings';
import prioritiesRouter from './routes/priorities';
import analyticsRouter from './routes/analytics';
import stripeRouter from './routes/stripe';
import billingRouter from './routes/billing';
import aiSpendRouter from './routes/aiSpend';
import householdRouter from './routes/household';
import connectorRouter from './routes/connector';
import { attachConnector, verifySession, takeFiles, closeTunnelsForRestart, lastDrop, lastDropAgent } from './services/connector';
import { noteApiStart } from './services/connectorLog';
import { noteApiUrl } from './services/apiAwake';
import portalRouter from './routes/portal';
import rentCollectionRouter from './routes/rentCollection';
import maintenanceRouter from './routes/maintenance';
import importRouter from './routes/import';
import unitsRouter from './routes/units';
import tenantsRouter from './routes/tenants';
import leasesRouter from './routes/leases';
import turnoverRouter from './routes/turnover';
import rentPaymentsRouter from './routes/rentPayments';
import noticesRouter from './routes/notices';
import expensesRouter from './routes/expenses';
import loansRouter from './routes/loans';
import indexRatesRouter from './routes/indexRates';
import reconciliationRouter from './routes/reconciliation';
import walletsRouter from './routes/wallets';
import scanDocumentsRouter from './routes/scanDocuments';
import reportsRouter from './routes/reports';
import transactionsRouter from './routes/transactions';
import outgoingTransactionsRouter from './routes/outgoingTransactions';
import insuranceRouter from './routes/insurance';
import taxesRouter from './routes/taxes';
import opexRouter from './routes/opex';
import billsRouter from './routes/bills';
import costsRouter from './routes/costs';
import priceChangesRouter from './routes/priceChanges';
import catchUpRouter from './routes/catchUp';
import addressRouter from './routes/address';
import providersRouter from './routes/providers';
import financeOverviewRouter from './routes/financeOverview';
import improvementsRouter from './routes/improvements';
import legalRouter from './routes/legal';
import evictionsRouter from './routes/evictions';
import moneyFlowRouter from './routes/moneyFlow';
import refinancesRouter from './routes/refinances';
import pnlRouter from './routes/pnl';
import cashflowRouter from './routes/cashflow';
import bankAccountsRouter from './routes/bankAccounts';
import payPlanRouter from './routes/payPlan';
import messageDraftsRouter from './routes/messageDrafts';
import vaultRouter from './routes/vault';
import otherIncomeRouter from './routes/otherIncome';
import budgetRouter from './routes/budget';
import aiRouter from './routes/ai';
import plaidRouter from './routes/plaid';
import { errorHandler } from './middleware/errorHandler';
import { requireAuth, clerkMiddleware } from './middleware/requireAuth';
import auditRouter from './routes/audit';
import { publicAuditRouter, adminAuditRouter } from './routes/auditRequests';
import telemetryRouter from './routes/telemetry';
import complianceRouter from './routes/compliance';
import projectsRouter from './routes/projects';
import taxDocumentsRouter from './routes/taxDocuments';
import creditCardsRouter from './routes/creditCards';
import serviceNoticesRouter from './routes/serviceNotices';
import financedRouter from './routes/financed';
import todosRouter from './routes/todos';
import timelineRouter from './routes/timeline';

// Keep the current queue ownership during rollout. The API must drain both
// consumers on shutdown, including when the other workers run separately.
import driveImport from './workers/driveImportWorker';
import gmail from './workers/gmailWorker';
import { inlineDrain } from './workers/inlineDrain';
inlineDrain.register(driveImport, gmail);
console.log('🔧 Inline workers started: driveImport, gmail');
// Without a separate sollux-workers service on Render, statement fetching,
// insights, the nightly bookkeeper, autopay and the other scheduled jobs never
// run. RUN_WORKERS_IN_API=true runs all of them here instead (one portal fetch
// at a time, to keep memory in check).
if (process.env.RUN_WORKERS_IN_API === 'true') {
  void import('./workers/index').then(() => console.log('🔧 All workers running inside the API (RUN_WORKERS_IN_API)'));
}

const app = express();
app.use('/api', (req, res, next) => {
  if (req.path === '/speed' || req.path === '/health') return next();
  const end = apiWindow.begin();
  res.once('finish', () => end(res.statusCode));
  res.once('close', () => end(res.statusCode, !res.writableFinished));
  next();
});
// When each request arrived, for the speed check's sign-in timing (routes/speed.ts).
app.use((req, _res, next) => { (req as unknown as { receivedAt: number }).receivedAt = performance.now(); next(); });
const PORT = process.env.PORT || 3001;

// Render sits in front of this app behind its own reverse proxy, so every
// request carries an X-Forwarded-For header. Without this, express-rate-limit
// throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every request under the
// limiter (all of /api/), since it refuses to trust that header by default.
app.set('trust proxy', 1);

// ─── Security ────────────────────────────────────────────
// clerkMiddleware() intercepts any request without a Clerk dev-browser
// handshake and 302s it to "/" when a pk_test_ key is in production use.
// Google's OAuth redirect back to /api/{gmail,drive}/callback obviously
// can't carry that handshake, so those routes must skip Clerk entirely.
const clerkMw = clerkMiddleware();
app.use((req, res, next) => {
  if (req.path === '/api/gmail/callback' || req.path === '/api/drive/callback' || req.path === '/api/clickup/webhook') {
    return next();
  }
  // The worker collecting a connector session's downloads signs with the session, not Clerk.
  if (req.path.startsWith('/api/connector/files/')) return next();
  // The keep-alive ping (an uptime service, every few minutes) and Render's own check: no sign-in to
  // look at, and with a test key Clerk could answer it with a redirect the monitor reads as down.
  if (req.path === '/health') return next();
  return clerkMw(req, res, next);
});
app.use(helmet());
app.use(cors({
  origin: (origin, callback) => {
    if (
      !origin ||
      origin.startsWith('http://localhost:') ||
      // The iOS app loads its bundle from disk; WKWebView reports this
      // scheme as the origin. Android's shell uses https://localhost.
      origin === 'capacitor://localhost' ||
      origin === 'https://localhost' ||
      origin === process.env.FRONTEND_URL ||
      /^https:\/\/sollux[a-z0-9-]*\.vercel\.app$/.test(origin)
    ) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  exposedHeaders: ['Retry-After', 'RateLimit-Reset', 'Server-Timing', 'X-Error-Id'],
  credentials: true,
}));

// Keep the IP guard for anonymous traffic. Only Clerk-verified principals
// get independent short windows, so polling cannot consume the save budget.
const guard = (windowMs: number, max: number, signed = true) => rateLimit({
  windowMs, max, standardHeaders: true, legacyHeaders: false,
  ...(signed ? { keyGenerator: (_req: import('express').Request, res: import('express').Response) => String(res.locals.rateUser) } : {}),
  message: { error: 'Too many requests. Wait for the indicated retry interval.' },
});
const anonymous = guard(900_000, Number(process.env.RATE_LIMIT_MAX) || 1000, false);
const reads = guard(60_000, 300);
const writes = guard(60_000, 90);
const imports = guard(60_000, 90);
const diagnostics = guard(60_000, 12);
app.use('/api', (req, res, next) => {
  let user: string | null = null;
  try { user = getAuth(req).userId; } catch { /* public callback without Clerk */ }
  if (!user) return anonymous(req, res, next);
  res.locals.rateUser = user;
  const lane = req.path === '/speed' ? diagnostics
    : /^\/(drive|gmail|import)(\/|$)/.test(req.path) ? imports
    : req.method === 'GET' || req.method === 'HEAD' ? reads : writes;
  return lane(req, res, next);
});

// ─── Body parsing ─────────────────────────────────────────
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }));
app.use('/api/import', express.json({ limit: '100mb' }));
app.use('/api/reconciliation/read', express.json({ limit: '40mb' }));
// Screenshots of a bank deposit's checks (routes/deposits.ts).
app.use('/api/deposits/read', express.json({ limit: '30mb' }));
// The insurer's installments and payments pages (services/insurerLedger.ts).
app.use(/^\/api\/utilities\/[^/]+\/insurer-records\/read$/, express.json({ limit: '30mb' }));
// Document uploads (lease agreements, applications, insurance/tax/maintenance
// scans) can be large multi-page PDFs — allow well above the default cap.
app.use('/api/leases', express.json({ limit: '50mb' }));
// A card statement's PDFs go up with it (Upload a statement, one statement per request).
app.use('/api/credit-cards', express.json({ limit: '50mb' }));
app.use('/api/scanned-documents', express.json({ limit: '50mb' }));
app.use('/api/legal', express.json({ limit: '50mb' }));
// A timeline entry's photos and screenshots (15 MB each, base64).
app.use(/^\/api\/timeline\/[^/]+\/files$/, express.json({ limit: '25mb' }));
// Repair requests carry up to six photos.
app.use('/api/portal/requests', express.json({ limit: '60mb' }));
app.use('/api/maintenance', express.json({ limit: '60mb' }));
// ClickUp signs webhook deliveries over the raw body; it must not be JSON-parsed first.
app.use('/api/clickup/webhook', express.raw({ type: '*/*', limit: '1mb' }));
// A portfolio audit request carries up to five bills (routes/auditRequests.ts).
app.use('/api/public/audit-requests', express.json({ limit: '70mb' }));
app.use('/api/ai/agent', express.json({ limit: '120mb' }));
app.use(express.json({ limit: '10mb' }));
// Base64 uploads sent as a whole data URL: the "data:…;base64," label is taken off before any route decodes them.
app.use((req, _res, next) => { if (req.body && typeof req.body === 'object') stripDataUrls(req.body); next(); });
// A request that takes long is named in the log (path only — no query, no
// body), so a slow page can be traced to the call behind it.
app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - started;
    if (ms >= 1500 && req.originalUrl.startsWith('/api/')) {
      console.warn('[Slow]', { method: req.method, route: req.route?.path, status: res.statusCode, ms });
    }
  });
  next();
});

// ─── Health check ─────────────────────────────────────────
const STARTED_AT = new Date().toISOString();

// Reports the commit actually running, not a hardcoded version string. Twice
// now a fix has looked broken when the truth was that a deploy failed and
// production was still serving older code; guessing at that from the outside
// costs far more than one field does.
// Also the target of the keep-alive ping that stops Render's free instance from sleeping: it answers
// without touching the database, so the ping does not keep Neon's compute awake too (a free Neon project
// has 100 CU-hours a month; an always-on compute uses about 186).
app.get('/health', (_, res) => res.set('Cache-Control', 'no-store').json({
  status: 'ok',
  commit: process.env.RENDER_GIT_COMMIT ?? 'unknown',
  branch: process.env.RENDER_GIT_BRANCH ?? 'unknown',
  startedAt: STARTED_AT,
}));

// ─── Public routes ────────────────────────────────────────
app.use('/api/auth', authRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/priorities', prioritiesRouter);
app.use('/api/analytics', analyticsRouter);
app.use('/api/stripe', stripeRouter);
// The auditor's quality report: a job, not a person, so it carries a shared
// secret (x-audit-token) instead of a login. See routes/audit.ts.
app.use('/api/audit', auditRouter);
// The landing page's audit request form: public, rate-limited (routes/auditRequests.ts).
app.use('/api/public/audit-requests', publicAuditRouter);

// The worker collects the files the owner's Chrome downloaded in a connector
// session; the signed session path is its credential (services/connector.ts).
app.get('/api/connector/files/:session', (req, res) => {
  const id = verifySession(req.params.session);
  if (!id) return res.status(401).json({ error: 'Not a valid session' });
  res.json({ files: takeFiles(id).map(f => ({ name: f.name, data: f.data.toString('base64') })), drop: lastDrop(id.split('.')[0]), dropAgent: lastDropAgent(id.split('.')[0]) });
});

// ─── Protected routes ─────────────────────────────────────
// requireAuth answers 401 without a session (middleware/requireAuth.ts).
// Google's redirect back to our OAuth callbacks isn't signed in, so those
// paths bypass it the same way they bypass clerkMiddleware above.
app.use('/api', (req, res, next) => {
  if (req.path === '/gmail/callback' || req.path === '/drive/callback' || req.path === '/clickup/webhook') {
    return next();
  }
  return requireAuth(req, res, next);
});
app.use('/api/dashboard', dashboardRouter);
app.use('/api/speed', speedRouter);
app.use('/api/deposits', depositsRouter);
app.use('/api/admin/audit-requests', adminAuditRouter);
app.use('/api/properties', propertiesRouter);
app.use('/api/utilities', utilitiesRouter);
app.use('/api/statements', statementsRouter);
app.use('/api/payments', paymentsRouter);
app.use('/api/insights', insightsRouter);
app.use('/api/telemetry', telemetryRouter);
app.use('/api/account', accountRouter);
app.use('/api/demo', demoRouter);
app.use('/api/documents', documentsRouter);
app.use('/api/gmail', gmailRouter);
app.use('/api/drive', driveRouter);
app.use('/api/clickup', clickupRouter);
app.use('/api/reimbursements', reimbursementsRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/import', importRouter);
// Property management
app.use('/api/units', unitsRouter);
app.use('/api/tenants', tenantsRouter);
app.use('/api/leases', leasesRouter);
app.use('/api/turnover', turnoverRouter);
app.use('/api/rent-payments', rentPaymentsRouter);
app.use('/api/notices', noticesRouter);
app.use('/api/expenses', expensesRouter);
app.use('/api/loans', loansRouter);
app.use('/api/index-rates', indexRatesRouter);
app.use('/api/reconciliation', reconciliationRouter);
app.use('/api/wallets', walletsRouter);
app.use('/api/scanned-documents', scanDocumentsRouter);
app.use('/api/reports', reportsRouter);
app.use('/api/transactions', transactionsRouter);
app.use('/api/expense-transactions', outgoingTransactionsRouter);
app.use('/api/insurance', insuranceRouter);
app.use('/api/taxes', taxesRouter);
app.use('/api/opex', opexRouter);
app.use('/api/bills', billsRouter);
app.use('/api/costs', costsRouter);
app.use('/api/price-changes', priceChangesRouter);
app.use('/api/catch-up', catchUpRouter);
app.use('/api/address', addressRouter);
app.use('/api/providers', providersRouter);
app.use('/api/finance', financeOverviewRouter);
app.use('/api/compliance', complianceRouter);
app.use('/api/projects', projectsRouter);
app.use('/api/tax-documents', taxDocumentsRouter);
app.use('/api/credit-cards', creditCardsRouter);
app.use('/api/service-notices', serviceNoticesRouter);
app.use('/api/financed', financedRouter);
app.use('/api/todos', todosRouter);
app.use('/api/timeline', timelineRouter);
app.use('/api/improvements', improvementsRouter);
app.use('/api/legal', legalRouter);
app.use('/api/evictions', evictionsRouter);
app.use('/api/money-flow', moneyFlowRouter);
app.use('/api/refinances', refinancesRouter);
app.use('/api/pnl', pnlRouter);
app.use('/api/cashflow', cashflowRouter);
app.use('/api/bank-accounts', bankAccountsRouter);
app.use('/api/pay-plan', payPlanRouter);
app.use('/api/message-drafts', messageDraftsRouter);
app.use('/api/vault', vaultRouter);
app.use('/api/other-income', otherIncomeRouter);
app.use('/api/budget', budgetRouter);
app.use('/api/ai', aiRouter);
app.use('/api/plaid', plaidRouter);
app.use('/api/billing', billingRouter);
app.use('/api/ai-spend', aiSpendRouter);
app.use('/api/household', householdRouter);
app.use('/api/connector', connectorRouter);
app.use('/api/rent-collection', rentCollectionRouter);
app.use('/api/maintenance', maintenanceRouter);
// The tenant portal: tenants' own sign-ins, scoped to their own leases (routes/portal.ts).
app.use('/api/portal', portalRouter);

// ─── Error handling ───────────────────────────────────────
app.use(errorHandler);

const server = app.listen(PORT, () => {
  console.log(`🌅 Sollux API running on http://localhost:${PORT}`);
  // On record, so a computer's dropped connection that came with a restart (a crash, out of memory) is told apart.
  if (process.env.NODE_ENV !== 'test') void noteApiStart();
  // Its public address, for the worker that keeps it awake (services/apiAwake.ts).
  if (process.env.NODE_ENV !== 'test') void noteApiUrl();
  // Once: lease files stored with a data-URL label decoded into them are restored (services/repairUploads.ts).
  if (process.env.NODE_ENV !== 'test') setTimeout(() => { void repairLeaseUploadsOnce().catch(err => console.warn('[RepairUploads]', err instanceof Error ? err.message : err)); }, 60_000).unref();
});
// The owner's computers running the connector, and the worker's browser sessions on them.
attachConnector(server);
// Render stops this process for every deploy (SIGTERM, then a kill): the
// computers are told first, so they reconnect to the new one straight away.
process.once('SIGTERM', () => {
  console.log('[API] SIGTERM: telling connected computers to reconnect');
  closeTunnelsForRestart();
  // With the workers inside the API their own handler exits once their fetches are handed off.
  const drained = inlineDrain.stop();
  if (process.env.RUN_WORKERS_IN_API !== 'true') {
    // Leave headroom before the platform's 30s cutoff. Keep the reconnect window.
    const cutoff = setTimeout(() => {
      console.warn('[API] Shutdown deadline reached with work outstanding');
      process.exit(1);
    }, 25_000);
    const requests = new Promise<void>(resolve => server.close(() => resolve()));
    void Promise.all([drained, requests, new Promise(resolve => setTimeout(resolve, 1500))])
      .then(() => { clearTimeout(cutoff); process.exit(0); });
  }
});

export default app;
