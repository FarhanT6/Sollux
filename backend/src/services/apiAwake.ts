/**
 * The background worker keeps the API awake: every 10 minutes it asks the API's /health (which answers
 * without the database), so Render's free instance — asleep after 15 minutes without a request — never
 * makes the first open wait for it to start. It needs no setting and no outside service: the API notes
 * its own public address when it starts (`app_settings` `api-url`, from Render's RENDER_EXTERNAL_URL;
 * BACKEND_URL overrides), and each ping's result is kept (`api-awake`, lib/apiAwake.ts) — when the API
 * last answered and the stretches it did not, with what it answered instead — for Settings → Account →
 * Speed check and the audit report.
 *
 * Before, cron-job.org pinged it; after 26 failed pings in a row (Render answering 503) it turned the
 * job off, and from then on every open waited for a sleeping server.
 */
import { db } from '../config/db';
import { afterPing, pingOrigin, readRecord, type AwakeRecord, type PingResult } from '../lib/apiAwake';

const URL_KEY = 'api-url';
const RECORD_KEY = 'api-awake';
/** Under Render's 15 minutes of quiet before it puts a free instance to sleep. */
export const PING_EVERY_MS = 10 * 60_000;
/** A server that was asleep takes up to a minute to start; one that answers within this is up. */
const PING_TIMEOUT_MS = 90_000;

/** The API's public address, kept when it starts so the worker knows what to ping. */
export async function noteApiUrl(): Promise<void> {
  const url = pingOrigin(process.env.RENDER_EXTERNAL_URL) ?? pingOrigin(process.env.BACKEND_URL);
  if (!url) return;
  await db.appSetting.upsert({ where: { key: URL_KEY }, create: { key: URL_KEY, value: url }, update: { value: url } })
    .catch(err => console.warn('[KeepAwake] address not kept:', err instanceof Error ? err.message : err));
}

async function apiUrl(): Promise<string | null> {
  const set = pingOrigin(process.env.BACKEND_URL);
  if (set) return set;
  const row = await db.appSetting.findUnique({ where: { key: URL_KEY } }).catch(() => null);
  return pingOrigin(row?.value);
}

export async function readAwake(): Promise<AwakeRecord> {
  const row = await db.appSetting.findUnique({ where: { key: RECORD_KEY } }).catch(() => null);
  return readRecord(row?.value);
}

/** What went wrong with a ping that got no answer, in a few words. */
function failure(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return `no answer in ${PING_TIMEOUT_MS / 1000} s`;
    const code = (err as Error & { cause?: { code?: string } }).cause?.code;
    return code ?? err.message.slice(0, 80);
  }
  return 'no answer';
}

/** Ask the API's /health once and keep the result. Null when the API's address is not known yet. */
export async function pingApi(now = () => new Date()): Promise<AwakeRecord | null> {
  const url = await apiUrl();
  if (!url) return null;
  const started = Date.now();
  let result: PingResult;
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(PING_TIMEOUT_MS), headers: { 'cache-control': 'no-store' } });
    await res.text().catch(() => '');
    result = res.ok ? { ok: true, ms: Date.now() - started } : { ok: false, status: `${res.status}${res.statusText ? ` ${res.statusText}` : ''}` };
  } catch (err) {
    result = { ok: false, status: failure(err) };
  }
  if (!result.ok) console.warn(`[KeepAwake] the API did not answer /health: ${result.status}`);
  else if (result.ms > 20_000) console.warn(`[KeepAwake] the API took ${Math.round(result.ms / 1000)} s to answer — it was asleep`);
  const next = afterPing(await readAwake(), url, result, now());
  const value = JSON.stringify(next);
  await db.appSetting.upsert({ where: { key: RECORD_KEY }, create: { key: RECORD_KEY, value }, update: { value } })
    .catch(err => console.warn('[KeepAwake] record not kept:', err instanceof Error ? err.message : err));
  return next;
}

/** In the worker process: a ping half a minute after it starts, then every 10 minutes. KEEP_API_AWAKE=false turns it off. */
export function startKeepAwake(): void {
  if (process.env.NODE_ENV === 'test' || process.env.KEEP_API_AWAKE === 'false') return;
  const tick = () => { void pingApi().catch(err => console.warn('[KeepAwake]', err instanceof Error ? err.message : err)); };
  setTimeout(tick, 30_000).unref();
  setInterval(tick, PING_EVERY_MS).unref();
}
