import { useCallback, useEffect, useMemo, useState } from 'react';
import BelongsTo from '../components/household/BelongsTo';
import { Link, useSearchParams } from 'react-router-dom';
import {
  getBillsSheet, getLoanTrackerYear, getCatchUpLoans, runCatchUp, undoCatchUp, type CatchUpLoan, getStatementDownloadUrl, patchStatement, markStatementUnpaid, createPayment, createLoanPayment,
  type BillsSheet, type BillsSheetAccount, type BillsSheetStatement, type LoanTrackerYear, type LoanTrackerStatus,
} from '../api/client';
import { PageHeader, LoadFailed } from '../components/ui';
import { fmtMoney } from '../lib/money';
import { fmtDate, monthKey, todayISO, lastMonthISO } from '../lib/date';
import { computePaidMap, computeResolvedByFutureCheckpoint, openBalanceOf, deferredOf, isUpcoming } from '../lib/paidState';
import { openUrl } from '../lib/native';
import { describeApiError } from '../lib/apiError';
import PaymentsPage from './PaymentsPage';
import FeesSummaryPage from './FeesSummaryPage';
import { onLoansTab, isPropertyLoan } from '../lib/loanGroups';
import type { LoanType } from '../types';
import { ViewSwitch } from './FinancesPage';
import AddUtilityModal from '../components/utility/AddUtilityModal';
import StatementAuditDialog from '../components/utility/StatementAuditDialog';
import { setUtilitiesPersonal } from '../api/client';
import { openFetched } from '../lib/native';
import { useDataRefresh } from '../lib/dataChanged';
import Overlay from '../components/ui/Overlay';

const OTHER_LOANS = 'other-loans';

/**
 * Bills: the owner's spreadsheet, kept by Sollux. One table per property, a
 * row per account (company, account, due day, link, notes) and a column per
 * month, each cell the bill due that month — green paid, red overdue, amber
 * still to pay. A click on a cell marks it paid or unpaid, opens the PDF or
 * the account. Loans sit under their property the same way. Paid state is
 * the account page's own rule (lib/paidState.ts), so the two always agree.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const CATEGORY: Record<string, string> = {
  ELECTRIC: 'Electric', GAS: 'Gas', WATER: 'Water', SEWER: 'Sewer', TRASH: 'Trash', SOLAR: 'Solar', INTERNET: 'Internet', PHONE: 'Phone',
  INSURANCE: 'Insurance', HOA: 'HOA', TAXES: 'Taxes', LOAN: 'Loan', CREDIT_CARD: 'Card', OTHER: 'Other',
};

type State = 'paid' | 'overdue' | 'due' | 'upcoming';
interface Bill { s: BillsSheetStatement; account: BillsSheetAccount; propertyId: string; propertyName: string; amount: number; state: State }

const STATE_STYLE: Record<State, { color: string; bg: string; label: string }> = {
  paid: { color: '#34c759', bg: 'rgba(52,199,89,0.10)', label: 'Paid' },
  overdue: { color: '#ff6b6b', bg: 'rgba(255,107,107,0.14)', label: 'Overdue' },
  due: { color: '#F5A623', bg: 'rgba(245,166,35,0.12)', label: 'To pay' },
  upcoming: { color: '#9ca3af', bg: 'rgba(255,255,255,0.04)', label: 'Scheduled' },
};
const LOAN_STATE: Record<LoanTrackerStatus, State | null> = { paid: 'paid', partial: 'due', upcoming: 'upcoming', due: 'due', late: 'overdue', none: null, closing: null, payoff: null };

/** The month a bill belongs to: the month it was billed, two in one month told apart (backend lib/billMonths.ts). */
const billMonth = (s: BillsSheetStatement) => s.billMonth || monthKey(s.statementDate);
/** What the bill charged for its own period (no arrears carried in, no deferred true-up). */
const chargeOf = (s: BillsSheetStatement) => Number(s.amountDue ?? 0) - deferredOf(s);

/**
 * A bill with no due date read is placed by when it is usually due on this
 * account: its issue date plus the account's typical gap from issue to due.
 * EDCO bills on the 1st and is due the 20th of the next month; two bills
 * with no due date sat in the month they were issued, so a bill every two
 * months read Jan, Feb, May, Jul, Sep, Oct instead of every other month.
 */
function withDueDates(statements: BillsSheetStatement[]): BillsSheetStatement[] {
  const DAY = 86400000;
  const gaps = statements
    .filter(s => s.dueDate && s.statementDate)
    .map(s => Math.round((new Date(s.dueDate!.slice(0, 10)).getTime() - new Date(s.statementDate!.slice(0, 10)).getTime()) / DAY))
    .filter(d => d >= 0 && d <= 75)
    .sort((a, b) => a - b);
  if (gaps.length < 2) return statements;
  const gap = gaps[Math.floor(gaps.length / 2)];
  return statements.map(s => s.dueDate || !s.statementDate ? s : {
    ...s,
    dueDate: new Date(new Date(s.statementDate.slice(0, 10)).getTime() + gap * DAY).toISOString().slice(0, 10),
    dueInferred: true,
  } as BillsSheetStatement);
}

function billsOf(account: BillsSheetAccount, propertyId: string, propertyName: string): Bill[] {
  const resolved = computeResolvedByFutureCheckpoint(account.statements);
  const paid = computePaidMap(account.statements, account.payments, resolved);
  const today = todayISO();
  return withDueDates(account.statements).filter(s => !s.isDownPayment).map(s => {
    const isPaid = paid.get(s.id) ?? false;
    const state: State = isPaid ? 'paid' : isUpcoming(s) ? 'upcoming' : s.dueDate && s.dueDate < today ? 'overdue' : 'due';
    return { s, account, propertyId, propertyName, amount: chargeOf(s), state };
  });
}

/** The sheet; with `propertyId`, just that property's accounts (its page's Bills tab). */
export function BillsSheet({ propertyId }: { propertyId?: string } = {}) {
  const [year, setYear] = useState(() => Number(todayISO().slice(0, 4)));
  const [sheet, setSheet] = useState<BillsSheet | null>(null);
  const [loans, setLoans] = useState<LoanTrackerYear | null>(null);
  const [error, setError] = useState('');
  const [pidChosen, setPid] = useState('all');
  const pid = propertyId ?? pidChosen;
  const [query, setQuery] = useState('');
  const [openOnly, setOpenOnly] = useState(false);
  const [cell, setCell] = useState<{ bills: Bill[]; month: string } | null>(null);
  const [catchingUp, setCatchingUp] = useState(false);
  const [auditing, setAuditing] = useState(false);
  // A personal bill put back on its property: its bills count as the property's costs again.
  async function moveBack(a: { id: string; providerName: string }) {
    if (!confirm(`Move ${a.providerName} back to its property? Its bills count as that property's costs again.`)) return;
    await setUtilitiesPersonal([a.id], false);
    void load();
  }
  // Adding an account: straight to the form when the property is known, else pick it first.
  const [adding, setAdding] = useState<string | 'pick' | null>(null);
  const [loanCell, setLoanCell] = useState<{ row: LoanTrackerYear['rows'][number]; month: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [b, l] = await Promise.all([getBillsSheet(), getLoanTrackerYear(year, todayISO()).catch(() => null)]);
      setSheet(b); setLoans(l); setError('');
    } catch (e) { setError(describeApiError(e, 'Could not load the bills.')); }
  }, [year]);
  useEffect(() => { void load(); }, [load]);
  useDataRefresh(load);

  // Where the table is wider than the screen (a phone), open each property on this month, not January.
  useEffect(() => {
    document.querySelectorAll<HTMLElement>('[data-bills-scroll]').forEach(el => {
      const th = el.querySelector<HTMLElement>('th[data-current]');
      if (th && el.scrollWidth > el.clientWidth) el.scrollLeft = Math.max(0, th.offsetLeft + th.offsetWidth * 2 - el.clientWidth);
    });
  }, [sheet, loans, pid, query, openOnly]);

  const months = useMemo(() => MONTHS.map((_, i) => `${year}-${String(i + 1).padStart(2, '0')}`), [year]);
  const thisMonth = todayISO().slice(0, 7);

  // Every bill, worked out once.
  const bills = useMemo(() => {
    const out = new Map<string, Bill[]>();
    for (const p of sheet?.properties ?? []) for (const a of p.accounts) out.set(a.id, billsOf(a, p.id, p.name));
    return out;
  }, [sheet]);

  const q = query.trim().toLowerCase();
  const matches = (a: BillsSheetAccount, propName: string) =>
    !q || [a.providerName, a.last4, a.notes, a.serves, CATEGORY[a.category], propName].some(x => x && String(x).toLowerCase().includes(q));
  const hasOpen = (list: Bill[]) => list.some(b => b.state === 'overdue' || b.state === 'due');

  const properties = (sheet?.properties ?? []).filter(p => pid === 'all' || p.id === pid).map(p => {
    const accounts = p.accounts.filter(a => matches(a, p.name) && (!openOnly || hasOpen(bills.get(a.id) ?? [])));
    const loanRows = (loans?.rows ?? []).filter(r => r.propertyId === p.id && !r.utilityAccountId
      && (!q || [r.lender, p.name, 'loan'].some(x => x.toLowerCase().includes(q)))
      && (!openOnly || r.cells.some(c => c.status === 'late' || c.status === 'due' || c.status === 'partial')));
    return { ...p, accounts, loanRows };
  }).filter(p => p.accounts.length || p.loanRows.length);
  // Auto, solar and other consumer loans with no property: the Loans tab is
  // mortgages only, so they are paid from here.
  const otherLoans = pid !== 'all' ? [] : (loans?.rows ?? []).filter(r => !r.propertyId && !r.utilityAccountId && !onLoansTab(r)
    && (!q || [r.lender, 'loan'].some(x => x.toLowerCase().includes(q)))
    && (!openOnly || r.cells.some(c => c.status === 'late' || c.status === 'due' || c.status === 'partial')));
  if (otherLoans.length) properties.push({ id: OTHER_LOANS, name: 'Other loans', address: 'Other loans', city: '', state: '', accounts: [], loanRows: otherLoans });

  // What is open in the year shown, for the line at the top — the sum of the cells on screen.
  // Each bill counts its own charge: a bill's balance also carries the unpaid bills
  // before it, so adding balances counted the same unpaid month two or three times.
  const totals = useMemo(() => {
    let overdue = 0, overdueN = 0, toPay = 0, toPayN = 0, paidYear = 0;
    for (const list of bills.values()) for (const b of list) {
      if (!billMonth(b.s)?.startsWith(String(year))) continue;
      if (b.state === 'overdue') { overdue += b.amount; overdueN++; }
      if (b.state === 'due') { toPay += b.amount; toPayN++; }
      if (b.state === 'paid') paidYear += b.amount;
    }
    // Loans billed on their own (not through a utility account), for the year shown.
    for (const r of loans?.rows ?? []) {
      if (r.utilityAccountId) continue;
      for (const c of r.cells) {
        const left = Math.max(0, c.expected - c.paid);
        if (c.status === 'late') { overdue += left; overdueN++; }
        if (c.status === 'due' || c.status === 'partial') { toPay += left; toPayN++; }
        paidYear += c.paid;
      }
    }
    return { overdue, overdueN, toPay, toPayN, paidYear };
  }, [bills, loans, year]);

  return (
    <div>
      {adding === 'pick' && (
        <Panel title="Add an account" subtitle="Which property is it for? (Your own bills can be moved to Personal after.)" onClose={() => setAdding(null)}>
          <PropertyChoice properties={(sheet?.properties ?? []).filter(p => !p.personal && p.id !== 'personal')} onPick={id => setAdding(id)} />
        </Panel>
      )}
      {adding && adding !== 'pick' && <AddUtilityModal propertyId={adding} onClose={() => setAdding(null)} onSuccess={() => { setAdding(null); void load(); }} />}
      <div>
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <div className="inline-flex items-center rounded-lg" style={{ background: 'rgba(255,255,255,0.05)' }}>
            <button className="px-2.5 py-1.5 text-gray-400 hover:text-white" onClick={() => setYear(y => y - 1)} aria-label="Previous year">‹</button>
            <span className="text-sm font-semibold tabular-nums px-1">{year}</span>
            <button className="px-2.5 py-1.5 text-gray-400 hover:text-white" onClick={() => setYear(y => y + 1)} aria-label="Next year">›</button>
          </div>
          {!propertyId && (
            <select className="input-dark text-sm" value={pid} onChange={e => setPid(e.target.value)}>
              <option value="all">All properties</option>
              {(sheet?.properties ?? []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          <input className="input-dark text-sm w-48" placeholder="Search company, account, note" value={query} onChange={e => setQuery(e.target.value)} />
          <label className="text-sm text-gray-400 flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={openOnly} onChange={e => setOpenOnly(e.target.checked)} /> Unpaid only
          </label>
          <div className="ml-auto flex flex-wrap gap-3 text-xs">
            <span style={{ color: STATE_STYLE.overdue.color }} title={`Late bills and loan payments due in ${year}, each at its own charge`}>Overdue in {year} {fmtMoney(totals.overdue)} · {totals.overdueN}</span>
            <span style={{ color: STATE_STYLE.due.color }}>To pay {fmtMoney(totals.toPay)} · {totals.toPayN}</span>
            <span className="text-gray-400">Paid in {year} {fmtMoney(totals.paidYear)}</span>
            <button onClick={() => setCatchingUp(true)} className="text-amber-400 hover:text-amber-300 font-medium" title="Mark loan months and old bills you have paid but never logged">Catch up…</button>
            <button onClick={() => setAuditing(true)} className="text-amber-400 hover:text-amber-300 font-medium" title="Read each account's statement PDFs again and list where Sollux disagrees with them">Check against PDFs…</button>
            <button onClick={() => setAdding(pid !== 'all' ? pid : 'pick')} className="text-amber-400 hover:text-amber-300 font-medium">+ Add account</button>
          </div>
        </div>

        {error && (sheet ? <p className="text-sm text-red-400 mb-3">{error}</p> : <LoadFailed what="your bills" error={null} reason={error} onRetry={() => { setError(''); void load(); }} compact />)}
        {!sheet && !error && <p className="text-sm text-gray-500">Loading…</p>}
        {sheet && !properties.length && <p className="text-sm text-gray-500">Nothing matches.</p>}

        <div className="space-y-6">
          {properties.map(p => (
            <section key={p.id} className="rounded-xl overflow-hidden" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
              <div className="px-4 py-3 flex items-baseline gap-2 border-b border-white/5">
                {p.id === OTHER_LOANS ? <span className="font-semibold text-white">{p.name}</span>
                  : p.personal ? <span className="font-semibold text-white" title="Your own bills, not counted as any property's costs">{p.name}</span>
                  : <Link to={`/portfolio/${p.id}?tab=Bills`} className="font-semibold text-white hover:text-amber-400">{p.name}</Link>}
                {p.name !== p.address && <span className="text-xs text-gray-500">{p.address}, {p.city}</span>}
              </div>
              <div className="overflow-x-auto" data-bills-scroll>
                <table className="text-xs w-full table-fixed" style={{ minWidth: 1040 }}>
                  <colgroup><col style={{ width: 220 }} /><col style={{ width: 44 }} />{months.map(m => <col key={m} />)}</colgroup>
                  <thead>
                    <tr className="text-gray-500">
                      <th className="text-left font-medium px-3 py-2 sticky left-0 z-10" style={{ background: '#1e1e1e' }}>Company</th>
                      <th className="text-left font-medium px-2 py-2">Due</th>
                      {months.map((m, i) => (
                        <th key={m} data-current={m === thisMonth || undefined} className="text-right font-medium px-2 py-2" style={m === thisMonth ? { color: '#F5A623' } : undefined}>{MONTHS[i]}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {p.accounts.map(a => {
                      const list = bills.get(a.id) ?? [];
                      const days = list.map(b => b.s.dueDate?.slice(8, 10)).filter(Boolean);
                      const dueDay = days[0] ? String(Number(days[0])) : '—';
                      return (
                        <tr key={a.id} className="border-t border-white/5 hover:bg-white/[0.02]">
                          <td className="px-3 py-2 sticky left-0 z-10 overflow-hidden" style={{ background: '#1e1e1e' }}>
                            <Link to={`/properties/${a.propertyId ?? p.id}/utilities/${a.id}`} className="text-gray-100 hover:text-amber-400 font-medium">{a.providerName}</Link>
                            {p.personal && <button onClick={() => void moveBack(a)} className="ml-2 text-[11px] text-gray-500 hover:text-amber-400" title="Back to the property's costs">Move back</button>}
                            {p.personal && <div className="mt-0.5 max-w-full"><BelongsTo kind="bill" id={a.id} memberId={(a as any).memberId} compact /></div>}
                            <div className="text-gray-500 flex gap-1.5 items-center">
                              <span>{CATEGORY[a.category] ?? a.category}</span>
                              {a.last4 && <span>••{a.last4}</span>}
                              {a.serves && <span className="truncate max-w-[80px]">{a.serves}</span>}
                              {a.autopay && <span className="text-emerald-500" title="On autopay: each bill is recorded paid on the day it is taken">Autopay</span>}
                              {a.website && <button onClick={() => void openUrl(a.website!)} className="text-amber-400/80 hover:text-amber-300" title={a.website}>Pay ↗</button>}
                            </div>
                            {a.notes && <div className="text-gray-500 truncate" title={a.notes}>{a.notes}</div>}
                          </td>
                          <td className="px-2 py-2 text-gray-400 tabular-nums">{dueDay}</td>
                          {months.map(m => {
                            const inMonth = list.filter(b => billMonth(b.s) === m);
                            return <td key={m} className="px-1 py-1 text-right"><Cell bills={inMonth} onClick={() => inMonth.length && setCell({ bills: inMonth, month: m })} /></td>;
                          })}
                        </tr>
                      );
                    })}
                    {p.loanRows.map(r => (
                      <tr key={r.loanId} className="border-t border-white/5 hover:bg-white/[0.02]">
                        <td className="px-3 py-2 sticky left-0 z-10" style={{ background: '#1e1e1e' }}>
                          <Link to={`/loans/${r.loanId}`} className="text-gray-100 hover:text-amber-400 font-medium">{r.lender}</Link>
                          <div className="text-gray-500 flex gap-1.5 items-center">
                            <span>Loan</span>
                            {r.paymentUrl && <button onClick={() => void openUrl(r.paymentUrl!)} className="text-amber-400/80 hover:text-amber-300">Pay ↗</button>}
                          </div>
                          {r.paymentInstructions && <div className="text-gray-500 truncate" title={r.paymentInstructions}>{r.paymentInstructions}</div>}
                        </td>
                        <td className="px-2 py-2 text-gray-400 tabular-nums">{r.dueDay ?? '—'}</td>
                        {months.map(m => {
                          const c = r.cells.find(x => x.month === m);
                          const state = c ? LOAN_STATE[c.status] : null;
                          return (
                            <td key={m} className="px-1 py-1 text-right">
                              {c?.status === 'payoff' ? (
                                <span className="block w-full rounded px-1.5 py-1 text-right text-sky-300 bg-sky-900/30"
                                  title="Paid off this month (a refinance or paid in full): the payoff settled what the month owed.">Paid off</span>
                              ) : c?.status === 'closing' ? (
                                <button onClick={() => setLoanCell({ row: r, month: m })} className="w-full rounded px-1.5 py-1 text-right text-gray-400"
                                  style={{ background: 'rgba(255,255,255,0.04)' }}
                                  title="The month the loan funded: its first month is paid at closing (prepaid interest and escrow), so nothing is owed. The first monthly payment is the next month.">
                                  {c.paid > 0 ? fmtShort(c.paid) : 'At closing'}
                                </button>
                              ) : c && state ? (
                                <button onClick={() => setLoanCell({ row: r, month: m })} className="w-full rounded px-1.5 py-1 tabular-nums text-right"
                                  style={{ color: STATE_STYLE[state].color, background: STATE_STYLE[state].bg }}>
                                  {fmtShort(c.paid > 0 ? c.paid : c.expected)}
                                </button>
                              ) : <span className="text-gray-700">·</span>}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </div>
      </div>

      {auditing && <StatementAuditDialog onClose={() => setAuditing(false)} onFixed={() => void load()} />}
      {catchingUp && <CatchUp bills={[...bills.values()].flat().filter(b => b.state === 'overdue' || b.state === 'due')} onClose={() => setCatchingUp(false)} onDone={() => { setCatchingUp(false); void load(); }} />}
      {cell && <BillPanel bills={cell.bills} month={cell.month} onClose={() => setCell(null)} onChanged={() => { setCell(null); void load(); }} />}
      {loanCell && <LoanPanel row={loanCell.row} month={loanCell.month} onClose={() => setLoanCell(null)} onChanged={() => { setLoanCell(null); void load(); }} />}
    </div>
  );
}

/**
 * The Bills page, the one place for utility bills: the sheet, the payments
 * made and the fees. Each row opens the account. (The pay planner and
 * pay-first views are off for now; their pages are kept.)
 */
const VIEWS = [
  { key: 'sheet', label: 'By month', subtitle: 'Every account and loan, month by month — what is paid, what is due, what is late', render: () => <BillsSheet /> },
  { key: 'payments', label: 'Payments', subtitle: 'Payments made against utility accounts, grouped by provider', render: () => <PaymentsPage embedded /> },
  { key: 'fees', label: 'Fees', subtitle: 'Late fees and any other bill line, across every property', render: () => <FeesSummaryPage embedded /> },
  // Archive taken off for now: DocumentsPage is kept to bring it back; statements and PDFs stay on each account.
];

export default function BillsPage() {
  const [params, setParams] = useSearchParams();
  const view = VIEWS.find(v => v.key === params.get('view')) ?? VIEWS[0];
  return (
    <div>
      <PageHeader title="Bills" subtitle={view.subtitle} />
      <div className="px-4 md:px-8 pb-10">
        <ViewSwitch views={VIEWS} value={view.key} onChange={v => setParams(v === 'sheet' ? {} : { view: v }, { replace: true })} />
        {view.render()}
      </div>
    </div>
  );
}

/**
 * Catch up: records start partway, so months already paid read as late.
 * Loans: every month without a payment, through a chosen month, marked
 * paid at the scheduled amount. Bills: those due before a chosen date that
 * read as unpaid, account by account, marked paid. Undone in one click.
 */
function CatchUp({ bills, onClose, onDone }: { bills: Bill[]; onClose: () => void; onDone: () => void }) {
  const thisMonth = todayISO().slice(0, 7);
  // Last month by default: this month's payments are still coming. This month can still be chosen.
  const [through, setThrough] = useState(lastMonthISO());
  const [loans, setLoans] = useState<CatchUpLoan[] | null>(null);
  const [last, setLast] = useState<string | null>(null);
  const [pickLoans, setPickLoans] = useState<Set<string>>(new Set());
  const firstOfMonth = `${thisMonth}-01`;
  const [before, setBefore] = useState(firstOfMonth);
  const [skipAccounts, setSkipAccounts] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [done, setDone] = useState('');

  useEffect(() => {
    setLoans(null);
    getCatchUpLoans(through).then(r => { setLoans(r.loans); setLast(r.lastCatchUp); setPickLoans(new Set(r.loans.map(l => l.loanId))); })
      .catch(e => setErr(describeApiError(e, 'Could not load the loans.')));
  }, [through]);

  // Unpaid bills due before the date, by account.
  const due = bills.filter(b => (b.s.dueDate ?? b.s.statementDate) < before);
  const byAccount = new Map<string, { name: string; property: string; bills: Bill[] }>();
  for (const b of due) {
    const k = b.account.id;
    const g = byAccount.get(k) ?? { name: `${b.account.providerName}${b.account.last4 ? ` ••${b.account.last4}` : ''}`, property: b.propertyName, bills: [] };
    g.bills.push(b); byAccount.set(k, g);
  }
  const chosenBills = due.filter(b => !skipAccounts.has(b.account.id));
  const chosenLoans = (loans ?? []).filter(l => pickLoans.has(l.loanId));
  const loanMonths = chosenLoans.reduce((t, l) => t + l.missing.length, 0);

  async function run() {
    setBusy(true); setErr('');
    try {
      const r = await runCatchUp({ through, loanIds: chosenLoans.map(l => l.loanId), statementIds: chosenBills.map(b => b.s.id) });
      setDone(`Caught up: ${r.loanPayments} loan payment${r.loanPayments === 1 ? '' : 's'} recorded, ${r.bills} bill${r.bills === 1 ? '' : 's'} marked paid.`);
    } catch (e) { setErr(describeApiError(e, 'Could not catch up.')); }
    finally { setBusy(false); }
  }
  async function undo() {
    if (!confirm('Undo the last catch-up? Its loan payments are removed and its bills read as unpaid again.')) return;
    setBusy(true); setErr('');
    try { const r = await undoCatchUp(); setDone(`Undone: ${r.loanPayments} loan payments removed, ${r.bills} bills put back.`); setLast(null); }
    catch (e) { setErr(describeApiError(e, 'Could not undo it.')); }
    finally { setBusy(false); }
  }
  const toggle = (set: Set<string>, id: string) => { const n = new Set(set); n.has(id) ? n.delete(id) : n.add(id); return n; };

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.55)' }} onClick={onClose}>
      <div className="w-full max-w-2xl max-h-[88vh] overflow-y-auto rounded-xl p-5" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between mb-1">
          <p className="font-semibold text-white">Catch up</p>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>
        <p className="text-xs text-gray-500 mb-4">For what you have paid but never logged in Sollux. Untick anything that really is unpaid. You can undo the whole catch-up afterwards.</p>

        {done ? (
          <div>
            <p className="text-sm text-emerald-400 mb-4">{done}</p>
            <div className="flex justify-end"><button onClick={onDone} className="btn-primary text-sm px-4 py-2">Done</button></div>
          </div>
        ) : (
          <>
            <div className="mb-5">
              <div className="flex items-center gap-2 mb-2">
                <p className="text-sm font-medium text-white">Loans paid through</p>
                <input type="month" className="input-dark text-sm" value={through} max={thisMonth} onChange={e => e.target.value && setThrough(e.target.value)} />
                {loans && loans.length > 0 && (
                  <span className="ml-auto flex gap-3 text-xs">
                    <button onClick={() => setPickLoans(new Set(loans.map(l => l.loanId)))} className="text-gray-400 hover:text-white">All</button>
                    <button onClick={() => setPickLoans(new Set(loans.filter(isPropertyLoan).map(l => l.loanId)))} className="text-amber-400 hover:text-amber-300">Mortgages only</button>
                    <button onClick={() => setPickLoans(new Set())} className="text-gray-400 hover:text-white">None</button>
                  </span>
                )}
              </div>
              {!loans ? <p className="text-xs text-gray-500">Loading…</p> : !loans.length ? <p className="text-xs text-gray-500">Every loan month is already recorded.</p> : (
                <div className="space-y-1">
                  {loans.map(l => (
                    <label key={l.loanId} className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                      <input type="checkbox" checked={pickLoans.has(l.loanId)} onChange={() => setPickLoans(s => toggle(s, l.loanId))} />
                      <span className="flex-1">{l.lender}{l.property ? <span className="text-gray-500"> · {l.property}</span> : null}</span>
                      <span className="text-gray-500 tabular-nums">{l.missing.length} month{l.missing.length === 1 ? '' : 's'} · from {l.missing[0].month}</span>
                      <span className="tabular-nums w-24 text-right">{fmtMoney(l.missing.reduce((t, m) => t + m.amount, 0))}</span>
                    </label>
                  ))}
                </div>
              )}
              <p className="text-[11px] text-gray-600 mt-1.5">Each month is recorded at the scheduled payment, dated its due day. Balances are not changed.</p>
            </div>

            <div className="mb-5">
              <div className="flex items-center gap-2 mb-2">
                <p className="text-sm font-medium text-white">Bills due before</p>
                <input type="date" className="input-dark text-sm" value={before} onChange={e => e.target.value && setBefore(e.target.value)} />
                {byAccount.size > 0 && (
                  <span className="ml-auto flex gap-3 text-xs">
                    <button onClick={() => setSkipAccounts(new Set())} className="text-gray-400 hover:text-white">All</button>
                    <button onClick={() => setSkipAccounts(new Set(byAccount.keys()))} className="text-gray-400 hover:text-white">None</button>
                  </span>
                )}
              </div>
              {!byAccount.size ? <p className="text-xs text-gray-500">No unpaid bills due before then.</p> : (
                <div className="space-y-1">
                  {[...byAccount.entries()].sort((a, b) => a[1].property.localeCompare(b[1].property)).map(([id, g]) => (
                    <label key={id} className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                      <input type="checkbox" checked={!skipAccounts.has(id)} onChange={() => setSkipAccounts(s => toggle(s, id))} />
                      <span className="flex-1">{g.name}<span className="text-gray-500"> · {g.property}</span></span>
                      <span className="text-gray-500 tabular-nums">{g.bills.length} bill{g.bills.length === 1 ? '' : 's'}</span>
                      <span className="tabular-nums w-24 text-right">{fmtMoney(g.bills.reduce((t, b) => t + b.amount, 0))}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            {err && <p className="text-xs text-red-400 mb-3">{err}</p>}
            <div className="flex items-center gap-2">
              {last && <button disabled={busy} onClick={() => void undo()} className="text-xs text-gray-400 hover:text-white">Undo last catch-up ({fmtDate(last)})</button>}
              <span className="flex-1" />
              <button onClick={onClose} className="btn-ghost text-sm">Cancel</button>
              <button disabled={busy || (!loanMonths && !chosenBills.length)} onClick={() => void run()} className="btn-primary text-sm px-4 py-2">
                {busy ? 'Working…' : `Mark ${loanMonths} loan month${loanMonths === 1 ? '' : 's'} and ${chosenBills.length} bill${chosenBills.length === 1 ? '' : 's'} paid`}
              </button>
            </div>
          </>
        )}
      </div>
    </Overlay>
  );
}

const fmtShort = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: n < 1000 ? 2 : 0, maximumFractionDigits: n < 1000 ? 2 : 0 })}`;

function Cell({ bills, onClick }: { bills: Bill[]; onClick: () => void }) {
  if (!bills.length) return <span className="text-gray-700 px-1.5">·</span>;
  // The worst state shows when a month holds more than one bill.
  const order: State[] = ['overdue', 'due', 'upcoming', 'paid'];
  const state = order.find(st => bills.some(b => b.state === st))!;
  const amount = bills.reduce((t, b) => t + b.amount, 0);
  return (
    <button onClick={onClick} className="w-full rounded px-1.5 py-1 tabular-nums text-right"
      style={{ color: STATE_STYLE[state].color, background: STATE_STYLE[state].bg }}
      title={`${STATE_STYLE[state].label}${bills.length > 1 ? ` · ${bills.length} bills` : ''}`}>
      {fmtShort(amount)}{bills.length > 1 ? '*' : ''}
    </button>
  );
}

/** The property a new account is for: typed to narrow by name or address, Enter picks the first. */
function PropertyChoice({ properties, onPick }: { properties: { id: string; name: string; address: string; city: string; state: string }[]; onPick: (id: string) => void }) {
  const [q, setQ] = useState('');
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = properties.filter(p => {
    const hay = `${p.name} ${p.address} ${p.city} ${p.state}`.toLowerCase();
    return words.every(w => hay.includes(w));
  });
  return (
    <div>
      <input autoFocus className="input-dark w-full text-sm mb-2" placeholder="Search properties by name or address" value={q}
        onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && shown[0]) onPick(shown[0].id); }} />
      <div className="space-y-1">
        {shown.map(p => (
          <button key={p.id} onClick={() => onPick(p.id)} className="block w-full text-left px-3 py-2 rounded hover:bg-white/5">
            <span className="block text-sm text-gray-200">{p.name}</span>
            {p.address && p.address !== p.name && <span className="block text-xs text-gray-500">{[p.address, p.city].filter(Boolean).join(', ')}</span>}
          </button>
        ))}
        {!shown.length && <p className="text-xs text-gray-500 px-3 py-2">No property matches &ldquo;{q}&rdquo;.</p>}
      </div>
    </div>
  );
}

function Panel({ title, subtitle, onClose, children }: { title: string; subtitle?: string; onClose: () => void; children: React.ReactNode }) {
  return (
    // Held to the window with its body scrolling: with no height limit a long list (every property under
    // "Add an account") ran off the screen, and a fixed overlay gives nothing to scroll to reach it.
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.55)', paddingTop: 'calc(16px + var(--safe-top))', paddingBottom: 'calc(16px + var(--safe-bottom))' }} onClick={onClose}>
      <div className="w-full max-w-md max-h-full flex flex-col rounded-xl" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 p-5 pb-3 flex-shrink-0">
          <div>
            <p className="font-semibold text-white">{title}</p>
            {subtitle && <p className="text-xs text-gray-500">{subtitle}</p>}
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>
        <div className="px-5 pb-5 overflow-y-auto min-h-0 flex-1" style={{ WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain' }}>{children}</div>
      </div>
    </Overlay>
  );
}

function BillPanel({ bills, month, onClose, onChanged }: { bills: Bill[]; month: string; onClose: () => void; onChanged: () => void }) {
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const a = bills[0].account;

  async function markPaid(b: Bill) {
    // The account page's Mark paid: a payment for the bill's open balance, dated today and tied to the bill.
    setBusy(b.s.id); setErr('');
    try {
      if (b.s.paidOverride) await patchStatement(b.s.id, { paidOverride: null });
      const amount = Number(openBalanceOf(b.s) ?? b.amount);
      if (amount > 0) {
        await createPayment({
          utilityAccountId: a.id, amount, paymentDate: todayISO(), paymentMethod: null, status: 'PAID', statementId: b.s.id,
          confirmationNumber: null, bankAccountId: null, notes: `Marked paid from Bills. [marked-paid:${b.s.id}]`,
        });
      } else {
        await patchStatement(b.s.id, { paidOverride: 'PAID' });
      }
      onChanged();
    } catch (e) { setErr(describeApiError(e, 'Could not mark it paid.')); }
    finally { setBusy(''); }
  }
  async function markUnpaid(b: Bill) {
    setBusy(b.s.id); setErr('');
    try { await markStatementUnpaid(b.s.id); onChanged(); }
    catch (e) { setErr(describeApiError(e, 'Could not mark it unpaid.')); }
    finally { setBusy(''); }
  }
  // Take the owner's Paid/Unpaid mark off: the payments logged decide again.
  async function clearMark(b: Bill) {
    setBusy(b.s.id); setErr('');
    try { await patchStatement(b.s.id, { paidOverride: null }); onChanged(); }
    catch (e) { setErr(describeApiError(e, 'Could not take the mark off.')); }
    finally { setBusy(''); }
  }
  async function openPdf(b: Bill) {
    try { await openFetched(async () => (await getStatementDownloadUrl(b.s.id)).url); }
    catch { setErr('Could not open the PDF.'); }
  }

  const [y, m] = month.split('-');
  return (
    <Panel title={`${a.providerName}${a.last4 ? ` ••${a.last4}` : ''}`} subtitle={`${MONTHS[Number(m) - 1]} ${y}`} onClose={onClose}>
      <div className="space-y-3">
        {bills.map(b => {
          const open = openBalanceOf(b.s);
          const carried = Number(b.s.pastDueCarried ?? 0);
          return (
            <div key={b.s.id} className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)' }}>
              <div className="flex items-baseline justify-between">
                <span className="text-lg font-semibold tabular-nums text-white">{fmtMoney(b.amount)}</span>
                <span className="text-xs font-medium" style={{ color: STATE_STYLE[b.state].color }}>{STATE_STYLE[b.state].label}</span>
              </div>
              <p className="text-xs text-gray-500 mt-0.5">
                Issued {fmtDate(b.s.statementDate)}{b.s.dueDate ? ` · due ${fmtDate(b.s.dueDate)}${(b.s as any).dueInferred ? ' (expected — not on the bill)' : ''}` : ''}
                {carried > 0.01 ? ` · ${fmtMoney(carried)} carried in (${fmtMoney(open)} total)` : ''}
                {Number(b.s.trueUpDeferred ?? 0) > 0 ? ` · ${fmtMoney(b.s.trueUpDeferred)} deferred to true-up` : ''}
              </p>
              <div className="flex flex-wrap gap-2 mt-2.5">
                {b.state === 'paid'
                  ? <button disabled={!!busy} onClick={() => void markUnpaid(b)} className="btn-ghost text-xs">Mark unpaid</button>
                  : <button disabled={!!busy} onClick={() => void markPaid(b)} className="btn-primary text-xs">{busy === b.s.id ? 'Saving…' : `Mark paid${open && open > 0 ? ` · ${fmtMoney(open)}` : ''}`}</button>}
                {b.s.paidOverride && <button disabled={!!busy} onClick={() => void clearMark(b)} className="btn-ghost text-xs"
                  title={`You marked this bill ${b.s.paidOverride === 'UNPAID' ? 'unpaid' : 'paid'}. Take the mark off and let the payments logged decide.`}>Auto</button>}
                {b.s.hasPdf && <button onClick={() => void openPdf(b)} className="btn-ghost text-xs">Open PDF</button>}
              </div>
            </div>
          );
        })}
        {err && <p className="text-xs text-red-400">{err}</p>}
        <div className="flex gap-3 text-xs pt-1">
          <Link to={`/properties/${bills[0].propertyId}/utilities/${a.id}`} className="text-amber-400 hover:text-amber-300">Open account →</Link>
          {a.website && <button onClick={() => void openUrl(a.website!)} className="text-gray-400 hover:text-white">Pay online ↗</button>}
        </div>
      </div>
    </Panel>
  );
}

function LoanPanel({ row, month, onClose, onChanged }: { row: LoanTrackerYear['rows'][number]; month: string; onClose: () => void; onChanged: () => void }) {
  const c = row.cells.find(x => x.month === month)!;
  const state = LOAN_STATE[c.status] ?? 'upcoming';
  const left = Math.max(0, Number((c.expected - c.paid).toFixed(2)));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  async function record() {
    setBusy(true); setErr('');
    try {
      // A past month is dated its own due day, not today, so it reads as that month's payment.
      const today = todayISO();
      const [yy, mm] = month.split('-').map(Number);
      const due = `${month}-${String(Math.min(row.dueDay ?? 1, new Date(Date.UTC(yy, mm, 0)).getUTCDate())).padStart(2, '0')}`;
      await createLoanPayment(row.loanId, { date: month < today.slice(0, 7) ? due : today, amount: left, billAmount: c.expected || undefined, status: 'PAID', periodMonth: month, notes: 'Recorded from Bills.' });
      onChanged();
    } catch (e) { setErr(describeApiError(e, 'Could not record the payment.')); }
    finally { setBusy(false); }
  }
  const [y, m] = month.split('-');
  return (
    <Panel title={row.lender} subtitle={`${MONTHS[Number(m) - 1]} ${y} · ${row.property}`} onClose={onClose}>
      <div className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)' }}>
        <div className="flex items-baseline justify-between">
          <span className="text-lg font-semibold tabular-nums text-white">{fmtMoney(c.expected)}</span>
          <span className="text-xs font-medium" style={{ color: STATE_STYLE[state].color }}>{c.status === 'late' ? 'Late' : c.status === 'partial' ? 'Part paid' : c.status === 'due' ? 'In grace' : STATE_STYLE[state].label}</span>
        </div>
        <p className="text-xs text-gray-500 mt-0.5">Paid {fmtMoney(c.paid)}{row.dueDay ? ` · due the ${row.dueDay}${ordinal(row.dueDay)}` : ''}{row.payFrom ? ` · from ${row.payFrom}` : ''}</p>
        <div className="flex flex-wrap gap-2 mt-2.5">
          {left > 0 && <button disabled={busy} onClick={() => void record()} className="btn-primary text-xs">{busy ? 'Saving…' : `Record payment · ${fmtMoney(left)}`}</button>}
        </div>
      </div>
      {err && <p className="text-xs text-red-400 mt-2">{err}</p>}
      <div className="flex gap-3 text-xs pt-3">
        <Link to={`/loans/${row.loanId}`} className="text-amber-400 hover:text-amber-300">Open loan →</Link>
        {row.paymentUrl && <button onClick={() => void openUrl(row.paymentUrl!)} className="text-gray-400 hover:text-white">Pay online ↗</button>}
      </div>
    </Panel>
  );
}

const ordinal = (n: number) => (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
