import 'dotenv/config';
import { inlineDrain } from './inlineDrain';
import { startHeartbeat } from './heartbeat';
import { startKeepAwake } from '../services/apiAwake';
import { runAutopay } from '../services/rentCollection';
import '../config/playwrightPath';
import { handOffActiveJobs, sameLogin, stopTakingJobs, runningCount } from './scrapeWorker';
import './insightWorker';
// The Gmail and Drive-import workers run inside the API (index.ts). Here they
// only doubled up and cost ~50MB of the worker's 512MB, which Chrome needs.
import { scrapeQueue, insightQueue, gmailQueue } from './queues';
import { db } from '../config/db';
import { runNoticeReminders, importEarlierNotices } from '../services/noticeTracker';
import { detachEmailPrintouts, detachCardEmailPrintouts } from '../services/emailPrintouts';
import { backfillCardPayments } from '../services/cardPayments';
import { syncEveryCard } from '../services/cardFeed';
import { fillEveryPaidFrom } from '../services/paidFrom';
import { redoUncheckedManagerStatements } from '../services/managerStatementRedo';
import { runDailyBalanceSnapshot } from './balanceSnapshotWorker';
import { syncAllWatchedAccounts } from '../services/transactionMatchService';
import { applyDueRentIncreases, rolloverExpiredLeases, accrueOverdueRent } from './rentIncreaseWorker';
import { assessLateFees } from '../services/rentCharges';

console.log('🔧 Sollux Workers started');

// A deploy or restart: stop taking fetches, let the running ones finish while the service's shutdown delay
// allows (WORKER_SHUTDOWN_GRACE_MS — set with Render's maxShutdownDelaySeconds in render.yaml; without it the
// kill comes at 30 s), then hand what is still running to the next worker (scrapeWorker.handOffActiveJobs).
// Handing off at once restarted a fetch mid-sign-in with every deploy, and each restart made the site send a
// new verification code.
let stopping = false;
let archive: { stop():void; busy():boolean } | undefined;
if (process.env.RUN_WORKERS_IN_API !== 'true' && process.env.NODE_ENV !== 'test' && process.env.RENDER_GIT_COMMIT) {
  void import('../services/originalQueue').then(({startArchiveLoop}) => {
    if(!stopping)archive=startArchiveLoop(null,()=>stopping||runningCount()>0);
  }).catch(()=>console.warn('[Archive] extraction worker unavailable'));
}
const SHUTDOWN_GRACE_MS = Math.max(0, Number(process.env.WORKER_SHUTDOWN_GRACE_MS ?? 0) || 0);
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    archive?.stop();
    const drained = inlineDrain.stop();
    console.log(`[Workers] ${signal}: no new fetches; ${runningCount()} running${SHUTDOWN_GRACE_MS ? `, given up to ${Math.round(SHUTDOWN_GRACE_MS / 1000)} s to finish` : ''}`);
    void (async () => {
      await stopTakingJobs();
      const until = Date.now() + SHUTDOWN_GRACE_MS;
      while ((runningCount() > 0 || archive?.busy()) && Date.now() < until) await new Promise(r => setTimeout(r, 2000));
      const n = await handOffActiveJobs();
      console.log(`[Workers] ${n} job(s) handed off`);
    })().finally(async () => { await drained; process.exit(0); });
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS + 20_000).unref();
  });
}
// Inside the API process (RUN_WORKERS_IN_API) the heartbeat says so.
startHeartbeat(process.env.RUN_WORKERS_IN_API === 'true' ? 'sollux-api' : 'sollux-workers');
// The API's /health every 10 minutes, so Render's free instance never sleeps (services/apiAwake.ts).
startKeepAwake();
// Payments taken off a loan in full though part of them paid a bill's late
// fee: corrected once the fees are on the bills (planApplication.ts).
void import('../services/planApplication').then(m => m.reapplyLoanPaymentsLessFees())
  .then(n => { if (n) console.log(`[Workers] ${n} loan payment(s) re-applied without the fees they paid`); })
  .catch(err => console.warn('[Workers] loan fee re-apply failed:', err instanceof Error ? err.message : err));

// ── Scheduled Jobs ────────────────────────────────────────
// Statements: a tick every 15 minutes runs the schedule when its last run is
// 6 hours old (services/fetchScheduler.ts). A plain 6-hour setInterval
// restarted with every deploy and on busy days never ran at all.
const fetchTick = () => void import('../services/fetchScheduler').then(m => m.scheduleTick())
  .catch(err => console.warn('[Scheduler] statement fetches:', err instanceof Error ? err.message : err));
setTimeout(fetchTick, 3 * 60_000);
setInterval(fetchTick, 15 * 60_000);

// Run all insight generations nightly
async function scheduleAllInsights() {
  const properties = await db.property.findMany({ select: { id: true } });
  console.log(`[Scheduler] Queuing ${properties.length} insight jobs`);

  for (const property of properties) {
    await insightQueue.add(
      'generate',
      { propertyId: property.id },
      { attempts: 2, removeOnComplete: { count: 50 } }
    );
  }
}

// Cards with a website login: looked at every 6 hours; the worker fetches only
// once a new statement can be out (lib/cardFetchSchedule.ts), so most of these end at once.
async function scheduleCardFetches() {
  const logins = await db.cardLogin.findMany({ where: { autoFetch: true, card: { status: { not: 'CLOSED' } } }, select: { cardId: true } });
  const slot = Math.floor(Date.now() / (6 * 3_600_000));
  for (const { cardId } of logins) {
    await scrapeQueue.add('scrape', { utilityAccountId: '', cardId }, { jobId: `card-${cardId}-${slot}`, attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { count: 50 } });
  }
  if (logins.length) console.log(`[Scheduler] Checked ${logins.length} card login(s) for new statements`);
}
const cardFetches = () => void scheduleCardFetches().catch(err => console.warn('[Scheduler] card fetches:', err instanceof Error ? err.message : err));
setTimeout(cardFetches, 5 * 60_000);
setInterval(cardFetches, 6 * 60 * 60 * 1000);

// To-dos (services/todos.ts, ai/todoReader.ts): each hour the records' to-dos are made, every open one is
// checked against the records, and new mail is read for more. A 15-minute tick runs it when the last run is
// an hour old (app_settings todos:last-run), so a deploy does not restart the hour.
const todoTick = () => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'todos:last-run';
  const last = await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null);
  if (last && Date.now() - Number(last.value) < 55 * 60_000) return;
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: String(Date.now()) }, update: { value: String(Date.now()) } });
  await (await import('../ai/todoReader')).refreshEveryonesTodos();
})().catch(err => console.warn('[Todos] run failed:', err instanceof Error ? err.message : err));
setTimeout(todoTick, 6 * 60_000);
setInterval(todoTick, 15 * 60_000);

// Money emails (rent received, an app's transfer to the bank, money added to an app) every 10 minutes,
// without Claude, so Cash, checks & apps and Incoming payments are current within minutes; and each
// bank pointed at the "new transactions" webhook once, so its lines sync as they post.
const moneyMail = () => void import('../ai/inboxAgent').then(m => m.checkMoneyEmailsNow())
  .then(n => { if (n) console.log(`[MoneyMail] recorded ${n} money email(s)`); })
  .catch(err => console.warn('[MoneyMail] check failed:', err instanceof Error ? err.message : err));
setTimeout(moneyMail, 90_000);
setInterval(moneyMail, 10 * 60_000);
setTimeout(() => void import('../services/transactionMatchService').then(m => m.ensurePlaidWebhooks())
  .then(n => { if (n) console.log(`[Plaid] ${n} bank(s) now send new-transaction webhooks`); })
  .catch(err => console.warn('[Plaid] webhooks not set:', err instanceof Error ? err.message : err)), 3 * 60_000);

// A bill's printed "payments received" recorded again although the owner had logged it split
// across bills (pdfImportService.ts unloggedOfConfirmation): those repeats come off, once.
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'confirmed-payments:dedupe-v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const r = await (await import('../services/pdfImportService')).dedupeConfirmedPayments();
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ ...r, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ ...r, at: new Date().toISOString() }) } });
  console.log(`[Payments] ${r.removed} repeated statement confirmation(s) removed, ${r.reduced} cut to what was not logged`);
})().catch(err => console.warn('[Payments] confirmations not checked:', err instanceof Error ? err.message : err)), 3 * 60_000 + 30_000);

// Late fees hidden in the next bill's previous balance (services/carriedFees.ts): every account's
// whole history, once; after that each bill filed settles its own account.
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  // v2: a running ledger's reprinted payments were counted as payments since the bill before, so
  // an HOA ledger's eCheck read as a late fee on every bill; settling again takes those off.
  // v3: ledgers saved before their payments were kept are known by their transaction table, and
  // loan statements are left out.
  // v4: a difference over half the bill and over $50 is no longer a fee (the floor was $150), so those come off.
  const KEY = 'carried-fees:history-v4';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const r = await (await import('../services/carriedFees')).settleAllCarriedFees();
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ ...r, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ ...r, at: new Date().toISOString() }) } });
  console.log(`[CarriedFees] ${r.fees} late fee(s) found in carried balances ($${r.total.toFixed(2)}) across ${r.accounts} account(s); ${r.unexplained} difference(s) too large to call a fee`);
})().catch(err => console.warn('[CarriedFees] history not settled:', err instanceof Error ? err.message : err)), 4 * 60_000);

// Once: the extra over the rent that was put on a coming month's rent ("paid ahead") for tenants who
// pay the utilities back with the rent goes to utilities (services/incomingRent.ts).
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'rent-paid-ahead-to-utilities:v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const moved = await (await import('../services/incomingRent')).movePaidAheadToUtilities();
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ moved, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ moved, at: new Date().toISOString() }) } });
  if (moved) console.log(`[Rent] ${moved} paid-ahead extra(s) moved to utilities`);
})().catch(err => console.warn('[Rent] paid-ahead cleanup failed:', err instanceof Error ? err.message : err)), 5 * 60_000);

// Once: bills known only from an email and saved as their whole total are split into what was
// carried from the bill before and their own charge (services/emailTotals.ts).
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'email-totals:split-v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const fixed = await (await import('../services/emailTotals')).repairEmailTotals();
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ fixed, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ fixed, at: new Date().toISOString() }) } });
  if (fixed) console.log(`[EmailTotals] ${fixed} email bill(s) split into carried and their own charge`);
})().catch(err => console.warn('[EmailTotals] repair failed:', err instanceof Error ? err.message : err)), 3 * 60_000);

// Once: loan, HOA and other statements on file read again by the free text readers that check
// their own arithmetic (services/textRecheck.ts), so bills those layouts were read wrong are put
// right without a re-read by the model.
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'text-recheck:v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const r = await (await import('../services/textRecheck')).recheckStoredStatements();
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ ...r, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ ...r, at: new Date().toISOString() }) } });
  console.log(`[TextRecheck] ${r.checked} statement(s) read again, ${r.fixed} put right, ${r.loans} loan update(s)`);
})().catch(err => console.warn('[TextRecheck] failed:', err instanceof Error ? err.message : err)), 2 * 60_000);

// Once: every bill on file that says it carried a balance in, read again from its PDF with the free
// readers, the balance-forward invoice's table among them (services/accountRecheck.ts rereadCarriedBills).
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'balance-ledger:v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const r = await (await import('../services/accountRecheck')).rereadCarriedBills();
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ ...r, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ ...r, at: new Date().toISOString() }) } });
  console.log(`[BalanceLedger] ${r.checked} bill(s) read again, ${r.fixed} put right on ${r.accounts} account(s), ${r.emailSplit} email bill(s) split again`);
})().catch(err => console.warn('[BalanceLedger] failed:', err instanceof Error ? err.message : err)), 4 * 60_000);

// Once: portal bill pages saved as statements in the last month are marked as stand-ins, so the
// PDF is fetched and replaces them (services/pageSaved.ts).
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'page-saved:mark-v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const marked = await (await import('../services/pageSaved')).markSavedPages();
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ marked, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ marked, at: new Date().toISOString() }) } });
  if (marked) console.log(`[PageSaved] ${marked} saved portal page(s) marked; their PDFs will be fetched`);
})().catch(err => console.warn('[PageSaved] marking failed:', err instanceof Error ? err.message : err)), 90_000);

// Once: pages saved from a screenshot (a fetch in the owner's Chrome, which cannot print to PDF) were
// taken for the portal's own PDFs, so a portal that gives none (City of El Centro's Tyler site) had its
// bill pages refused and new bills went unrecorded. Marked over the last year; each saved page then
// says whether a PDF is still to come (services/pageSaved.ts).
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'page-saved:mark-v2';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const ps = await import('../services/pageSaved');
  const marked = await ps.markSavedPages({ days: 400 });
  const settled = await ps.settlePdfToCome();
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ marked, settled, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ marked, settled, at: new Date().toISOString() }) } });
  console.log(`[PageSaved] v2: ${marked} saved page(s) marked, ${settled} told whether a PDF is to come`);
})().catch(err => console.warn('[PageSaved] v2 failed:', err instanceof Error ? err.message : err)), 3 * 60_000);

// Once: pages saved from a portal since known to give PDFs behind another page (lib/portalRoutes.ts — City
// of Oceanside's WaterSmart, whose statement is behind Pay Bill) were told no PDF was coming. They are
// stand-ins: the next fetch brings each bill's PDF, which replaces the page.
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'page-saved:known-pdf-v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const settled = await (await import('../services/pageSaved')).settlePdfToCome({ days: 730, knownPortalsAgain: true });
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ settled, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ settled, at: new Date().toISOString() }) } });
  console.log(`[PageSaved] known PDF portals: ${settled} saved page(s) set to wait for their PDF`);
})().catch(err => console.warn('[PageSaved] known PDF portals failed:', err instanceof Error ? err.message : err)), 4 * 60_000);

// Once: every bill that printed a total checked against it, the bill before saying which figure
// was misread (services/billIdentity.ts, #278); late fees settled again after.
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'bill-identity:v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const counts = await (await import('../services/billIdentity')).reconcileAll();
  await (await import('../services/carriedFees')).settleAllCarriedFees().catch(() => null);
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ ...counts, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ ...counts, at: new Date().toISOString() }) } });
  console.log(`[BillIdentity] carried fixed ${counts.carried}, charge fixed ${counts.charge}, double-carried ${counts['double-carried']}, unsure ${counts.unsure}`);
})().catch(err => console.warn('[BillIdentity] failed:', err instanceof Error ? err.message : err)), 5 * 60_000);

// Once: bills whose past due the check above dropped as "counted twice" because a payment Sollux had
// logged said nothing was owed — while the bill printed nothing received and a previous balance with
// its penalty (City of Imperial). Read again from their PDFs, free, and checked against their own
// printed breakdown; late fees folded into the next bill settled again (services/accountRecheck.ts).
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'bill-identity:v2';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const r = await (await import('../services/accountRecheck')).repairDoubleCarried();
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ ...r, at: new Date().toISOString() }) }, update: { value: JSON.stringify({ ...r, at: new Date().toISOString() }) } });
  console.log(`[BillIdentity] v2: ${r.found} bill(s) whose past due was dropped, ${r.reread} read again from the PDF, ${r.restored} restored from their printed breakdown, ${r.left} left`);
})().catch(err => console.warn('[BillIdentity] v2 failed:', err instanceof Error ? err.message : err)), 6 * 60_000);

// Once: late notices filed as bills (Vista Irrigation District's: the $20 late payment penalty read as new
// charges) put back as notices — taken off the bills, tracked with their shut-off date, an open one alerted
// (services/noticesAsBills.ts).
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'late-notices:v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const r = await (await import('../services/noticesAsBills')).repairNoticesFiledAsBills();
  const value = JSON.stringify({ checked: r.checked, converted: r.converted, open: r.lines.filter(l => l.open).length, at: new Date().toISOString() });
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  console.log(`[Notices] ${r.converted} late notice(s) filed as bills put back as notices (${r.checked} statement(s) without a service period read)`);
})().catch(err => console.warn('[Notices] repair failed:', err instanceof Error ? err.message : err)), 7 * 60_000);

// Once: late notices filed as bills that carried a service period or the notice's own charge lines (v1 read
// only bills with no period); notices Sollux closed as paid whose payments were since removed opened again;
// and every account with a recent notice has the fees charged since its last bill worked out against it
// (services/carriedFees.ts: the notice's balance is the newest bill's checkpoint).
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'late-notices:v2';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const r = await (await import('../services/noticesAsBills')).repairNoticesFiledAsBills();
  const tracker = await import('../services/noticeTracker');
  const { settleCarriedFees } = await import('../services/carriedFees');
  const accounts = await db.serviceNotice.findMany({ where: { utilityAccountId: { not: null }, noticeDate: { gte: new Date(Date.now() - 120 * 86_400_000) } }, select: { utilityAccountId: true }, distinct: ['utilityAccountId'] });
  let reopened = 0, feesSet = 0;
  for (const a of accounts) {
    reopened += await tracker.reopenUncoveredNotices(a.utilityAccountId!).catch(() => 0);
    await tracker.resolveAccountNotices(a.utilityAccountId!).catch(() => {});
    feesSet += (await settleCarriedFees(a.utilityAccountId!).catch(() => null))?.changed ?? 0;
  }
  const value = JSON.stringify({ checked: r.checked, converted: r.converted, reopened, feesSet, at: new Date().toISOString() });
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  console.log(`[Notices] v2: ${r.converted} more notice(s) filed as bills put back, ${reopened} reopened, ${feesSet} bill(s) given fees from a notice`);
})().catch(err => console.warn('[Notices] v2 failed:', err instanceof Error ? err.message : err)), 8 * 60_000);

// Once: accounts Add made LOAN accounts for a premium finance agreement are the insurance they pay for
// (services/premiumFinanceAccounts.ts) — their bills count as insurance, not debt service.
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'premium-finance-insurance:v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const r = await (await import('../services/premiumFinanceAccounts')).premiumFinanceAsInsurance();
  const value = JSON.stringify({ ...r, at: new Date().toISOString() });
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  console.log(`[PremiumFinance] ${r.moved} account(s) moved from loans to insurance, ${r.policies} policy record(s) made`);
})().catch(err => console.warn('[PremiumFinance] v1 failed:', err instanceof Error ? err.message : err)), 9 * 60_000);

// Once: tax bill PDFs a lookup put on a year whose heading names another — Imperial County's earlier years, each given
// this year's reprint of it ("2026 - 2027 PROPERTY TAX BILL") — taken off those years (services/taxBillYears.ts), and
// each such property looked up again where no browser is needed, so the bill mailed for each year takes its place.
setTimeout(() => void (async () => {
  const { db } = await import('../config/db');
  const KEY = 'tax-bills:own-year-v1';
  if (await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null)) return;
  const r = await (await import('../services/taxBillYears')).removeMisfiledLookupBills();
  const jobs = await import('../services/taxLookupJobs');
  let requeued = 0;
  for (const id of r.propertyIds) {
    if (!(await jobs.readsWithoutBrowser(id).catch(() => false))) continue;
    await jobs.queueTaxLookup(id, { browser: false }).then(() => { requeued++; }, () => {});
  }
  const value = JSON.stringify({ checked: r.checked, removed: r.removed, unreadable: r.unreadable, properties: r.propertyIds.length, requeued, at: new Date().toISOString() });
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
  console.log(`[TaxBills] ${r.removed} of ${r.checked} lookup bill(s) headed with another year taken off; ${requeued} propert(ies) looked up again for the originals`);
})().catch(err => console.warn('[TaxBills] own-year v1 failed:', err instanceof Error ? err.message : err)), 10 * 60_000);

// Every night (2–6 am Pacific, once a day by the last run kept in app_settings, so a deploy
// neither repeats it nor skips it): each active account's recent bills checked against their PDFs
// with the free readers and their own arithmetic (services/accountRecheck.ts).
const figureCheck = () => void (async () => {
  const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: 'America/Los_Angeles' }).format(new Date()));
  if (hour < 2 || hour >= 6) return;
  const { db } = await import('../config/db');
  const KEY = 'figure-check:last';
  const last = await db.appSetting.findUnique({ where: { key: KEY } }).catch(() => null);
  const lastAt = last ? Date.parse(JSON.parse(last.value).at ?? '') : 0;
  if (Date.now() - lastAt < 20 * 3600_000) return;
  // Claimed before it runs: a second worker (or a restart mid-run) does not start it again tonight.
  await db.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify({ at: new Date().toISOString(), running: true }) }, update: { value: JSON.stringify({ at: new Date().toISOString(), running: true }) } });
  const r = await (await import('../services/accountRecheck')).nightlyFigureCheck();
  await db.appSetting.update({ where: { key: KEY }, data: { value: JSON.stringify({ ...r, at: new Date().toISOString() }) } });
  console.log(`[FigureCheck] ${r.accounts} account(s): ${r.fixed} bill(s) put right, $${r.feesRemoved.toFixed(2)} of fees that were not fees taken off, ${r.emailSplit} email bill(s) split, ${r.loans} loan(s) updated`);
})().catch(err => console.warn('[FigureCheck] failed:', err instanceof Error ? err.message : err));
setInterval(figureCheck, 30 * 60_000);
setTimeout(figureCheck, 6 * 60_000);

// Accounts on autopay: each bill is recorded paid on its autopay date (services/autopay.ts).
const autopay = () => import('../services/autopay').then(m => m.settleAllAutopay())
  .then(n => { if (n) console.log(`[Autopay] Recorded ${n} autopay payment(s)`); })
  .catch(err => console.warn('[Autopay] failed:', err instanceof Error ? err.message : err))
  // Insurance paid for a term at once, as a bill a month of the term (services/termPremium.ts).
  .then(() => import('../services/termPremium')).then(m => m.spreadPaidTerms())
  .then(n => { if (n) console.log(`[TermPremium] ${n} paid term premium(s) spread over their months`); })
  .catch(err => console.warn('[TermPremium] failed:', err instanceof Error ? err.message : err));
setInterval(autopay, 60 * 60_000);
setTimeout(autopay, 3 * 60_000);

// Property-tax lookups older than 30 days run again (services/taxLookupJobs.ts).
const refreshTaxes = () => import('../services/taxLookupJobs').then(m => m.refreshTaxLookups())
  .then(n => { if (n) console.log(`[TaxLookup] Queued ${n} monthly refresh(es)`); })
  .catch(err => console.warn('[TaxLookup] refresh failed:', err instanceof Error ? err.message : err));
setTimeout(refreshTaxes, 2 * 60_000);
// Hourly: a refresh waits for the owner's computer to be on (refreshTaxLookups).
setInterval(refreshTaxes, 60 * 60 * 1000);

// Apply any due scheduled rent increases — on startup, then once a day.
async function runLeaseMaintenance() {
  await applyDueRentIncreases().catch(err => console.warn('[RentIncrease] run failed:', err));
  await rolloverExpiredLeases().catch(err => console.warn('[LeaseRollover] run failed:', err));
  // Last month into arrears first, then this month's late fees.
  await accrueOverdueRent().catch(err => console.warn('[Arrears] run failed:', err));
  await assessLateFees().catch(err => console.warn('[LateFees] run failed:', err));
}
runLeaseMaintenance();
setInterval(runLeaseMaintenance, 24 * 60 * 60 * 1000);

// Run Plaid balance snapshots every night at 11:55 PM
(function scheduleDailyBalanceSnapshot() {
  const now = new Date();
  const next = new Date();
  next.setHours(23, 55, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  setTimeout(() => {
    runDailyBalanceSnapshot();
    setInterval(runDailyBalanceSnapshot, 24 * 60 * 60 * 1000);
  }, next.getTime() - now.getTime());
  console.log(`[BalanceSnapshot] Scheduled — next run at ${next.toLocaleTimeString()}`);
})();

// Run insights nightly at 2am
const now = new Date();
const nextRun = new Date();
nextRun.setHours(2, 0, 0, 0);
if (nextRun <= now) nextRun.setDate(nextRun.getDate() + 1);
const msUntilNightly = nextRun.getTime() - now.getTime();

setTimeout(() => {
  scheduleAllInsights();
  setInterval(scheduleAllInsights, 24 * 60 * 60 * 1000);
}, msUntilNightly);

// The bookkeeper goes over every account, bill, policy and loan nightly at
// 5am (after the 2am insights and any overnight imports) and raises what
// needs a hand as insights. One job; it walks every owner itself.
(function scheduleBookkeeper() {
  const queueIt = () => insightQueue.add('bookkeeper', {}, { attempts: 2, removeOnComplete: { count: 20 }, removeOnFail: { count: 20 } })
    .catch(err => console.warn('[Bookkeeper] could not queue:', err instanceof Error ? err.message : err));
  const first = new Date();
  first.setHours(5, 0, 0, 0);
  if (first <= new Date()) first.setDate(first.getDate() + 1);
  setTimeout(() => { queueIt(); setInterval(queueIt, 24 * 60 * 60 * 1000); }, first.getTime() - Date.now());
  console.log(`[Bookkeeper] Scheduled — next run at ${first.toLocaleString()}`);
})();

// Rent autopay: each morning at 9am Pacific (16:00 UTC), tenants enrolled in
// the portal's autopay are charged what the month still owes, once, from the
// rent's due day (services/rentCollection.ts).
(function scheduleAutopay() {
  const run = () => runAutopay()
    .then(r => console.log(`[Autopay] ${r.charged} charged, ${r.skipped} not due or nothing owed`))
    .catch(err => console.warn('[Autopay] failed:', err instanceof Error ? err.message : err));
  const first = new Date();
  first.setUTCHours(16, 0, 0, 0);
  if (first <= new Date()) first.setUTCDate(first.getUTCDate() + 1);
  setTimeout(() => { run(); setInterval(run, 24 * 60 * 60 * 1000); }, first.getTime() - Date.now());
  console.log(`[Autopay] Scheduled — next run at ${first.toISOString()}`);
})();

// Shut-off and cancellation notices: close the ones payments now cover and
// remind about the rest, every morning at 8am Pacific (15:00 UTC).
(function scheduleNoticeReminders() {
  const run = () => runNoticeReminders()
    .then(r => console.log(`[Notices] ${r.reminded} reminded, ${r.resolved} resolved by payments`))
    .catch(err => console.warn('[Notices] reminders failed:', err instanceof Error ? err.message : err));
  const first = new Date();
  first.setUTCHours(15, 0, 0, 0);
  if (first <= new Date()) first.setUTCDate(first.getUTCDate() + 1);
  setTimeout(() => { run(); setInterval(run, 24 * 60 * 60 * 1000); }, first.getTime() - Date.now());
  console.log(`[Notices] Reminders scheduled — next run at ${first.toISOString()}`);
  // Printouts of bill emails saved as statement PDFs before email notices
  // were kept as figures only: taken off (once per bill).
  detachEmailPrintouts()
    .then(r => r.detached && console.log(`[Import] ${r.detached} email printout(s) taken off statements (${r.checked} checked)`))
    .catch(err => console.warn('[Import] email printouts not checked:', err instanceof Error ? err.message : err));
  // The same for card statements saved with a "your statement is ready" email as their PDF.
  detachCardEmailPrintouts()
    .then(r => r.detached && console.log(`[Cards] ${r.detached} email printout(s) taken off card statements (${r.checked} checked)`))
    .catch(err => console.warn('[Cards] email printouts not checked:', err instanceof Error ? err.message : err));
  // Card statements' payment lines linked to the payments logged (one payment, not two), and each card's cycle from its newest statement.
  // Then what the banks have shown since: a connected card's purchases, payments that left checking for a card.
  backfillCardPayments()
    .then(() => syncEveryCard())
    // The accounts bills were paid from, for owners with no card on file too.
    .then(() => fillEveryPaidFrom())
    .catch(err => console.warn('[Cards] payments not linked:', err instanceof Error ? err.message : err));
  // Manager statements fetched before each PDF was checked: lender letters from the manager's address set
  // aside, the rest recorded again in order (once; each statement is marked checked).
  redoUncheckedManagerStatements()
    .catch(err => console.warn('[Manager] statements not checked:', err instanceof Error ? err.message : err));
  // Notices read before they were tracked: brought in once (idempotent).
  importEarlierNotices()
    .then(r => r.created && console.log(`[Notices] ${r.created} earlier notice(s) brought into the tracker, ${r.open} still open`))
    .catch(err => console.warn('[Notices] earlier notices not imported:', err instanceof Error ? err.message : err));
})();

// The inbox agent reads every connected mailbox nightly at 1am, ahead of
// the 2am insights and 5am bookkeeper, so what it files is in their view.
(function scheduleInboxAgent() {
  const queueIt = () => gmailQueue.add('inbox-all', {}, { attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 20 } })
    .catch(err => console.warn('[InboxAgent] could not queue:', err instanceof Error ? err.message : err));
  const first = new Date();
  first.setHours(1, 0, 0, 0);
  if (first <= new Date()) first.setDate(first.getDate() + 1);
  setTimeout(() => { queueIt(); setInterval(queueIt, 24 * 60 * 60 * 1000); }, first.getTime() - Date.now());
  console.log(`[InboxAgent] Scheduled — next run at ${first.toLocaleString()}`);
})();

// Bank transactions sync nightly at 12:30am, so rent received and loan and
// bill payments made yesterday are matched before the morning. Until now
// they synced only when someone pressed Sync.
(function scheduleBankSync() {
  const run = async () => {
    const owners = await db.plaidItem.findMany({ where: { isActive: true }, distinct: ['userId'], select: { userId: true } }).catch(() => []);
    for (const { userId } of owners) {
      await syncAllWatchedAccounts(userId).catch(err => console.warn('[BankSync]', userId, err instanceof Error ? err.message : err));
    }
  };
  const first = new Date();
  first.setHours(0, 30, 0, 0);
  if (first <= new Date()) first.setDate(first.getDate() + 1);
  setTimeout(() => { run(); setInterval(run, 24 * 60 * 60 * 1000); }, first.getTime() - Date.now());
})();

// Statements are fetched by the 15-minute tick above (every 6 hours at most per
// account, and only when its next bill is due), or on demand via Fetch now.

// ── Startup cleanup: fetches left "running" by a worker that died ──
// If the worker process is killed mid-job (OOM, crash), its sync job stays
// PENDING and the row says "Fetching…" forever. But Render deploys without
// downtime: this worker starts while the old one is still finishing (and on
// SIGTERM hands its fetch over), and queued fetches are just waiting. So wait
// a minute, then mark only fetches that had started and that no worker is
// running or about to run.
setTimeout(async () => {
  try {
    const live = await scrapeQueue.getJobs(['active', 'waiting', 'prioritized', 'delayed', 'paused'], 0, 500);
    const busy = new Set(live.map(j => j.data?.utilityAccountId).filter(Boolean) as string[]);
    // The accounts riding along in a running sign-in are being fetched too: a deploy at midnight marked three
    // Waste Management accounts "Interrupted — press Fetch now" while the run that held them was still going.
    for (const id of [...busy]) for (const o of await sameLogin(id).catch(() => [])) busy.add(o.id);
    const cutoff = new Date(Date.now() - 60_000);
    const stuck = await db.syncJob.findMany({ where: { status: 'PENDING', completedAt: null, startedAt: { not: null, lt: cutoff } }, select: { id: true, utilityAccountId: true } });
    const dead = stuck.filter(j => !busy.has(j.utilityAccountId));
    if (dead.length) {
      await db.syncJob.updateMany({
        where: { id: { in: dead.map(j => j.id) } },
        data: { status: 'FAILED', completedAt: new Date(), progress: null, error: 'Interrupted when the background worker restarted (it ran out of memory, or an update) — press Fetch now to run it again.' },
      });
      await db.utilityAccount.updateMany({
        where: { id: { in: dead.map(j => j.utilityAccountId) }, lastSyncStatus: 'PENDING' },
        data: { lastSyncStatus: 'FAILED', lastSyncError: 'Sync interrupted — worker restarted. Press Fetch now or Sync to retry.' },
      });
      console.log(`[Startup] Marked ${dead.length} interrupted fetch(es) that no worker is running`);
    }
  } catch (err) {
    console.warn('[Startup] Could not clean stuck sync state:', err instanceof Error ? err.message : err);
  }
}, 75_000).unref();

// ── One-time cleanup: clear bad placeholder confirmation numbers ─────────────
(async () => {
  try {
    const confResult = await db.payment.updateMany({
      where: { confirmationNumber: { in: ['Number', 'number', 'N/A', 'None', 'null', 'undefined'] } },
      data: { confirmationNumber: null },
    });
    if (confResult.count > 0) {
      console.log(`[Cleanup] Cleared ${confResult.count} bad confirmationNumber value(s)`);
    }
    // Also clear overly generic payment method values captured by old regex
    const methodResult = await db.payment.updateMany({
      where: { paymentMethod: { in: ['Online', 'online', 'Automatic', 'automatic', 'Checking', 'checking', 'Debit', 'debit'] } },
      data: { paymentMethod: null },
    });
    if (methodResult.count > 0) {
      console.log(`[Cleanup] Cleared ${methodResult.count} bad paymentMethod value(s)`);
    }
  } catch (err) {
    console.warn('[Cleanup] Could not clean bad confirmationNumbers:', err);
  }
})();
