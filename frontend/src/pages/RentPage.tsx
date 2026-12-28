import { Fragment, useEffect, useMemo, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import {
  getBudgetMonthly, getBudgetDelinquency,
  updateLease,
  getRentPayments, getLease,
} from '../api/client';
import { backRentMonths, type BackRentMonth } from '../lib/rentMonths';
import { thisMonthISO } from '../lib/date';
import RentPaymentTable from '../components/tenant/RentPaymentTable';
import type { RentPayment } from '../types';
import type {
  BudgetSummary, DelinquencyTenant, RentReceived,
} from '../types';
import { fmtDate } from '../lib/date';
import RentRemindersPanel from '../components/tenant/RentRemindersPanel';
import LogRentPaymentModal from '../components/tenant/LogRentPaymentModal';
import ArrearsAsOfDialog from '../components/tenant/ArrearsAsOfDialog';
import PartMonthDialog from '../components/tenant/PartMonthDialog';
import EvictionPanel from '../components/tenant/EvictionPanel';
import Overlay from '../components/ui/Overlay';
import { LEGAL_STATUS_LABELS } from '../types';
import { useDataRefresh } from '../lib/dataChanged';

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONTHS_LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const monthOf = (period: string) => Number(period.slice(5, 7)) - 1;

function fmt(n: number, opts?: { sign?: boolean }) {
  const s = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(Math.abs(n));
  if (opts?.sign) return n >= 0 ? `+${s}` : `-${s}`;
  return n < 0 ? `-${s}` : s;
}

function pct(part: number, total: number) {
  if (!total) return 0;
  return Math.min(100, Math.round((part / total) * 100));
}

function daysAgoLabel(days: number) {
  if (days === 999) return 'Never';
  if (days === 0)   return 'Today';
  if (days === 1)   return '1 day ago';
  return `${days}d ago`;
}

function LikelihoodBadge({ likelihood }: { likelihood: DelinquencyTenant['likelihood'] }) {
  const map = {
    high:   { label: 'Likely',   cls: 'bg-emerald-900/40 text-emerald-500 border border-emerald-700' },
    medium: { label: 'Uncertain',cls: 'bg-amber-900/50  text-amber-500  border border-amber-700'  },
    low:    { label: 'Unlikely', cls: 'bg-orange-900/50 text-orange-400 border border-orange-700' },
    none:   { label: 'Write-off',cls: 'bg-red-900/50    text-red-500    border border-red-700'    },
  };
  const { label, cls } = map[likelihood];
  return <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${cls}`}>{label}</span>;
}

export default function RentPage({ embedded }: { embedded?: boolean } = {}) {
  const now = new Date();
  const [year,  setYear]  = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);

  const [budget,       setBudget]       = useState<BudgetSummary | null>(null);
  const [delinquency,  setDelinquency]  = useState<{ tenants: DelinquencyTenant[]; totalArrears: number; totalExpectedCollection: number } | null>(null);
  const [loading,      setLoading]      = useState(true);
  const [activeTab,       setActiveTab]       = useState<'overview' | 'delinquency'>('overview');

  // quiet: reloaded after a change made elsewhere — what is on screen stays until the new figures are in.
  const load = useCallback(async (quiet?: unknown) => {
    if (quiet !== true) setLoading(true);
    try {
      const [b, d] = await Promise.all([
        getBudgetMonthly(year, month, false),
        getBudgetDelinquency(),
      ]);
      setBudget(b);
      setDelinquency(d);
    } catch (e) { console.error(e); }
    finally { setLoading(false); }
  }, [year, month]);

  useEffect(() => { load(); }, [load]);
  useDataRefresh(() => load(true));


  return (
    <div className={embedded ? 'max-w-7xl' : 'p-6 max-w-7xl mx-auto'}>
      {!embedded && (
        <div className="mb-2">
          <h1 className="text-2xl font-bold text-white">Rent</h1>
          <p className="text-sm text-gray-400 mt-0.5">Rent collection and delinquency</p>
        </div>
      )}
      <div className="flex items-center gap-3 mb-6 flex-wrap">
        <select value={year} onChange={e => setYear(+e.target.value)} className="input-dark text-sm">
          {[2024,2025,2026,2027].map(y => <option key={y} value={y}>{y}</option>)}
        </select>
        <select value={month} onChange={e => setMonth(+e.target.value)} className="input-dark text-sm">
          {MONTHS.map((m, i) => <option key={i} value={i+1}>{m}</option>)}
        </select>
      </div>
      {/* KPI row */}
      <RentFigures budget={budget} arrears={delinquency?.totalArrears ?? 0} expectBack={delinquency?.totalExpectedCollection ?? 0} />

      {/* Tabs */}
      <div className="flex gap-1 mb-5 border-b border-white/10">
        {(['overview','delinquency'] as const).map(t => (
          <button key={t} onClick={() => setActiveTab(t)}
            className={`px-4 py-2 text-sm font-medium capitalize transition-colors ${
              activeTab === t
                ? 'text-white border-b-2 border-gold-500 -mb-px'
                : 'text-gray-400 hover:text-gray-200'
            }`}>
            {t === 'delinquency' ? 'Delinquency' : 'This month'}
          </button>
        ))}
      </div>

      {/* Only the first load blanks the page: a refresh after an edit updates in place, so the
          page stays where you were instead of jumping to the top. */}
      {loading && !budget ? (
        <div className="flex items-center justify-center h-64 text-gray-500">Loading…</div>
      ) : (
        <>
          {activeTab === 'overview' && budget && (
            <OverviewTab budget={budget} onChanged={load} />
          )}
          {activeTab === 'delinquency' && delinquency && (
            <DelinquencyTab data={delinquency} onChanged={load} />
          )}
        </>
      )}

    </div>
  );
}

/**
 * What came in, and what is still owed. The month's rent, what was paid toward past due from earlier months, and the two
 * together; then what is owed of each. "Rent collected" was one figure with the past due inside it, and "Outstanding"
 * was the month's rent less that figure — lower than what tenants owed by all they had paid toward past due.
 */
function RentFigures({ budget, arrears, expectBack }: { budget: BudgetSummary | null; arrears: number; expectBack: number }) {
  if (!budget) return <div className="grid grid-cols-3 gap-2 sm:gap-4 mb-6">{[0, 1, 2].map(i => <KpiCard key={i} label=" " value="—" color="" />)}</div>;
  const { rent } = budget, r = rent.received;
  const period = `${budget.year}-${String(budget.month).padStart(2, '0')}`;
  const now = thisMonthISO().slice(0, 7), month = MONTHS_LONG[budget.month - 1];
  // The month's rent against what the rent roll asks: money for the month from a tenant no longer on it is told apart.
  const paid = rent.rows.reduce((s, x) => s + x.received.rent, 0);
  const others = rent.offRoll.reduce((s, x) => s + x.received.total - x.received.pastDue, 0);
  const fees = rent.rows.reduce((s, x) => s + x.received.fees, 0), over = rent.rows.reduce((s, x) => s + x.received.over, 0);
  const payers = [...rent.rows, ...rent.offRoll].filter(x => x.received.pastDue > 0.005).length;
  const owing = rent.rows.filter(x => x.remaining > 0.005);
  const notDue = owing.filter(x => x.state === 'not-due').reduce((s, x) => s + x.remaining, 0);
  const some = (n: number, words: string) => (n > 0.5 ? words : null);
  const tenants = (n: number) => `${n} tenant${n === 1 ? '' : 's'}`;
  return (
    <div className="grid grid-cols-3 gap-2 sm:gap-4 mb-6">
      <KpiCard label={`${month} rent paid`} value={fmt(paid)} color="green"
        sub={[`of ${fmt(rent.expected)} expected · ${pct(paid, rent.expected)}%`, some(r.early, `${fmt(r.early)} of it came in before ${MONTHS[budget.month - 1]} 1`)]} />
      <KpiCard label="Past due paid" value={fmt(r.pastDue)} color="sky"
        sub={[payers ? `for earlier months, from ${tenants(payers)}` : 'nothing paid toward earlier months']} />
      <KpiCard label="Total collected" value={fmt(r.total)} color="white"
        sub={[
          [`${fmt(paid)} rent`, `${fmt(r.pastDue)} past due`, some(fees, `${fmt(fees)} fees`), some(over, `${fmt(over)} over the rent`), some(others, `${fmt(others)} from tenants not on the rent roll`)].filter(Boolean).join(' + '),
          some(r.credits, `${fmt(r.credits)} of it credits, not money`),
          some(r.ahead, `not counted: ${fmt(r.ahead)} paid ahead for later months`),
          some(r.pending, `not counted: ${fmt(r.pending)} pending`),
        ]} />
      <KpiCard label={period > now ? `Due for ${month}` : `Still owed for ${month}`} value={fmt(rent.outstanding)} color="amber"
        sub={[owing.length ? `from ${tenants(owing.length)}` : 'everyone has paid', period < now ? some(rent.outstanding, 'in the arrears now') : some(notDue, `${fmt(notDue)} of it not due yet`)]} />
      <KpiCard label={period === now ? 'Total arrears' : 'Total arrears today'} value={fmt(arrears)} color="amber" sub={['from earlier months', `expect ${fmt(expectBack)} back`]} />
      {/* A month that has ended is in the arrears already; one ahead is not owed yet. */}
      {period === now && <KpiCard label="Owed in all" value={fmt(rent.outstanding + arrears)} color="white" sub={[`${month} rent + arrears`]} />}
    </div>
  );
}

// ─── Overview Tab ─────────────────────────────────────────

function OverviewTab({ budget, onChanged }: { budget: BudgetSummary; onChanged: () => void }) {
  const { rent } = budget;
  const paid = rent.rows.reduce((s, x) => s + x.received.rent, 0);

  return (
    <div className="space-y-6">
      {/* Rent collection by property */}
      <Section title="Rent Collection" badge={`${fmt(paid)} of ${fmt(rent.expected)} ${MONTHS_LONG[budget.month - 1]} rent`}>
        <ProgressBar value={paid} total={rent.expected} color="emerald" />
        <div className="mt-3"><RentRemindersPanel /></div>
        <RentCollectionTable rows={rent.rows} offRoll={rent.offRoll} onChanged={onChanged} period={`${budget.year}-${String(budget.month).padStart(2, '0')}`} />
      </Section>

    </div>
  );
}

const fmtDay = (iso: string) => fmtDate(iso, 'MMM d');
const fmtMoney0 = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * The month's state in the tiers it is read by (lib/rentDueState.ts): not due before the due day, due
 * through the grace days, late after them, and once the month has ended its unpaid rent is back rent.
 */
function RentStateChip({ row }: { row: import('../types').BudgetRentRow }) {
  const partial = row.status === 'partial';
  const [label, cls, title] =
    // The month paid with back rent still owed: "paid" alone beside a red back-rent figure read as a contradiction.
    row.status === 'paid' && row.arrearsBalance > 0.005 ? ['paid · back rent owed', 'bg-amber-900/40 text-amber-400', `This month is paid. ${fmtMoney0(row.arrearsBalance)} of back rent from earlier months is still owed — open the row to see which month.`]
    : row.status === 'paid' ? ['paid', 'bg-emerald-900/40 text-emerald-500', undefined]
    : row.state === 'not-due' ? [`${partial ? 'partial · ' : ''}due ${fmtDay(row.dueOn!)}`, 'bg-white/5 text-gray-400', 'Not due yet']
    : row.state === 'due' ? [row.dueOn === row.lateAfter ? `${partial ? 'partial · ' : ''}due today` : `${partial ? 'partial · ' : ''}due · late after ${fmtDay(row.lateAfter!)}`, 'bg-amber-900/50 text-amber-500', 'Due, within the grace days']
    : row.state === 'late' ? [`${partial ? 'partial · ' : ''}late`, 'bg-red-900/50 text-red-500', `Past the due day${row.lateAfter && row.lateAfter !== row.dueOn ? ' and grace days' : ''} (due ${fmtDay(row.dueOn!)}); it becomes back rent if still unpaid when the month ends`]
    : [partial ? 'partial' : 'unpaid', partial ? 'bg-amber-900/50 text-amber-500' : 'bg-red-900/50 text-red-500', row.state === 'back-rent' ? 'The month has ended: what is unpaid is in back rent' : undefined];
  return <span title={title} className={`text-xs px-2 py-0.5 rounded-full whitespace-nowrap ${cls}`}>{label}</span>;
}

// ─── Rent Collection table ──
//
// One row per lease, organized the way it is worked through: search by
// tenant, unit or property; quick filters (owes this month, behind on back
// rent, paid…); sort by property, name or what is owed; and grouped by
// property with each property's subtotals, a group folded with a click.
// The choices are remembered between visits.

type RentView = 'all' | 'owes' | 'late' | 'arrears' | 'paidback' | 'paid' | 'partial' | 'unpaid';
const RENT_VIEWS: { key: RentView; label: string }[] = [
  { key: 'all', label: 'All' }, { key: 'owes', label: 'Owes this month' }, { key: 'late', label: 'Late' }, { key: 'arrears', label: 'Back rent' }, { key: 'paidback', label: 'Paid past due' },
  { key: 'unpaid', label: 'Unpaid' }, { key: 'partial', label: 'Partial' }, { key: 'paid', label: 'Paid' },
];
type RentSort = 'property' | 'tenant' | 'owed' | 'remaining' | 'arrears';
const PREFS = 'sollux:rent-table';
type Prefs = { view: RentView; sort: RentSort; group: boolean; folded: string[] };
const loadPrefs = (): Prefs => {
  const d: Prefs = { view: 'all', sort: 'property', group: true, folded: [] };
  try { return { ...d, ...JSON.parse(localStorage.getItem(PREFS) ?? '{}') }; } catch { return d; }
};
const savePrefs = (p: Prefs) => { try { localStorage.setItem(PREFS, JSON.stringify(p)); } catch { /* private window */ } };

function RentCollectionTable({ rows, offRoll, onChanged, period }: {
  /** The month the table is showing, YYYY-MM — what a logged payment applies to by default. */
  period: string;
  rows: import('../types').BudgetRentRow[];
  offRoll: import('../types').OffRollRent[];
  onChanged: () => void;
}) {
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const set = (p: Partial<Prefs>) => setPrefs(cur => { const next = { ...cur, ...p }; savePrefs(next); return next; });
  const [propertyFilter, setPropertyFilter] = useState('all');
  const [q, setQ] = useState('');
  const [logRent, setLogRent] = useState<import('../types').BudgetRentRow | null>(null);
  // Logged from a back-rent month named under the history: that month, not the one the table shows.
  const [logMonth, setLogMonth] = useState<string | null>(null);
  // The back-rent figure being set from its row (the Arrears cell).
  const [arrearsFor, setArrearsFor] = useState<import('../types').BudgetRentRow | null>(null);
  // The eviction being followed (held here: saving the lockout ends the lease and its row leaves the table).
  const [evictionFor, setEvictionFor] = useState<import('../types').BudgetRentRow | null>(null);
  // Clicking a name opens that lease's payment history under the row.
  const [openLease, setOpenLease] = useState<string | null>(null);
  const [history, setHistory] = useState<Record<string, RentPayment[] | 'loading'>>({});
  function toggleHistory(leaseId: string) {
    if (openLease === leaseId) { setOpenLease(null); return; }
    setOpenLease(leaseId);
    if (!history[leaseId]) {
      setHistory(h => ({ ...h, [leaseId]: 'loading' }));
      getRentPayments({ leaseId }).then(p => setHistory(h => ({ ...h, [leaseId]: p }))).catch(() => setHistory(h => ({ ...h, [leaseId]: [] })));
    }
  }
  // A payment logged, edited or moved anywhere: the open history reloads in place (it kept the list it
  // first fetched, so a payment logged from Log payment showed only after a page reload), and the
  // others are dropped to be fetched again when opened.
  useDataRefresh(() => {
    const open = openLease;
    setHistory(h => (open && h[open] ? { [open]: h[open] } : {}));
    if (open) getRentPayments({ leaseId: open }).then(p => setHistory(h => ({ ...h, [open]: p }))).catch(() => {});
  });

  const properties = useMemo(() => {
    const seen = new Map<string, string>();
    for (const r of rows) seen.set(r.propertyId, r.property);
    return [...seen.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }, [rows]);

  const owed = (r: typeof rows[number]) => r.remaining + r.arrearsBalance;
  const matchesView = (r: typeof rows[number], v: RentView) =>
    v === 'all' ? true : v === 'owes' ? r.remaining > 0.005 : v === 'late' ? r.remaining > 0.005 && (r.state === 'late' || r.state === 'back-rent')
    : v === 'arrears' ? r.arrearsBalance > 0.005 : v === 'paidback' ? r.received.pastDue > 0.005 : r.status === v;
  const counts = useMemo(() => Object.fromEntries(RENT_VIEWS.map(v => [v.key, rows.filter(r => matchesView(r, v.key)).length
    + (v.key === 'paidback' ? offRoll.filter(r => r.received.pastDue > 0.005).length : 0)])) as Record<RentView, number>, [rows, offRoll]);

  const sortedRows = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const cmpProp = (a: typeof rows[number], b: typeof rows[number]) =>
      a.property.localeCompare(b.property, undefined, { numeric: true }) || a.unit.localeCompare(b.unit, undefined, { numeric: true });
    return rows
      .filter(r => propertyFilter === 'all' || r.propertyId === propertyFilter)
      .filter(r => matchesView(r, prefs.view))
      .filter(r => words.every(w => `${r.tenant} ${r.unit} ${r.property}`.toLowerCase().includes(w)))
      .sort((a, b) =>
        prefs.sort === 'tenant' ? a.tenant.localeCompare(b.tenant, undefined, { numeric: true })
        : prefs.sort === 'owed' ? owed(b) - owed(a) || cmpProp(a, b)
        : prefs.sort === 'remaining' ? b.remaining - a.remaining || cmpProp(a, b)
        : prefs.sort === 'arrears' ? b.arrearsBalance - a.arrearsBalance || cmpProp(a, b)
        : cmpProp(a, b) || a.tenant.localeCompare(b.tenant));
  }, [rows, propertyFilter, prefs.view, prefs.sort, q]);

  // Tenants not on the month's rent roll who paid in it: listed at the end, so the table adds up to what was collected.
  const offShown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return offRoll.filter(r => (prefs.view === 'all' || (prefs.view === 'paidback' && r.received.pastDue > 0.005)) && (propertyFilter === 'all' || r.propertyId === propertyFilter)
      && words.every(w => `${r.tenant} ${r.unit} ${r.property}`.toLowerCase().includes(w)));
  }, [offRoll, prefs.view, propertyFilter, q]);

  // Grouped by property, in the order the sort puts each property's first row.
  const groups = useMemo(() => {
    if (!prefs.group) return [{ id: '', name: '', rows: sortedRows }];
    const by = new Map<string, { id: string; name: string; rows: typeof sortedRows }>();
    for (const r of sortedRows) {
      const g = by.get(r.propertyId) ?? { id: r.propertyId, name: r.property, rows: [] };
      g.rows.push(r); by.set(r.propertyId, g);
    }
    return [...by.values()];
  }, [sortedRows, prefs.group]);

  const filtered = propertyFilter !== 'all' || prefs.view !== 'all' || q.trim() !== '';
  const sum = (rs: typeof rows, k: 'expected' | 'remaining' | 'arrearsBalance') => rs.reduce((s, r) => s + r[k], 0);
  const got = (rs: { received: RentReceived }[], k: keyof RentReceived) => rs.reduce((s, r) => s + r.received[k], 0);
  const paying = [...sortedRows, ...offShown];
  const mon = MONTHS[monthOf(period)];
  const folded = new Set(prefs.folded);
  const fold = (id: string) => set({ folded: folded.has(id) ? prefs.folded.filter(x => x !== id) : [...prefs.folded, id] });
  const chip = (on: boolean) => `text-xs px-2.5 py-1 rounded-full border ${on ? 'border-amber-500 text-amber-400' : 'border-white/10 text-gray-400 hover:text-gray-200'}`;

  const dash = <span className="text-gray-600">—</span>;
  /** What was paid for the month, toward past due, and in all. */
  const paidCells = (r: RentReceived) => {
    const more = [r.fees > 0.5 ? `${fmt(r.fees)} fees` : null, r.over > 0.5 ? `${fmt(r.over)} over the rent` : null].filter(Boolean).join(', ');
    return (
      <>
        <td className="py-2 text-right text-emerald-500" title={r.early > 0.5 ? `${fmt(r.early)} of it came in before ${mon} 1` : undefined}>{r.rent > 0.005 ? fmt(r.rent) : dash}</td>
        <td className="py-2 text-right text-sky-400">{r.pastDue > 0.005 ? fmt(r.pastDue) : dash}</td>
        <td className="py-2 text-right text-white">{r.total > 0.005 ? fmt(r.total) : dash}{more && <span className="block text-[10px] leading-3 text-gray-500">incl. {more}</span>}</td>
      </>
    );
  };
  const rowEl = (row: typeof rows[number]) => (
    <Fragment key={row.leaseId}>
      <tr className="border-b border-white/5 hover:bg-white/2">
        <td className={`py-2 text-white font-medium ${prefs.group ? 'pl-4' : ''}`}>
          <button onClick={() => toggleHistory(row.leaseId)} className="hover:text-amber-400 text-left" title="Payment history">
            {row.tenant} <span className="text-gray-600 text-xs">{openLease === row.leaseId ? '▴' : '▾'}</span>
          </button>
          {row.eviction && (
            <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded-full bg-red-900/50 text-red-300 whitespace-nowrap" title="An eviction is under way — open the row, then Eviction…">
              Eviction · {LEGAL_STATUS_LABELS[row.eviction] ?? row.eviction}
            </span>
          )}
        </td>
        <td className="py-2 text-gray-400">{prefs.group ? row.unit : `${row.unit} · ${row.property}`}</td>
        <td className="py-2 text-right text-gray-300">{fmt(row.expected)}</td>
        {paidCells(row.received)}
        <td className={`py-2 text-right ${row.state === 'not-due' ? 'text-gray-400' : 'text-amber-500'}`} title={row.state === 'not-due' && row.dueOn ? `Due ${fmtDay(row.dueOn)}` : undefined}>{row.remaining > 0 ? fmt(row.remaining) : '—'}</td>
        <td className="py-2 text-right">
          <button onClick={() => setArrearsFor(row)} title="Set or correct back rent"
            className={`${row.arrearsBalance > 0 ? 'text-red-500' : 'text-gray-600'} hover:text-amber-400 hover:underline decoration-dotted`}>
            {row.arrearsBalance > 0 ? fmt(row.arrearsBalance) : '—'}
          </button>
        </td>
        <td className="py-2 pl-3"><RentStateChip row={row} />{row.received.pending > 0.5 && <span className="block text-[10px] text-gray-500 mt-0.5">{fmt(row.received.pending)} pending</span>}</td>
        <td className="py-2 text-right">
          {row.status !== 'paid' && <button onClick={() => setLogRent(row)} className="text-xs text-amber-400 hover:text-amber-300 whitespace-nowrap pl-2">Log payment</button>}
        </td>
      </tr>
      {openLease === row.leaseId && (
        <tr className="border-b border-white/5">
          <td colSpan={10} className="py-3 px-3" style={{ background: 'rgba(255,255,255,0.03)' }}>
            <PaymentHistory row={row} payments={history[row.leaseId]} onLog={m => { setLogMonth(m ?? null); setLogRent(row); }} onEviction={() => setEvictionFor(row)}
              onEdited={() => {
                getRentPayments({ leaseId: row.leaseId }).then(p => setHistory(h => ({ ...h, [row.leaseId]: p }))).catch(() => {});
                onChanged();
              }} />
          </td>
        </tr>
      )}
    </Fragment>
  );

  return (
    <div className="mt-3">
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search tenant, unit or property…" className="input-dark text-xs w-60" />
        <select value={propertyFilter} onChange={e => setPropertyFilter(e.target.value)} className="input-dark text-xs">
          <option value="all">All properties</option>
          {properties.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select value={prefs.sort} onChange={e => set({ sort: e.target.value as RentSort })} className="input-dark text-xs" title="Sort">
          <option value="property">Sort: property & unit</option>
          <option value="tenant">Sort: tenant name</option>
          <option value="owed">Sort: most owed (month + back rent)</option>
          <option value="remaining">Sort: most left this month</option>
          <option value="arrears">Sort: most back rent</option>
        </select>
        <label className="flex items-center gap-1.5 text-xs text-gray-400 cursor-pointer">
          <input type="checkbox" checked={prefs.group} onChange={e => set({ group: e.target.checked })} /> Group by property
        </label>
        {prefs.group && groups.length > 1 && (
          <button onClick={() => set({ folded: folded.size ? [] : groups.map(g => g.id) })} className="text-xs text-gray-500 hover:text-gray-300">
            {folded.size ? 'Expand all' : 'Collapse all'}
          </button>
        )}
        <span className="text-xs text-gray-500 ml-auto">{sortedRows.length} of {rows.length} tenants{offShown.length > 0 ? ` · ${offShown.length} not on the rent roll` : ''}</span>
      </div>
      <div className="flex gap-1 mb-3 flex-wrap">
        {RENT_VIEWS.map(v => (
          <button key={v.key} onClick={() => set({ view: v.key })} className={chip(prefs.view === v.key)}>
            {v.label} <span className="text-gray-500">{counts[v.key]}</span>
          </button>
        ))}
        {filtered && (
          <button onClick={() => { setPropertyFilter('all'); setQ(''); set({ view: 'all' }); }} className="text-xs text-gray-500 hover:text-gray-300 ml-1">Clear filters</button>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-gray-500 text-xs uppercase tracking-wider">
              <th colSpan={3} />
              <th colSpan={3} className="font-medium pb-1 pl-3"><span className="block text-center border-b border-white/10 pb-1">Paid</span></th>
              <th colSpan={2} className="font-medium pb-1 pl-3"><span className="block text-center border-b border-white/10 pb-1">Still owed</span></th>
              <th colSpan={2} />
            </tr>
            <tr className="text-gray-500 text-xs uppercase tracking-wider border-b border-white/5 whitespace-nowrap">
              <th className="text-left pb-2">Tenant</th>
              <th className="text-left pb-2">{prefs.group ? 'Unit' : 'Unit / Property'}</th>
              <th className="text-right pb-2 pl-3">Expected</th>
              <th className="text-right pb-2 pl-3" title={`Paid toward ${MONTHS_LONG[monthOf(period)]}’s rent`}>{mon} rent</th>
              <th className="text-right pb-2 pl-3" title={`Paid during ${MONTHS_LONG[monthOf(period)]} toward rent owed from earlier months`}>Past due</th>
              <th className="text-right pb-2 pl-3">Total</th>
              <th className="text-right pb-2 pl-3" title={`Left of ${MONTHS_LONG[monthOf(period)]}’s rent`}>{mon} rent</th>
              <th className="text-right pb-2 pl-3" title="Still owed from earlier months">Arrears</th>
              <th className="text-left pb-2 pl-3">Status</th>
              <th className="text-right pb-2"></th>
            </tr>
          </thead>
          <tbody>
            {groups.map(g => prefs.group ? (
              <Fragment key={g.id}>
                <tr className="border-b border-white/10 cursor-pointer select-none" style={{ background: 'rgba(255,255,255,0.025)' }} onClick={() => fold(g.id)}>
                  <td colSpan={2} className="py-2 text-gray-200 font-medium">
                    <span className="text-gray-500 text-xs inline-block w-4">{folded.has(g.id) ? '▸' : '▾'}</span>{g.name}
                    <span className="text-xs text-gray-500 font-normal"> · {g.rows.length} tenant{g.rows.length === 1 ? '' : 's'}{(() => { const n = g.rows.filter(r => r.remaining > 0.005).length; return n ? ` · ${n} owe` : ' · all paid'; })()}</span>
                  </td>
                  <td className="py-2 text-right text-gray-400">{fmt(sum(g.rows, 'expected'))}</td>
                  <td className="py-2 text-right text-emerald-600">{fmt(got(g.rows, 'rent'))}</td>
                  <td className="py-2 text-right text-sky-500">{got(g.rows, 'pastDue') > 0.005 ? fmt(got(g.rows, 'pastDue')) : dash}</td>
                  <td className="py-2 text-right text-gray-300">{fmt(got(g.rows, 'total'))}</td>
                  <td className="py-2 text-right text-amber-600">{sum(g.rows, 'remaining') > 0 ? fmt(sum(g.rows, 'remaining')) : '—'}</td>
                  <td className="py-2 text-right text-red-600">{sum(g.rows, 'arrearsBalance') > 0 ? fmt(sum(g.rows, 'arrearsBalance')) : '—'}</td>
                  <td colSpan={2} />
                </tr>
                {!folded.has(g.id) && g.rows.map(rowEl)}
              </Fragment>
            ) : <Fragment key="flat">{g.rows.map(rowEl)}</Fragment>)}
            {offShown.length > 0 && (
              <>
                <tr className="border-b border-white/10" style={{ background: 'rgba(255,255,255,0.025)' }}>
                  <td colSpan={10} className="py-2 pl-4 text-gray-200 font-medium">Not on this month’s rent roll<span className="text-xs text-gray-500 font-normal"> · paid something in {MONTHS_LONG[monthOf(period)]}</span></td>
                </tr>
                {offShown.map(r => (
                  <tr key={r.leaseId} className="border-b border-white/5">
                    <td className="py-2 pl-4 text-gray-300">{r.tenant}</td>
                    <td className="py-2 text-gray-400">{r.unit} · {r.property}</td>
                    <td className="py-2 text-right">{dash}</td>
                    {paidCells(r.received)}
                    <td className="py-2 text-right">{dash}</td>
                    <td className={`py-2 text-right ${r.arrearsBalance > 0 ? 'text-red-500' : 'text-gray-600'}`}>{r.arrearsBalance > 0 ? fmt(r.arrearsBalance) : '—'}</td>
                    <td className="py-2 pl-3"><span className="text-xs px-2 py-0.5 rounded-full bg-white/5 text-gray-400 whitespace-nowrap">{r.left ? 'moved out' : 'not started'}</span></td>
                    <td />
                  </tr>
                ))}
              </>
            )}
          </tbody>
          <tfoot>
            <tr className="text-sm font-semibold text-white border-t border-white/10">
              <td colSpan={2} className="pt-2">{filtered ? 'Filtered total' : 'Total'}</td>
              <td className="pt-2 text-right">{fmt(sum(sortedRows, 'expected'))}</td>
              <td className="pt-2 text-right text-emerald-500">{fmt(got(paying, 'rent'))}</td>
              <td className="pt-2 text-right text-sky-400">{fmt(got(paying, 'pastDue'))}</td>
              <td className="pt-2 text-right">{fmt(got(paying, 'total'))}</td>
              <td className="pt-2 text-right text-amber-500">{sum(sortedRows, 'remaining') > 0 ? fmt(sum(sortedRows, 'remaining')) : '—'}</td>
              <td className="pt-2 text-right text-red-500">{fmt(sum(sortedRows, 'arrearsBalance') + offShown.reduce((s, r) => s + r.arrearsBalance, 0))}</td>
              <td />
              <td />
            </tr>
          </tfoot>
        </table>
        {sortedRows.length === 0 && <p className="text-center text-gray-500 py-8">No tenants match the current filters.</p>}
      </div>

      {logRent && (
        <LogRentPaymentModal
          target={{ leaseId: logRent.leaseId, tenant: logRent.tenant, unit: logRent.unit, property: logRent.property, rent: logRent.expected, arrears: logRent.arrearsBalance, remainingThisMonth: logRent.remaining }}
          period={logMonth ?? period}
          onClose={() => { setLogRent(null); setLogMonth(null); }}
          onSaved={() => { setLogRent(null); setLogMonth(null); onChanged(); }}
        />
      )}
      {evictionFor && (
        <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={() => setEvictionFor(null)}>
          <div className="card p-4 w-full max-w-2xl max-h-[88vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <p className="text-sm font-semibold text-white">Eviction · {evictionFor.tenant} · {evictionFor.unit}</p>
              <button onClick={() => setEvictionFor(null)} className="text-gray-500 hover:text-gray-300 text-sm" aria-label="Close">✕</button>
            </div>
            <EvictionPanel leaseId={evictionFor.leaseId} />
          </div>
        </Overlay>
      )}
      {arrearsFor && <ArrearsAsOfDialog leaseId={arrearsFor.leaseId} tenant={arrearsFor.tenant} onClose={() => setArrearsFor(null)} onSaved={onChanged} />}
    </div>
  );
}

// ─── Delinquency Tab ──────────────────────────────────────

function DelinquencyTab({ data, onChanged }: {
  data: { tenants: DelinquencyTenant[]; totalArrears: number; totalExpectedCollection: number };
  onChanged: () => void;
}) {
  const [editingLease, setEditingLease] = useState<string | null>(null);
  const [overrideValue, setOverrideValue] = useState<'high' | 'medium' | 'low' | 'none'>('medium');
  const [overrideNote, setOverrideNote] = useState('');
  const [saving, setSaving] = useState(false);

  function openEdit(t: DelinquencyTenant) {
    setOverrideValue(t.likelihood);
    setOverrideNote(t.manualLikelihoodNote ?? '');
    setEditingLease(t.leaseId);
  }

  async function saveOverride(leaseId: string) {
    setSaving(true);
    try {
      await updateLease(leaseId, { manualLikelihood: overrideValue, manualLikelihoodNote: overrideNote || null } as any);
      setEditingLease(null);
      onChanged();
    } finally { setSaving(false); }
  }

  async function clearOverride(leaseId: string) {
    setSaving(true);
    try {
      await updateLease(leaseId, { manualLikelihood: null, manualLikelihoodNote: null } as any);
      setEditingLease(null);
      onChanged();
    } finally { setSaving(false); }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-6 p-4 rounded-xl border border-white/10 bg-white/3 mb-2">
        <div>
          <p className="text-xs text-gray-500 uppercase tracking-wider">Total Outstanding Arrears</p>
          <p className="text-2xl font-bold text-red-500 mt-0.5">{fmt(data.totalArrears)}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500 uppercase tracking-wider">Realistically Collectible</p>
          <p className="text-2xl font-bold text-amber-500 mt-0.5">{fmt(data.totalExpectedCollection)}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500 uppercase tracking-wider">Likely Write-off</p>
          <p className="text-2xl font-bold text-gray-400 mt-0.5">{fmt(data.totalArrears - data.totalExpectedCollection)}</p>
        </div>
      </div>

      <p className="text-xs text-gray-500">
        Scores are calculated from payment recency, frequency, and average payment ratio over the last 6 months. Click a likelihood badge to flag your own read on a tenant instead — it overrides the automated score until cleared.
      </p>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-gray-500 text-xs uppercase tracking-wider border-b border-white/5">
              <th className="text-left pb-2">Tenant</th>
              <th className="text-left pb-2">Unit · Property</th>
              <th className="text-right pb-2">Monthly Rent</th>
              <th className="text-right pb-2">Arrears</th>
              <th className="text-right pb-2">Last Payment</th>
              <th className="text-right pb-2">Avg/mo (6m)</th>
              <th className="text-center pb-2">Score</th>
              <th className="text-center pb-2">Likelihood</th>
              <th className="text-right pb-2">Expect to Collect</th>
            </tr>
          </thead>
          <tbody>
            {data.tenants.map(t => (
              <Fragment key={t.leaseId}>
                <tr className="border-b border-white/5 hover:bg-white/2">
                  <td className="py-2 text-white font-medium">
                    {t.tenantId
                      ? <Link to={`/tenants/${t.tenantId}`} className="hover:text-amber-400">{t.tenant}</Link>
                      : t.tenant}
                  </td>
                  <td className="py-2 text-gray-400">{t.unit} · {t.property}</td>
                  <td className="py-2 text-right text-gray-300">{fmt(t.monthlyRent)}</td>
                  <td className="py-2 text-right text-red-500 font-semibold">{fmt(t.arrears)}</td>
                  <td className="py-2 text-right">
                    <span className={t.daysSincePay > 30 ? 'text-red-500' : 'text-gray-300'}>
                      {daysAgoLabel(t.daysSincePay)}
                    </span>
                    {t.lastPaymentAmount > 0 && (
                      <span className="ml-1 text-gray-500 text-xs">({fmt(t.lastPaymentAmount)})</span>
                    )}
                  </td>
                  <td className="py-2 text-right text-gray-400">{fmt(t.recentMonthlyAvg)}</td>
                  <td className="py-2 text-center">
                    <ScoreBar score={t.score} />
                  </td>
                  <td className="py-2 text-center">
                    <button onClick={() => editingLease === t.leaseId ? setEditingLease(null) : openEdit(t)} className="inline-flex items-center gap-1">
                      <LikelihoodBadge likelihood={t.likelihood} />
                      {t.isManualOverride && <span title={`Flagged manually${t.manualLikelihoodNote ? ': ' + t.manualLikelihoodNote : ''} (auto score says ${t.computedLikelihood})`} className="text-xs text-amber-400">edited</span>}
                    </button>
                  </td>
                  <td className="py-2 text-right font-semibold">
                    <span className={t.likelihood === 'none' ? 'text-gray-500 line-through' : 'text-amber-500'}>
                      {fmt(t.expectedCollection)}
                    </span>
                  </td>
                </tr>
                {editingLease === t.leaseId && (
                  <tr className="border-b border-white/5">
                    <td colSpan={9} className="py-3 px-2" style={{ background: 'rgba(255,255,255,0.02)' }}>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs text-gray-500">Flag {t.tenant} as:</span>
                        {(['high', 'medium', 'low', 'none'] as const).map(l => (
                          <button key={l} onClick={() => setOverrideValue(l)}
                            className={`text-xs px-2 py-1 rounded-full border ${overrideValue === l ? 'border-amber-500 text-amber-400' : 'border-white/10 text-gray-400 hover:text-gray-200'}`}>
                            {l === 'high' ? 'Likely to pay' : l === 'medium' ? 'Uncertain' : l === 'low' ? 'Unlikely' : 'Write-off'}
                          </button>
                        ))}
                        <input value={overrideNote} onChange={e => setOverrideNote(e.target.value)} placeholder="Optional note (why?)"
                          className="field-input text-xs flex-1 min-w-40" />
                        <button onClick={() => saveOverride(t.leaseId)} disabled={saving} className="btn-primary text-xs px-3 py-1.5">{saving ? '…' : 'Save flag'}</button>
                        {t.isManualOverride && <button onClick={() => clearOverride(t.leaseId)} disabled={saving} className="text-xs text-gray-500 hover:text-gray-300">Reset to automated</button>}
                        <button onClick={() => setEditingLease(null)} className="text-xs text-gray-500 hover:text-gray-300">Cancel</button>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
        {data.tenants.length === 0 && (
          <p className="text-center text-gray-500 py-12">No tenants with outstanding arrears.</p>
        )}
      </div>
    </div>
  );
}

// ─── Forecast Tab ───────────────────────────────────────────


// ─── Reusable bits ────────────────────────────────────────

function KpiCard({ label, value, sub, color }: { label: string; value: string; sub?: (string | null)[]; color: string }) {
  const colors: Record<string, string> = {
    blue: 'text-blue-500', green: 'text-emerald-500', sky: 'text-sky-400', red: 'text-red-600', amber: 'text-amber-500',
  };
  return (
    <div className="rounded-xl border border-white/10 bg-white/3 p-2.5 sm:p-4 min-w-0">
      <p className="text-[10px] sm:text-xs text-gray-500 uppercase tracking-wider mb-1">{label}</p>
      <p className={`text-base sm:text-2xl font-bold tabular-nums ${colors[color] ?? 'text-white'}`}>{value}</p>
      {(sub ?? []).filter(Boolean).map((line, i) => <p key={i} className="text-[11px] sm:text-xs text-gray-500 mt-1">{line}</p>)}
    </div>
  );
}

function Section({ title, badge, children }: { title: string; badge?: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-white/10 bg-white/3 p-5">
      <div className="flex items-center justify-between gap-3 mb-4">
        <h2 className="text-base font-semibold text-white">{title}</h2>
        {badge && <span className="text-sm text-gray-400 text-right">{badge}</span>}
      </div>
      {children}
    </div>
  );
}

function ProgressBar({ value, total, color }: { value: number; total: number; color: 'emerald' | 'blue' }) {
  const p = pct(value, total);
  const colors = { emerald: 'bg-emerald-500', blue: 'bg-blue-500' };
  return (
    <div className="w-full h-2 bg-white/10 rounded-full overflow-hidden">
      <div className={`h-full rounded-full transition-all ${colors[color]}`} style={{ width: `${p}%` }} />
    </div>
  );
}


function ScoreBar({ score }: { score: number }) {
  const color = score >= 65 ? 'bg-emerald-500' : score >= 40 ? 'bg-amber-500' : score >= 20 ? 'bg-orange-500' : 'bg-red-500';
  return (
    <div className="flex items-center gap-1.5 justify-center">
      <div className="w-16 h-1.5 bg-white/10 rounded-full overflow-hidden">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${score}%` }} />
      </div>
      <span className="text-xs text-gray-400">{score}</span>
    </div>
  );
}

// ─── Payment history under a rent row ─────────────────────

function PaymentHistory({ row, payments, onLog, onEdited, onEviction }: {
  /** Open the eviction (the table holds the dialog: a lockout ends the lease and its row leaves the table). */
  onEviction: () => void;
  row: import('../types').BudgetRentRow;
  payments: RentPayment[] | 'loading' | undefined;
  /** Log a payment: for the month given (a back-rent month), else the one the table shows. */
  onLog: (month?: string) => void;
  /** A payment was changed or deleted: reload the history and the table. */
  onEdited: () => void;
}) {
  const [settingArrears, setSettingArrears] = useState(false);
  const [settingPartMonth, setSettingPartMonth] = useState(false);
  const money = (n: number) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  const list = Array.isArray(payments) ? payments.slice(0, 24) : [];
  const total12 = Array.isArray(payments)
    ? payments.filter(p => p.status === 'RECEIVED' && new Date(p.paidDate) >= new Date(Date.now() - 365 * 86400000)).reduce((s, p) => s + Number(p.amount), 0)
    : 0;
  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs text-gray-400">
          Payment history · {row.unit} · {row.property}
          {Array.isArray(payments) && <span className="text-gray-600"> · {money(total12)} received in the last 12 months</span>}
        </p>
        <div className="flex items-center gap-3">
          <button onClick={() => onLog()} className="text-xs text-amber-400 hover:text-amber-300">Log payment</button>
          <button onClick={() => setSettingArrears(true)} className="text-xs text-gray-400 hover:text-amber-400" title="Set back rent from a figure you know, like a 3-day notice's total">Set back rent…</button>
          {settingArrears && <ArrearsAsOfDialog leaseId={row.leaseId} tenant={row.tenant} onClose={() => setSettingArrears(false)} onSaved={onEdited} />}
          <button onClick={() => setSettingPartMonth(true)} className="text-xs text-gray-400 hover:text-amber-400" title="Which month at move-in was prorated — the move-in month, or the month after it with the move-in month in full">Part month…</button>
          {settingPartMonth && <PartMonthDialog leaseId={row.leaseId} tenant={row.tenant} onClose={() => setSettingPartMonth(false)} onSaved={onEdited} />}
          {(row.arrearsBalance > 0 || row.state === 'late') && (
            <Link to={`/tenants?tab=notices&lease=${row.leaseId}`} className="text-xs text-gray-400 hover:text-amber-400" title="A 3-day notice to pay rent or quit, filled in from this lease">3-day notice…</Link>
          )}
          {(row.eviction || row.arrearsBalance > 0 || row.state === 'late') && (
            <button onClick={onEviction} className={`text-xs ${row.eviction ? 'text-red-300 hover:text-red-200' : 'text-gray-400 hover:text-amber-400'}`} title="Start or follow an eviction: each step's date, the court and case number, its papers">Eviction…</button>
          )}
          <Link to={`/tenants/ledger/${row.leaseId}`} className="text-xs text-gray-400 hover:text-amber-400" title="Every charge and payment with the balance after each, to print or send">Ledger</Link>
          <Link to={`/timeline?lease=${row.leaseId}`} className="text-xs text-gray-400 hover:text-amber-400" title="What happened with this tenant: calls, texts, notices, repairs, payments">Timeline</Link>
          {row.tenantId && <Link to={`/tenants/${row.tenantId}`} className="text-xs text-gray-400 hover:text-amber-400">Tenant page →</Link>}
        </div>
      </div>
      {row.arrearsBalance > 0.005 && <BackRentWhy row={row} payments={payments} onLog={onLog} onSetBackRent={() => setSettingArrears(true)} />}
      {payments === 'loading' || payments === undefined ? (
        <p className="text-xs text-gray-600">Loading…</p>
      ) : (
        <RentPaymentTable payments={list} leaseId={row.leaseId} onEdited={onEdited} />
      )}
    </div>
  );
}

/**
 * Which months the back rent is for and why each is short (lib/rentMonths.ts backRentMonths) — nothing logged for
 * the month, part of it, or its payment put toward back rent instead — with what to do when the records are wrong:
 * log the payment for that month, or set the back rent to the figure known. A month paid beside a back-rent figure
 * read as "paid but the arrears didn't go away".
 */
function BackRentWhy({ row, payments, onLog, onSetBackRent }: {
  row: import('../types').BudgetRentRow; payments: RentPayment[] | 'loading' | undefined;
  onLog: (month?: string) => void; onSetBackRent: () => void;
}) {
  const [months, setMonths] = useState<BackRentMonth[] | null>(null);
  const paymentsKey = Array.isArray(payments) ? payments.map(p => `${p.id}:${p.amount}:${p.appliedToArrears}:${p.periodDate}`).join(',') : '';
  useEffect(() => {
    let live = true;
    getLease(row.leaseId)
      .then(l => { if (live) setMonths(backRentMonths({ ...l, arrearsBalance: row.arrearsBalance }, thisMonthISO())); })
      .catch(() => { if (live) setMonths([]); });
    return () => { live = false; };
  }, [row.leaseId, row.arrearsBalance, paymentsKey]);
  if (!months) return null;
  const named = months.reduce((t, m) => t + m.owed, 0);
  const rest = Math.round((row.arrearsBalance - named) * 100) / 100;
  const label = (m: string) => fmtDate(`${m}-01`, 'MMM yyyy');
  const why = (m: BackRentMonth) =>
    m.logged <= 0.005 ? 'nothing is logged for it'
    : m.toBackRent >= m.logged - 0.005 ? `its ${fmtMoney0(m.logged)} payment was put toward back rent (an earlier month) instead`
    : `${fmtMoney0(m.logged - m.toBackRent)} of ${fmtMoney0(m.rent)} is logged for it`;
  return (
    <div className="mb-2 rounded-lg px-3 py-2 text-xs" style={{ background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.18)' }}>
      <p className="text-gray-200">
        <span className="text-red-400 font-medium">{fmtMoney0(row.arrearsBalance)} back rent</span>
        {months.length ? <> is for {months.slice(0, 4).map((m, i) => <span key={m.month}>{i ? '; ' : ' '}<span className="text-white">{label(m.month)}</span>{m.owed < m.rent - 0.005 ? ` (${fmtMoney0(m.owed)})` : ''} — {why(m)}</span>)}
          {months.length > 4 && <>; and {months.length - 4} earlier month{months.length - 4 === 1 ? '' : 's'} ({fmtMoney0(months.slice(4).reduce((t, m) => t + m.owed, 0))}, back to {label(months[months.length - 1].month)})</>}</> : null}
        {rest > 0.005 && <>{months.length ? '; and ' : ' — '}{fmtMoney0(rest)} not tied to a month here (set by hand, or from before the payments on record)</>}.
      </p>
      <p className="text-gray-500 mt-1">
        Paid and not logged? {months.slice(0, 3).map(m => <button key={m.month} onClick={() => onLog(m.month)} className="text-amber-400 hover:text-amber-300 mr-2">Log it for {label(m.month)}</button>)}
        Not owed at all? <button onClick={onSetBackRent} className="text-amber-400 hover:text-amber-300">Set back rent…</button>
      </p>
    </div>
  );
}

// ─── Modals ───────────────────────────────────────────────
