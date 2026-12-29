import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { findPaidFrom, getPaidFrom, setPaidFrom, type PaidFromAccount, type PaidFromPayment, type PaidFromT } from '../../api/client';
import { LoadFailed, Skeleton } from '../ui';
import { CategoryGlyph, usePhone } from '../../ios';
import { grouped, spanAt, spanFrom, spanLabel, spanParams, stepSpan, type Span, type SpanKind } from '../../lib/paidFrom';
import { bankAccountLabel } from '../../lib/bankAccountLabel';
import { fmtMoney } from '../../lib/money';
import { billMonthLabel, fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';

/**
 * What was paid from each bank account and card: pick one and see the bills it paid lately, in a week, a month, a year
 * or between two days. The accounts are listed the last used first, each with its latest payment. A payment whose
 * account is not known is in a place of its own, to look for at the bank or set, one or many at once.
 */
const SPANS: [SpanKind, string][] = [['recent', 'Recent'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year'], ['dates', 'Dates']];
const whole = (p: PaidFromPayment) => p.amount + p.fee;
const isPaid = (p: PaidFromPayment) => p.status === 'PAID' || p.status === 'PARTIAL';
const isCard = (a: PaidFromAccount) => a.accountType === 'CREDIT_CARD' || a.accountType === 'DEBIT_CARD';
const sum = (rows: PaidFromPayment[]) => rows.filter(isPaid).reduce((t, p) => t + whole(p), 0);
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
/** "ONLINE" and "Card" as a person writes them; "ACH" stays. */
const how = (m: string) => (m.length > 3 && m === m.toUpperCase() ? m.charAt(0) + m.slice(1).toLowerCase().replace(/_/g, ' ') : m);
/** "Everyday Checking ••1234", its last four said once. */
const nameOf = (a: PaidFromAccount) => (a.last4 && !a.name.includes(a.last4) ? `${a.name} ••${a.last4}` : a.name);
/** Over this many payments, only the newest week or month is open; the rest fold to their totals. */
const FOLD_OVER = 40;
const chip = (on: boolean) => `text-xs px-2.5 py-1.5 rounded-lg whitespace-nowrap ${on ? 'text-white' : 'text-gray-500 hover:text-gray-300'}`;
const chipBg = (on: boolean) => ({ background: on ? 'rgba(255,255,255,0.08)' : 'transparent' });

function Tile({ on, title, sub, rows, last, onClick }: { on: boolean; title: string; sub: string; rows: PaidFromPayment[]; last?: string | null; onClick: () => void }) {
  const paid = rows.filter(isPaid).length, waiting = rows.length - paid;
  return (
    <button onClick={onClick} aria-pressed={on} className="card p-3 text-left flex-shrink-0 w-52 md:w-auto flex flex-col justify-start" style={on ? { borderColor: '#F5A623' } : undefined}>
      <span className="block w-full text-sm font-medium text-white truncate">{title}</span>
      <span className="block w-full text-xs text-gray-500 truncate">{sub}</span>
      <span className="block text-lg font-semibold text-white mt-1.5 tabular-nums">{fmtMoney(sum(rows))}</span>
      <span className="block text-xs text-gray-500">{rows.length ? `${many(paid, 'payment')}${waiting ? `, ${waiting} pending` : ''}` : 'nothing in these days'}</span>
      {last !== undefined && <span className="block w-full text-xs text-gray-400 mt-1.5 truncate">{last ?? 'Not used for a bill yet'}</span>}
    </button>
  );
}

export default function PaidFrom() {
  const phone = usePhone();
  const [params, setParams] = useSearchParams();
  const today = todayISO();
  const span = spanFrom(k => params.get(k), today);
  const picked = params.get('account') ?? 'all';
  const [data, setData] = useState<PaidFromT | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  const [kind, setKind] = useState('');
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [toSet, setToSet] = useState('');
  const [changing, setChanging] = useState<string | null>(null);
  /** Weeks or months opened or folded by hand, over the usual. */
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  // Stepping quickly: only the last days asked for are shown.
  const asked = useRef(0);
  const load = () => {
    const n = ++asked.current;
    return getPaidFrom(span.from, span.to).then(d => { if (n === asked.current) { setData(d); setFailed(null); } }).catch(e => { if (n === asked.current) setFailed(e); });
  };
  useEffect(() => { setTicked(new Set()); setChanging(null); setNote(null); setFlipped(new Set()); void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [span.from, span.to]);
  useDataRefresh(() => { void load(); });

  const go = (s: Span, account = picked) => {
    const next = new URLSearchParams(params);
    for (const k of ['span', 'on', 'from', 'to', 'account']) next.delete(k);
    for (const [k, v] of Object.entries(spanParams(s, today))) next.set(k, v);
    if (account !== 'all') next.set('account', account);
    setParams(next, { replace: true });
  };

  // Week, month or year: the one today is in, or — looking at older days — the one they are in.
  const spanOf = (k: SpanKind): Span => k === 'dates' ? { kind: 'dates', from: span.from, to: span.to > today ? today : span.to } : spanAt(k, k === 'recent' || span.to >= today ? today : span.from);

  const stale = !!data && (data.from !== span.from || data.to !== span.to);
  const accounts = data?.accounts ?? [];
  const account = accounts.find(a => a.ids.includes(picked)) ?? null;
  const all = useMemo(() => (data?.payments ?? []).filter(p => p.status !== 'FAILED' && (!kind || p.group === kind)), [data, kind]);
  const kinds = useMemo(() => [...new Set((data?.payments ?? []).map(p => p.group))].sort(), [data]);
  const unset = all.filter(p => !p.accountId);
  const rows = picked === 'none' ? unset : account ? all.filter(p => p.accountId === account.id) : all;
  const pending = rows.filter(p => !isPaid(p));
  const fees = rows.filter(isPaid).reduce((t, p) => t + p.fee, 0);
  const groups = grouped(rows, span, today);
  const label = (id: string | null) => { const a = accounts.find(x => x.id === id); return a ? nameOf(a) : 'an account'; };
  const byCompany = useMemo(() => {
    const m = new Map<string, { company: string; total: number; count: number }>();
    for (const p of rows) if (isPaid(p)) { const g = m.get(p.company) ?? { company: p.company, total: 0, count: 0 }; g.total += whole(p); g.count++; m.set(p.company, g); }
    return [...m.values()].sort((a, b) => b.total - a.total);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, kind, picked]);
  const usable = accounts.filter(a => a.isActive);
  // The tiles: every account a bill was ever paid from, the last used first.
  const tiles = accounts.filter(a => a.last || a.ids.includes(picked));

  async function run(go: () => Promise<string | null>) {
    setBusy(true); setNote(null);
    try { setNote(await go()); await load(); setTicked(new Set()); setChanging(null); }
    catch (e) { setNote(describeApiError(e, 'That did not work. Try again.')); }
    finally { setBusy(false); }
  }
  const set = (items: { ids: string[]; accountId: string | null }[]) => run(async () => { const r = await setPaidFrom(items); return items.length > 1 ? `${many(r.set, 'payment')} updated.` : null; });
  const look = () => run(async () => {
    const r = await findPaidFrom(span.from);
    return [r.found ? `Found the account for ${many(r.found, 'payment')}.` : 'The bank’s records don’t show any of these, so set them here.', ...r.notes].join(' ');
  });
  // Called as a function: a component declared in here would be a new one each render, and an open list would close.
  const choose = (value: string, blank: string, onPick: (id: string) => void) => (
    <select value={value} disabled={busy} onChange={e => onPick(e.target.value)} className="input-dark text-xs max-w-full" aria-label="Paid from">
      <option value="">{blank}</option>{usable.map(a => <option key={a.id} value={a.id}>{bankAccountLabel(a as any)}</option>)}
    </select>
  );

  const usualOnes = unset.filter(p => p.usual);
  const heading = picked === 'none' ? 'No account set' : account ? nameOf(account) : 'All accounts and cards';

  const line = (p: PaidFromPayment) => {
    const details = [p.property, p.bills > 1 ? `${p.bills} bills` : p.bill ? `${billMonthLabel(p.bill)} bill` : null, p.method ? how(p.method) : null, p.confirmation ? `#${p.confirmation.replace(/^#/, '')}` : null, p.fee ? `${fmtMoney(p.fee)} fee included` : null, p.personal ? 'personal' : null].filter(Boolean).join(' · ');
    return (
      <div key={p.id} className="px-4 py-2.5 flex items-start gap-3" style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
        {picked === 'none' && <input type="checkbox" className="mt-1" checked={ticked.has(p.id)} aria-label={`Tick ${p.company} ${fmtDate(p.date, 'MMM d')}`} onChange={e => setTicked(t => { const n = new Set(t); if (e.target.checked) n.add(p.id); else n.delete(p.id); return n; })} />}
        <span className="mt-0.5 flex-shrink-0"><CategoryGlyph category={p.category as any} size={16} /></span>
        <div className="flex-1 min-w-0">
          <Link to={`/properties/${p.propertyId}/utilities/${p.utilityAccountId}`} className="text-sm text-gray-100 hover:text-amber-300">{p.company}</Link>
          <p className="text-xs text-gray-500">{fmtDate(p.date, 'MMM d')} · {details}</p>
          {changing === p.id ? (
            <div className="mt-1.5 flex items-center gap-2 flex-wrap">
              {choose(p.accountId ?? '', 'Not known', id => void set([{ ids: p.ids, accountId: id || null }]))}
              <button onClick={() => setChanging(null)} className="text-xs text-gray-500 hover:text-gray-300">Cancel</button>
            </div>
          ) : p.accountId ? (
            <p className="text-xs text-gray-400 mt-0.5">{picked === 'all' && <>{label(p.accountId)} · </>}{p.byBank && <span title="Logged without an account; Sollux found this payment in this account's own transactions">found at the bank · </span>}<button onClick={() => setChanging(p.id)} className="text-gray-500 hover:text-amber-300">change account</button></p>
          ) : (
            <div className="mt-1 flex items-center gap-2 flex-wrap">
              {p.usual && <button disabled={busy} onClick={() => void set([{ ids: p.ids, accountId: p.usual }])} className="text-xs text-amber-400 hover:text-amber-300">Use {label(p.usual)}</button>}
              <button onClick={() => setChanging(p.id)} className="text-xs text-gray-500 hover:text-amber-300">{p.usual ? 'another' : 'set the account'}</button>
            </div>
          )}
        </div>
        <div className="text-right flex-shrink-0">
          <p className="text-sm font-medium text-white tabular-nums">{fmtMoney(whole(p))}</p>
          {!isPaid(p) && <p className="text-xs text-amber-400">pending</p>}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-x-3 gap-y-2 flex-wrap">
        <div className="flex gap-1 overflow-x-auto">
          {SPANS.map(([k, l]) => (
            <button key={k} onClick={() => go(spanOf(k))} className={chip(span.kind === k)} style={chipBg(span.kind === k)}>{l}</button>
          ))}
        </div>
        {span.kind === 'dates' ? (
          <div className="flex items-center gap-2 text-xs text-gray-500">
            <input type="date" aria-label="From" className="input-dark text-xs" value={span.from} max={span.to} onChange={e => e.target.value && e.target.value <= span.to && go({ ...span, from: e.target.value })} /> to
            <input type="date" aria-label="To" className="input-dark text-xs" value={span.to} min={span.from} onChange={e => e.target.value && e.target.value >= span.from && go({ ...span, to: e.target.value })} />
          </div>
        ) : (
          <div className="flex items-center gap-1">
            {span.kind !== 'recent' && <button aria-label="Before" onClick={() => go(stepSpan(span, -1))} className="btn text-xs px-2.5">‹</button>}
            <span className="text-sm font-medium text-white px-1.5 whitespace-nowrap">{spanLabel(span, today)}</span>
            {span.kind !== 'recent' && <button aria-label="After" disabled={span.to >= today} onClick={() => go(stepSpan(span, 1))} className="btn text-xs px-2.5 disabled:opacity-40">›</button>}
          </div>
        )}
        {kinds.length > 1 && (
          <select value={kind} onChange={e => setKind(e.target.value)} className="input-dark text-xs md:ml-auto" aria-label="Kind of bill"><option value="">Every bill</option>{kinds.map(k => <option key={k}>{k}</option>)}</select>
        )}
      </div>

      {failed && !data ? <LoadFailed what="your payments" error={failed} onRetry={() => void load()} /> : !data ? <Skeleton className="h-64" /> : (
        <div className="space-y-4" style={{ opacity: stale ? 0.5 : 1 }}>
          <div className={phone ? 'flex gap-2.5 overflow-x-auto pb-1' : 'grid gap-3'} style={phone ? undefined : { gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))' }}>
            <Tile on={picked === 'all'} title="All accounts and cards" sub={many(tiles.length, 'account')} rows={all} onClick={() => go(span, 'all')} />
            {tiles.map(a => {
              const mine = all.filter(p => p.accountId === a.id);
              return <Tile key={a.id} on={account?.id === a.id} title={a.name} onClick={() => go(span, account?.id === a.id ? 'all' : a.id)} rows={mine}
                sub={[a.last4 && !a.name.includes(a.last4) ? `••${a.last4}` : null, isCard(a) ? a.cardNetwork || 'Card' : a.bank, a.ownerLabel, a.isActive ? null : 'closed'].filter(Boolean).join(' · ') || (isCard(a) ? 'Card' : 'Bank account')}
                last={a.last ? `Last: ${fmtDate(a.last.date, a.last.date.slice(0, 4) === today.slice(0, 4) ? 'MMM d' : 'MMM d, yyyy')} · ${a.last.company}` : null} />;
            })}
            {(unset.length > 0 || picked === 'none') && <Tile on={picked === 'none'} title="No account set" sub="Logged without one" rows={unset} onClick={() => go(span, picked === 'none' ? 'all' : 'none')} />}
          </div>

          {picked === 'none' && unset.length > 0 && (
            <div className="card p-3 space-y-2">
              <div className="flex items-center gap-2 flex-wrap">
                {data.canLook && <button onClick={() => void look()} disabled={busy} className="btn text-xs">{busy ? 'Working…' : 'Look for them at the bank'}</button>}
                {usualOnes.length > 0 && <button onClick={() => void set(usualOnes.map(p => ({ ids: p.ids, accountId: p.usual })))} disabled={busy} className="btn text-xs">Use each bill’s usual account ({usualOnes.length})</button>}
                <button onClick={() => setTicked(ticked.size === unset.length ? new Set() : new Set(unset.map(p => p.id)))} className="btn text-xs">{ticked.size === unset.length ? 'Untick all' : 'Tick all'}</button>
                {ticked.size > 0 && (
                  <span className="flex items-center gap-2 flex-wrap">
                    {choose(toSet, 'Choose the account…', setToSet)}
                    <button disabled={busy || !toSet} onClick={() => void set(unset.filter(p => ticked.has(p.id)).map(p => ({ ids: p.ids, accountId: toSet })))} className="btn btn-primary text-xs disabled:opacity-50">Set for {many(ticked.size, 'payment')}</button>
                  </span>
                )}
              </div>
            </div>
          )}
          {note && <p className="text-xs text-amber-400">{note}</p>}

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
            <div className="card overflow-hidden lg:col-span-2">
              <div className="px-4 py-3">
                <p className="text-sm font-semibold text-white">{heading}</p>
                <p className="text-xs text-gray-500">{spanLabel(span, today)}: {fmtMoney(sum(rows))} in {many(rows.filter(isPaid).length, 'payment')}{fees ? `, ${fmtMoney(fees)} of it card fees` : ''}{pending.length ? ` · ${fmtMoney(pending.reduce((t, p) => t + whole(p), 0))} pending` : ''}</p>
              </div>
              {picked === 'all' && unset.length > 0 && (
                <p className="px-4 pb-3 text-xs text-gray-500">{unset.length === 1 ? 'One of these has' : `${unset.length} of these have`} no account set. <button onClick={() => go(span, 'none')} className="text-amber-400 hover:text-amber-300">Set {unset.length === 1 ? 'it' : 'them'}</button></p>
              )}
              {groups.map((g, i) => {
                const folds = rows.length > FOLD_OVER, open = !folds || (i === 0) !== flipped.has(g.key);
                return (
                  <div key={g.key}>
                    <button disabled={!folds} aria-expanded={open} onClick={() => setFlipped(f => { const n = new Set(f); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; })}
                      className="w-full px-4 py-2 flex justify-between gap-3 text-xs font-medium text-gray-400" style={{ background: 'rgba(255,255,255,0.03)', borderTop: '1px solid rgba(255,255,255,0.05)' }}>
                      <span>{folds ? (open ? '▾ ' : '▸ ') : ''}{g.label}{!open && <span className="text-gray-500 font-normal"> · {many(g.rows.length, 'payment')}</span>}</span><span className="tabular-nums">{fmtMoney(sum(g.rows))}</span>
                    </button>
                    {open && g.rows.map(line)}
                  </div>
                );
              })}
              {!rows.length && <p className="px-4 pb-4 text-sm text-gray-500">{picked === 'none' ? 'Every payment in these days has its account.' : `No bills paid${account ? ' from it' : ''} in these days.`}{account?.last && <> The last was {account.last.company}, {fmtMoney(account.last.amount)}, on {fmtDate(account.last.date, 'MMM d, yyyy')}. <button onClick={() => go(spanAt('month', account.last!.date))} className="text-amber-400 hover:text-amber-300">Show that month</button></>}</p>}
            </div>
            {byCompany.length > 0 && (
              <div className="card p-4">
                <p className="text-sm font-semibold text-white mb-2">By company</p>
                {byCompany.slice(0, 12).map(c => (
                  <div key={c.company} className="flex justify-between gap-3 py-1 text-sm">
                    <span className="text-gray-300 truncate">{c.company}{c.count > 1 && <span className="text-gray-500"> ×{c.count}</span>}</span><span className="text-gray-200 tabular-nums">{fmtMoney(c.total)}</span>
                  </div>
                ))}
                {byCompany.length > 12 && <p className="text-xs text-gray-500 mt-1">and {byCompany.length - 12} more</p>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
