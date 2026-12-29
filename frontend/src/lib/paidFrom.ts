/**
 * Bills → Payments → Paid from: the span of days looked at (the last 30 days, a week, a month, a year, or dates picked),
 * stepping back and on, and the payments in it under their weeks, days or months. Dates are YYYY-MM-DD throughout.
 */
export type SpanKind = 'recent' | 'week' | 'month' | 'year' | 'dates';
export interface Span { kind: SpanKind; from: string; to: string }

const DAY = 86_400_000;
const add = (d: string, n: number) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
const lastOf = (ym: string) => { const [y, m] = ym.split('-').map(Number); return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };
/** Weeks run Sunday to Saturday. */
const sunday = (d: string) => add(d, -weekday(d));

/** The week, month or year a day is in; the 30 days up to it. */
export function spanAt(kind: Exclude<SpanKind, 'dates'>, day: string): Span {
  if (kind === 'recent') return { kind, from: add(day, -29), to: day };
  if (kind === 'week') { const from = sunday(day); return { kind, from, to: add(from, 6) }; }
  if (kind === 'month') return { kind, from: `${day.slice(0, 7)}-01`, to: lastOf(day.slice(0, 7)) };
  return { kind, from: `${day.slice(0, 4)}-01-01`, to: `${day.slice(0, 4)}-12-31` };
}

/** The span before (-1) or after (1). Only a week, a month or a year steps. */
export function stepSpan(s: Span, by: -1 | 1): Span {
  if (s.kind === 'recent' || s.kind === 'dates') return s;
  return spanAt(s.kind, by < 0 ? add(s.from, -1) : add(s.to, 1));
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const short = (d: string, year = false) => `${MONTHS[Number(d.slice(5, 7)) - 1].slice(0, 3)} ${Number(d.slice(8, 10))}${year ? `, ${d.slice(0, 4)}` : ''}`;
/** "Dec 6 – 12", "Dec 27 – Jan 2", with the year when it is not `today`'s. */
export function daysLabel(from: string, to: string, today: string): string {
  const y = to.slice(0, 4) !== today.slice(0, 4) || from.slice(0, 4) !== to.slice(0, 4) && to > today;
  if (from === to) return short(from, y);
  return `${short(from, from.slice(0, 4) !== to.slice(0, 4) && y)} – ${from.slice(0, 7) === to.slice(0, 7) ? String(Number(to.slice(8, 10))) + (y ? `, ${to.slice(0, 4)}` : '') : short(to, y)}`;
}

export function spanLabel(s: Span, today: string): string {
  if (s.kind === 'recent') return 'Last 30 days';
  if (s.kind === 'week') { const now = spanAt('week', today); return s.from === now.from ? 'This week' : s.from === add(now.from, -7) ? 'Last week' : daysLabel(s.from, s.to, today); }
  if (s.kind === 'month') return `${MONTHS[Number(s.from.slice(5, 7)) - 1]} ${s.from.slice(0, 4)}`;
  if (s.kind === 'year') return s.from.slice(0, 4);
  return daysLabel(s.from, s.to, today);
}

/** The span kept in the address, so a link or a reload opens the same days. */
export function spanFrom(get: (k: string) => string | null, today: string): Span {
  const day = (k: string) => { const v = get(k); return v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null; };
  const kind = get('span') as SpanKind | null;
  if (kind === 'dates') { const from = day('from'), to = day('to'); if (from && to && from <= to) return { kind, from, to }; return { ...spanAt('month', today), kind }; }
  if (kind === 'week' || kind === 'month' || kind === 'year') return spanAt(kind, day('on') ?? today);
  return spanAt('recent', today);
}
export function spanParams(s: Span, today: string): Record<string, string> {
  if (s.kind === 'recent') return {};
  if (s.kind === 'dates') return { span: s.kind, from: s.from, to: s.to };
  return { span: s.kind, ...(s.from <= today && today <= s.to ? {} : { on: s.from }) };
}

export interface Dated { date: string; at?: string }
/** The payments, newest first, under their days (a week), weeks (a month, the last 30 days) or months (a year). */
export function grouped<T extends Dated>(rows: T[], s: Span, today: string): { key: string; label: string; rows: T[] }[] {
  const by = s.kind === 'week' ? 'day' : s.kind === 'year' || (s.kind === 'dates' && (Date.parse(s.to) - Date.parse(s.from)) / DAY > 62) ? 'month' : 'week';
  const out = new Map<string, { key: string; label: string; rows: T[] }>();
  for (const r of [...rows].sort((a, b) => b.date.localeCompare(a.date) || (b.at ?? '').localeCompare(a.at ?? ''))) {
    const key = by === 'day' ? r.date : by === 'month' ? r.date.slice(0, 7) : sunday(r.date);
    let g = out.get(key);
    if (!g) {
      const label = by === 'day' ? `${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][weekday(key)]}, ${short(key)}`
        : by === 'month' ? `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`
          : s.kind === 'month' ? daysLabel(key < s.from ? s.from : key, add(key, 6) > s.to ? s.to : add(key, 6), today) : spanLabel(spanAt('week', key), today);
      out.set(key, g = { key, label, rows: [] });
    }
    g.rows.push(r);
  }
  return [...out.values()];
}
