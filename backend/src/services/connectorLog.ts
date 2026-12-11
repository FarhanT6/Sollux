/**
 * Kept record of the connector's drops (lib/connectorLog.ts reads it): each owner's last drops in
 * `app_settings` `connector-log:<userId>`, and the times Sollux's API process started in `api-starts`,
 * so a drop that came with a server restart is told apart from one on the computer's side.
 */
import { db } from '../config/db';
import { connectionSummary, type ConnDrop, type ConnectionSummary } from '../lib/connectorLog';

const KEEP = 60;
const logKey = (userId: string) => `connector-log:${userId}`;
const STARTS = 'api-starts';

const readList = async <T>(key: string): Promise<T[]> => {
  const row = await db.appSetting.findUnique({ where: { key } }).catch(() => null);
  try { const v = row ? JSON.parse(row.value) : []; return Array.isArray(v) ? v as T[] : []; } catch { return []; }
};
const writeList = (key: string, list: unknown[]) => {
  const value = JSON.stringify(list.slice(-KEEP));
  return db.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
};

// One write at a time: a computer dropping every few seconds must not lose drops to a race.
let chain: Promise<unknown> = Promise.resolve();
const queue = (job: () => Promise<unknown>) => { chain = chain.then(job).catch(err => console.warn('[ConnectorLog]', err instanceof Error ? err.message : err)); return chain; };

/** A computer's connection ended. */
export function logDrop(userId: string, drop: ConnDrop): Promise<unknown> {
  return queue(async () => writeList(logKey(userId), [...await readList<ConnDrop>(logKey(userId)), drop]));
}

/** This API process started (a deploy, or a restart after a crash). */
export function noteApiStart(at = new Date()): Promise<unknown> {
  return queue(async () => writeList(STARTS, [...await readList<string>(STARTS), at.toISOString()]));
}

/** The owner's drops and the server's starts, summed up. */
export async function connectionHistory(userId: string): Promise<ConnectionSummary> {
  const [drops, starts] = await Promise.all([readList<ConnDrop>(logKey(userId)), readList<string>(STARTS)]);
  return connectionSummary(drops, starts);
}

/** Every owner's drops in the last day, as counts (the audit report: no names, no devices). */
export async function connectionAudit(userIds: string[]): Promise<{ apiStartsLastDay: number; owners: { dropsLastHour: number; dropsLastDay: number; medianUpSec: number | null; reasons: Record<string, number>; likely: string | null }[] }> {
  const starts = await readList<string>(STARTS);
  const day = Date.now() - 24 * 3600_000;
  const rows = await db.appSetting.findMany({ where: { key: { in: userIds.map(logKey) } } });
  const owners = rows.map(r => {
    let drops: ConnDrop[] = [];
    try { drops = JSON.parse(r.value); } catch { /* unreadable: none */ }
    const s = connectionSummary(drops, starts);
    const reasons: Record<string, number> = {};
    for (const d of drops) if (new Date(d.at).getTime() > day) reasons[d.why] = (reasons[d.why] ?? 0) + 1;
    return { dropsLastHour: s.dropsLastHour, dropsLastDay: s.dropsLastDay, medianUpSec: s.medianUpSec, reasons, likely: s.likely };
  }).filter(o => o.dropsLastDay > 0);
  return { apiStartsLastDay: starts.filter(s => new Date(s).getTime() > day).length, owners };
}
