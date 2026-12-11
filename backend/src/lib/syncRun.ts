/**
 * Where one fetch of an account stands, from its sync job (pure): queued until the worker picks it up
 * (stuck when that has not happened in two minutes — no worker running), running with its live step,
 * then done or failed. A run still "running" long past its limit was cut off by a worker restart.
 * Shared by Settings → AI usage's portal list and the account page's Sync (`GET /utilities/:id/sync-status`).
 */
export interface SyncJobRow {
  status: string; progress: string | null; error: string | null;
  createdAt: Date; startedAt: Date | null; completedAt: Date | null; statementsFound: number; costUsd: unknown;
}
export interface SyncRun {
  state: 'queued' | 'running' | 'done' | 'failed'; stuck: boolean; progress: string | null; error: string | null;
  createdAt: Date; startedAt: Date | null; completedAt: Date | null; statementsFound: number; costUsd: number | null;
}

export const CUT_OFF_MS = 15 * 60_000;
export const STUCK_MS = 2 * 60_000;

export function syncRunStatus(j: SyncJobRow, now = Date.now()): SyncRun {
  // Pending with no start time: still in the queue.
  let state: SyncRun['state'] = j.status === 'PENDING' ? (j.startedAt ? 'running' : 'queued') : j.status === 'SUCCESS' ? 'done' : 'failed';
  const cutOff = state === 'running' && now - j.startedAt!.getTime() > CUT_OFF_MS;
  if (cutOff) state = 'failed';
  const stuck = state === 'queued' && now - j.createdAt.getTime() > STUCK_MS;
  return {
    state, stuck, progress: cutOff ? null : j.progress,
    error: cutOff ? 'The run stopped without finishing (the background worker restarted). Try again.' : j.error,
    createdAt: j.createdAt, startedAt: j.startedAt, completedAt: j.completedAt, statementsFound: j.statementsFound,
    costUsd: j.costUsd == null ? null : Number(j.costUsd),
  };
}
