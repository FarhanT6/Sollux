/**
 * The saved route to an account's statement (scrapers/portalRecipe.ts), kept short and used without the AI
 * when it can be.
 *
 * Rincon del Diablo's runs replayed the saved sign-in, then the agent spent a dozen steps on "Member services"
 * and "Add or remove accounts" before it found View bill — every month, because a route that replayed to the
 * end was never saved again, and the detour was part of what the agent did after it. Now the steps after the
 * replay are kept too, without the detours (a run that left a page and came back to it), and the click that
 * gave the statement PDF is kept at the end of the route: the next run replays all of it and downloads the bill
 * with no AI step at all when that bill is the one due.
 */

/** A recorded step, as much of it as this needs. */
export interface RouteStep { tool: string; target?: { label?: string; href?: string }; url?: string; label?: string; text?: string }

const LONG_NUMBER = /\d{4,}/;

/** A step that can be taken out of a detour: a plain click or link, nothing typed, chosen or specific to an account. */
function plainStep(s: RouteStep): boolean {
  if (s.tool === 'goto') return !LONG_NUMBER.test(s.url ?? '');
  if (s.tool !== 'click') return false;
  return !LONG_NUMBER.test(s.target?.label ?? '') && !LONG_NUMBER.test(s.target?.href ?? '');
}

/**
 * The route without its detours. `urls[i]` is the page's address after step i; steps before `from` (replayed
 * from the saved route) are kept as they are, and `baseUrl` is where they left the browser. When a step comes
 * back to a page the route was already on, after steps that went to another page, those steps and the one back
 * are a detour, and go — unless one of them typed, chose or picked something specific (an account in a picker),
 * which may be why the page now shows what it shows. A click that leaves the address as it is (a menu opening)
 * is not a detour.
 */
export function withoutDetours<T extends RouteStep>(steps: T[], urls: string[], from: number, baseUrl: string): T[] {
  const keep: { i: number; url: string }[] = [{ i: -1, url: baseUrl }];
  for (let j = Math.max(0, from); j < steps.length; j++) {
    const url = urls[j] ?? '';
    keep.push({ i: j, url });
    if (!url) continue;
    const k = keep.findIndex(e => e.url === url);
    if (k < 0 || k >= keep.length - 1) continue;
    const between = keep.slice(k + 1, -1);
    if (!between.some(e => e.url && e.url !== url)) continue;
    const loop = keep.slice(k + 1);
    if (!loop.every(e => plainStep(steps[e.i]))) continue;
    keep.splice(k + 1);
  }
  const kept = new Set(keep.map(e => e.i));
  return steps.filter((_, i) => i < from || kept.has(i));
}

const DAY = 864e5;
const dayOf = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00Z`).getTime();

/** The usual days between an account's bills, from its bill dates (any order); 31 when there are too few to say. */
export function cycleDaysOf(dates: Date[]): number {
  const t = dates.map(d => d.getTime()).sort((a, b) => b - a);
  const gaps: number[] = [];
  for (let i = 0; i + 1 < t.length && gaps.length < 5; i++) {
    const g = Math.round((t[i] - t[i + 1]) / DAY);
    if (g >= 7) gaps.push(g);
  }
  if (gaps.length < 2) return 31;
  gaps.sort((a, b) => a - b);
  const mid = gaps[Math.floor(gaps.length / 2)];
  return Math.min(100, Math.max(25, mid));
}

/**
 * Whether the statement the saved route just brought in is all there was to fetch: it is newer than the bill on
 * file before the run (`since`), and no other bill fits between the two by the account's cycle. Only then does the
 * run finish without asking the AI — a statement already on file says nothing about whether a newer one is there
 * (the route may have opened last month's bill), so that is left to the agent to check.
 */
export function routeGotTheBill(opts: { since: string | null; got: string | null | undefined; was?: string; cycleDays: number }): boolean {
  if (!opts.since || !opts.got || opts.was === 'on-file') return false;
  const since = dayOf(opts.since), got = dayOf(opts.got);
  if (!Number.isFinite(since) || !Number.isFinite(got) || got <= since + DAY) return false;
  return got - since <= opts.cycleDays * 1.5 * DAY;
}

/**
 * The accounts that rode along on a sign-in it never got to (workers/scrapeWorker.ts): nothing filed for them and
 * the agent did not say it checked them — fetched in a sign-in of their own next. A run that failed reached nobody,
 * and is not followed up.
 */
export function notReachedOf<T extends { id: string; last4: string }>(r: RunSaid & { ok: boolean; filedFor?: Record<string, number> }, also: T[]): T[] {
  if (!r.ok) return [];
  return also.filter(o => !(r.filedFor?.[o.id] ?? 0) && !['nothing_new', 'downloaded', 'not_listed'].includes(agentSaid(r, o) ?? ''));
}

/** What a run's agent said of each account: by id, else (a run from before ids were kept) by last 4. */
export interface RunSaid { resultsById?: Record<string, string>; accountResults?: Record<string, string> }
export function agentSaid(r: RunSaid, a: { id: string; last4?: string | null }): string | undefined {
  if (r.resultsById) return r.resultsById[a.id];
  return a.last4 ? r.accountResults?.[a.last4] : undefined;
}

/**
 * A bill on file whose PDF a fetch should still bring: a portal's page saved in place of a PDF still to come
 * (services/pageSaved.ts), or a bill from the last four months known only from its email (no PDF, `emailNotice`) —
 * the portal has its statement. Older email-only bills, and months the old connectors saved as figures only, count
 * as on file: Republic Services' agent was once sent back a year for PDFs of bills Sollux had.
 */
export function pdfStillWanted(r: { statementDate: Date; pdfS3Key: string | null; rawDataJson: unknown }, now = Date.now()): boolean {
  if (r.pdfS3Key && !(r.rawDataJson as Record<string, unknown> | null)?.pageSaved) return false;
  const raw = (r.rawDataJson ?? {}) as Record<string, unknown>;
  if (raw.pageSaved) return raw.pdfToCome === true;
  return !!raw.emailNotice && !r.pdfS3Key && now - r.statementDate.getTime() < 120 * 86_400_000;
}
