/**
 * Everything Sollux pays for on an account's behalf, recorded as it happens (`cost_events`), so the cost
 * of serving an account — and of each property, fetch, bill read and report — is known before a price is
 * put on it. Claude's tokens are recorded by ai/meter.ts (ai_usage); this is the rest: the cloud browser's
 * minutes and proxy data (services/browserMeter.ts), Plaid calls, texts, emails, address lookups. What is
 * billed by the month (bank links, storage, Stripe Connect accounts) is worked out by the report
 * (services/costReport.ts). Both count toward the account's usage allowance (ai/meter.ts).
 *
 * Unit prices are the admin's (app_settings `unit-costs`), else lib/unitCosts.ts's defaults; fixed monthly
 * bills (servers, database…) are kept in `fixed-costs` and shared out by the report.
 */
import { db } from '../config/db';
import { addSpend, currentUserId } from '../ai/meter';
import { COST_KINDS, UNIT_COSTS, priceOf, setPriceOverrides, type CostKind, type FixedCost } from '../lib/unitCosts';

const PRICES_KEY = 'unit-costs';
const FIXED_KEY = 'fixed-costs';

let loadedAt = 0;
/** Load the admin's unit prices (at most once a minute); priceOf reads them after. */
export async function loadPrices(): Promise<Record<CostKind, number>> {
  if (Date.now() - loadedAt > 60_000) {
    loadedAt = Date.now();
    const row = await db.appSetting.findUnique({ where: { key: PRICES_KEY } }).catch(() => null);
    try { setPriceOverrides(row ? JSON.parse(row.value) : {}); } catch { setPriceOverrides({}); }
  }
  return Object.fromEntries(COST_KINDS.map(k => [k, priceOf(k)])) as Record<CostKind, number>;
}

/** Set unit prices (only the kinds given; a null puts the default back). */
export async function setPrices(patch: Partial<Record<CostKind, number | null>>): Promise<Record<CostKind, number>> {
  const row = await db.appSetting.findUnique({ where: { key: PRICES_KEY } }).catch(() => null);
  let cur: Partial<Record<CostKind, number>> = {};
  try { cur = row ? JSON.parse(row.value) : {}; } catch { cur = {}; }
  for (const [k, v] of Object.entries(patch) as [CostKind, number | null][]) {
    if (!(k in UNIT_COSTS)) continue;
    if (v == null) delete cur[k]; else if (Number.isFinite(v) && v >= 0) cur[k] = v;
  }
  const value = JSON.stringify(cur);
  await db.appSetting.upsert({ where: { key: PRICES_KEY }, create: { key: PRICES_KEY, value }, update: { value } });
  loadedAt = 0;
  return loadPrices();
}

export async function fixedCosts(): Promise<FixedCost[]> {
  const row = await db.appSetting.findUnique({ where: { key: FIXED_KEY } }).catch(() => null);
  try {
    const v = row ? JSON.parse(row.value) : [];
    return Array.isArray(v) ? v.filter(x => x && typeof x.name === 'string' && Number.isFinite(Number(x.monthlyUsd))).map(x => ({ name: String(x.name).slice(0, 80), monthlyUsd: Number(x.monthlyUsd) })) : [];
  } catch { return []; }
}
export async function setFixedCosts(items: FixedCost[]): Promise<FixedCost[]> {
  const clean = items.filter(i => i.name.trim() && Number.isFinite(i.monthlyUsd) && i.monthlyUsd >= 0).slice(0, 40).map(i => ({ name: i.name.trim().slice(0, 80), monthlyUsd: Math.round(i.monthlyUsd * 100) / 100 }));
  const value = JSON.stringify(clean);
  await db.appSetting.upsert({ where: { key: FIXED_KEY }, create: { key: FIXED_KEY, value }, update: { value } });
  return clean;
}

/**
 * Record what one thing cost: `quantity` units of `kind` for `feature`, on the account the work is for
 * (given, else the one the request or job runs under). Never throws: a failed write must not fail the work.
 */
export async function recordCost(kind: CostKind, quantity: number, feature: string, userId?: string | null): Promise<number> {
  if (!(quantity > 0)) return 0;
  try {
    await loadPrices();
    const uid = userId === undefined ? currentUserId() : userId;
    const cost = priceOf(kind) * quantity;
    addSpend(uid, cost);
    await db.costEvent.create({ data: { userId: uid, kind, feature: feature.slice(0, 60), quantity, costUsd: cost.toFixed(6) } });
    return cost;
  } catch (err) {
    console.warn('[Costs] not recorded:', err instanceof Error ? err.message : err);
    return 0;
  }
}

/** Texts are billed by the segment: up to 160 plain characters, or 153 each once a message is split. */
export const smsSegments = (body: string) => (body.length <= 160 ? 1 : Math.ceil(body.length / 153));
