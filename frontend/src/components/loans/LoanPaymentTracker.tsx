import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  getLoanTrackerMonth, getLoanTrackerYear, createLoanPayment, updateLoanPayment, deleteLoanPayment, getBankAccounts,
  markLoanPaymentReturned, undoLoanPaymentReturned, RETURN_REASON_LABELS, type ReturnReason, type LoanReturnedPayment,
  type LoanTrackerMonth, type LoanTrackerYear, type LoanTrackerRow, type LoanTrackerStatus, type LoanTrackerPayment,
} from '../../api/client';
import type { LoanPaymentMethod } from '../../types';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO, thisMonthISO } from '../../lib/date';
import { PAYMENT_METHOD_LABELS, PAYMENT_METHODS, methodsShort } from '../../lib/loanPayment';
import { describeApiError } from '../../lib/apiError';
import { onLoansTab } from '../../lib/loanGroups';
import MonthPicker, { monthsAround } from '../payments/MonthPicker';
import LoanSelectionPanel from './LoanSelectionPanel';
import Overlay from '../ui/Overlay';
import { useDataRefresh } from '../../lib/dataChanged';

/** Ways of paying by check: it stays pending until it is cashed. */
const CHECK_METHODS = ['CHECK', 'CHECK_DROPPED'];
const MORTGAGE_TYPES = ['MORTGAGE', 'HELOC', 'SELLER_FINANCING', 'DSCR', 'COMMERCIAL', 'HARD_MONEY'];
const STATUSES: (LoanTrackerStatus | 'all')[] = ['all', 'late', 'due', 'upcoming', 'partial', 'paid'];
const STATUS_LABEL: Record<LoanTrackerStatus, string> = { paid: 'paid', partial: 'partial', upcoming: 'not due yet', due: 'in grace', late: 'late', none: '—', closing: 'paid at closing', payoff: 'paid off' };
const STATUS_CLS: Record<LoanTrackerStatus, string> = {
  paid: 'bg-emerald-900/40 text-emerald-500',
  partial: 'bg-amber-900/50 text-amber-500',
  upcoming: 'bg-white/5 text-gray-400',
  due: 'bg-amber-900/50 text-amber-400',
  late: 'bg-red-900/50 text-red-500',
  none: 'text-gray-600',
  closing: 'bg-white/5 text-gray-400',
  payoff: 'bg-sky-900/40 text-sky-300',
};
const CELL_BG: Record<LoanTrackerStatus, string> = {
  paid: 'rgba(16,185,129,0.18)', partial: 'rgba(245,166,35,0.18)', upcoming: 'transparent', due: 'rgba(245,166,35,0.10)', late: 'rgba(239,68,68,0.18)', none: 'transparent', closing: 'rgba(255,255,255,0.04)', payoff: 'rgba(56,189,248,0.12)',
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const money0 = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

/**
 * Loan payments month by month — the loans' side of rent collection: what
 * each loan is owed this month, what went out toward it, when it is due and
 * whether it is paid, in its grace period or late. With no `month` given it
 * carries its own month picker and a twelve-month view.
 */
export default function LoanPaymentTracker({ month: fixedMonth }: { month?: string }) {
  const [month, setMonth] = useState(fixedMonth ?? thisMonthISO());
  const [view, setView] = useState<'month' | 'year'>('month');
  const [data, setData] = useState<LoanTrackerMonth | null>(null);
  const [yearData, setYearData] = useState<LoanTrackerYear | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [group, setGroup] = useState<'all' | 'mortgages' | 'other'>('all');
  const [propertyFilter, setPropertyFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<LoanTrackerStatus | 'all'>('all');
  // Ordered, and optionally cut off, by the due date or by the day it turns late (due date + grace period).
  const [dateBasis, setDateBasis] = useState<'due' | 'grace'>('due');
  const [through, setThrough] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [logRow, setLogRow] = useState<LoanTrackerRow | null>(null);
  // Loans ticked to look at and pay together (LoanSelectionPanel); a new month starts with none.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [reviewing, setReviewing] = useState(false);
  const [batchNote, setBatchNote] = useState('');
  useEffect(() => { setPicked(new Set()); }, [month, view]);
  const togglePick = (id: string) => setPicked(p => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  // A logged payment being changed (the same form, filled in).
  const [editing, setEditing] = useState<{ row: LoanTrackerRow; payment: LoanTrackerPayment } | null>(null);
  const removePayment = async (r: LoanTrackerRow, p: LoanTrackerPayment) => {
    if (!window.confirm(`Delete the ${fmtMoney(p.amount)} payment of ${fmtDate(p.date)} to ${r.lender}? The month shows unpaid again${p.pending && !p.pending.cleared ? ', and it is no longer pending on the bank account' : ''}.`)) return;
    try { await deleteLoanPayment(r.loanId, p.id); load(); } catch (e) { setErr(describeApiError(e, 'Could not delete the payment.')); }
  };
  // A payment that came back (a bounced check): marked here, undone from the same place.
  const [returning, setReturning] = useState<{ row: LoanTrackerRow; payment: LoanTrackerPayment } | null>(null);
  const undoReturned = async (r: LoanTrackerRow, x: LoanReturnedPayment) => {
    if (!window.confirm(`Put the ${fmtMoney(x.amount)} payment of ${fmtDate(x.sentOn)} back as paid? ${x.bankFee ? `The ${fmtMoney(x.bankFee)} bank fee recorded for it is removed. ` : ''}`)) return;
    try { await undoLoanPaymentReturned(r.loanId, x.id); load(); } catch (e) { setErr(describeApiError(e, 'Could not undo it.')); }
  };
  const details = (r: LoanTrackerRow) => <RowDetails r={r} month={month} onEdit={p => setEditing({ row: r, payment: p })} onDelete={p => void removePayment(r, p)} onReturned={p => setReturning({ row: r, payment: p })} onUndoReturned={x => void undoReturned(r, x)} />;

  useEffect(() => { if (fixedMonth) setMonth(fixedMonth); }, [fixedMonth]);
  const year = Number(month.slice(0, 4));

  const load = useCallback(() => {
    setErr(null);
    if (view === 'year') getLoanTrackerYear(year, todayISO()).then(setYearData).catch(e => setErr(describeApiError(e, 'Could not load the tracker.')));
    else getLoanTrackerMonth(month, todayISO()).then(setData).catch(e => setErr(describeApiError(e, 'Could not load the tracker.')));
  }, [view, month, year]);
  useEffect(() => { load(); }, [load]);
  useDataRefresh(() => { void load(); });

  // Mortgages and private notes only, like the Loans list: consumer and
  // utility-billed loans are tracked on the Bills page with their accounts.
  const inGroup = (r: { loanType: string; isPersonal: boolean; utilityAccountId?: string | null }) => onLoansTab(r) &&
    (group === 'all' || (group === 'mortgages' ? MORTGAGE_TYPES.includes(r.loanType) && !r.isPersonal : !MORTGAGE_TYPES.includes(r.loanType) || r.isPersonal));

  const properties = useMemo(() => {
    const seen = new Map<string, string>();
    for (const r of (view === 'year' ? yearData?.rows : data?.rows) ?? []) seen.set(r.propertyId ?? r.property, r.property);
    return [...seen.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }, [data, yearData, view]);

  const rows = useMemo(() => (data?.rows ?? [])
    .filter(inGroup)
    .filter(r => propertyFilter === 'all' || (r.propertyId ?? r.property) === propertyFilter)
    .filter(r => statusFilter === 'all' || r.status === statusFilter)
    .filter(r => !through || (dateBasis === 'due' ? r.dueDate : r.graceEnds) <= through)
    .sort((a, b) => (dateBasis === 'due' ? a.dueDate.localeCompare(b.dueDate) : a.graceEnds.localeCompare(b.graceEnds)) || a.lender.localeCompare(b.lender)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [data, group, propertyFilter, statusFilter, dateBasis, through]);

  const t = rows.reduce((s, r) => ({ expected: s.expected + r.expected, paid: s.paid + r.paid, remaining: s.remaining + r.remaining, late: s.late + (r.status === 'late' ? r.remaining : 0) }), { expected: 0, paid: 0, remaining: 0, late: 0 });
  const counts = (data?.rows ?? []).filter(inGroup).reduce((m, r) => m.set(r.status, (m.get(r.status) ?? 0) + 1), new Map<string, number>());
  const pct = t.expected > 0 ? Math.min(100, Math.round((t.paid / t.expected) * 100)) : 0;
  const pickedRows = (data?.rows ?? []).filter(r => picked.has(r.loanId));
  const pickedToPay = pickedRows.reduce((s, r) => s + Math.max(0, r.remaining), 0);
  // Ticking the header box takes every shown loan still to pay; ticking it again lets them go.
  const shownUnpaid = rows.filter(r => r.remaining > 0.005);
  const allShownPicked = shownUnpaid.length > 0 && shownUnpaid.every(r => picked.has(r.loanId));
  const pickShown = () => setPicked(p => { const n = new Set(p); if (allShownPicked) shownUnpaid.forEach(r => n.delete(r.loanId)); else shownUnpaid.forEach(r => n.add(r.loanId)); return n; });
  const shift = (d: number) => { const [y, m] = month.split('-').map(Number); const x = new Date(Date.UTC(y, m - 1 + d, 1)); setMonth(x.toISOString().slice(0, 7)); };

  return (
    <div>
      <div className="flex items-center gap-2 mb-3 flex-wrap">
        {!fixedMonth && (
          <>
            <div className="flex rounded-lg overflow-hidden border border-white/10">
              {(['month', 'year'] as const).map(v => (
                <button key={v} onClick={() => setView(v)} className={`text-xs px-3 py-1.5 ${view === v ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-gray-200'}`}>{v === 'month' ? 'Month' : 'Year'}</button>
              ))}
            </div>
            {view === 'month' ? (
              <div className="flex items-center gap-1">
                <button onClick={() => shift(-1)} className="btn text-xs px-2">‹</button>
                <input type="month" value={month} onChange={e => e.target.value && setMonth(e.target.value)} className="input-dark text-xs" />
                <button onClick={() => shift(1)} className="btn text-xs px-2">›</button>
              </div>
            ) : (
              <div className="flex items-center gap-1">
                <button onClick={() => setMonth(`${year - 1}${month.slice(4)}`)} className="btn text-xs px-2">‹</button>
                <span className="text-sm text-white px-2">{year}</span>
                <button onClick={() => setMonth(`${year + 1}${month.slice(4)}`)} className="btn text-xs px-2">›</button>
              </div>
            )}
          </>
        )}
        <select value={group} onChange={e => setGroup(e.target.value as typeof group)} className="input-dark text-xs">
          <option value="all">All loans</option>
          <option value="mortgages">Mortgages</option>
          <option value="other">Personal</option>
        </select>
        <select value={propertyFilter} onChange={e => setPropertyFilter(e.target.value)} className="input-dark text-xs">
          <option value="all">All properties</option>
          {properties.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {view === 'month' && (
          <div className="flex items-center gap-1">
            <select value={dateBasis} onChange={e => setDateBasis(e.target.value as 'due' | 'grace')} className="input-dark text-xs" title="Order by, and show through a date by, the due date or the day each turns late (due date plus its grace period)">
              <option value="due">By due date</option>
              <option value="grace">By late date (with grace)</option>
            </select>
            <span className="text-xs text-gray-500">through</span>
            <input type="date" value={through} onChange={e => setThrough(e.target.value)} className="input-dark text-xs" aria-label={dateBasis === 'due' ? 'Due on or before' : 'Late on or before'} />
            {through && <button onClick={() => setThrough('')} className="text-xs text-gray-500 hover:text-gray-300" aria-label="Clear the date">✕</button>}
          </div>
        )}
        {view === 'month' && (
          <div className="flex gap-1 flex-wrap">
            {STATUSES.map(s => (
              <button key={s} onClick={() => setStatusFilter(s)}
                className={`text-xs px-2.5 py-1 rounded-full border ${statusFilter === s ? 'border-amber-500 text-amber-400' : 'border-white/10 text-gray-400 hover:text-gray-200'}`}>
                {s === 'all' ? 'all' : STATUS_LABEL[s]}{s !== 'all' && counts.get(s) ? ` ${counts.get(s)}` : ''}
              </button>
            ))}
          </div>
        )}
      </div>

      {err && <p className="text-xs text-red-400 mb-3">{err}</p>}

      {view === 'month' && data && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
            {[['Owed this month', t.expected, 'text-white'], ['Paid', t.paid, 'text-emerald-500'], ['Still to pay', t.remaining, 'text-amber-500'], ['Late', t.late, t.late > 0 ? 'text-red-500' : 'text-gray-500']].map(([l, v, c]) => (
              <div key={l as string} className="rounded-xl px-4 py-3" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.07)' }}>
                <p className="text-xs text-gray-400 mb-0.5">{l}</p>
                <p className={`text-base font-semibold ${c}`}>{money0(v as number)}</p>
              </div>
            ))}
          </div>
          <div className="h-2 rounded-full bg-white/5 overflow-hidden mb-3"><div className="h-full bg-emerald-500" style={{ width: `${pct}%` }} /></div>

          {/* Phones: one card per loan, so whether it is paid shows (the table's Paid and Status columns ran off the screen). */}
          <div className="md:hidden space-y-2">
            {rows.map(r => (
              <div key={r.loanId} className={`rounded-xl px-3 py-2.5 flex gap-2.5 ${picked.has(r.loanId) ? 'ring-1 ring-amber-400/50' : ''}`} style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.07)' }}>
                <input type="checkbox" className="mt-1 shrink-0" checked={picked.has(r.loanId)} onChange={() => togglePick(r.loanId)} aria-label={`Select ${r.lender}`} />
                <div className="min-w-0 flex-1">
                <button className="w-full text-left" onClick={() => setOpen(o => (o === r.loanId ? null : r.loanId))}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm text-white font-medium">{r.lender} <span className="text-gray-600 text-xs">{open === r.loanId ? '▴' : '▾'}</span></p>
                      {r.property && <p className="text-xs text-gray-500">{r.property}</p>}
                    </div>
                    <span className={`text-xs px-2 py-0.5 rounded-full whitespace-nowrap shrink-0 ${STATUS_CLS[r.status]}`}>{STATUS_LABEL[r.status]}</span>
                  </div>
                  <div className="flex items-baseline justify-between gap-2 mt-1.5 text-xs">
                    <span className="text-gray-400">Due {fmtDate(r.dueDate, 'MMM d')}{r.gracePeriodDays ? <span className="text-gray-600"> · late after {fmtDate(r.graceEnds, 'MMM d')}</span> : null}</span>
                    <span className="tabular-nums text-right">
                      {r.remaining <= 0 && r.paid > 0 ? <span className="text-emerald-500">{fmtMoney(r.paid)} paid</span>
                        : r.paid > 0 ? <><span className="text-emerald-500">{fmtMoney(r.paid)}</span><span className="text-gray-500"> paid · </span><span className="text-amber-500">{fmtMoney(r.remaining)} left</span></>
                        : <span className="text-gray-200">{fmtMoney(r.expected)}</span>}
                    </span>
                  </div>
                </button>
                {r.status !== 'paid' && r.status !== 'none' && r.status !== 'payoff' && <button onClick={() => setLogRow(r)} className="text-xs text-amber-400 hover:text-amber-300 mt-1.5">Log payment</button>}
                {open === r.loanId && <div className="mt-2 pt-2 border-t border-white/5">{details(r)}</div>}
                </div>
              </div>
            ))}
            {rows.length > 0 && (
              <p className="text-xs text-gray-400 pt-1">
                {rows.length} loan{rows.length === 1 ? '' : 's'} · owed {fmtMoney(t.expected)} · <span className="text-emerald-500">paid {fmtMoney(t.paid)}</span>{t.remaining > 0 ? <> · <span className="text-amber-500">{fmtMoney(t.remaining)} to pay</span></> : ' ✓'}
              </p>
            )}
            {rows.length === 0 && <p className="text-center text-gray-500 py-8">No loans match the current filters.</p>}
          </div>

          <div className="overflow-x-auto hidden md:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-gray-500 text-xs uppercase tracking-wider border-b border-white/5">
                  <th className="text-left pb-2 w-7"><input type="checkbox" checked={allShownPicked} onChange={pickShown} disabled={!shownUnpaid.length} title="Select every loan shown that is still to pay" aria-label="Select every loan shown that is still to pay" /></th>
                  <th className="text-left pb-2">Lender</th>
                  <th className="text-left pb-2">Property</th>
                  <th className="text-left pb-2">Due</th>
                  <th className="text-right pb-2">Owed</th>
                  <th className="text-right pb-2">Paid</th>
                  <th className="text-right pb-2">Remaining</th>
                  <th className="text-left pb-2 pl-3">How</th>
                  <th className="text-left pb-2 pl-3">Status</th>
                  <th className="text-right pb-2"></th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <Fragment key={r.loanId}>
                    <tr className={`border-b border-white/5 hover:bg-white/2 ${picked.has(r.loanId) ? 'bg-amber-500/[0.06]' : ''}`}>
                      <td className="py-2"><input type="checkbox" checked={picked.has(r.loanId)} onChange={() => togglePick(r.loanId)} aria-label={`Select ${r.lender}`} /></td>
                      <td className="py-2 text-white font-medium">
                        <button onClick={() => setOpen(o => (o === r.loanId ? null : r.loanId))} className="hover:text-amber-400 text-left">
                          {r.lender} <span className="text-gray-600 text-xs">{open === r.loanId ? '▴' : '▾'}</span>
                        </button>
                      </td>
                      <td className="py-2 text-gray-400">{r.property}</td>
                      <td className="py-2 text-gray-300 whitespace-nowrap">
                        {fmtDate(r.dueDate, 'MMM d')}
                        {r.gracePeriodDays ? <span className="text-gray-600 text-xs"> · late after {fmtDate(r.graceEnds, 'MMM d')}</span> : null}
                      </td>
                      <td className="py-2 text-right text-gray-300">{fmtMoney(r.expected)}</td>
                      <td className="py-2 text-right text-emerald-500">{r.paid > 0 ? fmtMoney(r.paid) : '—'}</td>
                      <td className="py-2 text-right text-amber-500">{r.remaining > 0 ? fmtMoney(r.remaining) : '—'}</td>
                      <td className="py-2 pl-3 text-xs text-gray-400">{methodsShort(r.paymentMethods) || '—'}</td>
                      <td className="py-2 pl-3"><span className={`text-xs px-2 py-0.5 rounded-full whitespace-nowrap ${STATUS_CLS[r.status]}`}>{STATUS_LABEL[r.status]}</span>{r.returned?.length ? <span className="block text-[11px] text-red-300 mt-0.5 whitespace-nowrap">a payment came back</span> : null}</td>
                      <td className="py-2 text-right">
                        {r.status !== 'paid' && r.status !== 'none' && r.status !== 'payoff' && <button onClick={() => setLogRow(r)} className="text-xs text-amber-400 hover:text-amber-300 whitespace-nowrap">Log payment</button>}
                      </td>
                    </tr>
                    {open === r.loanId && (
                      <tr className="border-b border-white/5">
                        <td colSpan={10} className="py-3 px-3" style={{ background: 'rgba(255,255,255,0.03)' }}>
                          {details(r)}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
              <tfoot>
                <tr className="text-sm font-semibold text-white border-t border-white/10">
                  <td colSpan={4} className="pt-2">Total · {rows.length} loan{rows.length === 1 ? '' : 's'}</td>
                  <td className="pt-2 text-right">{fmtMoney(t.expected)}</td>
                  <td className="pt-2 text-right text-emerald-500">{fmtMoney(t.paid)}</td>
                  <td className="pt-2 text-right text-amber-500">{t.remaining > 0 ? fmtMoney(t.remaining) : '✓'}</td>
                  <td colSpan={3} />
                </tr>
              </tfoot>
            </table>
            {rows.length === 0 && <p className="text-center text-gray-500 py-8">No loans match the current filters.</p>}
          </div>

          {batchNote && <p className="text-xs text-emerald-400 mt-3">{batchNote} <button onClick={() => setBatchNote('')} className="text-gray-500 hover:text-gray-300 ml-1" aria-label="Dismiss">✕</button></p>}
          {picked.size === 0 && rows.some(r => r.remaining > 0.005) && <p className="text-xs text-gray-600 mt-2">Tick loans to see what they add up to, where to pay each from, and log them as paid together.</p>}
          {picked.size > 0 && (
            <div className="sticky bottom-0 z-10 mt-3 rounded-xl px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-2" style={{ background: '#262626', border: '1px solid rgba(245,166,35,0.35)', boxShadow: '0 -6px 20px rgba(0,0,0,0.35)' }}>
              <span className="text-sm text-white font-medium">{picked.size} selected</span>
              <span className="text-xs text-gray-400">{fmtMoney(pickedToPay)} to pay{pickedRows.some(r => r.status === 'late') ? <span className="text-red-400"> · {pickedRows.filter(r => r.status === 'late').length} late</span> : null}</span>
              <div className="ml-auto flex gap-2">
                <button onClick={() => setPicked(new Set())} className="btn text-xs">Clear</button>
                <button onClick={() => setReviewing(true)} className="btn btn-primary text-xs">Review and pay…</button>
              </div>
            </div>
          )}
          {reviewing && pickedRows.length > 0 && (
            <LoanSelectionPanel rows={pickedRows} month={month} onClose={() => setReviewing(false)}
              onLogged={note => { setReviewing(false); setPicked(new Set()); setBatchNote(note); load(); }} />
          )}
        </>
      )}

      {view === 'year' && yearData && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-gray-500 uppercase tracking-wider border-b border-white/5">
                <th className="text-left pb-2 pr-2">Lender</th>
                <th className="text-right pb-2 pr-2">Monthly</th>
                {MONTHS.map((m, i) => <th key={m} className="text-center pb-2 px-1"><button onClick={() => { setMonth(yearData.months[i]); setView('month'); }} className="hover:text-amber-400">{m}</button></th>)}
                <th className="text-right pb-2 pl-2">Paid {yearData.year}</th>
              </tr>
            </thead>
            <tbody>
              {yearData.rows.filter(inGroup).filter(r => propertyFilter === 'all' || (r.propertyId ?? r.property) === propertyFilter).map(r => (
                <tr key={r.loanId} className="border-b border-white/5">
                  <td className="py-1.5 pr-2">
                    <Link to={`/loans/${r.loanId}`} className="text-white hover:text-amber-400">{r.lender}</Link>
                    <div className="text-gray-600">{r.property}{r.lateMonths ? <span className="text-red-500"> · {r.lateMonths} late</span> : null}</div>
                  </td>
                  <td className="py-1.5 pr-2 text-right text-gray-300">{money0(r.expected)}</td>
                  {r.cells.map(c => (
                    <td key={c.month} className="py-1.5 px-0.5 text-center">
                      <button onClick={() => { setMonth(c.month); setView('month'); }} title={`${c.month}: ${STATUS_LABEL[c.status]}${c.paid ? ` · ${fmtMoney(c.paid)} paid` : ''}`}
                        className="w-full rounded px-1 py-1" style={{ background: CELL_BG[c.status] }}>
                        {c.status === 'paid' ? <span className="text-emerald-400">✓</span>
                          : c.status === 'partial' ? <span className="text-amber-400">{money0(c.paid)}</span>
                          : c.status === 'late' ? <span className="text-red-400">✕</span>
                          : c.status === 'due' ? <span className="text-amber-400">•</span>
                          : c.status === 'closing' ? <span className="text-gray-500 text-[10px]">closing</span>
                          : c.status === 'payoff' ? <span className="text-sky-300 text-[10px]">paid off</span>
                          : <span className="text-gray-700">·</span>}
                      </button>
                    </td>
                  ))}
                  <td className="py-1.5 pl-2 text-right text-emerald-500">{r.paidYear ? money0(r.paidYear) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-xs text-gray-600 mt-2">✓ paid · amount = partly paid · • in grace period · ✕ late · click a month to open it</p>
        </div>
      )}

      {logRow && (
        <LogLoanPaymentModal row={logRow} month={month} onClose={() => setLogRow(null)} onSaved={() => { setLogRow(null); load(); }} />
      )}
      {editing && (
        <LogLoanPaymentModal row={editing.row} month={month} payment={editing.payment} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
      )}
      {returning && (
        <ReturnedModal row={returning.row} payment={returning.payment} onClose={() => setReturning(null)} onSaved={() => { setReturning(null); load(); }} />
      )}
    </div>
  );
}

/** Log a payment, or — with `payment` — change one already logged (the same form, filled in). */
function LogLoanPaymentModal({ row, month, payment, onClose, onSaved }: { row: LoanTrackerRow; month: string; payment?: LoanTrackerPayment; onClose: () => void; onSaved: () => void }) {
  const firstMethod = (row.paymentMethods.find(m => m !== 'AUTOPAY') ?? row.paymentMethods[0] ?? '') as LoanPaymentMethod | '';
  const [amount, setAmount] = useState(payment ? String(payment.amount) : String(row.remaining || row.expected || ''));
  const [date, setDate] = useState(payment?.date ?? todayISO());
  const [period, setPeriod] = useState(payment?.month ?? month);
  // The month picked: its payment on this loan, so the amount (and the "due" line) follow the month.
  // A payment being changed keeps the amount it was: moving it to another month does not change what was paid.
  const [monthRow, setMonthRow] = useState<LoanTrackerRow>(row);
  const [monthNote, setMonthNote] = useState<string | null>(null);
  // Every month's payment on this loan, for the month list (what each still owes) and the amount the moment one is picked.
  const months = useMemo(() => monthsAround(month), [month]);
  const [cells, setCells] = useState<Map<string, { expected: number; paid: number }>>(new Map());
  useEffect(() => {
    const years = [...new Set(months.map(m => Number(m.slice(0, 4))))];
    void Promise.all(years.map(y => getLoanTrackerYear(y, todayISO()).catch(() => null))).then(list => {
      const map = new Map<string, { expected: number; paid: number }>();
      for (const yd of list) for (const c of yd?.rows.find(x => x.loanId === row.loanId)?.cells ?? []) map.set(c.month, { expected: c.expected, paid: c.paid });
      setCells(map);
    });
  }, [months, row.loanId]);
  const facts = (m: string) => { const c = cells.get(m); return c ? { due: c.expected, owed: Math.max(0, Number((c.expected - c.paid).toFixed(2))) } : null; };
  const asked = useRef('');
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const pickMonth = (m: string) => {
    setPeriod(m);
    setMonthNote(null);
    if (payment || !/^\d{4}-\d{2}$/.test(m) || +m.slice(0, 4) < 2000) return;
    asked.current = m;
    clearTimeout(timer.current);
    if (m === month) { setMonthRow(row); setAmount(String(row.remaining || row.expected || '')); return; }
    // Known already: the amount follows at once; the month's due date follows from the lookup.
    const known = facts(m);
    if (known && known.due > 0.005) setAmount(String(known.owed > 0.005 ? known.owed : known.due));
    // A moment's wait: typing a year into the box changes it on every digit.
    timer.current = setTimeout(() => {
      getLoanTrackerMonth(m, todayISO())
        .then(t => {
          if (asked.current !== m) return;
          const r = t.rows.find(x => x.loanId === row.loanId);
          if (!r) { setMonthNote('No payment is scheduled on this loan for that month.'); return; }
          setMonthRow(r);
          setAmount(String(r.remaining || r.expected || ''));
          if (r.paid > 0.005 && r.remaining < 0.005) setMonthNote(`${fmtMoney(r.paid)} is already logged for that month — it is paid.`);
          else if (r.paid > 0.005) setMonthNote(`${fmtMoney(r.paid)} of ${fmtMoney(r.expected)} is already logged for that month; the rest is filled in.`);
        })
        .catch(() => { if (asked.current === m) setMonthNote('Could not look up that month — enter the amount.'); });
    }, 250);
  };
  const [method, setMethod] = useState<LoanPaymentMethod | ''>(payment ? (payment.method ?? '') as LoanPaymentMethod | '' : row.paymentMethods.includes('AUTOPAY') ? 'AUTOPAY' : firstMethod);
  const [lateFee, setLateFee] = useState(payment?.lateFee ? String(payment.lateFee) : '');
  const [confirmation, setConfirmation] = useState(payment?.confirmationNumber ?? '');
  const [notes, setNotes] = useState(payment?.notes ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Where it is paid from, and whether it has come out of that account yet.
  const [accounts, setAccounts] = useState<{ id: string; label: string }[]>([]);
  const [fromAcct, setFromAcct] = useState(payment?.pending?.bankAccountId ?? row.payFromBankAccountId ?? '');
  // Changing one: it is pending as it was; the bank having taken it is not undone here.
  const [holdTouched, setHoldTouched] = useState(!!payment);
  const [holdChoice, setHoldChoice] = useState(!!payment?.pending && !payment.pending.cleared);
  const clearedByBank = !!payment?.pending?.cleared;
  useEffect(() => {
    getBankAccounts().then(list => setAccounts((list as any[])
      .filter(a => a.accountType !== 'CREDIT_CARD')
      .map(a => { const name = a.nickname || a.name; return { id: a.id, label: `${name}${a.last4 && !String(name).includes(a.last4) ? ` ··${a.last4}` : ''}` }; }))).catch(() => setAccounts([]));
  }, []);
  // Unless the owner says otherwise: a check, or a payment from the last few days, has likely not come out yet.
  const recent = Date.now() - new Date(`${date}T12:00:00`).getTime() < 4 * 86_400_000;
  const hold = holdTouched ? holdChoice : !!fromAcct && (CHECK_METHODS.includes(method) || recent);

  async function save() {
    const amt = parseFloat(amount);
    if (!(amt > 0)) { setErr('Enter the amount paid.'); return; }
    setSaving(true); setErr(null);
    try {
      if (payment) {
        await updateLoanPayment(row.loanId, payment.id, {
          date, amount: amt, periodMonth: period, method: method || null,
          lateFee: lateFee ? parseFloat(lateFee) : null, confirmationNumber: confirmation || null, notes: notes || null,
          ...(clearedByBank ? {} : { pendingFrom: hold && fromAcct ? fromAcct : null }),
        });
      } else {
        await createLoanPayment(row.loanId, {
          date, amount: amt, billAmount: monthRow.expected || undefined, status: 'PAID', periodMonth: period, method: method || null,
          lateFee: lateFee ? parseFloat(lateFee) : undefined, confirmationNumber: confirmation || undefined, notes: notes || undefined,
          pendingFrom: hold && fromAcct ? fromAcct : null,
        });
      }
      onSaved();
    } catch (e) { setErr(describeApiError(e, 'Could not log the payment.')); }
    finally { setSaving(false); }
  }

  const input = 'input-dark w-full text-sm';
  const label = 'block text-xs text-gray-500 mb-1';
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="card p-5 w-full max-w-md space-y-3 max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div>
          <p className="text-sm font-semibold text-white">{payment ? 'Edit payment' : 'Log payment'} — {row.lender}</p>
          <p className="text-xs text-gray-500">{row.property} · {fmtMoney(monthRow.expected)} due {fmtDate(monthRow.dueDate)}</p>
        </div>
        {(row.paymentInstructions || row.mailingAddress) && (
          <p className="text-xs text-gray-400 rounded-lg p-2" style={{ background: 'rgba(255,255,255,0.04)' }}>
            {[row.paymentInstructions, row.mailingAddress ? `Mail to ${row.mailingAddress}` : null].filter(Boolean).join(' · ')}
          </p>
        )}
        <div className="grid grid-cols-2 gap-3">
          <div><span className={label}>Amount paid</span><input type="number" step="0.01" className={input} value={amount} onChange={e => setAmount(e.target.value)} /></div>
          <div><span className={label}>Date paid</span><input type="date" className={input} value={date} onChange={e => setDate(e.target.value)} /></div>
          <div>
            <span className={label}>Month it covers</span><MonthPicker months={months} value={period} onChange={pickMonth} facts={facts} thisMonth={thisMonthISO()} className={input} />
            {monthNote && <p className="text-[11px] text-amber-300/90 mt-1">{monthNote}</p>}
          </div>
          <div>
            <span className={label}>How</span>
            <select className={input} value={method} onChange={e => setMethod(e.target.value as LoanPaymentMethod | '')}>
              <option value="">—</option>
              {PAYMENT_METHODS.map(m => <option key={m} value={m}>{PAYMENT_METHOD_LABELS[m]}</option>)}
            </select>
          </div>
          <div><span className={label}>Late fee included</span><input type="number" step="0.01" className={input} value={lateFee} onChange={e => setLateFee(e.target.value)} placeholder="0.00" /></div>
          <div><span className={label}>Check # / confirmation</span><input className={input} value={confirmation} onChange={e => setConfirmation(e.target.value)} /></div>
          <div className="col-span-2"><span className={label}>Notes</span><input className={input} value={notes} onChange={e => setNotes(e.target.value)} /></div>
          <div className="col-span-2">
            <span className={label}>Paid from</span>
            <select className={input} value={fromAcct} onChange={e => setFromAcct(e.target.value)}>
              <option value="">—</option>
              {accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
            </select>
          </div>
          {clearedByBank && <p className="col-span-2 text-xs text-gray-500">The bank has already taken this one out of the account.</p>}
          {fromAcct && !clearedByBank && (
            <label className="col-span-2 flex items-start gap-2 text-xs text-gray-300 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={hold} onChange={e => { setHoldTouched(true); setHoldChoice(e.target.checked); }} />
              <span>
                It hasn&rsquo;t come out of the account yet — show it as pending there
                <span className="block text-gray-500 mt-0.5">
                  It clears when the bank shows a {fmtMoney(parseFloat(amount) || 0)} payment out of that account{CHECK_METHODS.includes(method) ? ' (the check number helps). A check waits until it is cashed.' : ', or a few days after the date.'} If the bank already shows it, it clears right away.
                </span>
              </span>
            </label>
          )}
        </div>
        {err && <p className="text-xs text-red-400">{err}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn text-xs">Cancel</button>
          <button onClick={save} disabled={saving} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : payment ? 'Save' : 'Log payment'}</button>
        </div>
      </div>
    </Overlay>
  );
}

/** What a loan's month came to and how it is paid: the payments toward the month, how and where to pay. */
function RowDetails({ r, month, onEdit, onDelete, onReturned, onUndoReturned }: { r: LoanTrackerRow; month: string; onEdit: (p: LoanTrackerPayment) => void; onDelete: (p: LoanTrackerPayment) => void; onReturned: (p: LoanTrackerPayment) => void; onUndoReturned: (x: LoanReturnedPayment) => void }) {
  return (
    <div className="grid md:grid-cols-2 gap-4 text-xs">
      <div>
        <p className="text-gray-500 mb-1">Paid toward {fmtDate(`${month}-01`, 'MMMM yyyy')}</p>
        {r.payments.length ? r.payments.map(p => (
          <div key={p.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-0.5">
            <span className="text-gray-400 w-20">{fmtDate(p.date, 'MMM d')}</span>
            <span className="text-emerald-500 w-24 text-right">{fmtMoney(p.amount)}</span>
            <span className="text-gray-500 min-w-0 flex-1">
              {[p.method ? PAYMENT_METHOD_LABELS[p.method as LoanPaymentMethod] ?? p.method : null, p.lateFee ? `incl. ${fmtMoney(p.lateFee)} late fee` : null, p.confirmationNumber ? `#${p.confirmationNumber}` : null, p.notes].filter(Boolean).join(' · ')}
              {p.pending && !p.pending.cleared && <span className="text-amber-400/90"> · not out of the account yet</span>}
            </span>
            <span className="flex gap-3 shrink-0">
              <button onClick={() => onEdit(p)} className="text-amber-400 hover:text-amber-300">Edit</button>
              <button onClick={() => onReturned(p)} className="text-gray-400 hover:text-red-300" title="The check bounced or the payment was returned: it no longer counts as paid">Came back</button>
              <button onClick={() => onDelete(p)} className="text-gray-500 hover:text-red-400">Delete</button>
            </span>
          </div>
        )) : <p className="text-gray-500">Nothing logged for this month.</p>}
        {(r.returned ?? []).map(x => (
          <div key={x.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-0.5">
            <span className="text-gray-400 w-20">{fmtDate(x.sentOn, 'MMM d')}</span>
            <span className="text-red-400 w-24 text-right line-through decoration-red-400/60">{fmtMoney(x.amount)}</span>
            <span className="text-gray-500 min-w-0 flex-1">
              <span className="text-red-300">Came back {fmtDate(x.returnedOn, 'MMM d')}</span>
              {' · '}{RETURN_REASON_LABELS[x.reason] ?? 'Returned'}
              {x.confirmationNumber ? ` · #${x.confirmationNumber}` : ''}
              {x.bankFee ? ` · bank fee ${fmtMoney(x.bankFee)} (in expenses)` : ''}
              {x.lenderFee ? ` · lender's fee ${fmtMoney(x.lenderFee)} (owed with this month)` : ''}
            </span>
            <button onClick={() => onUndoReturned(x)} className="text-gray-500 hover:text-amber-300 shrink-0" title="It did not come back after all: count it as paid again">Undo</button>
          </div>
        ))}
        {r.lastPayment && <p className="text-gray-600 mt-2">Last payment on record: {fmtMoney(r.lastPayment.amount)} on {fmtDate(r.lastPayment.date)}</p>}
      </div>
      <div className="space-y-1">
        {r.paymentMethods.length > 0 && <p><span className="text-gray-500">How: </span><span className="text-gray-300">{r.paymentMethods.map(m => PAYMENT_METHOD_LABELS[m as LoanPaymentMethod] ?? m).join(', ')}</span></p>}
        {r.paymentInstructions && <p className="text-gray-300">{r.paymentInstructions}</p>}
        {r.payFrom && <p><span className="text-gray-500">From: </span><span className="text-gray-300">{r.payFrom}</span></p>}
        {r.mailingAddress && <p><span className="text-gray-500">Mail to: </span><span className="text-gray-300">{r.mailingAddress}</span></p>}
        {r.paymentUrl && <p><a href={r.paymentUrl} target="_blank" rel="noreferrer" className="text-amber-400 hover:underline">Open payment site ↗</a></p>}
        <p><Link to={`/loans/${r.loanId}`} className="text-amber-400 hover:underline">Loan details →</Link></p>
      </div>
    </div>
  );
}

/** A payment that came back: when, why, and the fees it cost. It then no longer counts as paid. */
function ReturnedModal({ row, payment, onClose, onSaved }: { row: LoanTrackerRow; payment: LoanTrackerPayment; onClose: () => void; onSaved: () => void }) {
  const isCheck = payment.method === 'CHECK' || payment.method === 'CHECK_DROPPED';
  const [returnedOn, setReturnedOn] = useState(todayISO());
  const [reason, setReason] = useState<ReturnReason>('NSF');
  const [bankFee, setBankFee] = useState('');
  const [lenderFee, setLenderFee] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    setSaving(true); setErr(null);
    try {
      await markLoanPaymentReturned(row.loanId, payment.id, { returnedOn, reason, bankFee: bankFee ? parseFloat(bankFee) : null, lenderFee: lenderFee ? parseFloat(lenderFee) : null });
      onSaved();
    } catch (e) { setErr(describeApiError(e, 'Could not mark it.')); }
    finally { setSaving(false); }
  };
  const input = 'input-dark w-full text-sm';
  const label = 'block text-xs text-gray-500 mb-1';
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="card p-5 w-full max-w-md space-y-3" onClick={e => e.stopPropagation()}>
        <div>
          <p className="text-sm font-semibold text-white">{isCheck ? 'Check bounced' : 'Payment came back'} — {row.lender}</p>
          <p className="text-xs text-gray-500">{fmtMoney(payment.amount)} sent {fmtDate(payment.date)}{payment.confirmationNumber ? ` · #${payment.confirmationNumber}` : ''}</p>
        </div>
        <p className="text-xs text-gray-400">It stops counting as paid, so the month is owed again{payment.pending && !payment.pending.cleared ? ' and it is no longer pending on the bank account' : ''}. It stays on record here, and Undo puts it back.</p>
        <div className="grid grid-cols-2 gap-3">
          <div><span className={label}>Came back on</span><input type="date" className={input} value={returnedOn} onChange={e => setReturnedOn(e.target.value)} /></div>
          <div>
            <span className={label}>Why</span>
            <select className={input} value={reason} onChange={e => setReason(e.target.value as ReturnReason)}>
              {(Object.keys(RETURN_REASON_LABELS) as ReturnReason[]).map(k => <option key={k} value={k}>{RETURN_REASON_LABELS[k]}</option>)}
            </select>
          </div>
          <div>
            <span className={label}>Your bank's fee</span>
            <input type="number" step="0.01" className={input} value={bankFee} onChange={e => setBankFee(e.target.value)} placeholder="0.00" />
            <p className="text-[11px] text-gray-600 mt-1">Recorded as an expense</p>
          </div>
          <div>
            <span className={label}>Lender's fee</span>
            <input type="number" step="0.01" className={input} value={lenderFee} onChange={e => setLenderFee(e.target.value)} placeholder="0.00" />
            <p className="text-[11px] text-gray-600 mt-1">Owed with this month</p>
          </div>
        </div>
        {err && <p className="text-xs text-red-400">{err}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onClose} className="btn text-xs">Cancel</button>
          <button onClick={() => void save()} disabled={saving || !/^\d{4}-\d{2}-\d{2}$/.test(returnedOn)} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : isCheck ? 'Mark bounced' : 'Mark returned'}</button>
        </div>
      </div>
    </Overlay>
  );
}
