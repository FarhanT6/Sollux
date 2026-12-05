/**
 * What Claude costs Sollux, call by call. Every request goes through here
 * (models.ts): it is refused once the month's spend reaches the budget, and
 * afterwards its tokens and their price are written to ai_usage under the
 * feature that asked, so the spend page can say where the money went.
 *
 *   AI_MONTHLY_BUDGET       dollars per calendar month for the whole app
 *                           (default 25; "none" turns the cap off)
 *   AI_USER_MONTHLY_BUDGET  dollars per account per month, a ceiling on top
 *                           of the account's usage allowance (allowanceOf)
 *
 * An account's allowance covers everything Sollux pays for on its behalf —
 * Claude, web searches, the cloud browser, Plaid, texts (services/costs.ts) —
 * so no one account's use, however large its portfolio, runs up the bill.
 *
 * When the cap is reached every feature falls back to what it does without
 * Claude (plain-text bill reading, template messages), and nothing is lost.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import { db } from '../config/db';
import { isPlatformAdmin } from '../lib/plans';
import { priceOf } from '../lib/unitCosts';

/** Dollars per million tokens: [input, output]. Cache writes cost 1.25× input, reads 0.1×. */
const PRICES: [RegExp, number, number][] = [
  [/haiku-5/, 0.1, 0.5],
  [/haiku-4/, 1, 5],
  [/sonnet-5/, 2, 10],
  [/sonnet/, 3, 15],
  [/opus-5-5/, 4, 20],
  [/opus/, 5, 25],
  [/fable|mythos/, 10, 50],
];
const tokenPriceOf = (model: string): [number, number] => {
  const p = PRICES.find(([re]) => re.test(model));
  return p ? [p[1], p[2]] : [5, 25]; // unknown: priced like Opus, so the cap errs on the safe side
};

export function costOf(model: string, u: Pick<Anthropic.Usage, 'input_tokens' | 'output_tokens'> & { cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null; server_tool_use?: { web_search_requests?: number | null } | null }): number {
  const [inp, out] = tokenPriceOf(model);
  return (u.input_tokens * inp + (u.cache_creation_input_tokens ?? 0) * inp * 1.25 + (u.cache_read_input_tokens ?? 0) * inp * 0.1 + u.output_tokens * out) / 1_000_000
    + webSearchesOf(u) * priceOf('WEB_SEARCH');
}
/** Web searches a call made: billed apart from its tokens ($10 per 1,000), and missed by the meter before. */
export const webSearchesOf = (u: { server_tool_use?: { web_search_requests?: number | null } | null }) => Math.max(0, Number(u.server_tool_use?.web_search_requests ?? 0) || 0);

/** Who a call is for, carried through async work without threading it through every function. */
/** `source`: the job a bill read ran for (statement-audit, reread, inbox, portal, drive), so the spend page can say which job spent it. */
export interface AiContext { userId?: string | null; test?: boolean; source?: string }
const store = new AsyncLocalStorage<AiContext>();
export const withAiContext = <T>(ctx: AiContext, fn: () => Promise<T>): Promise<T> => store.run({ ...store.getStore(), ...ctx }, fn);
const ctx = () => store.getStore() ?? {};
/** The account the current request or job is for (what services/costs.ts files a cost under). */
export const currentUserId = (): string | null => ctx().userId ?? null;

export class AiBudgetError extends Error {
  constructor(message: string) { super(message); this.name = 'AiBudgetError'; }
}

const budget = (name: string, dflt: number | null): number | null => {
  const v = process.env[name]?.trim();
  if (!v) return dflt;
  if (v.toLowerCase() === 'none') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};
/** The budget from Render's environment alone (the default when nothing is set in the app). */
export const envMonthlyBudget = () => budget('AI_MONTHLY_BUDGET', 25);
// Set from Settings → AI usage (app_settings), read at most once a minute;
// it wins over the environment, so the owner changes it without Render.
let setting: { at: number; value: number | null | undefined } | null = null;
export async function monthlyBudget(): Promise<number | null> {
  if (!setting || Date.now() - setting.at > 60_000) {
    const row = await db.appSetting.findUnique({ where: { key: 'AI_MONTHLY_BUDGET' } }).catch(() => null);
    const v = row?.value?.trim().toLowerCase();
    setting = { at: Date.now(), value: v == null ? undefined : v === 'none' ? null : Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined };
  }
  return setting.value === undefined ? envMonthlyBudget() : setting.value;
}
/** Set the app-wide budget (null: no cap). */
export async function setMonthlyBudget(value: number | null): Promise<void> {
  const v = value == null ? 'none' : String(value);
  await db.appSetting.upsert({ where: { key: 'AI_MONTHLY_BUDGET' }, create: { key: 'AI_MONTHLY_BUDGET', value: v }, update: { value: v } });
  setting = { at: Date.now(), value };
}
const userBudget = () => budget('AI_USER_MONTHLY_BUDGET', null);

const monthStart = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)); };

// The month's spend, read from the database at most once a minute and kept
// current in between by adding each call as it is recorded.
let spent: { at: number; month: number; total: number; aiTotal: number; byUser: Map<string, number> } | null = null;
async function spend(): Promise<NonNullable<typeof spent>> {
  const month = monthStart().getTime();
  if (spent && spent.month === month && Date.now() - spent.at < 60_000) return spent;
  const [rows, other] = await Promise.all([
    db.aiUsage.groupBy({ by: ['userId'], where: { createdAt: { gte: monthStart() } }, _sum: { costUsd: true } }),
    db.costEvent.groupBy({ by: ['userId'], where: { at: { gte: monthStart() } }, _sum: { costUsd: true } }).catch(() => []),
  ]);
  const byUser = new Map<string, number>();
  let total = 0, aiTotal = 0;
  for (const r of rows) { const c = Number(r._sum.costUsd ?? 0); total += c; aiTotal += c; if (r.userId) byUser.set(r.userId, (byUser.get(r.userId) ?? 0) + c); }
  for (const r of other) { const c = Number(r._sum.costUsd ?? 0); total += c; if (r.userId) byUser.set(r.userId, (byUser.get(r.userId) ?? 0) + c); }
  spent = { at: Date.now(), month, total, aiTotal, byUser };
  return spent;
}

/** A cost recorded outside Claude (services/costs.ts): counted toward the account's allowance at once. */
export function addSpend(userId: string | null, cost: number): void {
  if (spent) { spent.total += cost; if (userId) spent.byUser.set(userId, (spent.byUser.get(userId) ?? 0) + cost); }
}

/** Claude's spend this month, app-wide (the app's AI budget caps this). */
export async function monthSpend(): Promise<number> { return (await spend()).aiTotal; }

/**
 * What an account may spend this month on everything Sollux pays for (Claude, searches, the cloud browser,
 * Plaid, texts), or null for no limit: the admin has none, an account set by the admin on Settings → Costs
 * has its own, accounts that predate billing (COMP) have none, and every other account has
 * ACCOUNT_MONTHLY_ALLOWANCE (default $15) — free early access, with a ceiling. AI_USER_MONTHLY_BUDGET caps
 * them all. Read at most every 10 minutes.
 */
export const defaultAllowance = () => budget('ACCOUNT_MONTHLY_ALLOWANCE', 15);
const allowances = new Map<string, { at: number; value: number | null }>();
export async function allowanceOf(userId: string): Promise<number | null> {
  const hit = allowances.get(userId);
  if (hit && Date.now() - hit.at < 600_000) return hit.value;
  const u = await db.user.findUnique({ where: { id: userId }, select: { email: true, subscriptionTier: true, usageAllowanceUsd: true } });
  let value: number | null = null;
  if (u && !isPlatformAdmin(u)) {
    value = u.usageAllowanceUsd != null ? Number(u.usageAllowanceUsd) : u.subscriptionTier === 'COMP' ? null : defaultAllowance();
  }
  const ceiling = userBudget();
  if (ceiling != null) value = value == null ? ceiling : Math.min(value, ceiling);
  allowances.set(userId, { at: Date.now(), value });
  return value;
}
/** Forget a cached allowance (the admin just changed it). */
export const forgetAllowance = (userId: string) => { allowances.delete(userId); };

/** This account's spend so far this month. */
export async function accountSpend(userId: string): Promise<number> { return (await spend()).byUser.get(userId) ?? 0; }

/** Throws AiBudgetError when this month's budget (the app's, or this account's) is used up. */
export async function checkBudget(feature: string): Promise<void> {
  const cap = await monthlyBudget();
  const s = await spend();
  if (cap != null && s.aiTotal >= cap) {
    throw new AiBudgetError(`AI budget for the month reached ($${s.aiTotal.toFixed(2)} of $${cap}) — ${feature} skipped. Raise AI_MONTHLY_BUDGET on Render to continue.`);
  }
  const uid = ctx().userId;
  if (!uid) return;
  const allowance = await allowanceOf(uid);
  if (allowance != null && (s.byUser.get(uid) ?? 0) >= allowance) {
    throw new AiBudgetError(`This account's usage allowance for the month ($${allowance}) is used up — ${feature} skipped. It renews on the 1st.`);
  }
}

/** Write one call's tokens and cost. Never throws: a failed write must not fail the feature. */
export async function recordUsage(feature: string, model: string, usage: Anthropic.Usage, fellBack = false): Promise<number> {
  const cost = costOf(model, usage);
  const { userId = null, test = false, source } = ctx();
  // A bill read is tagged with the job it ran for: "bill-read@inbox".
  if (source && feature.startsWith('bill-')) feature = `${feature}@${source}`;
  if (spent) { spent.total += cost; spent.aiTotal += cost; if (userId) spent.byUser.set(userId, (spent.byUser.get(userId) ?? 0) + cost); }
  await db.aiUsage.create({
    data: {
      feature, model, userId, test, fellBack, webSearches: webSearchesOf(usage as { server_tool_use?: { web_search_requests?: number | null } | null }),
      inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0, cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      costUsd: cost.toFixed(6),
    },
  }).catch(err => console.warn('[AI spend] could not record:', err instanceof Error ? err.message : err));
  return cost;
}

/**
 * The previous answer for this key when the facts behind it are the same;
 * otherwise ask, and keep the answer. A nightly job that finds the same leak
 * or the same list of overdue bills does not pay to have it re-worded.
 */
export async function memoAnswer(key: string, facts: unknown, ask: () => Promise<string>): Promise<string> {
  const inputHash = createHash('sha256').update(JSON.stringify(facts)).digest('hex');
  const prev = await db.aiMemo.findUnique({ where: { key } }).catch(() => null);
  if (prev && prev.inputHash === inputHash) return prev.answer;
  const answer = await ask();
  if (answer) await db.aiMemo.upsert({ where: { key }, create: { key, inputHash, answer }, update: { inputHash, answer } }).catch(() => {});
  return answer;
}
