import { useState } from 'react';
import { readTaxBill, saveTaxAssessment, updateTaxAssessment, deleteTaxAssessment, saveTaxDefault, taxBillUrl, type FilePayload, type TaxPaymentRow } from '../../api/client';
import type { Property, TaxAssessment, TaxDefault, TaxStatus, SpecialAssessment } from '../../types';
import TaxYearBreakdown from './TaxYearBreakdown';
import { defaultedYear } from '../../lib/taxPayments';
import { yearShown } from '../../lib/taxBoard';
import { filesToPayload } from '../../lib/files';
import { describeApiError } from '../../lib/apiError';
import { openFetched } from '../../lib/native';

/**
 * One tax year of one property: its breakdown when it is on file, the bill reader (a PDF or photos of the bill fill
 * the record in) and its fields. It opens where it was asked for — under the year, or under the property in the list —
 * never at the top of the page (components/taxes/ParcelPanel.tsx, PropertyTaxes.tsx).
 */

type Form = {
  id?: string; propertyId: string; taxYear: string; apn: string; taxingAuthority: string; assessedValue: string; annualTaxAmount: string;
  installment1Amount: string; installment1Due: string; installment1Paid: string; installment2Amount: string; installment2Due: string; installment2Paid: string;
  status: TaxStatus; escrowLoanId: string; notes: string;
  installment1Delinquent: string; installment2Delinquent: string; billNumber: string; landValue: string; improvementValue: string; marketValue: string;
  exemptionsValue: string; exemptionsNote: string; baseYear: string; taxRate: string; installment1Penalty: string; installment2Penalty: string; penaltiesOwed: string; balanceOwed: string; sourceUrl: string;
  specials: SpecialAssessment[];
  /** Earlier unpaid years the bill warned about, saved with it. */
  priorYears?: { taxYear: string; defaultNumber: string | null; amount: number | null; certificateHolder: string | null }[];
};
const EMPTY: Form = { propertyId: '', taxYear: '', apn: '', taxingAuthority: '', assessedValue: '', annualTaxAmount: '', installment1Amount: '', installment1Due: '', installment1Paid: '',
  installment2Amount: '', installment2Due: '', installment2Paid: '', status: 'UNPAID', escrowLoanId: '', notes: '',
  installment1Delinquent: '', installment2Delinquent: '', billNumber: '', landValue: '', improvementValue: '', marketValue: '', exemptionsValue: '',
  exemptionsNote: '', baseYear: '', taxRate: '', installment1Penalty: '', installment2Penalty: '', penaltiesOwed: '', balanceOwed: '', sourceUrl: '', specials: [] };
const STATUS: Record<TaxStatus, string> = { PAID: 'Paid', PARTIALLY_PAID: 'Part paid', UNPAID: 'Unpaid', DELINQUENT: 'Delinquent' };
const d10 = (v?: string | null) => (v ? String(v).slice(0, 10) : '');
const s = (v: unknown) => (v == null ? '' : String(v));
const numOrNull = (v: string) => (v === '' ? null : Number(v));
const input = 'input-dark text-sm w-full';
const label = 'text-xs text-gray-500 block mb-1';

const fromTax = (t: TaxAssessment): Form => ({
  id: t.id, propertyId: t.propertyId, taxYear: t.taxYear, apn: s(t.apn), taxingAuthority: s(t.taxingAuthority), assessedValue: s(t.assessedValue),
  annualTaxAmount: s(t.annualTaxAmount), installment1Amount: s(t.installment1Amount), installment1Due: d10(t.installment1Due), installment1Paid: d10(t.installment1Paid),
  installment2Amount: s(t.installment2Amount), installment2Due: d10(t.installment2Due), installment2Paid: d10(t.installment2Paid),
  status: t.status, escrowLoanId: s(t.escrowLoanId), notes: s(t.notes),
  installment1Delinquent: d10(t.installment1Delinquent), installment2Delinquent: d10(t.installment2Delinquent), billNumber: s(t.billNumber),
  landValue: s(t.landValue), improvementValue: s(t.improvementValue), marketValue: s(t.marketValue), exemptionsValue: s(t.exemptionsValue),
  exemptionsNote: s(t.exemptionsNote), baseYear: s(t.baseYear), taxRate: s(t.taxRate), installment1Penalty: s(t.installment1Penalty), installment2Penalty: s(t.installment2Penalty), penaltiesOwed: s(t.penaltiesOwed), balanceOwed: s(t.balanceOwed),
  sourceUrl: s(t.sourceUrl), specials: t.specialAssessments ?? [],
});

export type TaxLoan = { id: string; lender: string; propertyId?: string | null };

export default function TaxYearEditor({ tax, propertyId = '', taxYear = '', properties, defaults, payments, loans, onClose, onSaved }: {
  /** The year to open; none: a new one. */
  tax?: TaxAssessment;
  /** The property a new year is for; none: picked here, or found from the bill. */
  propertyId?: string;
  taxYear?: string;
  properties: Property[];
  defaults: TaxDefault[];
  payments: TaxPaymentRow[];
  loans: TaxLoan[];
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const [form, setForm] = useState<Form>(() => (tax ? fromTax(tax) : { ...EMPTY, propertyId, taxYear, apn: properties.find(p => p.id === propertyId)?.apn ?? '' }));
  const [pages, setPages] = useState<FilePayload[]>([]);
  const [reading, setReading] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [more, setMore] = useState(false);
  // A year on file opens to what it says; its fields are a tap away.
  const [fields, setFields] = useState(!tax);
  const setF = (p: Partial<Form>) => setForm(f => ({ ...f, ...p }));
  const fixed = !!(tax || propertyId);

  async function autofill() {
    if (!pages.length) return;
    setReading(true); setError(null); setNote(null);
    try {
      const { fields: f, match } = await readTaxBill(pages);
      setForm(prev => ({
        ...prev,
        propertyId: prev.propertyId || (match?.propertyId ?? ''), taxYear: f.taxYear ?? prev.taxYear, apn: f.apn ?? '', taxingAuthority: f.taxingAuthority ?? '',
        assessedValue: s(f.assessedValue), annualTaxAmount: s(f.annualTaxAmount), installment1Amount: s(f.installment1Amount), installment1Due: f.installment1Due ?? '',
        installment1Paid: f.installment1Paid ?? '', installment2Amount: s(f.installment2Amount), installment2Due: f.installment2Due ?? '', installment2Paid: f.installment2Paid ?? '',
        status: f.status ?? 'UNPAID', notes: f.notes ?? prev.notes,
        installment1Delinquent: f.installment1Delinquent ?? '', installment2Delinquent: f.installment2Delinquent ?? '', billNumber: s(f.billNumber),
        landValue: s(f.landValue), improvementValue: s(f.improvementValue), marketValue: s(f.marketValue), exemptionsValue: s(f.exemptionsValue),
        exemptionsNote: s(f.exemptionsNote), baseYear: s(f.baseYear), taxRate: s(f.taxRate), installment1Penalty: s(f.installment1Penalty), installment2Penalty: s(f.installment2Penalty), penaltiesOwed: s(f.penaltiesOwed), balanceOwed: s(f.balanceOwed),
        specials: Array.isArray(f.specialAssessments) ? f.specialAssessments : prev.specials,
        priorYears: Array.isArray(f.priorYearsDelinquent) ? f.priorYearsDelinquent : undefined,
      }));
      setMore(true); setFields(true);
      setNote(match?.propertyId
        ? `Matched ${match.propertyName}${f.propertyAddress ? ` from ${f.propertyAddress}` : ''}. Check the figures, then save.`
        : `${f.propertyAddress ? `No property matched "${f.propertyAddress}" — pick it below. ` : ''}Check the figures, then save.`);
    } catch (e) { setError(describeApiError(e, 'Could not read the tax bill.')); }
    finally { setReading(false); }
  }

  async function save() {
    if (!form.propertyId || !form.taxYear.trim() || !(Number(form.annualTaxAmount) > 0)) { setError('Property, tax year and the annual tax are needed.'); setFields(true); return; }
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
      installment1Penalty: numOrNull(form.installment1Penalty), installment2Penalty: numOrNull(form.installment2Penalty), penaltiesOwed: numOrNull(form.penaltiesOwed), balanceOwed: numOrNull(form.balanceOwed), sourceUrl: /^https?:\/\//.test(form.sourceUrl) ? form.sourceUrl : null,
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
      await onSaved(); onClose();
    } catch (e) { setError(describeApiError(e, 'Could not save.')); setSaving(false); }
  }
  async function remove() {
    if (!tax || !confirm(`Delete the ${yearShown(tax.taxYear)} tax record?`)) return;
    try { await deleteTaxAssessment(tax.id); await onSaved(); onClose(); } catch (e) { setError(describeApiError(e, 'Could not delete it.')); }
  }
  /** The late penalty on an installment paid after its date, at the state's figure. */
  async function addPenalty(n: 1 | 2, amount: number) {
    if (!tax) return;
    setSaving(true); setError(null);
    try { await updateTaxAssessment(tax.id, { [`installment${n}Penalty`]: amount } as any); setF({ [`installment${n}Penalty`]: String(amount) }); await onSaved(); }
    catch (e) { setError(describeApiError(e, 'Could not save.')); }
    finally { setSaving(false); }
  }
  const openBill = () => { if (tax) void openFetched(() => taxBillUrl(tax.id)); };

  return (
    <div className="rounded-xl p-4 space-y-3" style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid rgba(245,166,35,0.3)' }}>
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-white">{tax ? `Tax year ${yearShown(tax.taxYear)}` : 'Add a tax bill'}</p>
        <button onClick={onClose} className="text-xs text-gray-500 hover:text-gray-300">Close</button>
      </div>
      {tax && <TaxYearBreakdown t={tax} onOpenBill={openBill} payments={payments} onAddPenalty={(n, amount) => void addPenalty(n, amount)} busy={saving} />}
      <div className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px dashed rgba(255,255,255,0.1)' }}>
        <p className="text-xs text-gray-400 mb-2">{tax ? 'Have the bill?' : 'Add the tax bill'} — a PDF from the county site, or photos of the paper bill — and Sollux fills the record in.</p>
        <div className="flex items-center gap-2 flex-wrap">
          <label className="btn text-xs cursor-pointer">Choose the bill
            <input type="file" accept="application/pdf,image/*" multiple className="hidden" onChange={async e => { const f = await filesToPayload(e.target.files); setPages(p => [...p, ...f]); e.target.value = ''; }} />
          </label>
          {pages.map((p, i) => <span key={i} className="text-xs text-gray-400 px-2 py-1 rounded" style={{ background: 'rgba(255,255,255,0.05)' }}>{p.name} <button onClick={() => setPages(ps => ps.filter((_, j) => j !== i))} className="text-gray-600 hover:text-red-400 ml-1">✕</button></span>)}
          {pages.length > 0 && <button onClick={() => void autofill()} disabled={reading} className="btn btn-primary text-xs disabled:opacity-50">{reading ? 'Reading…' : 'Fill in from bill'}</button>}
        </div>
        {note && <p className="text-xs text-emerald-400 mt-2">{note}</p>}
        {pages.length > 1 && <p className="text-xs text-gray-600 mt-1">All pages are read; the first file is kept as the bill on file.</p>}
      </div>
      {!fields && <button type="button" onClick={() => setFields(true)} className="btn text-xs">Edit the figures</button>}
      {fields && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="col-span-2">
              <span className={label}>Property</span>
              <select className={`${input} disabled:opacity-60`} value={form.propertyId} disabled={fixed} onChange={e => setF({ propertyId: e.target.value })}>
                <option value="">— Pick —</option>
                {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}{p.city ? `, ${p.city}` : ''}{p.state ? ` ${p.state}` : ''}</option>)}
              </select>
            </div>
            <div><span className={label}>Tax year</span><input className={input} value={form.taxYear} onChange={e => setF({ taxYear: e.target.value })} placeholder="2026-27" /></div>
            <div><span className={label}>APN / parcel</span><input className={input} value={form.apn} onChange={e => setF({ apn: e.target.value })} /></div>
            <div className="col-span-2"><span className={label}>Taxing authority</span><input className={input} value={form.taxingAuthority} onChange={e => setF({ taxingAuthority: e.target.value })} placeholder="San Diego County Treasurer-Tax Collector" /></div>
            <div><span className={label}>Assessed value</span><input type="number" step="0.01" className={input} value={form.assessedValue} onChange={e => setF({ assessedValue: e.target.value })} /></div>
            <div><span className={label}>Annual tax</span><input type="number" step="0.01" className={input} value={form.annualTaxAmount} onChange={e => setF({ annualTaxAmount: e.target.value })} /></div>
            <div><span className={label}>1st installment</span><input type="number" step="0.01" className={input} value={form.installment1Amount} onChange={e => setF({ installment1Amount: e.target.value })} /></div>
            <div><span className={label}>Due</span><input type="date" className={input} value={form.installment1Due} onChange={e => setF({ installment1Due: e.target.value })} /></div>
            <div><span className={label}>Paid on</span><input type="date" className={input} value={form.installment1Paid} onChange={e => setF({ installment1Paid: e.target.value })} /></div>
            <div><span className={label}>Late penalty</span><input type="number" step="0.01" min="0" className={input} value={form.installment1Penalty} onChange={e => setF({ installment1Penalty: e.target.value })} placeholder="If charged" /></div>
            <div><span className={label}>2nd installment</span><input type="number" step="0.01" className={input} value={form.installment2Amount} onChange={e => setF({ installment2Amount: e.target.value })} /></div>
            <div><span className={label}>Due</span><input type="date" className={input} value={form.installment2Due} onChange={e => setF({ installment2Due: e.target.value })} /></div>
            <div><span className={label}>Paid on</span><input type="date" className={input} value={form.installment2Paid} onChange={e => setF({ installment2Paid: e.target.value })} /></div>
            <div><span className={label}>Late penalty</span><input type="number" step="0.01" min="0" className={input} value={form.installment2Penalty} onChange={e => setF({ installment2Penalty: e.target.value })} placeholder="If charged" /></div>
            <div><span className={label}>Status</span><select className={input} value={form.status} onChange={e => setF({ status: e.target.value as TaxStatus })}>{(Object.keys(STATUS) as TaxStatus[]).map(k => <option key={k} value={k}>{STATUS[k]}</option>)}</select></div>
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
        </>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}
      {(fields || pages.length > 0) && (
        <div className="flex justify-end gap-2">
          {tax && <button onClick={() => void remove()} className="text-xs text-red-400 hover:text-red-300 mr-auto">Delete</button>}
          <button onClick={onClose} className="btn text-xs">Cancel</button>
          <button onClick={() => void save()} disabled={saving} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : 'Save'}</button>
        </div>
      )}
    </div>
  );
}
