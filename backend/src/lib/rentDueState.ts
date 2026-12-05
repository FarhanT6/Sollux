/**
 * Where one month's rent stands on a given day, in the tiers an owner reads it by:
 *
 *   paid       nothing left on the month
 *   not-due    before its due day: a lease due the 15th is not due on the 4th
 *   due        from the due day through the grace days (the lease's lateFeeGraceDays): due, not late yet
 *   late       past the grace days while the month is still running: overdue for this month
 *   back-rent  the month has ended unpaid: it is in the back-rent balance now (workers/rentIncreaseWorker.ts
 *              accrueOverdueRent rolls it in at month end), the second tier of overdue
 *
 * A lease due the 1st with 3 grace days is due on the 1st–4th, late from the 5th, and back rent from the
 * 1st of the next month. Dates are YYYY-MM-DD strings, compared as text (no time zone shift).
 * The same rule is in frontend/src/lib/rentDueState.ts.
 */
export type DueState = 'paid' | 'not-due' | 'due' | 'late' | 'back-rent';

const pad = (n: number) => String(n).padStart(2, '0');

/** The day the month's rent is due: the due day, or the month's last day when it is shorter. */
export function dueDateOf(month: string, dueDay: number | null | undefined): string {
  const [y, m] = month.split('-').map(Number);
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${pad(Math.min(Math.max(1, dueDay || 1), dim))}`;
}

/** Today in the portfolio's home time zone (Pacific, as the app's dates are), YYYY-MM-DD. */
export function homeToday(now = new Date(), tz = process.env.FETCH_TZ || 'America/Los_Angeles'): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** `iso` plus `days`, as YYYY-MM-DD. */
export function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function rentDueState(i: {
  /** The month, YYYY-MM. */
  month: string;
  dueDay: number | null | undefined;
  graceDays: number | null | undefined;
  /** Today, YYYY-MM-DD. */
  today: string;
  /** What is still owed on the month. */
  owed: number;
}): { state: DueState; dueOn: string; lateAfter: string } {
  const dueOn = dueDateOf(i.month, i.dueDay);
  const lateAfter = addDaysIso(dueOn, Math.max(0, i.graceDays ?? 0));
  const nowMonth = i.today.slice(0, 7);
  const state: DueState = i.owed <= 0.005 ? 'paid'
    : i.month < nowMonth ? 'back-rent'
    : i.month > nowMonth || i.today < dueOn ? 'not-due'
    : i.today <= lateAfter ? 'due'
    : 'late';
  return { state, dueOn, lateAfter };
}
