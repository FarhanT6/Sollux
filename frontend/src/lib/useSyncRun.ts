import { useCallback, useEffect, useRef, useState } from 'react';
import { getSyncStatus, syncUtility, type SyncRun, type SyncStatus } from '../api/client';

/**
 * Sync on an account page, phone and computer alike: pressing it queues a fetch whose run exists at once
 * (backend `POST /utilities/:id/sync`), and the page follows that run — queued, each step it takes, a code
 * the site asks for, then done or failed — instead of looking for the account's own status two seconds
 * later, finding the last run's and stopping ("Syncing…" for a second, then nothing).
 */
const POLL_MS = 2500;
/** Waiting this long in the queue: say so and stop polling (no worker is picking it up). */
const GIVE_UP_QUEUED_MS = 10 * 60_000;

export const runActive = (r: SyncRun | null | undefined) => !!r && (r.state === 'queued' || r.state === 'running');

/** The run in a line, with a tone: what it is doing, or how it ended. */
export function syncRunLine(r: SyncRun | null | undefined): { text: string; tone: 'busy' | 'good' | 'bad' | 'muted' } | null {
  if (!r) return null;
  if (r.state === 'queued') return r.stuck
    ? { text: 'Still waiting in line — the background worker has not picked it up (it may be restarting). It starts when it does.', tone: 'bad' }
    : { text: r.progress ?? 'Queued — waiting for the background worker', tone: 'muted' };
  if (r.state === 'running') return { text: r.progress ?? 'Fetching…', tone: 'busy' };
  if (r.state === 'done') return { text: `Fetched${r.statementsFound ? ` · ${r.statementsFound} statement${r.statementsFound === 1 ? '' : 's'} found` : ' · nothing new'}${r.progress && !/^Starting/.test(r.progress) ? ` — ${r.progress}` : ''}`, tone: 'good' };
  return { text: `Fetch failed: ${r.error ?? 'it stopped without saying why.'}`, tone: 'bad' };
}

export function useSyncRun(accountId: string | undefined, opts: {
  /** Each status read (the code the site asks for, the account's own status). */
  onStatus?: (s: SyncStatus) => void;
  /** The run ended (done or failed): reload what it may have filed. */
  onEnded?: (r: SyncRun) => void;
  /** Nothing was queued (no login, an email-read account): why. */
  onMessage?: (m: string) => void;
} = {}) {
  const [run, setRun] = useState<SyncRun | null>(null);
  // Only a run followed from queued or running ends with a word; one already over when the page opened stays quiet.
  const [followed, setFollowed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const following = useRef(false);

  const stop = () => { if (timer.current) clearTimeout(timer.current); timer.current = null; };
  const poll = useCallback(async () => {
    if (!accountId) return;
    stop();
    let s: SyncStatus | null = null;
    try { s = await getSyncStatus(accountId); } catch { /* a dropped request: try again */ }
    if (s) {
      setRun(s.run);
      optsRef.current.onStatus?.(s);
    }
    const r = s?.run ?? null;
    const waitedTooLong = r?.state === 'queued' && Date.now() - Date.parse(r.createdAt) > GIVE_UP_QUEUED_MS;
    if (!s || (runActive(r) && !waitedTooLong)) {
      if (runActive(r)) { following.current = true; setFollowed(true); }
      timer.current = setTimeout(() => void poll(), POLL_MS);
    } else if (following.current && r) {
      following.current = false;
      optsRef.current.onEnded?.(r);
    }
  }, [accountId]);

  // A run already under way when the page opens (started on another device, or by the schedule) is followed too.
  useEffect(() => { void poll(); return stop; }, [poll]);

  const start = useCallback(async () => {
    if (!accountId) return;
    const r = await syncUtility(accountId);
    if (!r.syncJobId) { optsRef.current.onMessage?.(r.message ?? 'Nothing to sync for this account.'); return; }
    following.current = true; setFollowed(true);
    setRun(prev => (runActive(prev) ? prev : { state: 'queued', stuck: false, progress: 'Queued — waiting for the background worker', error: null, createdAt: new Date().toISOString(), startedAt: null, completedAt: null, statementsFound: 0, costUsd: null }));
    timer.current = setTimeout(() => void poll(), 1200);
  }, [accountId, poll]);

  return { run, active: runActive(run), followed, start, refresh: poll };
}
