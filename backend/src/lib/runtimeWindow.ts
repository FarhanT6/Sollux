// Process-local, fixed memory. No identifiers, URLs, query strings or bodies.
const WINDOW_MS = 15 * 60_000;
const LIMIT = 512;
type Sample = { ended: number; ms: number; status: number; aborted: boolean };

export function createRuntimeWindow(clock = () => performance.now()) {
  const samples: Sample[] = [];
  let cursor = 0;
  let active = 0;
  return {
    begin() {
      const started = clock();
      active++;
      let finished = false;
      return (status: number, aborted = false) => {
        if (finished) return;
        finished = true;
        active--;
        const ended = clock();
        samples[cursor] = { ended, ms: ended - started, status, aborted };
        cursor = (cursor + 1) % LIMIT;
      };
    },
    snapshot() {
      const cutoff = clock() - WINDOW_MS;
      const recent = samples.filter(s => s.ended > cutoff);
      const times = recent.filter(s => !s.aborted).map(s => s.ms).sort((a,b) => a-b);
      const percentile = (p: number) => times.length ? Math.round(times[Math.ceil(times.length * p) - 1]) : null;
      return {
        active, completed: times.length, p50Ms: percentile(.5), p95Ms: percentile(.95),
        serverErrors: recent.filter(s => !s.aborted && s.status >= 500).length,
        aborted: recent.filter(s => s.aborted).length,
        rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
      };
    },
  };
}

export const apiWindow = createRuntimeWindow();
