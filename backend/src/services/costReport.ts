/**
 * What serving each account costs, for a month — the data a price is set from (Settings → Costs, platform
 * admin only; routes/platformCosts.ts). Everything Sollux pays for on an account's behalf:
 *   - Claude's tokens and web searches (ai_usage, ai/meter.ts);
 *   - the cloud browser's minutes and proxy data, Plaid calls, texts, emails, address lookups (cost_events,
 *     services/costs.ts);
 *   - what is billed by the month, worked out here: bank links (Plaid items live in the month), files
 *     stored (the account's share of the bucket), Stripe Connect (an account paid out that month, and a
 *     payout fee per payment);
 *   - the fixed bills (servers, the database…) the admin enters, shared by each account's share of the
 *     properties.
 * With the account's size (properties, units, utility accounts, banks) beside it, the cost per property,
 * the unit costs of the work itself (a fetch, a bill read, a property report) and a fitted cost line
 * (a base per account plus so much per property: lib/unitCosts.ts fitCost).
 */
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { isPlatformAdmin } from '../lib/plans';
import { UNIT_COSTS, fitCost, fixedShare, quantileOf, type CostGroup, type CostKind } from '../lib/unitCosts';
import { defaultAllowance } from '../ai/meter';
import { fixedCosts, loadPrices } from './costs';
import { storageByAccount } from './storageUsage';

const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10000) / 10000;

export function monthRange(month: string): { start: Date; end: Date } {
  const [y, m] = month.split('-').map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

export interface AccountCost {
  userId: string | null; email: string; name: string; isDemo: boolean; admin: boolean;
  properties: number; units: number; utilityAccounts: number; banks: number; connector: boolean; fetchRuns: number;
  aiCalls: number; ai: number; webSearches: number; webSearch: number;
  browserMinutes: number; browser: number; proxyGb: number; proxy: number;
  banking: number; messaging: number; maps: number; storageGb: number; storage: number; payments: number;
  variable: number; fixedShare: number; total: number; perProperty: number | null;
  allowance: number | null; allowanceSet: boolean;
}

/** One month's costs, by account, by kind and by feature. */
export async function costReport(month: string) {
  const { start, end } = monthRange(month);
  const days = Math.round((end.getTime() - start.getTime()) / 86_400_000);
  // The part of the month that has passed, for a monthly charge in the month in progress.
  const elapsed = Math.min(1, Math.max(0, (Date.now() - start.getTime()) / (end.getTime() - start.getTime())));
  const prices = await loadPrices();
  const fixed = await fixedCosts();
  const fixedTotal = r2(fixed.reduce((t, f) => t + f.monthlyUsd, 0));

  const owners = await db.user.findMany({
    where: { ownerUserId: null },
    select: { id: true, email: true, fullName: true, isDemo: true, subscriptionTier: true, usageAllowanceUsd: true },
  });
  const count = async (sql: Prisma.Sql) => new Map((await db.$queryRaw<{ userId: string; n: number }[]>(sql)).map(r => [r.userId, Number(r.n)]));
  const [props, units, accts, runs, connectors, plaid, ai, events, stripeRows, storage] = await Promise.all([
    count(Prisma.sql`SELECT "userId", count(*)::int AS n FROM properties GROUP BY "userId"`),
    count(Prisma.sql`SELECT p."userId", count(*)::int AS n FROM units u JOIN properties p ON p.id = u."propertyId" GROUP BY p."userId"`),
    count(Prisma.sql`SELECT p."userId", count(*)::int AS n FROM utility_accounts a JOIN properties p ON p.id = a."propertyId" WHERE a."isActive" GROUP BY p."userId"`),
    count(Prisma.sql`SELECT p."userId", count(*)::int AS n FROM sync_jobs j JOIN utility_accounts a ON a.id = j."utilityAccountId" JOIN properties p ON p.id = a."propertyId" WHERE j."startedAt" >= ${start} AND j."startedAt" < ${end} GROUP BY p."userId"`),
    count(Prisma.sql`SELECT "userId", count(*)::int AS n FROM connector_devices GROUP BY "userId"`),
    // A bank link counts for the month when it was linked before the month ended and was still linked in it.
    count(Prisma.sql`SELECT "userId", count(*)::int AS n FROM plaid_items WHERE "createdAt" < ${end} AND ("isActive" OR "updatedAt" >= ${start}) GROUP BY "userId"`),
    db.aiUsage.groupBy({ by: ['userId'], where: { createdAt: { gte: start, lt: end }, test: false }, _sum: { costUsd: true, webSearches: true }, _count: { _all: true } }),
    db.costEvent.groupBy({ by: ['userId', 'kind'], where: { at: { gte: start, lt: end } }, _sum: { costUsd: true, quantity: true } }),
    db.$queryRaw<{ userId: string; n: number; amount: number }[]>(Prisma.sql`SELECT p."userId", count(*)::int AS n, coalesce(sum(r.amount), 0)::float AS amount FROM rent_payments r JOIN leases l ON l.id = r."leaseId" JOIN units u ON u.id = l."unitId" JOIN properties p ON p.id = u."propertyId" WHERE r."stripePaymentIntentId" IS NOT NULL AND r.status = 'RECEIVED' AND r."paidDate" >= ${start} AND r."paidDate" < ${end} GROUP BY p."userId"`),
    storageByAccount(),
  ]);
  const aiBy = new Map(ai.map(a => [a.userId, a]));
  const ev = (uid: string | null, kind: CostKind) => events.find(e => e.userId === uid && e.kind === kind);
  const evCost = (uid: string | null, kinds: CostKind[]) => kinds.reduce((t, k) => t + Number(ev(uid, k)?._sum.costUsd ?? 0), 0);
  const stripeBy = new Map(stripeRows.map(s => [s.userId, s]));
  const allProperties = [...props.values()].reduce((t, n) => t + n, 0);
  const groupOf = (k: CostKind): CostGroup => UNIT_COSTS[k].group;
  const kindsIn = (g: CostGroup) => (Object.keys(UNIT_COSTS) as CostKind[]).filter(k => groupOf(k) === g);

  const row = (u: { id: string | null; email: string; fullName: string; isDemo: boolean; subscriptionTier: string; usageAllowanceUsd: unknown }): AccountCost => {
    const id = u.id;
    const a = id ? aiBy.get(id) : aiBy.get(null);
    const searches = Number(a?._sum.webSearches ?? 0);
    const webSearch = searches * prices.WEB_SEARCH;
    const aiAll = Number(a?._sum.costUsd ?? 0);
    const banks = id ? plaid.get(id) ?? 0 : 0;
    const banking = evCost(id, ['PLAID_AUTH', 'PLAID_BALANCE']) + banks * prices.PLAID_ITEM_MONTH * (month === new Date().toISOString().slice(0, 7) ? elapsed : 1);
    const st = id ? stripeBy.get(id) : undefined;
    const payments = st ? prices.STRIPE_CONNECT_ACCOUNT_MONTH + st.n * prices.STRIPE_PAYOUT + st.amount * 0.0025 : 0;
    const storageBytes = id ? storage.get(id) ?? 0 : 0;
    const storageGb = storageBytes / 1e9;
    const storageCost = storageGb * prices.STORAGE_GB_MONTH;
    const browser = evCost(id, ['BROWSER_MINUTE']);
    const proxy = evCost(id, ['PROXY_GB']);
    const messaging = evCost(id, kindsIn('messaging'));
    const maps = evCost(id, kindsIn('maps'));
    const variable = aiAll + browser + proxy + banking + messaging + maps + storageCost + payments;
    const properties = id ? props.get(id) ?? 0 : 0;
    const share = fixedShare(fixedTotal, properties, allProperties);
    const total = variable + share;
    const admin = !!id && isPlatformAdmin({ email: u.email, subscriptionTier: u.subscriptionTier });
    const allowanceSet = u.usageAllowanceUsd != null;
    return {
      userId: id, email: u.email, name: u.fullName, isDemo: u.isDemo, admin,
      properties, units: id ? units.get(id) ?? 0 : 0, utilityAccounts: id ? accts.get(id) ?? 0 : 0, banks, connector: !!id && (connectors.get(id) ?? 0) > 0,
      fetchRuns: id ? runs.get(id) ?? 0 : 0,
      aiCalls: a?._count._all ?? 0, ai: r2(aiAll - webSearch), webSearches: searches, webSearch: r2(webSearch),
      browserMinutes: Math.round(Number(ev(id, 'BROWSER_MINUTE')?._sum.quantity ?? 0)), browser: r2(browser),
      proxyGb: r4(Number(ev(id, 'PROXY_GB')?._sum.quantity ?? 0)), proxy: r2(proxy),
      banking: r2(banking), messaging: r2(messaging), maps: r2(maps), storageGb: r4(storageGb), storage: r2(storageCost), payments: r2(payments),
      variable: r2(variable), fixedShare: share, total: r2(total), perProperty: properties ? r2(total / properties) : null,
      allowance: admin ? null : allowanceSet ? Number(u.usageAllowanceUsd) : u.subscriptionTier === 'COMP' ? null : defaultAllowance(),
      allowanceSet,
    };
  };
  const accounts = owners.map(row).filter(a => a.properties > 0 || a.variable > 0).sort((x, y) => y.total - x.total);
  // Costs no account could be named for (a public form's email, a job with no account).
  const unattributed = row({ id: null, email: '', fullName: 'Not tied to an account', isDemo: false, subscriptionTier: '', usageAllowanceUsd: null });

  const all = [...accounts, unattributed];
  const sum = (k: keyof AccountCost) => r2(all.reduce((t, a) => t + (Number(a[k]) || 0), 0));
  const totals = {
    ai: sum('ai'), webSearch: sum('webSearch'), browser: sum('browser'), proxy: sum('proxy'), banking: sum('banking'), messaging: sum('messaging'),
    maps: sum('maps'), storage: sum('storage'), payments: sum('payments'), variable: sum('variable'), fixed: fixedTotal,
  };

  // What each piece of work costs: AI by feature (a bill read tagged by its job counts as its feature),
  // and the costs recorded by feature.
  const [aiFeatures, eventFeatures, reports] = await Promise.all([
    db.aiUsage.groupBy({ by: ['feature'], where: { createdAt: { gte: start, lt: end }, test: false }, _sum: { costUsd: true, webSearches: true }, _count: { _all: true } }),
    db.costEvent.groupBy({ by: ['feature', 'kind'], where: { at: { gte: start, lt: end } }, _sum: { costUsd: true, quantity: true }, _count: { _all: true } }),
    db.propertyReport.count({ where: { startedAt: { gte: start, lt: end }, status: 'DONE' } }),
  ]);
  const features = [
    ...aiFeatures.map(f => ({ feature: f.feature, what: 'AI', count: f._count._all, quantity: null as number | null, unit: 'call', usd: r2(Number(f._sum.costUsd ?? 0)), each: f._count._all ? r4(Number(f._sum.costUsd ?? 0) / f._count._all) : 0 })),
    ...eventFeatures.map(f => ({ feature: f.feature, what: UNIT_COSTS[f.kind as CostKind]?.label ?? f.kind, count: f._count._all, quantity: r2(Number(f._sum.quantity ?? 0)), unit: UNIT_COSTS[f.kind as CostKind]?.per ?? '', usd: r2(Number(f._sum.costUsd ?? 0)), each: f._count._all ? r4(Number(f._sum.costUsd ?? 0) / f._count._all) : 0 })),
  ].sort((a, b) => b.usd - a.usd);

  // The work as a customer sees it: a fetch (the agent, its bill reads and its browser), a property report.
  const featureUsd = (re: RegExp) => features.filter(f => re.test(f.feature)).reduce((t, f) => t + f.usd, 0);
  const fetchRuns = all.reduce((t, a) => t + a.fetchRuns, 0);
  const perFetch = fetchRuns ? r2(featureUsd(/^(portal-agent|portal-fetch|card-fetch|bill-read@portal)/) / fetchRuns) : null;
  const perReport = reports ? r2(featureUsd(/^property-report/) / reports) : null;

  // What an account costs as it grows, from the real accounts (not the demo or the admin's own).
  const real = accounts.filter(a => !a.isDemo && !a.admin && a.properties > 0);
  const basis = real.length >= 3 ? real : accounts.filter(a => !a.isDemo && a.properties > 0);
  const perProp = basis.map(a => a.variable / a.properties);
  return {
    month, days, inProgress: month === new Date().toISOString().slice(0, 7), elapsed: r2(elapsed),
    prices: (Object.keys(UNIT_COSTS) as CostKind[]).map(k => ({ kind: k, ...UNIT_COSTS[k], usd: prices[k], default: UNIT_COSTS[k].usd })),
    fixed, totals, accounts, unattributed,
    features: features.slice(0, 60),
    unitEconomics: {
      accounts: basis.length, fetchRuns, perFetch, reports, perReport,
      perPropertyMedian: r2(quantileOf(perProp, 0.5)), perPropertyP90: r2(quantileOf(perProp, 0.9)), perPropertyMax: r2(perProp.length ? Math.max(...perProp) : 0),
      fixedPerProperty: allProperties ? r2(fixedTotal / allProperties) : null,
      fit: fitCost(basis.map(a => ({ properties: a.properties, cost: a.variable }))),
      basedOn: real.length >= 3 ? 'customers' : 'every account with properties (fewer than three customers yet)',
    },
  };
}

/** The last `n` months' totals, for the trend. */
export async function costHistory(n = 6) {
  const now = new Date();
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const month = d.toISOString().slice(0, 7);
    const { start, end } = monthRange(month);
    const [ai, other] = await Promise.all([
      db.aiUsage.aggregate({ where: { createdAt: { gte: start, lt: end }, test: false }, _sum: { costUsd: true } }),
      db.costEvent.aggregate({ where: { at: { gte: start, lt: end } }, _sum: { costUsd: true } }),
    ]);
    out.push({ month, ai: r2(Number(ai._sum.costUsd ?? 0)), other: r2(Number(other._sum.costUsd ?? 0)) });
  }
  return out;
}

/** The month's accounts as CSV, one row each, for a spreadsheet. */
export function costCsv(r: Awaited<ReturnType<typeof costReport>>): string {
  const cols: (keyof AccountCost)[] = ['email', 'properties', 'units', 'utilityAccounts', 'banks', 'connector', 'fetchRuns', 'aiCalls', 'ai', 'webSearches', 'webSearch', 'browserMinutes', 'browser', 'proxyGb', 'proxy', 'banking', 'messaging', 'maps', 'storageGb', 'storage', 'payments', 'variable', 'fixedShare', 'total', 'perProperty', 'allowance'];
  const cell = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [['month', ...cols].join(','), ...[...r.accounts, r.unattributed].map(a => [r.month, ...cols.map(c => cell(c === 'email' && !a.userId ? 'not tied to an account' : a[c]))].join(','))].join('\n');
}
