import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  getTaxAssessments, readTaxBill, saveTaxAssessment, updateTaxAssessment, deleteTaxAssessment, taxBillUrl, getProperties, getLoans, getTaxDefaults, saveTaxDefault, startTaxLookupAll, getTaxLookupStatus, cancelTaxLookup, lookupNeedsConnector, getTaxPayments, TAX_LOOKUP_MAX_USD, type FilePayload, type TaxLookupStatus, type TaxPaymentRow,
} from '../../api/client';
import type { Property, TaxAssessment, TaxDefault, TaxStatus, SpecialAssessment } from '../../types';
import ParcelPanel from './ParcelPanel';
import BulkTaxUpload from './BulkTaxUpload';
import TaxPaymentDialog from './TaxPaymentDialog';
import { partKey, defaultedYear } from '../../lib/taxPayments';
import { EmptyState } from '../ui';
import TaxYearBreakdown from './TaxYearBreakdown';
import { fmtDate, todayISO } from '../../lib/date';
import { fmtMoney } from '../../lib/money';
import { filesToPayload } from '../../lib/files';
import { describeApiError } from '../../lib/apiError';
import { usePhone, Section, Row, Sheet } from '../../ios';
import { useDataRefresh } from '../../lib/dataChanged';
import { openFetched } from '../../lib/native';
import { scrollIntoRoot } from '../../lib/scrollIntoRoot';

/**
 * Property taxes for every property: which years are on file and which are
 * missing, what is due next, and each year's bill. Upload a tax bill (PDF or
 * photos) and Sollux reads the parcel, year, installments and due dates and
 * matches the property; a second bill for the same year updates it.
 *
 * With a propertyId it is that property's taxes alone — the property page's
 * Tax tab: its parcel and lookup, unpaid years, every year on file with its
 * breakdown and bill (ParcelPanel), what is due next and the same editor. That
 * tab had a form of its own with five fields, so a year read from the county's
 * bill showed none of its installments, values, charges, source or PDF there.
 *
 * Log a tax payment (TaxPaymentDialog) records what was paid to the county on
 * each parcel it paid — Due next's Paid opens it with that installment ticked.
 */

type Form = {
  id?: string; propertyId: string; taxYear: string; apn: string; taxingAuthority: string; assessedValue: string; annualTaxAmount: string;
  installment1Amount: string; installment1Due: string; installment1Paid: string; installment2Amount: string; installment2Due: string; installment2Paid: string;
  status: TaxStatus; escrowLoanId: string; notes: string;
  installment1Delinquent: string; installment2Delinquent: string; billNumber: string; landValue: string; improvementValue: string; marketValue: string;
  exemptionsValue: string; exemptionsNote: string; baseYear: string; taxRate: string; penaltiesOwed: string; balanceOwed: string; sourceUrl: string;
  specials: SpecialAssessment[];
  /** Earlier unpaid years the bill warned about, saved with it. */
  priorYears?: { taxYear: string; defaultNumber: string | null; amount: number | null; certificateHolder: string | null }[];
};
const EMPTY: Form = { propertyId: '', taxYear: '', apn: '', taxingAuthority: '', assessedValue: '', annualTaxAmount: '', installment1Amount: '', installment1Due: '', installment1Paid: '',
  installment2Amount: '', installment2Due: '', installment2Paid: '', status: 'UNPAID', escrowLoanId: '', notes: '',
  installment1Delinquent: '', installment2Delinquent: '', billNumber: '', landValue: '', improvementValue: '', marketValue: '', exemptionsValue: '',
  exemptionsNote: '', baseYear: '', taxRate: '', penaltiesOwed: '', balanceOwed: '', sourceUrl: '', specials: [] };

const STATUS: Record<TaxStatus, { label: string; pill: string }> = {
  PAID: { label: 'Paid', pill: 'pill-green' }, PARTIALLY_PAID: { label: 'Part paid', pill: 'pill-amber' },
  UNPAID: { label: 'Unpaid', pill: 'pill-gray' }, DELINQUENT: { label: 'Delinquent', pill: 'pill-red' },
};
const d10 = (v?: string | null) => (v ? String(v).slice(0, 10) : '');
const s = (v: unknown) => (v == null ? '' : String(v));
const numOrNull = (v: string) => (v === '' ? null : Number(v));
const input = 'input-dark text-sm w-full';
const label = 'text-xs text-gray-500 block mb-1';

/** "2026-2027", "2026-27" and "2026" sort together by their first year. */
const yearKey = (y: string) => Number((y.match(/\d{4}/) ?? ['0'])[0]);

export default function PropertyTaxes({ propertyId }: { propertyId?: string } = {}) {
  const [taxes, setTaxes] = useState<TaxAssessment[]>([]);
  const [defaults, setDefaults] = useState<TaxDefault[]>([]);
  const [parcel, setParcel] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [properties, setProperties] = useState<Property[]>([]);
  // Every property, for names on a receipt that pays one off this page.
  const [allProps, setAllProps] = useState<Property[]>([]);
  const [payments, setPayments] = useState<TaxPaymentRow[]>([]);
  // Log a tax payment, open with these items ticked; null: closed.
  const [paying, setPaying] = useState<string[] | null>(null);
  const [payNote, setPayNote] = useState<string | null>(null);
  const [loans, setLoans] = useState<{ id: string; lender: string; propertyId?: string | null }[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<Form | null>(null);
  const [pages, setPages] = useState<FilePayload[]>([]);
  const [reading, setReading] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const scoped = !!propertyId;
  // The property page lays a phone out with the computer's view (ios-embedded).
  const phone = usePhone() && !scoped;
  const formRef = useRef<HTMLDivElement>(null);

  // Reloads after an edit update in place; only the first load shows 'Loading…'.
  async function load() {
    try {
      const only = scoped ? { propertyId } : undefined;
      const [t, p, l, d, pay] = await Promise.all([getTaxAssessments(only), getProperties(), getLoans({ isActive: true }).catch(() => []), getTaxDefaults(only).catch(() => []), getTaxPayments(only).catch(() => [])]);
      setTaxes(t); setProperties(scoped ? p.filter(x => x.id === propertyId) : p); setAllProps(p); setLoans(l as any); setDefaults(d); setPayments(pay);
    } finally { setLoading(false); }
  }
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [propertyId]);
  useDataRefresh(load);
  // On the property's tab the editor sits above the years it is opened from.
  const formKey = form ? (form.id ?? 'new') : null;
  useEffect(() => { if (scoped && formKey) scrollIntoRoot(formRef.current); }, [scoped, formKey]);

  // The three newest tax years on file are the grid's columns.
  const years = useMemo(() => [...new Set(taxes.map(t => t.taxYear))].sort((a, b) => yearKey(b) - yearKey(a) || b.localeCompare(a)).slice(0, 3), [taxes]);
  const byProp = useMemo(() => {
    const m = new Map<string, Map<string, TaxAssessment>>();
    for (const t of taxes) {
      if (!m.has(t.propertyId)) m.set(t.propertyId, new Map());
      m.get(t.propertyId)!.set(t.taxYear, t);
    }
    return m;
  }, [taxes]);

  const today = todayISO();
  const upcoming = useMemo(() => {
    const out: { t: TaxAssessment; n: 1 | 2; due: string; amount: number | null }[] = [];
    for (const t of taxes) {
      if (t.status === 'PAID' || t.escrowLoanId) continue;
      if (t.installment1Due && !t.installment1Paid) out.push({ t, n: 1, due: d10(t.installment1Due), amount: t.installment1Amount != null ? Number(t.installment1Amount) : null });
      if (t.installment2Due && !t.installment2Paid) out.push({ t, n: 2, due: d10(t.installment2Due), amount: t.installment2Amount != null ? Number(t.installment2Amount) : null });
    }
    return out.sort((a, b) => a.due.localeCompare(b.due));
  }, [taxes]);
  const overdue = upcoming.filter(u => u.due < today);
  const latestYear = years[0];
  const missingLatest = latestYear ? properties.filter(p => !byProp.get(p.id)?.has(latestYear)) : [];
  const annualTotal = latestYear ? taxes.filter(t => t.taxYear === latestYear).reduce((sum, t) => sum + Number(t.annualTaxAmount ?? 0), 0) : 0;

  function startNew(propertyId = '', taxYear = '') {
    const apn = properties.find(p => p.id === propertyId)?.apn ?? '';
    setForm({ ...EMPTY, propertyId, taxYear, apn }); setPages([]); setNote(null); setError(null); setMore(false);
  }
  function startEdit(t: TaxAssessment) {
    setForm({
      id: t.id, propertyId: t.propertyId, taxYear: t.taxYear, apn: s(t.apn), taxingAuthority: s(t.taxingAuthority), assessedValue: s(t.assessedValue),
      annualTaxAmount: s(t.annualTaxAmount), installment1Amount: s(t.installment1Amount), installment1Due: d10(t.installment1Due), installment1Paid: d10(t.installment1Paid),
      installment2Amount: s(t.installment2Amount), installment2Due: d10(t.installment2Due), installment2Paid: d10(t.installment2Paid),
      status: t.status, escrowLoanId: s(t.escrowLoanId), notes: s(t.notes),
      installment1Delinquent: d10(t.installment1Delinquent), installment2Delinquent: d10(t.installment2Delinquent), billNumber: s(t.billNumber),
      landValue: s(t.landValue), improvementValue: s(t.improvementValue), marketValue: s(t.marketValue), exemptionsValue: s(t.exemptionsValue),
      exemptionsNote: s(t.exemptionsNote), baseYear: s(t.baseYear), taxRate: s(t.taxRate), penaltiesOwed: s(t.penaltiesOwed), balanceOwed: s(t.balanceOwed),
      sourceUrl: s(t.sourceUrl), specials: t.specialAssessments ?? [],
    });
    setPages([]); setNote(null); setError(null); setMore(false);
  }
  const setF = (p: Partial<Form>) => setForm(f => (f ? { ...f, ...p } : f));

  async function autofill() {
    if (!form || !pages.length) return;
    setReading(true); setError(null); setNote(null);
    try {
      const { fields: f, match } = await readTaxBill(pages);
      setForm(prev => prev && ({
        ...prev,
        propertyId: prev.propertyId || (match?.propertyId ?? ''), taxYear: f.taxYear ?? prev.taxYear, apn: f.apn ?? '', taxingAuthority: f.taxingAuthority ?? '',
        assessedValue: s(f.assessedValue), annualTaxAmount: s(f.annualTaxAmount), installment1Amount: s(f.installment1Amount), installment1Due: f.installment1Due ?? '',
        installment1Paid: f.installment1Paid ?? '', installment2Amount: s(f.installment2Amount), installment2Due: f.installment2Due ?? '', installment2Paid: f.installment2Paid ?? '',
        status: f.status ?? 'UNPAID', notes: f.notes ?? prev.notes,
        installment1Delinquent: f.installment1Delinquent ?? '', installment2Delinquent: f.installment2Delinquent ?? '', billNumber: s(f.billNumber),
        landValue: s(f.landValue), improvementValue: s(f.improvementValue), marketValue: s(f.marketValue), exemptionsValue: s(f.exemptionsValue),
        exemptionsNote: s(f.exemptionsNote), baseYear: s(f.baseYear), taxRate: s(f.taxRate), penaltiesOwed: s(f.penaltiesOwed), balanceOwed: s(f.balanceOwed),
        specials: Array.isArray(f.specialAssessments) ? f.specialAssessments : prev.specials,
        priorYears: Array.isArray(f.priorYearsDelinquent) ? f.priorYearsDelinquent : undefined,
      }));
      setMore(true);
      setNote(match?.propertyId
        ? `Matched ${match.propertyName}${f.propertyAddress ? ` from ${f.propertyAddress}` : ''}. Check the figures, then save.`
        : `${f.propertyAddress ? `No property matched "${f.propertyAddress}" — pick it below. ` : ''}Check the figures, then save.`);
    } catch (e) { setError(describeApiError(e, 'Could not read the tax bill.')); }
    finally { setReading(false); }
  }

  async function save() {
    if (!form) return;
    if (!form.propertyId || !form.taxYear.trim() || !(Number(form.annualTaxAmount) > 0)) { setError('Property, tax year and the annual tax are needed.'); return; }
    setSaving(true); setError(null);
    const body: Record<string, any> = {
      propertyId: form.propertyId, taxYear: form.taxYear.trim(), apn: form.apn || null, taxingAuthority: form.taxingAuthority || null,
      assessedValue: numOrNull(form.assessedValue), annualTaxAmount: Number(form.annualTaxAmount),
      installment1Amount: numOrNull(form.installment1Amount), installment1Due: form.installment1Due || null, installment1Paid: form.installment1Paid || null,
      installment2Amount: numOrNull(form.installment2Amount), installment2Due: form.installment2Due || null, installment2Paid: form.installment2Paid || null,
      status: form.status, escrowLoanId: form.escrowLoanId || null, notes: form.notes || null,
      installment1Delinquent: form.installment1Delinquent || null, installment2Delinquent: form.installment2Delinquent || null, billNumber: form.billNumber || null,
      landValue: numOrNull(form.landValue), improvementValue: numOrNull(form.improvementValue), marketValue: numOrNull(form.marketValue),
      exemptionsValue: numOrNull(form.exemptionsValue), exemptionsNote: form.exemptionsNote || null, baseYear: form.baseYear || null, taxRate: numOrNull(form.taxRate),
      penaltiesOwed: numOrNull(form.penaltiesOwed), balanceOwed: numOrNull(form.balanceOwed), sourceUrl: /^https?:\/\//.test(form.sourceUrl) ? form.sourceUrl : null,
      specialAssessments: form.specials.filter(a => a.name.trim() && Number.isFinite(Number(a.amount))).map(a => ({ ...a, amount: Number(a.amount) })),
      ...(pages.length ? { file: pages[0] } : {}),
    };
    try {
      if (form.id) await updateTaxAssessment(form.id, body as any); else await saveTaxAssessment(body);
      // Earlier unpaid years the bill named go on file, unless already there.
      for (const y of form.priorYears ?? []) {
        if (defaultedYear({ propertyId: form.propertyId, taxYear: y.taxYear }, defaults)) continue;
        await saveTaxDefault({ propertyId: form.propertyId, taxYear: y.taxYear, defaultNumber: y.defaultNumber, amountToRedeem: y.amount, certificateHolder: y.certificateHolder }).catch(() => null);
      }
      setForm(null); setPages([]); await load();
    } catch (e) { setError(describeApiError(e, 'Could not save.')); }
    finally { setSaving(false); }
  }

  // Paid: Log a tax payment with that installment ticked, so what was paid, from where and its confirmation are kept.
  const markPaid = (t: TaxAssessment, n: 1 | 2) =>
    setPaying([partKey({ kind: 'INSTALLMENT', taxAssessmentId: t.id, installment: n, taxDefaultId: null, propertyId: t.propertyId, taxYear: t.taxYear })]);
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
  async function openBill(t: TaxAssessment) {
    await openFetched(() => taxBillUrl(t.id));
  }

  const [lookupNote, setLookupNote] = useState<string | null>(null);
  const [bulk, setBulk] = useState(false);
  // Where each property's county lookup stands, polled while any is under way.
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
  // Where a property's county lookup stands, in words and a tone — the same on the computer's table and the phone's list,
  // which showed nothing: a lookup started on the phone looked as if it had not started.
  const lookupState = (id: string): { text: string; tone: 'muted' | 'busy' | 'bad' | 'good' } | null => {
    const st = lookups[id];
    if (!st) return null;
    if (stalled(st)) return { text: 'Lookup stalled — start it again', tone: 'busy' };
    if (st.status === 'queued') return { text: st.note ?? 'Lookup in line — those that need a browser run one at a time', tone: 'muted' };
    if (st.status === 'waiting') return { text: `Waits for the first lookup (${st.firstId ? propName(st.firstId) : 'another property'}) to work`, tone: 'muted' };
    if (st.status === 'running') return { text: `Looking up… ${st.progress ?? ''}`.trim(), tone: 'busy' };
    if (st.status === 'cancelled') return { text: st.note ?? 'Lookup cancelled', tone: 'muted' };
    if (st.status === 'choose') return { text: 'Several possible parcels — open Parcel to pick one', tone: 'busy' };
    const spent = st.costUsd != null ? ` · ${fmtMoney(st.costUsd)} of AI` : '';
    if (st.status === 'failed') return { text: `Lookup failed: ${st.note ?? ''}${spent}`, tone: 'bad' };
    return { text: `Looked up ${fmtDate(st.at)}${st.added ? ` · ${st.added} new year${st.added === 1 ? '' : 's'}` : ''}${st.bills ? ` · ${st.bills} bill PDF${st.bills === 1 ? '' : 's'} saved` : ''}${spent}`, tone: 'good' };
  };
  const TONE = { muted: 'text-gray-500', busy: 'text-amber-300', bad: 'text-red-400', good: 'text-emerald-500' } as const;
  const lookupLine = (id: string) => {
    const l = lookupState(id);
    return l ? <span className={`block text-xs whitespace-normal max-w-md ${TONE[l.tone]}`}>{l.text}</span> : null;
  };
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
  const propName = (id: string) => { const p = properties.find(x => x.id === id); return p ? (p.nickname || p.address) : '—'; };
  const removeRecord = async () => { if (form?.id && confirm('Delete this tax record?')) { await deleteTaxAssessment(form.id); setForm(null); await load(); } };

  // The record's fields and the bill reader; inline on a desktop, in a sheet on a phone.
  const formYear = form?.id ? taxes.find(t => t.id === form.id) : undefined;
  const formBody = form && (
    <>
      {formYear && <TaxYearBreakdown t={formYear} onOpenBill={() => void openBill(formYear)} payments={payments} />}
      <div className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px dashed rgba(255,255,255,0.1)' }}>
        <p className="text-xs text-gray-400 mb-2">Add the tax bill — a PDF from the county site, or photos of the paper bill — and let Sollux fill the record in.</p>
        <div className="flex items-center gap-2 flex-wrap">
          <label className="btn text-xs cursor-pointer">Add bill
            <input type="file" accept="application/pdf,image/*" multiple className="hidden" onChange={async e => { const f = await filesToPayload(e.target.files); setPages(p => [...p, ...f]); e.target.value = ''; }} />
          </label>
          {pages.map((p, i) => <span key={i} className="text-xs text-gray-400 px-2 py-1 rounded" style={{ background: 'rgba(255,255,255,0.05)' }}>{p.name} <button onClick={() => setPages(ps => ps.filter((_, j) => j !== i))} className="text-gray-600 hover:text-red-400 ml-1">✕</button></span>)}
          {pages.length > 0 && <button onClick={autofill} disabled={reading} className="btn btn-primary text-xs disabled:opacity-50">{reading ? 'Reading…' : 'Fill in from bill'}</button>}
        </div>
        {note && <p className="text-xs text-emerald-400 mt-2">{note}</p>}
        {pages.length > 1 && <p className="text-xs text-gray-600 mt-1">All pages are read; the first file is kept as the bill on file.</p>}
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="col-span-2">
          <span className={label}>Property</span>
          <select className={`${input} disabled:opacity-60`} value={form.propertyId} disabled={scoped} onChange={e => setF({ propertyId: e.target.value })}>
            <option value="">— Pick —</option>
            {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}{p.city ? `, ${p.city}` : ''}{p.state ? ` ${p.state}` : ''}</option>)}
          </select>
        </div>
        <div><span className={label}>Tax year</span><input className={input} value={form.taxYear} onChange={e => setF({ taxYear: e.target.value })} placeholder="2026-2027" /></div>
        <div><span className={label}>APN / parcel</span><input className={input} value={form.apn} onChange={e => setF({ apn: e.target.value })} /></div>
        <div className="col-span-2"><span className={label}>Taxing authority</span><input className={input} value={form.taxingAuthority} onChange={e => setF({ taxingAuthority: e.target.value })} placeholder="San Diego County Treasurer-Tax Collector" /></div>
        <div><span className={label}>Assessed value</span><input type="number" step="0.01" className={input} value={form.assessedValue} onChange={e => setF({ assessedValue: e.target.value })} /></div>
        <div><span className={label}>Annual tax</span><input type="number" step="0.01" className={input} value={form.annualTaxAmount} onChange={e => setF({ annualTaxAmount: e.target.value })} /></div>
        <div><span className={label}>1st installment</span><input type="number" step="0.01" className={input} value={form.installment1Amount} onChange={e => setF({ installment1Amount: e.target.value })} /></div>
        <div><span className={label}>Due</span><input type="date" className={input} value={form.installment1Due} onChange={e => setF({ installment1Due: e.target.value })} /></div>
        <div><span className={label}>Paid on</span><input type="date" className={input} value={form.installment1Paid} onChange={e => setF({ installment1Paid: e.target.value })} /></div>
        <div />
        <div><span className={label}>2nd installment</span><input type="number" step="0.01" className={input} value={form.installment2Amount} onChange={e => setF({ installment2Amount: e.target.value })} /></div>
        <div><span className={label}>Due</span><input type="date" className={input} value={form.installment2Due} onChange={e => setF({ installment2Due: e.target.value })} /></div>
        <div><span className={label}>Paid on</span><input type="date" className={input} value={form.installment2Paid} onChange={e => setF({ installment2Paid: e.target.value })} /></div>
        <div><span className={label}>Status</span><select className={input} value={form.status} onChange={e => setF({ status: e.target.value as TaxStatus })}>{(Object.keys(STATUS) as TaxStatus[]).map(k => <option key={k} value={k}>{STATUS[k].label}</option>)}</select></div>
        <div className="col-span-2">
          <span className={label}>Paid by lender escrow?</span>
          <select className={input} value={form.escrowLoanId} onChange={e => setF({ escrowLoanId: e.target.value })}>
            <option value="">No — I pay it</option>
            {loans.filter(l => !form.propertyId || !l.propertyId || l.propertyId === form.propertyId).map(l => <option key={l.id} value={l.id}>Yes — {l.lender}</option>)}
          </select>
        </div>
        <div className="col-span-2"><span className={label}>Notes</span><input className={input} value={form.notes} onChange={e => setF({ notes: e.target.value })} /></div>
      </div>
      <button type="button" onClick={() => setMore(m => !m)} className="text-xs text-gray-400 hover:text-white">{more ? '− Fewer details' : '+ Values, delinquency dates, special assessments'}</button>
      {more && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div><span className={label}>1st delinquent after</span><input type="date" className={input} value={form.installment1Delinquent} onChange={e => setF({ installment1Delinquent: e.target.value })} /></div>
          <div><span className={label}>2nd delinquent after</span><input type="date" className={input} value={form.installment2Delinquent} onChange={e => setF({ installment2Delinquent: e.target.value })} /></div>
          <div><span className={label}>Bill number</span><input className={input} value={form.billNumber} onChange={e => setF({ billNumber: e.target.value })} /></div>
          <div><span className={label}>Tax rate %</span><input type="number" step="0.00001" className={input} value={form.taxRate} onChange={e => setF({ taxRate: e.target.value })} /></div>
          <div><span className={label}>Land value</span><input type="number" step="0.01" className={input} value={form.landValue} onChange={e => setF({ landValue: e.target.value })} /></div>
          <div><span className={label}>Improvements</span><input type="number" step="0.01" className={input} value={form.improvementValue} onChange={e => setF({ improvementValue: e.target.value })} /></div>
          <div><span className={label}>Market (just) value</span><input type="number" step="0.01" className={input} value={form.marketValue} onChange={e => setF({ marketValue: e.target.value })} /></div>
          <div><span className={label}>Exemptions</span><input type="number" step="0.01" className={input} value={form.exemptionsValue} onChange={e => setF({ exemptionsValue: e.target.value })} /></div>
          <div><span className={label}>Which exemptions</span><input className={input} value={form.exemptionsNote} onChange={e => setF({ exemptionsNote: e.target.value })} placeholder="Homeowners" /></div>
          <div><span className={label}>Base year</span><input className={input} value={form.baseYear} onChange={e => setF({ baseYear: e.target.value })} placeholder="2019" /></div>
          <div><span className={label}>Penalties owed</span><input type="number" step="0.01" className={input} value={form.penaltiesOwed} onChange={e => setF({ penaltiesOwed: e.target.value })} /></div>
          <div><span className={label}>Balance owed</span><input type="number" step="0.01" className={input} value={form.balanceOwed} onChange={e => setF({ balanceOwed: e.target.value })} /></div>
          <div className="col-span-2 md:col-span-4"><span className={label}>County page</span><input className={input} value={form.sourceUrl} onChange={e => setF({ sourceUrl: e.target.value })} placeholder="https://" /></div>
          <div className="col-span-2 md:col-span-4">
            <span className={label}>Special assessments &amp; direct charges</span>
            <div className="space-y-1.5">
              {form.specials.map((a, i) => (
                <div key={i} className="flex gap-2 items-center">
                  <input className={input} value={a.name} onChange={e => setF({ specials: form.specials.map((x, j) => j === i ? { ...x, name: e.target.value } : x) })} placeholder="CFD 2004-1 (Mello-Roos)" />
                  <input type="number" step="0.01" className="input-dark text-sm w-32" value={String(a.amount ?? '')} onChange={e => setF({ specials: form.specials.map((x, j) => j === i ? { ...x, amount: e.target.value as any } : x) })} />
                  <label className="text-xs text-gray-400 flex items-center gap-1 whitespace-nowrap"><input type="checkbox" checked={!!a.cfd} onChange={e => setF({ specials: form.specials.map((x, j) => j === i ? { ...x, cfd: e.target.checked } : x) })} />Mello-Roos</label>
                  <button type="button" onClick={() => setF({ specials: form.specials.filter((_, j) => j !== i) })} className="text-gray-600 hover:text-red-400 text-xs">✕</button>
                </div>
              ))}
              <button type="button" onClick={() => setF({ specials: [...form.specials, { name: '', amount: 0 }] })} className="text-xs text-amber-400 hover:text-amber-300">+ Add a charge</button>
            </div>
          </div>
          {form.priorYears?.length ? <p className="col-span-2 md:col-span-4 text-xs text-amber-300">The bill names earlier unpaid years ({form.priorYears.map(y => y.taxYear).join(', ')}); they are added under the property's unpaid years when you save.</p> : null}
        </div>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}
    </>
  );

  const openDefaults = defaults.filter(d => d.status === 'OPEN' || d.status === 'PLAN');
  const parcelProp = parcel ? properties.find(p => p.id === parcel) : null;
  const panel = parcelProp && (
    <ParcelPanel key={parcelProp.id} property={parcelProp} taxes={taxes.filter(t => t.propertyId === parcelProp.id)} defaults={defaults.filter(d => d.propertyId === parcelProp.id)}
      payments={payments.filter(x => x.propertyId === parcelProp.id)} onLogPayment={() => setPaying([])} onChanged={load} onEditYear={t => { setParcel(null); startEdit(t); }} onAddYear={y => { setParcel(null); startNew(parcelProp.id, y ?? ''); }} />
  );

  const formCard = form && (
    <div ref={formRef} className="card p-4 mb-5 space-y-3" style={{ scrollMarginTop: 150 }}>
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-white">{form.id ? 'Edit tax record' : 'New tax record'}</p>
        <button onClick={() => setForm(null)} className="text-xs text-gray-500 hover:text-gray-300">Cancel</button>
      </div>
      {formBody}
      <div className="flex justify-end gap-2">
        {form.id && <button onClick={() => void removeRecord()} className="text-xs text-red-400 hover:text-red-300 mr-auto">Delete</button>}
        <button onClick={() => setForm(null)} className="btn text-xs">Cancel</button>
        <button onClick={save} disabled={saving} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </div>
  );
  const dueNext = upcoming.length > 0 && (
    <div className="card p-4 mb-5">
      <p className="section-label">Due next</p>
      <div className="space-y-1.5">
        {upcoming.slice(0, 8).map((u, i) => (
          <div key={i} className="flex items-center gap-3 text-sm">
            <span className={`w-28 text-xs ${u.due < today ? 'text-red-400' : 'text-gray-300'}`}>{fmtDate(u.due, 'MMM d, yyyy')}</span>
            <span className="flex-1 text-gray-300">{scoped ? null : <>{propName(u.t.propertyId)} </>}<span className={scoped ? 'text-gray-300' : 'text-gray-500'}>{scoped ? '' : '· '}{u.t.taxYear} · {u.n === 1 ? '1st' : '2nd'} installment</span></span>
            <span className="text-white w-28 text-right">{u.amount != null ? fmtMoney(u.amount) : '—'}</span>
            <button onClick={() => markPaid(u.t, u.n)} className="text-xs text-emerald-400 hover:text-emerald-300 w-20 text-right">✓ Paid</button>
          </div>
        ))}
      </div>
    </div>
  );

  // One property's taxes: the property page's Tax tab.
  if (scoped) {
    const prop = properties[0];
    return (
      <div>
        <div className="flex flex-wrap items-center justify-end gap-2 mb-3">
          <Link to="/taxes" className="text-xs text-gray-500 hover:text-gray-300 mr-auto">All properties' taxes →</Link>
          <button onClick={() => setBulk(true)} className="btn text-xs" title="Bills downloaded from the county's tax site, several at once">Upload several bills</button>
          <button onClick={() => setPaying([])} className="btn text-xs" title="What you paid the county: an installment, an unpaid year's plan, or several parcels in one payment">Log a tax payment</button>
          <button onClick={() => startNew(propertyId)} className="btn btn-primary text-xs">+ Add or upload a tax bill</button>
        </div>
        {bulk && <BulkTaxUpload properties={properties} onClose={() => setBulk(false)} onDone={() => { setBulk(false); void load(); }} />}
        {payDialog}
        {payBanner}
        {formCard}
        {dueNext}
        {loading ? <p className="text-sm text-gray-500">Loading…</p>
          : prop ? <ParcelPanel key={prop.id} property={prop} taxes={taxes} defaults={defaults} payments={payments} onLogPayment={() => setPaying([])} onChanged={load} showHistory
              onEditYear={t => startEdit(t)} onAddYear={y => startNew(prop.id, y ?? '')} onOpenBill={t => void openBill(t)} />
          : <EmptyState title="Property not found" body="It may have been deleted." />}
      </div>
    );
  }

  if (phone) return (
    <>
      <div className="ios-chips" style={{ marginBottom: 20 }}>
        <div className="ios-chip"><div className="k">{latestYear ? `${latestYear} total` : 'Annual total'}</div><div className="v">{fmtMoney(annualTotal)}</div></div>
        <div className="ios-chip"><div className="k">Installments left</div><div className="v">{upcoming.length}</div></div>
        <div className="ios-chip"><div className="k">Past due</div><div className={`v ${overdue.length ? 'ios-red' : ''}`}>{overdue.length}</div></div>
        <div className="ios-chip"><div className="k">Unpaid years</div><div className={`v ${openDefaults.length ? 'ios-red' : ''}`}>{openDefaults.length}</div></div>
        <div className="ios-chip"><div className="k">Missing {latestYear ?? 'bills'}</div><div className={`v ${missingLatest.length ? 'ios-tint' : ''}`}>{latestYear ? `${missingLatest.length} of ${properties.length}` : properties.length}</div></div>
      </div>
      <Section footer="A PDF from the county or photos of the paper bill; Sollux reads the parcel, year, installments and due dates.">
        <Row title="Add or upload a tax bill" tinted chevron={false} onClick={() => startNew()} />
        <Row title="Log a tax payment" subtitle={payNote ?? 'What you paid the county — one parcel or several'} chevron={false} onClick={() => setPaying([])} />
        <Row title="Look up all properties" subtitle={lookupNote ?? 'From the county tax sites; parcel numbers found by address'} chevron={false} onClick={() => void lookupAll()} />
        {busyIds.length > 0 && <Row title={`Stop all lookups (${busyIds.length})`} destructive chevron={false} onClick={() => void cancelTaxLookup().then(async () => setLookups(await getTaxLookupStatus()))} />}
      </Section>
      {upcoming.length > 0 && (
        <Section header="Due next" footer="Swipe left on an installment once it is paid.">
          {upcoming.slice(0, 8).map((u, i) => (
            <Row key={i} onClick={() => startEdit(u.t)} title={propName(u.t.propertyId)}
              subtitle={<><span className={u.due < today ? 'ios-red' : ''}>{fmtDate(u.due, 'MMM d, yyyy')}</span> · {u.t.taxYear} · {u.n === 1 ? '1st' : '2nd'} installment</>}
              value={<span className="strong">{u.amount != null ? fmtMoney(u.amount) : '—'}</span>}
              swipe={[{ label: 'Paid', color: 'var(--ios-green)', onClick: () => void markPaid(u.t, u.n) }]} />
          ))}
        </Section>
      )}
      {loading && <div className="ios-skeleton" style={{ height: 160 }} />}
      {!loading && properties.length === 0 && <div className="ios-empty"><h3>No properties</h3>Add properties first.</div>}
      {!loading && properties.map(p => (
        <Section key={p.id} header={p.nickname || p.address} action={{ label: 'Add year', onClick: () => startNew(p.id) }}>
          <Row title="Parcel & unpaid years" subtitle={[p.apn ? `APN ${p.apn}` : 'No parcel number yet', openDefaults.some(d => d.propertyId === p.id) ? `${openDefaults.filter(d => d.propertyId === p.id).length} unpaid` : null].filter(Boolean).join(' · ')} onClick={() => setParcel(p.id)} />
          {lookupState(p.id) && (
            <Row title="County lookup" onClick={() => setParcel(p.id)}
              subtitle={<span className={lookupState(p.id)!.tone === 'bad' ? 'ios-red' : lookupState(p.id)!.tone === 'good' ? 'ios-green' : lookupState(p.id)!.tone === 'busy' ? 'ios-tint' : ''}>{lookupState(p.id)!.text}</span>} />
          )}
          {years.length === 0 && <Row title="Nothing on file" chevron={false} />}
          {years.map(y => {
            const t = byProp.get(p.id)?.get(y);
            if (!t) return <Row key={y} title={y} tinted subtitle="Not on file — add it" onClick={() => startNew(p.id, y)} />;
            return (
              <Row key={y} title={y} onClick={() => startEdit(t)}
                subtitle={<span className={t.escrowLoanId ? '' : t.status === 'PAID' ? 'ios-green' : t.status === 'DELINQUENT' ? 'ios-red' : t.status === 'PARTIALLY_PAID' ? 'ios-tint' : ''}>{t.escrowLoanId ? 'Paid by escrow' : STATUS[t.status].label}</span>}
                value={<span className="strong">{fmtMoney(t.annualTaxAmount)}</span>} />
            );
          })}
        </Section>
      ))}
      {payDialog}
      <Sheet open={!!parcelProp} onClose={() => setParcel(null)} title={parcelProp ? (parcelProp.nickname || parcelProp.address) : ''}>
        <div className="ios-form-legacy">{panel}</div>
      </Sheet>
      <Sheet open={!!form} onClose={() => setForm(null)} title={form?.id ? 'Tax record' : 'New tax record'}
        right={{ label: 'Save', onClick: () => void save(), busy: saving }}>
        <div className="ios-form-legacy">{formBody}</div>
        {form?.id && (
          <Section>
            {taxes.find(t => t.id === form.id)?.hasDocument && <Row title="View the bill" onClick={() => void openBill(taxes.find(t => t.id === form.id)!)} />}
            <Row title="Delete record" destructive chevron={false} onClick={() => void removeRecord()} />
          </Section>
        )}
      </Sheet>
    </>
  );

  return (
    <div>
      <div className="px-6 py-5">
        <div className="flex flex-wrap items-center justify-end gap-2 mb-3">
          {lookupNote && <span className="text-xs text-gray-400 mr-auto">{lookupNote}</span>}
          {busyIds.length > 0 && (
            <button onClick={async () => { const r = await cancelTaxLookup().catch(() => null); setLookupNote(r ? `Stopped ${r.cancelled} lookup${r.cancelled === 1 ? '' : 's'}.` : 'Could not stop the lookups.'); setLookups(await getTaxLookupStatus().catch(() => lookups)); }} className="btn text-xs">Stop all lookups ({busyIds.length})</button>
          )}
          <button onClick={() => void lookupAll()} className="btn text-xs" title="Finds each property's parcel on its county's tax site (by address when there is no parcel number) and reads the bills">Look up all properties</button>
          <button onClick={() => setBulk(true)} className="btn text-xs" title="Bills downloaded from the county's tax site, several at once">Upload several bills</button>
          <button onClick={() => setPaying([])} className="btn text-xs" title="What you paid the county: installments, an unpaid year's plan, several parcels in one payment">Log a tax payment</button>
          <button onClick={() => startNew()} className="btn btn-primary text-xs">+ Add or upload a tax bill</button>
        </div>
        {bulk && <BulkTaxUpload properties={properties} onClose={() => setBulk(false)} onDone={() => { setBulk(false); void load(); }} />}
        {payDialog}
        {payBanner}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
          <div className="stat-card"><p className="text-xs text-gray-500">{latestYear ? `${latestYear} total` : 'Annual total'}</p><p className="text-lg font-semibold text-white">{fmtMoney(annualTotal)}</p></div>
          <div className="stat-card"><p className="text-xs text-gray-500">Installments still to pay</p><p className="text-lg font-semibold text-white">{upcoming.length}</p></div>
          <div className="stat-card"><p className="text-xs text-gray-500">Past due</p><p className={`text-lg font-semibold ${overdue.length ? 'text-red-400' : 'text-white'}`}>{overdue.length}{openDefaults.length ? <span className="text-xs text-red-400 font-normal ml-2">+ {openDefaults.length} unpaid year{openDefaults.length === 1 ? '' : 's'}</span> : null}</p></div>
          <div className="stat-card"><p className="text-xs text-gray-500">Missing {latestYear ?? 'bills'}</p><p className={`text-lg font-semibold ${missingLatest.length ? 'text-amber-400' : 'text-white'}`}>{latestYear ? `${missingLatest.length} of ${properties.length}` : properties.length}</p></div>
        </div>

        {parcelProp && (
          <div className="card p-4 mb-5">
            <div className="flex items-center justify-between mb-3">
              <p className="text-sm font-semibold text-white">{parcelProp.nickname || parcelProp.address}</p>
              <button onClick={() => setParcel(null)} className="text-xs text-gray-500 hover:text-gray-300">Close</button>
            </div>
            {panel}
          </div>
        )}

        {formCard}
        {dueNext}

        {loading ? <p className="text-sm text-gray-500">Loading…</p>
          : properties.length === 0 ? <EmptyState title="No properties" body="Add properties first." />
          : (
            <div className="card overflow-x-auto">
              <table className="table-base">
                <thead>
                  <tr>
                    <th className="pl-4">Property</th>
                    {years.length === 0 && <th>Tax year</th>}
                    {years.map(y => <th key={y} className="text-right">{y}</th>)}
                    <th className="pr-4"></th>
                  </tr>
                </thead>
                <tbody>
                  {properties.map(p => (
                    <tr key={p.id}>
                      <td className="pl-4">
                        <Link to={`/portfolio/${p.id}`} className="text-gray-200 hover:text-white">{p.nickname || p.address}</Link>
                        <span className="block text-xs text-gray-600">{[p.city, p.state].filter(Boolean).join(', ')}{p.apn ? ` · APN ${p.apn}` : ''}</span>
                        {lookupLine(p.id)}
                        <button onClick={() => setParcel(parcel === p.id ? null : p.id)} className="text-xs text-amber-400/80 hover:text-amber-300">
                          Parcel{openDefaults.some(d => d.propertyId === p.id) ? <span className="text-red-400"> · {openDefaults.filter(d => d.propertyId === p.id).length} unpaid</span> : ''}
                        </button>
                      </td>
                      {years.length === 0 && <td className="text-xs text-gray-600">Nothing on file</td>}
                      {years.map(y => {
                        const t = byProp.get(p.id)?.get(y);
                        if (!t) return <td key={y} className="text-right"><button onClick={() => startNew(p.id, y)} className="text-xs text-amber-400/80 hover:text-amber-300">+ Add</button></td>;
                        return (
                          <td key={y} className="text-right">
                            <button onClick={() => startEdit(t)} className="text-right">
                              <span className="block text-white">{fmtMoney(t.annualTaxAmount)}</span>
                              <span className={`pill ${t.escrowLoanId ? 'pill-blue' : STATUS[t.status].pill}`}>{t.escrowLoanId ? 'Escrow' : STATUS[t.status].label}</span>
                            </button>
                            {t.hasDocument && <button onClick={() => openBill(t)} className="block ml-auto text-xs text-amber-400 hover:text-amber-300 mt-0.5">Bill</button>}
                          </td>
                        );
                      })}
                      <td className="pr-4 text-right"><button onClick={() => startNew(p.id)} className="text-xs text-gray-500 hover:text-gray-300">+ Year</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>
    </div>
  );
}
