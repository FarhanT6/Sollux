import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  getTaxAssessments, taxBillUrl, getProperties, getLoans, getTaxDefaults, startTaxLookupAll, getTaxLookupStatus, cancelTaxLookup, lookupNeedsConnector, getTaxPayments, TAX_LOOKUP_MAX_USD,
  type TaxLookupStatus, type TaxPaymentRow,
} from '../../api/client';
import type { Property, TaxAssessment, TaxDefault, TaxStatus } from '../../types';
import ParcelPanel from './ParcelPanel';
import BulkTaxUpload from './BulkTaxUpload';
import TaxPaymentDialog from './TaxPaymentDialog';
import TaxYearEditor, { type TaxLoan } from './TaxYearEditor';
import type { Payable } from '../../lib/taxPayments';
import { isOwedNow, plainLookup, rowMatches, sortRows, stillListed, taxBoard, yearShown, type TaxRow, type TaxSort } from '../../lib/taxBoard';
import { EmptyState } from '../ui';
import { fmtDate, todayISO } from '../../lib/date';
import { fmtMoney } from '../../lib/money';
import { describeApiError } from '../../lib/apiError';
import { usePhone, Section, Row, Sheet, Segmented } from '../../ios';
import { useDataRefresh } from '../../lib/dataChanged';
import { openFetched } from '../../lib/native';
import { scrollIntoRoot } from '../../lib/scrollIntoRoot';

/**
 * Property taxes for every property: one row each with the newest tax year, the one before and what there is to pay,
 * what needs paying first (lib/taxBoard.ts). A property opens right under its row — its parcel and county lookup, this
 * year's installments, unpaid years, every year on file with its breakdown and bill, payments (ParcelPanel) — and a
 * year is read and edited where it was tapped (TaxYearEditor). The four figures at the top are the list's filters; the
 * properties with no bill of the newest year sit together at the end; By due date lists what to pay day by day.
 *
 * With a propertyId it is that property's taxes alone — the property page's Tax tab.
 *
 * Log a tax payment (TaxPaymentDialog) records what was paid to the county on each parcel it paid — Paid opens it
 * with that installment ticked.
 */

const STATUS: Record<TaxStatus, { label: string; pill: string }> = {
  PAID: { label: 'Paid', pill: 'pill-green' }, PARTIALLY_PAID: { label: 'Part paid', pill: 'pill-amber' },
  UNPAID: { label: 'Unpaid', pill: 'pill-gray' }, DELINQUENT: { label: 'Delinquent', pill: 'pill-red' },
};
type Filter = 'all' | 'owed' | 'soon' | 'missing';
type View = 'property' | 'date';
const FMT = { money: (n: number) => fmtMoney(n), date: (d: string) => fmtDate(d) };
const nameOf = (p: Property) => p.nickname || p.address;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const remembered = <T extends string>(key: string, or: T): T => { try { return (localStorage.getItem(key) as T) || or; } catch { return or; } };
const remember = (key: string, v: string) => { try { localStorage.setItem(key, v); } catch { /* a private window */ } };

export default function PropertyTaxes({ propertyId }: { propertyId?: string } = {}) {
  const [taxes, setTaxes] = useState<TaxAssessment[]>([]);
  const [defaults, setDefaults] = useState<TaxDefault[]>([]);
  const [properties, setProperties] = useState<Property[]>([]);
  // Every property, for names on a receipt that pays one off this page.
  const [allProps, setAllProps] = useState<Property[]>([]);
  const [payments, setPayments] = useState<TaxPaymentRow[]>([]);
  const [loans, setLoans] = useState<TaxLoan[]>([]);
  const [loading, setLoading] = useState(true);
  // The records could not be read: said so, never shown as nothing due.
  const [failed, setFailed] = useState<string | null>(null);
  // Log a tax payment, open with these items ticked; null: closed.
  const [paying, setPaying] = useState<string[] | null>(null);
  const [payNote, setPayNote] = useState<string | null>(null);
  const [bulk, setBulk] = useState(false);
  // A bill whose property is not known yet: picked in the form, or found from the bill.
  const [adding, setAdding] = useState(false);
  // The properties open in the list, and one opened to add a year.
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [addTo, setAddTo] = useState<{ id: string; year: string } | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [view, setView] = useState<View>('property');
  const [sort, setSort] = useState<TaxSort>(() => remembered<TaxSort>('sollux:tax-sort', 'owed'));
  const [showMissing, setShowMissing] = useState(false);
  const [find, setFind] = useState('');
  const [params, setParams] = useSearchParams();
  const scoped = !!propertyId;
  // The property page lays a phone out with the computer's view (ios-embedded).
  const phone = usePhone() && !scoped;
  const today = todayISO();

  // Reloads after an edit update in place; only the first load shows 'Loading…'.
  async function load() {
    try {
      const only = scoped ? { propertyId } : undefined;
      const [t, p, l, d, pay] = await Promise.all([getTaxAssessments(only), getProperties(), getLoans({ isActive: true }).catch(() => []), getTaxDefaults(only).catch(() => []), getTaxPayments(only).catch(() => [])]);
      setTaxes(t); setProperties(scoped ? p.filter(x => x.id === propertyId) : p); setAllProps(p); setLoans(l as TaxLoan[]); setDefaults(d); setPayments(pay); setFailed(null);
    } catch { setFailed('Could not load the property taxes: Sollux’s server did not answer. Try again in a moment.'); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [propertyId]);
  useDataRefresh(load);

  const board = useMemo(() => taxBoard(properties, taxes, defaults, today, FMT), [properties, taxes, defaults, today]);
  const { years } = board;
  const rows = useMemo(() => (scoped ? board.rows : board.rows.filter(stillListed)), [board, scoped]);
  const planned = useMemo(() => new Set(defaults.filter(d => d.status === 'PLAN').map(d => d.id)), [defaults]);
  const owedRows = rows.filter(r => r.state === 'owed');
  const nextRows = rows.filter(r => r.next);
  const missingRows = rows.filter(r => r.missing || (!years.latest && !r.latest));
  const owedTotal = owedRows.reduce((t, r) => t + r.owed.total, 0);
  const nextDue = nextRows.map(r => r.next!.due).sort()[0] ?? null;
  const nextTotal = nextRows.filter(r => r.next!.due === nextDue).reduce((t, r) => t + r.next!.amount, 0);
  const yearTotal = rows.reduce((t, r) => t + Number(r.latest?.annualTaxAmount ?? 0), 0);
  const yearName = years.latest?.label ?? '';
  // A reload that failed keeps what is on the page; a first load that did has nothing to show.
  const blank = !!failed && !allProps.length;
  const failure = failed && (
    <div className="card p-3 mb-4 flex items-center justify-between gap-3 text-sm" style={{ borderColor: 'rgba(248,113,113,0.35)' }}>
      <span className="text-red-400">{failed}</span>
      <button onClick={() => { if (blank) setLoading(true); void load(); }} className="btn text-xs">Try again</button>
    </div>
  );

  const q = find.trim();
  const listed = sortRows(rows.filter(r => (!q || rowMatches(r, q)) && (filter === 'all' || (filter === 'owed' ? r.state === 'owed' : filter === 'soon' ? !!r.next : missingRows.includes(r)))), sort);
  // With everything shown, properties with nothing to pay and no bill of the newest year go together at the end.
  const apart = filter === 'all' && !q;
  const main = apart ? listed.filter(r => r.state !== 'missing') : listed;
  const rest = apart ? listed.filter(r => r.state === 'missing') : [];

  // Open one property and bring it into view (a link here, a line of By due date).
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [bringTo, setBringTo] = useState<string | null>(null);
  function show(id: string) {
    setView('property'); setFilter('all'); setFind(''); setOpen(o => new Set(o).add(id));
    if (rows.find(r => r.property.id === id)?.state === 'missing') setShowMissing(true);
    setBringTo(id);
  }
  useEffect(() => {
    if (!bringTo || loading) return;
    const t = setTimeout(() => { scrollIntoRoot(rowRefs.current[bringTo]); setBringTo(null); }, 60);
    return () => clearTimeout(t);
  }, [bringTo, loading]);
  const asked = scoped ? null : params.get('property');
  useEffect(() => {
    if (!asked || loading) return;
    show(asked);
    setParams(p => { p.delete('property'); return p; }, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked, loading]);

  // Opened near the bottom of the window, its panel would be below the fold: the row moves up with it.
  const inView = (id: string) => { const el = rowRefs.current[id]; if (el && el.getBoundingClientRect().top > window.innerHeight * 0.6) setBringTo(id); };
  const toggle = (id: string) => {
    if (!open.has(id)) inView(id);
    setAddTo(a => (a?.id === id ? null : a)); setOpen(o => { const n = new Set(o); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  };
  const addYear = (id: string, year: string) => { inView(id); setOpen(o => new Set(o).add(id)); setAddTo({ id, year }); };
  const openBill = (t: TaxAssessment) => openFetched(() => taxBillUrl(t.id));
  const propName = (id: string) => { const p = allProps.find(x => x.id === id); return p ? nameOf(p) : '—'; };

  // ── County lookups: where each stands, polled while any is under way ──
  const [lookupNote, setLookupNote] = useState<string | null>(null);
  const [lookups, setLookups] = useState<Record<string, TaxLookupStatus | null>>({});
  const stalled = (st: TaxLookupStatus | null | undefined) => !!st && (st.status === 'queued' || st.status === 'running') && Date.now() - new Date(st.at).getTime() > 20 * 60_000;
  // The property's own tab leaves its lookup to ParcelPanel, which polls it.
  const busyIds = scoped ? [] : Object.entries(lookups).filter(([, st]) => st && (st.status === 'queued' || st.status === 'running' || st.status === 'waiting') && !stalled(st)).map(([id]) => id);
  useEffect(() => { if (!scoped) void getTaxLookupStatus().then(setLookups).catch(() => {}); }, [scoped]);
  useEffect(() => {
    if (!busyIds.length) return;
    const t = setInterval(async () => {
      const next = await getTaxLookupStatus().catch(() => null);
      if (!next) return;
      // A lookup that just finished: its years are on file now.
      if (busyIds.some(id => next[id]?.status === 'done')) void load();
      setLookups(next);
    }, 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busyIds.join(',')]);
  // Where a property's county lookup stands, in a few words — the same on the computer's list and the phone's; the
  // property opened says all of it (what went wrong, what it cost).
  const lookupState = (id: string): { text: string; tone: 'muted' | 'busy' | 'bad' } | null => {
    const st = lookups[id];
    if (!st || st.status === 'cancelled') return null;
    if (stalled(st)) return { text: 'Lookup stalled — start it again', tone: 'busy' };
    if (st.status === 'queued') return { text: st.note ?? 'Lookup in line', tone: 'muted' };
    if (st.status === 'waiting') return { text: `Waits for the first lookup (${st.firstId ? propName(st.firstId) : 'another property'}) to work`, tone: 'muted' };
    if (st.status === 'running') return { text: `Looking up… ${st.progress ?? ''}`.trim(), tone: 'busy' };
    if (st.status === 'choose') return { text: 'Several possible parcels — open to pick one', tone: 'busy' };
    if (st.status === 'failed') return { text: `Lookup failed — ${plainLookup(st.note) || 'open to see why'}`, tone: 'bad' };
    return { text: `Looked up ${fmtDate(st.at)}${st.added ? ` · ${plural(st.added, 'new year')}` : ''}`, tone: 'muted' };
  };
  const TONE = { muted: 'text-gray-600', busy: 'text-amber-300', bad: 'text-red-400' } as const;
  async function lookupAll(anyway = false) {
    if (!anyway && !confirm(`Look up taxes for your properties on the county sites?\n\nOne property goes first (at most about ${fmtMoney(TAX_LOOKUP_MAX_USD)} of AI). The others start only if it works — at most about ${fmtMoney(TAX_LOOKUP_MAX_USD)} each — and skip the years already in Sollux.`)) return;
    setLookupNote('Starting…');
    try {
      const r = await startTaxLookupAll(anyway);
      void getTaxLookupStatus().then(setLookups).catch(() => {});
      const needComputer = r.needComputer ? ` ${r.needComputer} other${r.needComputer === 1 ? '' : 's'} need${r.needComputer === 1 ? 's' : ''} your computer's Sollux connector (their county sites need a browser).` : '';
      setLookupNote(r.queued && !r.first
        ? `Reading ${r.queued} propert${r.queued === 1 ? 'y' : 'ies'} straight from the county's site — no browser needed.${needComputer}`
        : r.queued
        ? r.waiting
          ? `Trying ${r.first ? propName(r.first) : 'one property'} first. The other ${r.waiting} start only if it works — if it doesn't, nothing more is spent.${r.skipped ? ` ${r.skipped} skipped (looked up this week, running, or no address / state).` : ''}`
          : `Looking up ${r.first ? propName(r.first) : 'the property'} on its county site — a few minutes.${r.skipped ? ` ${r.skipped} skipped (looked up this week, running, or no address / state).` : ''}`
        : `Nothing to look up: every property was looked up this week, is running, or has no address / state.`);
    } catch (e) {
      const offline = lookupNeedsConnector(e);
      if (offline) {
        setLookupNote(offline);
        if (confirm(`${offline}\n\nRun in Sollux's browser anyway? (Still one property first.)`)) await lookupAll(true);
        return;
      }
      setLookupNote(describeApiError(e, 'Could not start the lookups.'));
    }
  }
  async function stopAll() {
    const r = await cancelTaxLookup().catch(() => null);
    setLookupNote(r ? `Stopped ${plural(r.cancelled, 'lookup')}.` : 'Could not stop the lookups.');
    setLookups(await getTaxLookupStatus().catch(() => lookups));
  }

  const payDialog = paying && (
    <TaxPaymentDialog properties={allProps} taxes={taxes} defaults={defaults} preselect={paying} onClose={() => setPaying(null)}
      onSaved={note => { setPaying(null); setPayNote(note); void load(); }} />
  );
  const payBanner = payNote && (
    <div className="card p-3 mb-4 flex items-center justify-between gap-3 text-sm" style={{ borderColor: 'rgba(16,185,129,0.3)' }}>
      <span className="text-emerald-400">{payNote}</span>
      <button onClick={() => setPayNote(null)} className="text-xs text-gray-500 hover:text-gray-300">Dismiss</button>
    </div>
  );
  const bulkUpload = bulk && <BulkTaxUpload properties={properties} onClose={() => setBulk(false)} onDone={() => { setBulk(false); void load(); }} />;
  const editor = (forProperty: string) => (y: { tax?: TaxAssessment; taxYear?: string }, close: () => void) => (
    <TaxYearEditor key={y.tax?.id ?? `new:${y.taxYear ?? ''}`} tax={y.tax} propertyId={forProperty} taxYear={y.taxYear ?? ''} properties={properties} defaults={defaults} payments={payments} loans={loans}
      onClose={() => { close(); setAddTo(a => (a?.id === forProperty ? null : a)); }} onSaved={load} />
  );
  const panel = (r: TaxRow) => (
    <ParcelPanel key={r.property.id} property={r.property} taxes={r.taxes} defaults={r.defaults} payments={payments.filter(x => x.propertyId === r.property.id)}
      onLogPayment={() => { const now = r.payables.filter(p => isOwedNow(p, today, id => planned.has(id))); setPaying(now.length === 1 ? [now[0].key] : []); }} onChanged={load} editor={editor(r.property.id)}
      addYear={addTo?.id === r.property.id ? addTo.year : null} onOpenBill={t => void openBill(t)} />
  );
  const addCard = adding && (
    <div className="mb-5"><TaxYearEditor properties={properties} defaults={defaults} payments={payments} loans={loans} onClose={() => setAdding(false)} onSaved={load} /></div>
  );

  // ── What to pay, by day: past due, coming up, and the years left unpaid ──
  const dated = rows.flatMap(r => r.payables.map(p => ({ p, r }))).filter(x => !q || rowMatches(x.r, q));
  const pastDue = dated.filter(({ p }) => p.kind !== 'REDEEM' && isOwedNow(p, today, id => planned.has(id))).sort((a, b) => a.p.due!.localeCompare(b.p.due!));
  const ahead = dated.filter(({ p }) => p.kind !== 'REDEEM' && p.due && !isOwedNow(p, today, id => planned.has(id))).sort((a, b) => a.p.due!.localeCompare(b.p.due!));
  const unpaidYears = dated.filter(({ p }) => p.kind === 'REDEEM' && !(p.taxDefaultId && planned.has(p.taxDefaultId))).sort((a, b) => b.p.amount - a.p.amount);
  const labelOf = (p: Payable) => p.label.replace(p.taxYear, yearShown(p.taxYear));

  // One property's taxes: the property page's Tax tab.
  if (scoped) {
    const r = rows[0];
    return (
      <div>
        <div className="flex flex-wrap items-center justify-end gap-2 mb-3">
          <Link to="/taxes" className="text-xs text-gray-500 hover:text-gray-300 mr-auto">All properties' taxes →</Link>
          <button onClick={() => setBulk(true)} className="btn text-xs" title="Bills downloaded from the county's tax site, several at once">Upload several bills</button>
          <button onClick={() => setPaying([])} className="btn text-xs" title="What you paid the county: an installment, an unpaid year's plan, or several parcels in one payment">Log a tax payment</button>
          <button onClick={() => setAddTo({ id: propertyId, year: '' })} className="btn btn-primary text-xs">+ Add or upload a tax bill</button>
        </div>
        {bulkUpload}
        {payDialog}
        {payBanner}
        {failure}
        {loading ? <p className="text-sm text-gray-500">Loading…</p> : blank ? null : r ? panel(r) : <EmptyState title="Property not found" body="It may have been deleted." />}
      </div>
    );
  }

  const tiles: { key: Filter; label: string; value: string; sub: string; tone: string }[] = [
    { key: 'owed', label: 'Past due', value: fmtMoney(owedTotal), sub: owedRows.length ? plural(owedRows.length, 'property', 'properties') : 'Nothing past due', tone: owedRows.length ? 'text-red-400' : 'text-white' },
    { key: 'soon', label: nextDue ? `Next due ${fmtDate(nextDue, 'MMM d, yyyy')}` : 'Coming up', value: fmtMoney(nextTotal), sub: nextRows.length ? `${plural(nextRows.length, 'property', 'properties')} with one ahead` : 'Nothing coming up', tone: 'text-white' },
    { key: 'all', label: yearName ? `${yearName} taxes` : 'Taxes on file', value: fmtMoney(yearTotal), sub: `on file for ${rows.length - missingRows.length} of ${rows.length}`, tone: 'text-white' },
    { key: 'missing', label: yearName ? `No ${yearName} bill` : 'No tax bill', value: String(missingRows.length), sub: missingRows.length ? 'look them up or add the bill' : 'Every property has one', tone: missingRows.length ? 'text-amber-400' : 'text-white' },
  ];
  const pickTile = (k: Filter) => { setView('property'); setFilter(f => (f === k ? 'all' : k)); };
  /** What to pay, in the row's last column. */
  const toPay = (r: TaxRow): { main: string; sub: string; tone: string } => {
    if (r.state === 'owed') return {
      main: fmtMoney(r.owed.total), tone: 'text-red-400',
      sub: [r.owed.since ? `past due since ${fmtDate(r.owed.since, 'MMM yyyy')}` : 'past due', r.owed.years ? plural(r.owed.years, 'unpaid year') : null].filter(Boolean).join(' · '),
    };
    if (r.next) return { main: fmtMoney(r.next.amount), sub: `due ${fmtDate(r.next.due, 'MMM d, yyyy')}`, tone: 'text-white' };
    if (r.latest?.escrowLoanId) return { main: 'Escrow', sub: 'the lender pays it', tone: 'text-gray-400' };
    return r.latest ? { main: 'Paid', sub: 'nothing due', tone: 'text-emerald-400' } : { main: '—', sub: 'no bill yet', tone: 'text-gray-600' };
  };

  if (phone) {
    const sheetId = [...open][0] ?? null;
    const sheetRow = sheetId ? rows.find(r => r.property.id === sheetId) : null;
    const openOnly = (id: string) => { setAddTo(null); setOpen(new Set([id])); };
    const phoneRow = (r: TaxRow) => {
      const pay = toPay(r), look = lookupState(r.property.id);
      return (
        <Row key={r.property.id} title={nameOf(r.property)} onClick={() => openOnly(r.property.id)} wrap
          subtitle={<>
            {r.latest ? <>{yearShown(r.latest.taxYear)} {fmtMoney(r.latest.annualTaxAmount)} · {r.latest.escrowLoanId ? 'escrow' : STATUS[r.latest.status].label.toLowerCase()}</> : <span className="ios-tint">{yearName ? `No ${yearName} bill` : 'No tax bill'}</span>}
            {look && look.tone !== 'muted' && <span className={`block ${look.tone === 'bad' ? 'ios-red' : 'ios-tint'}`}>{look.text}</span>}
          </>}
          value={<span style={{ textAlign: 'right', display: 'block' }}><span className={r.state === 'owed' ? 'ios-red strong' : 'strong'}>{pay.main}</span><span style={{ display: 'block', fontSize: 12 }}>{r.state === 'owed' ? 'past due' : pay.sub}</span></span>} />
      );
    };
    const dueRow = ({ p, r }: { p: Payable; r: TaxRow }) => (
      <Row key={p.key} onClick={() => openOnly(r.property.id)} title={nameOf(r.property)} wrap
        subtitle={<>{p.due && <span className={isOwedNow(p, today, id => planned.has(id)) ? 'ios-red' : ''}>{fmtDate(p.due, 'MMM d, yyyy')} · </span>}{labelOf(p)}</>}
        value={<span className="strong">{fmtMoney(p.amount)}</span>} swipe={[{ label: 'Paid', color: 'var(--ios-green)', onClick: () => setPaying([p.key]) }]} />
    );
    return (
      <>
        {failure}
        {!loading && !blank && <div className="ios-chips" style={{ marginBottom: 20 }}>
          {tiles.map(t => (
            <button key={t.key} type="button" onClick={() => pickTile(t.key)} aria-pressed={filter === t.key} className="ios-chip" style={{ textAlign: 'left', ...(filter === t.key && t.key !== 'all' ? { outline: '1.5px solid var(--ios-tint)' } : {}) }}>
              <div className="k">{t.label}</div><div className={`v ${t.tone.includes('red') ? 'ios-red' : t.tone.includes('amber') ? 'ios-tint' : ''}`}>{t.value}</div>
            </button>
          ))}
        </div>}
        <Section footer="A PDF from the county or photos of the paper bill; Sollux reads the parcel, year, installments and due dates.">
          <Row title="Add or upload a tax bill" tinted chevron={false} onClick={() => setAdding(true)} />
          <Row title="Log a tax payment" subtitle={payNote ?? 'What you paid the county — one parcel or several'} chevron={false} onClick={() => setPaying([])} />
          <Row title="Look up all properties" subtitle={lookupNote ?? 'From the county tax sites; parcel numbers found by address'} chevron={false} onClick={() => void lookupAll()} />
          {busyIds.length > 0 && <Row title={`Stop all lookups (${busyIds.length})`} destructive chevron={false} onClick={() => void stopAll()} />}
        </Section>
        <Segmented<View> label="Show" value={view} onChange={setView} options={[{ value: 'property', label: 'By property' }, { value: 'date', label: 'By due date' }]} />
        {loading && <div className="ios-skeleton" style={{ height: 160 }} />}
        {!loading && !blank && rows.length === 0 && <div className="ios-empty"><h3>No properties</h3>Add properties first.</div>}
        {!loading && !blank && view === 'date' && (
          <>
            {pastDue.length > 0 && <Section header="Past due" footer="Swipe left on one once it is paid.">{pastDue.map(dueRow)}</Section>}
            {unpaidYears.length > 0 && <Section header="Years left unpaid — what redeems them">{unpaidYears.map(dueRow)}</Section>}
            {ahead.length > 0 && <Section header="Coming up">{ahead.map(dueRow)}</Section>}
            {!pastDue.length && !unpaidYears.length && !ahead.length && <div className="ios-empty"><h3>Nothing to pay</h3>on the bills on file.</div>}
          </>
        )}
        {!loading && !blank && view === 'property' && (
          <>
            {main.length > 0 && <Section header={filter === 'all' ? 'Properties' : tiles.find(t => t.key === filter)!.label} action={filter === 'all' ? undefined : { label: 'Show all', onClick: () => setFilter('all') }}>{main.map(phoneRow)}</Section>}
            {main.length === 0 && rest.length === 0 && <div className="ios-empty">None.</div>}
            {rest.length > 0 && (
              <Section header={yearName ? `No ${yearName} bill yet` : 'No tax bill yet'}>
                <Row title={showMissing ? 'Hide them' : `Show ${plural(rest.length, 'property', 'properties')}`} tinted chevron={false} onClick={() => setShowMissing(v => !v)} />
                {showMissing && rest.map(phoneRow)}
              </Section>
            )}
          </>
        )}
        {payDialog}
        <Sheet open={!!sheetRow} onClose={() => { setOpen(new Set()); setAddTo(null); }} title={sheetRow ? nameOf(sheetRow.property) : ''}>
          <div className="ios-form-legacy">{sheetRow && panel(sheetRow)}</div>
        </Sheet>
        <Sheet open={adding} onClose={() => setAdding(false)} title="Add a tax bill"><div className="ios-form-legacy">{addCard}</div></Sheet>
      </>
    );
  }

  const cols = 'grid grid-cols-[minmax(0,1fr)_110px_110px_170px_16px] lg:grid-cols-[minmax(0,1fr)_130px_130px_210px_16px] gap-3 items-center';
  const yearCell = (r: TaxRow, t: TaxAssessment | null, offer: string | null) => (
    <div className="text-right">
      {t ? (
        <>
          <span className="block text-sm text-white tabular-nums">{fmtMoney(t.annualTaxAmount)}</span>
          <span className={`pill ${t.escrowLoanId ? 'pill-blue' : STATUS[t.status].pill}`}>{t.escrowLoanId ? 'Escrow' : STATUS[t.status].label}</span>
          {t.hasDocument && <button onClick={e => { e.stopPropagation(); void openBill(t); }} className="text-xs text-amber-400 hover:text-amber-300 ml-1.5">Bill</button>}
        </>
      ) : offer != null ? <button onClick={e => { e.stopPropagation(); addYear(r.property.id, offer); }} className="text-xs text-amber-400/80 hover:text-amber-300">+ Add</button>
        : <span className="text-gray-700">—</span>}
    </div>
  );
  const line = (r: TaxRow) => {
    const p = r.property, isOpen = open.has(p.id), pay = toPay(r), look = lookupState(p.id);
    return (
      <div key={p.id} ref={el => { rowRefs.current[p.id] = el; }} style={{ borderTop: '1px solid rgba(255,255,255,0.05)', scrollMarginTop: 80, ...(isOpen ? { background: 'rgba(255,255,255,0.02)' } : {}) }}>
        <div onClick={() => toggle(p.id)} className={`${cols} px-4 py-2.5 cursor-pointer hover:bg-white/[0.03]`}>
          <div className="min-w-0">
            <button onClick={e => { e.stopPropagation(); toggle(p.id); }} aria-expanded={isOpen} className="text-sm text-gray-100 hover:text-white text-left font-medium">{nameOf(p)}</button>
            <span className="block text-xs text-gray-500 truncate">{[p.nickname ? p.address : null, p.city, p.apn ? `APN ${p.apn}` : null].filter(Boolean).join(' · ')}</span>
            {look && <span className={`text-xs line-clamp-2 ${TONE[look.tone]}`} title={look.text}>{look.text}</span>}
          </div>
          {yearCell(r, r.latest, years.latest?.label ?? '')}
          {yearCell(r, r.previous, null)}
          <div className="text-right">
            <span className={`block text-sm font-medium tabular-nums ${pay.tone}`}>{pay.main}</span>
            <span className="block text-xs text-gray-500">{pay.sub}</span>
          </div>
          <span className="text-gray-500 text-xs" aria-hidden>{isOpen ? '▾' : '▸'}</span>
        </div>
        {isOpen && (
          <div className="px-4 pb-5 pt-1">
            <div className="flex items-center gap-4 mb-3 text-xs">
              <Link to={`/portfolio/${p.id}?tab=Tax`} className="text-amber-400 hover:text-amber-300">Open the property</Link>
              <button onClick={() => toggle(p.id)} className="text-gray-500 hover:text-gray-300">Close</button>
            </div>
            {panel(r)}
          </div>
        )}
      </div>
    );
  };
  const dueLine = ({ p, r }: { p: Payable; r: TaxRow }) => {
    const late = isOwedNow(p, today, id => planned.has(id));
    return (
      <div key={p.key} className="flex items-center gap-3 px-4 py-2 text-sm" style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
        <span className={`w-28 shrink-0 text-xs ${late ? 'text-red-400' : 'text-gray-400'}`}>{p.due ? fmtDate(p.due, 'MMM d, yyyy') : 'Now'}</span>
        <span className="flex-1 min-w-0">
          <button onClick={() => show(r.property.id)} className="text-gray-100 hover:text-amber-300">{nameOf(r.property)}</button>
          <span className="block text-xs text-gray-500">{[labelOf(p), p.kind === 'INSTALLMENT' && p.late ? p.sub.split(' · ').find(x => x.startsWith('includes')) : p.kind === 'INSTALLMENT' ? null : p.sub].filter(Boolean).join(' · ')}</span>
        </span>
        <span className="text-white tabular-nums">{p.amount > 0 ? fmtMoney(p.amount) : '—'}</span>
        <button onClick={() => setPaying([p.key])} className="text-xs text-emerald-400 hover:text-emerald-300 w-14 text-right">✓ Paid</button>
      </div>
    );
  };
  const dueGroup = (title: string, hint: string, xs: { p: Payable; r: TaxRow }[], tone = 'text-white') => xs.length > 0 && (
    <div className="card mb-4 overflow-hidden">
      <div className="px-4 py-3 flex items-baseline justify-between gap-3">
        <span><span className="text-sm font-semibold text-white">{title}</span> <span className="text-xs text-gray-500">{hint}</span></span>
        <span className={`text-sm font-semibold tabular-nums ${tone}`}>{fmtMoney(xs.reduce((t, x) => t + x.p.amount, 0))}</span>
      </div>
      {xs.map(dueLine)}
    </div>
  );
  const seg = (on: boolean) => `px-3 py-1.5 ${on ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-white'}`;

  return (
    <div className="px-6 py-5">
      <div className="flex flex-wrap items-center justify-end gap-2 mb-3">
        {lookupNote && <span className="text-xs text-gray-400 mr-auto">{lookupNote}</span>}
        {busyIds.length > 0 && <button onClick={() => void stopAll()} className="btn text-xs">Stop all lookups ({busyIds.length})</button>}
        <button onClick={() => void lookupAll()} className="btn text-xs" title="Finds each property's parcel on its county's tax site (by address when there is no parcel number) and reads the bills">Look up all properties</button>
        <button onClick={() => setBulk(true)} className="btn text-xs" title="Bills downloaded from the county's tax site, several at once">Upload several bills</button>
        <button onClick={() => setPaying([])} className="btn text-xs" title="What you paid the county: installments, an unpaid year's plan, several parcels in one payment">Log a tax payment</button>
        <button onClick={() => setAdding(true)} className="btn btn-primary text-xs">+ Add or upload a tax bill</button>
      </div>
      {bulkUpload}
      {payDialog}
      {payBanner}
      {addCard}

      {failure}
      {!loading && !blank && <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        {tiles.map(t => (
          <button key={t.key} onClick={() => pickTile(t.key)} aria-pressed={filter === t.key} className="stat-card text-left hover:bg-white/[0.04]"
            style={filter === t.key && t.key !== 'all' ? { borderColor: 'rgba(245,166,35,0.6)' } : undefined} title={t.key === 'all' ? 'Show every property' : 'Show only these'}>
            <p className="text-xs text-gray-500">{t.label}</p>
            <p className={`text-lg font-semibold tabular-nums ${t.tone}`}>{t.value}</p>
            <p className="text-xs text-gray-500">{t.sub}</p>
          </button>
        ))}
      </div>}

      {loading ? <p className="text-sm text-gray-500">Loading…</p> : blank ? null
        : properties.length === 0 ? <EmptyState title="No properties" body="Add properties first." />
        : (
          <>
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <div className="flex rounded-lg overflow-hidden border border-white/10 text-xs">
                <button onClick={() => setView('property')} className={seg(view === 'property')}>By property</button>
                <button onClick={() => setView('date')} className={seg(view === 'date')}>By due date</button>
              </div>
              <input className="input-dark text-sm w-full sm:w-64" placeholder="Find a property or parcel" aria-label="Find a property by address, city or parcel number" value={find} onChange={e => setFind(e.target.value)} />
              {view === 'property' && (
                <select className="input-dark text-xs py-1.5" value={sort} onChange={e => { setSort(e.target.value as TaxSort); remember('sollux:tax-sort', e.target.value); }} aria-label="Order">
                  <option value="owed">What to pay first</option><option value="name">A to Z</option><option value="county">By county</option>
                </select>
              )}
              {filter !== 'all' && view === 'property' && <button onClick={() => setFilter('all')} className="text-xs text-amber-400 hover:text-amber-300">{tiles.find(t => t.key === filter)!.label} only — show all</button>}
            </div>

            {view === 'date' ? (
              <>
                {dueGroup('Past due', 'installments, with the penalty they carry', pastDue, 'text-red-400')}
                {dueGroup('Years left unpaid', 'what it takes to redeem each', unpaidYears, 'text-red-400')}
                {dueGroup('Coming up', 'in date order', ahead)}
                {!pastDue.length && !unpaidYears.length && !ahead.length && <p className="text-sm text-gray-500">Nothing to pay on the bills on file.</p>}
              </>
            ) : (
              <>
                {main.length > 0 && (
                  <div className="card overflow-hidden">
                    <div className={`${cols} px-4 py-2 text-xs text-gray-500`}>
                      <span>Property</span><span className="text-right">{years.latest?.label ?? 'Tax year'}</span><span className="text-right">{years.previous?.label ?? ''}</span><span className="text-right">To pay</span><span />
                    </div>
                    {main.map(line)}
                  </div>
                )}
                {main.length === 0 && rest.length === 0 && <p className="text-sm text-gray-500">No property matches.</p>}
                {rest.length > 0 && (
                  <div className={`card overflow-hidden ${main.length ? 'mt-4' : ''}`}>
                    <button onClick={() => setShowMissing(v => !v)} aria-expanded={showMissing} className="w-full px-4 py-3 text-left hover:bg-white/[0.03]">
                      <span className="text-sm text-gray-100 font-medium">{showMissing ? '▾' : '▸'} {plural(rest.length, 'property', 'properties')} with no {yearName || 'tax'} bill yet</span>
                      <span className="block text-xs text-gray-500 pl-4">Nothing known to pay on them. Open one to look it up on the county’s site or add its bill.</span>
                    </button>
                    {showMissing && rest.map(line)}
                  </div>
                )}
              </>
            )}
          </>
        )}
    </div>
  );
}
