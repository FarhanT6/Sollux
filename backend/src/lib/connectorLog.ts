/**
 * The connector's connection record, read: each time the owner's computer was cut off from Sollux,
 * why (as the API saw it) and how long it had been connected, beside the times Sollux's own server
 * started. A connector that keeps dropping (the terminal reading "Connected … Disconnected …" over and
 * over, every fetch dying as it began) had nothing on record to say why; this says it in plain words.
 * Pure: services/connectorLog.ts keeps the events.
 */

export interface ConnDrop {
  at: string;
  device: string;
  /** Why it ended, in the API's words (dropWhy). */
  why: string;
  /** The WebSocket close code the API saw. */
  code: number;
  /** How long it had been connected, in seconds. */
  upForSec: number;
}

/** Why a computer's connection ended, as the API saw it. `cut`: the API cut it off itself. */
export function dropWhy(code: number, cut: 'silent' | 'stale' | null, restarting: boolean): string {
  if (restarting) return 'Sollux restarted for an update';
  if (cut === 'silent') return 'Sollux heard nothing from the computer for over a minute and cut it off';
  if (cut === 'stale') return 'a fetch found the computer silent for 45 seconds and cut it off';
  if (code === 4000) return 'it had stopped answering and a new connection took its place';
  if (code === 4409) return 'a second copy of the connector tried to connect and was turned away';
  if (code === 4401) return 'the connection code was removed or is not valid';
  if (code === 1006) return 'cut off with no goodbye';
  if (code === 1000 || code === 1001 || code === 1005) return 'the connector program closed it';
  return `closed (code ${code})`;
}

const HOUR = 3600_000;

export interface ConnectionSummary {
  dropsLastHour: number;
  dropsLastDay: number;
  /** Sollux's server starts in the last hour (a deploy, or a crash and restart). */
  restartsLastHour: number;
  /** The middle of how long its connections lasted in the last hour, in seconds. */
  medianUpSec: number | null;
  /** A second copy of the connector turned away (the first kept its connection): when last, or null in the last day. */
  secondCopyAt: string | null;
  /** What the record points to, in plain words; null when there is nothing to explain. */
  likely: string | null;
  /** The last few drops and server starts, newest first. */
  recent: ({ kind: 'drop' } & ConnDrop | { kind: 'start'; at: string })[];
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const secs = (n: number) => (n < 90 ? `${Math.round(n)} seconds` : `${Math.round(n / 60)} minutes`);

/**
 * The drops and server starts summed up. A drop is put down to Sollux's server when it started again
 * within two minutes after (it crashed, ran out of memory, or was updated) — then it is not the computer.
 */
export function connectionSummary(events: ConnDrop[], starts: string[], now = Date.now()): ConnectionSummary {
  const t = (s: string) => new Date(s).getTime();
  // A second copy turned away is not a drop: the connection it tried to push off stayed up.
  const drops = events.filter(d => d.code !== 4409);
  const secondCopy = events.filter(d => d.code === 4409 && now - t(d.at) < 24 * HOUR).sort((a, b) => t(b.at) - t(a.at))[0] ?? null;
  const hour = drops.filter(d => now - t(d.at) < HOUR);
  const day = drops.filter(d => now - t(d.at) < 24 * HOUR);
  const startsHour = starts.filter(s => now - t(s) < HOUR);
  const serverWent = (d: ConnDrop) => d.why === 'Sollux restarted for an update' || starts.some(s => t(s) >= t(d.at) - 5_000 && t(s) - t(d.at) < 2 * 60_000);
  const ups = hour.map(d => d.upForSec);
  const mid = median(ups);

  let likely: string | null = null;
  if (secondCopy && now - t(secondCopy.at) < HOUR) {
    likely = 'A second copy of the connector keeps trying to connect for this account. It is turned away so it cannot cut off the one that is working, but close it: another Terminal window, or another computer. (On a Mac, typing "pkill -f sollux-connector" in Terminal stops every copy; then start one.)';
  } else if (hour.length >= 3) {
    const n = hour.length;
    const most = (k: number) => k * 2 >= n;
    const byServer = hour.filter(serverWent).length;
    const silent = hour.filter(d => /heard nothing|silent for/.test(d.why)).length;
    const replaced = hour.filter(d => d.code === 4000).length;
    const noGoodbye = hour.filter(d => d.code === 1006 && !serverWent(d) && !/heard nothing|silent for/.test(d.why)).length;
    // Connections that each lasted about as long: something closes them on a timer.
    const steady = mid != null && ups.length >= 3 && ups.every(u => Math.abs(u - mid) <= Math.max(10, mid * 0.25));
    if (most(byServer)) likely = `Sollux's server started again after most of these (${startsHour.length} start${startsHour.length === 1 ? '' : 's'} in the last hour): it crashed, ran out of memory or was updated. Not your computer.`;
    else if (most(replaced)) likely = 'The connection kept going quiet and a new one from the connector took its place: the computer slept, or its network changed or stalled. Keep it awake and on one network while fetching.';
    else if (most(silent)) likely = 'Sollux heard nothing from your computer for over a minute each time: it went to sleep, or its network stalled. Keep the computer awake while fetching.';
    else if (most(noGoodbye) && steady) likely = `Each connection lasted about ${secs(mid!)} and was then cut with no goodbye: something between your computer and Sollux closes it on a timer — a VPN, a firewall or security app, or the network. Try another network, or turn the VPN off while fetching.`;
    else if (most(noGoodbye)) likely = 'The connection was cut with no goodbye at irregular times: the network on your computer\'s side (Wi-Fi, a VPN, a firewall), or Sollux\'s host dropping it.';
    else likely = 'The connection keeps dropping for mixed reasons; the list below says what each one was.';
  }

  const recent = [
    ...events.map(d => ({ kind: 'drop' as const, ...d })),
    ...starts.filter(s => now - t(s) < 24 * HOUR).map(at => ({ kind: 'start' as const, at })),
  ].sort((a, b) => t(b.at) - t(a.at)).slice(0, 12);

  return { dropsLastHour: hour.length, dropsLastDay: day.length, restartsLastHour: startsHour.length, medianUpSec: mid, secondCopyAt: secondCopy?.at ?? null, likely, recent };
}
