/**
 * What each thing Sollux pays for costs, per unit — besides Claude's tokens (ai/meter.ts prices those).
 * The defaults are list prices or estimates, said which in `note`; the platform admin sets the real ones
 * from the invoices on Settings → Costs (app_settings `unit-costs`, services/costs.ts), and every report
 * after that uses them. Kept here, without the database, so the meter can price a call synchronously.
 */
export type CostKind =
  | 'WEB_SEARCH' | 'BROWSER_MINUTE' | 'PROXY_GB' | 'PLAID_ITEM_MONTH' | 'PLAID_AUTH' | 'PLAID_BALANCE'
  | 'SMS' | 'EMAIL' | 'MAPS_AUTOCOMPLETE' | 'MAPS_DETAILS' | 'STORAGE_GB_MONTH' | 'STRIPE_CONNECT_ACCOUNT_MONTH' | 'STRIPE_PAYOUT';

export interface UnitCost { usd: number; per: string; label: string; note: string; group: CostGroup }
export type CostGroup = 'ai' | 'browser' | 'banking' | 'messaging' | 'maps' | 'storage' | 'payments';

export const UNIT_COSTS: Record<CostKind, UnitCost> = {
  WEB_SEARCH: { usd: 0.01, per: 'search', label: 'Web searches (AI research)', note: 'Anthropic list price: $10 per 1,000 searches.', group: 'ai' },
  BROWSER_MINUTE: { usd: 0.002, per: 'minute', label: 'Sollux’s cloud browser', note: 'Estimate: the worker’s compute while a browser runs. Set it to the worker’s monthly bill ÷ browser minutes in a month. Runs on the owner’s own computer cost nothing.', group: 'browser' },
  PROXY_GB: { usd: 6, per: 'GB', label: 'Portal proxy data', note: 'Estimate: residential proxies list at $3–10 per GB. Counted only when PORTAL_PROXY_URL is set.', group: 'browser' },
  PLAID_ITEM_MONTH: { usd: 0.3, per: 'bank link a month', label: 'Plaid Transactions', note: 'Estimate: check the Plaid invoice (per connected item a month).', group: 'banking' },
  PLAID_AUTH: { usd: 1.5, per: 'bank link', label: 'Plaid Auth (once a link)', note: 'Estimate: check the Plaid invoice.', group: 'banking' },
  PLAID_BALANCE: { usd: 0.1, per: 'call', label: 'Plaid Balance', note: 'Estimate: check the Plaid invoice (per balance refresh).', group: 'banking' },
  SMS: { usd: 0.011, per: 'text segment', label: 'Text alerts (Twilio)', note: 'US list price about $0.0083 a segment, plus carrier fees.', group: 'messaging' },
  EMAIL: { usd: 0.001, per: 'email', label: 'Email alerts (SendGrid)', note: 'Estimate: the plan’s price ÷ the emails it sends.', group: 'messaging' },
  MAPS_AUTOCOMPLETE: { usd: 0.00283, per: 'request', label: 'Address suggestions (Google Places)', note: 'Estimate from Google’s list price; the free monthly credit is not taken off.', group: 'maps' },
  MAPS_DETAILS: { usd: 0.005, per: 'request', label: 'Address details (Google Places)', note: 'Estimate from Google’s list price.', group: 'maps' },
  STORAGE_GB_MONTH: { usd: 0.023, per: 'GB a month', label: 'File storage (S3)', note: 'S3 Standard list price; requests and downloads are not counted.', group: 'storage' },
  STRIPE_CONNECT_ACCOUNT_MONTH: { usd: 2, per: 'active account a month', label: 'Stripe Connect (rent collection)', note: 'Express accounts: $2 a month for each account paid out that month.', group: 'payments' },
  STRIPE_PAYOUT: { usd: 0.25, per: 'payment', label: 'Stripe payout fees', note: 'About $0.25 + 0.25% a payout, counted per rent payment.', group: 'payments' },
};

export const COST_KINDS = Object.keys(UNIT_COSTS) as CostKind[];

// The admin's prices, loaded by services/costs.ts; the defaults until then.
let overrides: Partial<Record<CostKind, number>> = {};
export function setPriceOverrides(o: Partial<Record<CostKind, number>>): void { overrides = { ...o }; }
/** A unit's price now: the admin's, else the default. */
export function priceOf(kind: CostKind): number {
  const v = overrides[kind];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : UNIT_COSTS[kind].usd;
}

/** One fixed monthly bill the platform pays whoever uses it (servers, the database, a proxy plan…). */
export interface FixedCost { name: string; monthlyUsd: number }

/** How a fixed bill is shared: by each account's share of the properties (an account with none pays none). */
export function fixedShare(total: number, accountProperties: number, allProperties: number): number {
  return allProperties > 0 ? Math.round((total * accountProperties / allProperties) * 100) / 100 : 0;
}

/** The value at fraction q (0–1) of numbers, interpolated (0 when there are none). */
export function quantileOf(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}

/**
 * What a month costs, fitted from the accounts: a base per account plus so much per property, by least
 * squares over accounts with properties (cost = base + perProperty × properties). With fewer than three
 * accounts, the median cost per property and no base.
 */
export function fitCost(points: { properties: number; cost: number }[]): { base: number; perProperty: number; n: number } {
  const p = points.filter(x => x.properties > 0);
  const r2 = (n: number) => Math.round(n * 100) / 100;
  if (p.length < 3) return { base: 0, perProperty: r2(quantileOf(p.map(x => x.cost / x.properties), 0.5)), n: p.length };
  const n = p.length, sx = p.reduce((s, x) => s + x.properties, 0), sy = p.reduce((s, x) => s + x.cost, 0);
  const sxx = p.reduce((s, x) => s + x.properties ** 2, 0), sxy = p.reduce((s, x) => s + x.properties * x.cost, 0);
  const d = n * sxx - sx * sx;
  if (d === 0) return { base: 0, perProperty: r2(sy / sx), n };
  const slope = (n * sxy - sx * sy) / d;
  const base = (sy - slope * sx) / n;
  // A negative base or slope is noise from too few accounts: fall back to cost per property.
  if (base < 0 || slope < 0) return { base: 0, perProperty: r2(sy / sx), n };
  return { base: r2(base), perProperty: r2(slope), n };
}
