/**
 * "Something changed — show it": after any save, payment or delete (the API client calls `dataChanged` on every
 * successful write), the parts of the app on screen that registered with `useDataRefresh` load their data again, in
 * this tab and in every other open Sollux tab (BroadcastChannel). A tab coming back after a while in the background
 * loads again too. Before, only the part a change was made from reloaded: the menu's counts, the Overview, another
 * panel on the same page or another tab kept the old figures until the page was refreshed by hand.
 */
import { useEffect, useRef } from 'react';

type Listener = () => void;
const listeners = new Set<Listener>();
const channel: BroadcastChannel | null = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('sollux-data') : null;
let timer: ReturnType<typeof setTimeout> | null = null;
// A change seen while the tab was hidden: shown when it is looked at again.
let missed = false;

let generation = 0;
export function readGeneration() { return generation; }
function notify() {
  generation++;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { missed = true; return; }
  if (timer) clearTimeout(timer);
  // Several writes in a row (a split payment, a batch) reload once.
  timer = setTimeout(() => { timer = null; if (typeof document !== 'undefined' && document.hidden) { missed = true; return; } for (const f of [...listeners]) { try { f(); } catch { /* one part failing does not stop the rest */ } } }, 300);
}

channel?.addEventListener('message', () => notify());

/** Called by the API client after a write succeeds: this tab's parts reload, and the other tabs are told. */
export function dataChanged(): void {
  notify();
  try { channel?.postMessage('changed'); } catch { /* the channel closed */ }
}

// Back in a tab after a while: changes made elsewhere (another device, the workers overnight) show.
const AWAY_MS = 30_000;
let hiddenAt = 0;
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    if (missed || (hiddenAt && Date.now() - hiddenAt > AWAY_MS)) { missed = false; notify(); }
  });
}

/**
 * Load this part's data again whenever something changes (see above). Give it a quiet load — one that keeps what is
 * on screen until the new data is in, not one that shows a loading state or resets a form being typed in.
 */
export function useDataRefresh(load: () => unknown): void {
  const ref = useRef(load);
  ref.current = load;
  useEffect(() => {
    const run = () => { void ref.current(); };
    listeners.add(run);
    return () => { listeners.delete(run); };
  }, []);
}
