/**
 * The background worker keeps the API awake and keeps a record of the times it did not answer
 * (services/apiAwake.ts). Pure: the record after a ping.
 *
 * Render's free instance sleeps after 15 minutes without a request, and the first visit after that
 * waits for it to start. An outside pinger (cron-job.org) did this, and turned itself off after a run
 * of failed pings — nothing said so, and every open was slow again from then on.
 */

/** A stretch of pings the API did not answer: from the first that failed to the first answered (null: still not). */
export interface Outage { from: string; to: string | null; status: string; pings: number }

export interface AwakeRecord {
  url: string | null;
  lastPing: string | null;
  lastOk: string | null;
  /** How long the last answered ping took: tens of seconds means the server was asleep and started for it. */
  lastMs: number | null;
  outages: Outage[];
}

export const EMPTY_AWAKE: AwakeRecord = { url: null, lastPing: null, lastOk: null, lastMs: null, outages: [] };

const KEEP = 20;

export type PingResult = { ok: true; ms: number } | { ok: false; status: string };

/** The record after one ping: an answer closes an open outage, a failure opens one or adds to it. */
export function afterPing(rec: AwakeRecord, url: string, r: PingResult, now: Date): AwakeRecord {
  const at = now.toISOString();
  const outages = [...rec.outages];
  const last = outages[outages.length - 1];
  const open = last && last.to === null ? last : null;
  if (r.ok) {
    if (open) outages[outages.length - 1] = { ...open, to: at };
    return { url, lastPing: at, lastOk: at, lastMs: r.ms, outages: outages.slice(-KEEP) };
  }
  if (open) outages[outages.length - 1] = { ...open, status: r.status, pings: open.pings + 1 };
  else outages.push({ from: at, to: null, status: r.status, pings: 1 });
  return { ...rec, url, lastPing: at, outages: outages.slice(-KEEP) };
}

/** The stored record, whatever shape it was saved in. */
export function readRecord(value: string | null | undefined): AwakeRecord {
  if (!value) return { ...EMPTY_AWAKE };
  try {
    const v = JSON.parse(value) as Partial<AwakeRecord>;
    return {
      url: typeof v.url === 'string' ? v.url : null,
      lastPing: typeof v.lastPing === 'string' ? v.lastPing : null,
      lastOk: typeof v.lastOk === 'string' ? v.lastOk : null,
      lastMs: typeof v.lastMs === 'number' ? v.lastMs : null,
      outages: Array.isArray(v.outages) ? v.outages.filter(o => o && typeof o.from === 'string') : [],
    };
  } catch { return { ...EMPTY_AWAKE }; }
}

/** An address to ping: https only (a developer's own machine is never pinged), its origin alone. */
export function pingOrigin(u: string | null | undefined): string | null {
  try { const x = new URL(u ?? ''); return x.protocol === 'https:' ? x.origin : null; } catch { return null; }
}
