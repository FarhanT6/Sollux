import { Fragment, useEffect, useState } from 'react';
import { getMoneyByMonth, type MonthCategoryT, type MoneyByMonthT, type MonthRowT } from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';

/**
 * Paid each month (Where it went → Month by month): what went to loans, bills, insurance, property tax, projects, living
 * costs… each month — the Bank check's own categories, each opening to its subcategories and those to their companies —
 * from the records, and the bank lines with no record in Sollux, so a month reads whole where a payment was never
 * logged (services/moneyFlow.ts moneyByMonth).
 */

const card = { background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' };
const monthName = (m: string) => fmtDate(`${m}-01`, 'MMM yy');
const cell = (n: number) => (n ? fmtMoney(n) : '—');

export default function PaidByMonth() {
  const [count, setCount] = useState(() => (typeof window !== 'undefined' && window.innerWidth < 640 ? 3 : 6));
  const [data, setData] = useState<MoneyByMonthT | null>(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [pick, setPick] = useState<{ category: string | null; group: string | null; month: string; what?: string } | null>(null);
  const load = () => getMoneyByMonth(count).then(d => { setData(d); setErr(''); }).catch(e => setErr(describeApiError(e, 'Could not work out the months.')));
  useEffect(() => { setData(null); void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [count]);
  useDataRefresh(load);

  if (err) return <p className="text-sm text-red-400">{err}</p>;
  if (!data) return <p className="text-sm text-gray-500">Adding up the months…</p>;
  const months = data.months;
  const subsOf = new Map(data.categories.map(c => [c.name, new Set(c.subs.map(x => x.group))]));
  const picked = pick ? data.lines.filter(l => l.date.startsWith(pick.month) && (!pick.category || subsOf.get(pick.category)?.has(l.group)) && (!pick.group || l.group === pick.group)
    && (!pick.what || l.what.trim().toLowerCase() === pick.what.trim().toLowerCase())) : [];
  const anyBank = Object.values(data.totals.bankOnly).some(v => v > 0);

  const head = 'px-2 py-1.5 text-right font-normal whitespace-nowrap';
  const sticky = 'sticky left-0 z-10';
  const stickyBg = { background: '#1e1e1e' };
  const figures = (x: { byMonth: Record<string, number>; bankOnly?: Record<string, number>; total: number }, tone: string, on: (m: string) => void, size = 'py-1.5') => (
    <>
      {months.map(m => (
        <td key={m} className={`px-2 ${size} text-right tabular-nums`}>
          <button onClick={() => on(m)} className={x.byMonth[m] ? `${tone} hover:text-amber-300` : 'text-gray-600'}>
            {cell(x.byMonth[m])}{(x.bankOnly?.[m] ?? 0) > 0 && <span className="text-amber-400" title={`${fmtMoney(x.bankOnly![m])} of it only the bank shows`}>*</span>}
          </button>
        </td>
      ))}
      <td className={`px-2 ${size} text-right tabular-nums ${tone}`}>{fmtMoney(x.total)}</td>
    </>
  );
  const subRow = (c: MonthCategoryT, r: MonthRowT) => {
    const key = `${c.name}:${r.group}`;
    const isOpen = !!open[key];
    return (
      <Fragment key={key}>
        <tr className="text-[13px]">
          <td className={`${sticky} pl-5 pr-2 py-1 text-left`} style={stickyBg}>
            <button onClick={() => setOpen(o => ({ ...o, [key]: !isOpen }))} className="text-gray-300 text-left whitespace-nowrap">{isOpen ? '▾' : '▸'} {r.group}</button>
          </td>
          {figures(r, 'text-gray-300', m => setPick({ category: c.name, group: r.group, month: m }), 'py-1')}
        </tr>
        {isOpen && r.items.map(it => (
          <tr key={it.what} className="text-xs">
            <td className={`${sticky} pl-9 pr-2 py-1 text-left text-gray-500 max-w-[220px] truncate`} style={stickyBg} title={it.what}>{it.what}</td>
            {figures(it, 'text-gray-400', m => setPick({ category: c.name, group: r.group, month: m, what: it.what }), 'py-1')}
          </tr>
        ))}
      </Fragment>
    );
  };
  const row = (c: MonthCategoryT) => {
    const isOpen = !!open[c.name];
    return (
      <Fragment key={c.name}>
        <tr style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
          <td className={`${sticky} px-2 py-1.5 text-left`} style={stickyBg}>
            <button onClick={() => setOpen(o => ({ ...o, [c.name]: !isOpen }))} className="text-gray-100 text-left whitespace-nowrap">{isOpen ? '▾' : '▸'} {c.name}</button>
          </td>
          {figures(c, 'text-gray-100', m => setPick({ category: c.name, group: null, month: m }))}
        </tr>
        {isOpen && c.subs.map(r => subRow(c, r))}
      </Fragment>
    );
  };
  const total = (label: string, by: Record<string, number>, strong = false) => (
    <tr style={{ borderTop: `1px solid rgba(255,255,255,${strong ? 0.16 : 0.1})` }} className={strong ? 'font-semibold' : ''}>
      <td className={`${sticky} px-2 py-1.5 text-left ${strong ? 'text-white' : 'text-gray-400'}`} style={stickyBg}>{label}</td>
      {months.map(m => (
        <td key={m} className="px-2 py-1.5 text-right tabular-nums">
          <button onClick={() => setPick({ category: null, group: null, month: m })} className={strong ? 'text-white hover:text-amber-300' : 'text-gray-300 hover:text-amber-300'}>{cell(by[m])}</button>
        </td>
      ))}
      <td className={`px-2 py-1.5 text-right tabular-nums ${strong ? 'text-white' : 'text-gray-300'}`}>{fmtMoney(months.reduce((t, m) => t + (by[m] ?? 0), 0))}</td>
    </tr>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 flex-wrap">
        <div className="flex rounded-lg overflow-hidden border border-white/10 text-xs">
          {[3, 6, 12].map(n => (
            <button key={n} onClick={() => setCount(n)} className={`px-3 py-1.5 ${count === n ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-white'}`}>{n} months</button>
          ))}
        </div>
        <span className="text-xs text-gray-500">Tap a figure to see the payments in it.</span>
      </div>

      <div className="rounded-xl py-2" style={card}>
        {data.categories.length === 0 ? <p className="text-sm text-gray-500 px-4 py-2">Nothing paid in these months yet.</p> : (
          <div className="overflow-x-auto">
            <table className="text-sm w-full">
              <thead>
                <tr className="text-xs text-gray-500">
                  <th className={`${sticky} px-2 py-1.5 text-left font-normal`} style={stickyBg}>Paid toward</th>
                  {months.map(m => <th key={m} className={head}>{monthName(m)}</th>)}
                  <th className={head}>Total</th>
                </tr>
              </thead>
              <tbody>
                {data.categories.map(row)}
                {total('Regular costs (loans, bills, insurance, cards)', data.totals.regular)}
                {total('One-time and everyday', data.totals.oneTime)}
                {total('All paid out', data.totals.all, true)}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {pick && (
        <div className="rounded-xl p-4" style={card}>
          <div className="flex items-start justify-between gap-2 mb-2">
            <p className="text-sm font-semibold text-white">{pick.what ?? pick.group ?? pick.category ?? 'Everything'} · {fmtDate(`${pick.month}-01`, 'MMMM yyyy')} · {fmtMoney(picked.reduce((t, l) => t + l.amount, 0))}</p>
            <button onClick={() => setPick(null)} className="text-gray-500 hover:text-white text-sm" aria-label="Close">✕</button>
          </div>
          {picked.length === 0 ? <p className="text-xs text-gray-500">Nothing paid.</p> : (
            <div className="divide-y divide-white/5">
              {picked.map(l => (
                <div key={l.ref} className="flex items-center gap-3 py-1.5 text-sm">
                  <span className="text-xs text-gray-500 w-14 shrink-0">{fmtDate(l.date, 'MMM d')}</span>
                  <span className="flex-1 min-w-0">
                    <span className="text-gray-200">{l.what}</span>
                    <span className="block text-xs text-gray-500 truncate">{[pick.group ? null : l.group, l.for, l.how].filter(Boolean).join(' · ')}</span>
                  </span>
                  {l.source === 'bank' && <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 shrink-0">not in Sollux</span>}
                  <span className="text-gray-200 tabular-nums">{fmtMoney(l.amount)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <p className="text-xs text-gray-500 max-w-3xl">
        From what is in Sollux — bills, loans and card payments logged, property tax, expenses, money sent to projects, cash and app spending
        {data.connected ? <> — and the lines your bank shows with no record here{anyBank && <> (marked <span className="text-amber-400">*</span>)</>}, named by what they look like. The bank's lines reach back to {data.bankFrom ? fmtDate(data.bankFrom) : 'when it was connected'}; months before that have only what was logged.</> : '. Connect your banks in Settings → Banking and payments that were never logged count too.'}
      </p>
    </div>
  );
}
