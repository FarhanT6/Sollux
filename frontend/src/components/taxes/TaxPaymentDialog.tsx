import { useEffect, useMemo, useState } from 'react';
import { getBankAccounts, logTaxPayment, readTaxReceipt, type FilePayload, type TaxPaymentMethod, type TaxPaymentPart } from '../../api/client';
import type { Property, TaxAssessment, TaxDefault } from '../../types';
import { taxPayables, partKey, type Payable } from '../../lib/taxPayments';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { filesToPayload } from '../../lib/files';
import { describeApiError } from '../../lib/apiError';
import { usePhone, Sheet } from '../../ios';
import Overlay from '../ui/Overlay';

/**
 * Log a tax payment: one payment to the county — a checkout over several
 * parcels, or one installment — logged on each parcel it paid. Every unpaid
 * installment and unpaid year on file is listed by parcel with what it takes
 * (penalty included once delinquent); tick what was paid, change an amount if
 * the county took another. The county's receipt (a screenshot, its email, a
 * PDF) can be read instead: each line is matched to its parcel by the parcel
 * number and ticked. Saved, each installment is marked paid, each plan comes
 * down (or the year is redeemed), and the payment counts in costs in the month
 * paid; Undo on the parcel's Payments takes it back.
 */

const METHODS: { v: TaxPaymentMethod; label: string }[] = [
  { v: 'ECHECK', label: 'E-check / bank' }, { v: 'CARD', label: 'Card' }, { v: 'CHECK', label: 'Check' }, { v: 'CASH', label: 'Cash' }, { v: 'OTHER', label: 'Other' },
];
const r2 = (n: number) => Math.round(n * 100) / 100;
const input = 'input-dark text-sm w-full';
const label = 'text-xs text-gray-500 block mb-1';

type Item = Payable & { note?: string };

/** A receipt's part that is not in the list (a year not on file, an installment already marked paid): shown as its own row. */
function extraItem(p: TaxPaymentPart): Item {
  const what = p.kind === 'INSTALLMENT' ? (p.installment === 2 ? '2nd installment' : '1st installment')
    : p.kind === 'PLAN' ? 'plan installment' : p.kind === 'REDEEM' ? 'redeem the unpaid year' : 'tax payment';
  return {
    key: partKey(p), propertyId: p.propertyId, kind: p.kind, taxYear: p.taxYear, taxAssessmentId: p.taxAssessmentId, installment: p.installment, taxDefaultId: p.taxDefaultId,
    amount: p.amount, label: `${p.taxYear} · ${what}`, sub: p.note ?? '', due: null, late: false, note: p.note,
  };
}

export default function TaxPaymentDialog({ properties, taxes, defaults, preselect = [], onClose, onSaved }: {
  /** Every property (a receipt may name one not on this page). */
  properties: Property[];
  taxes: TaxAssessment[];
  defaults: TaxDefault[];
  /** Keys of the items to start ticked (Due next → Paid). */
  preselect?: string[];
  onClose: () => void;
  onSaved: (note: string) => void;
}) {
  const payables = useMemo(() => taxPayables(taxes, defaults, { money: fmtMoney, date: d => fmtDate(d) }), [taxes, defaults]);
  const [extras, setExtras] = useState<Item[]>([]);
  const items: Item[] = useMemo(() => [...payables, ...extras.filter(x => !payables.some(p => p.key === x.key))], [payables, extras]);
  // What is ticked, and the amount typed for it.
  const [picked, setPicked] = useState<Record<string, string>>(() => Object.fromEntries(preselect.flatMap(k => { const p = payables.find(x => x.key === k); return p ? [[k, String(p.amount)]] : []; })));
  const [date, setDate] = useState(todayISO());
  const [method, setMethod] = useState<TaxPaymentMethod | ''>('ECHECK');
  const [confirmation, setConfirmation] = useState('');
  const [fee, setFee] = useState('');
  const [notes, setNotes] = useState('');
  const [accounts, setAccounts] = useState<{ id: string; label: string }[]>([]);
  const [fromAcct, setFromAcct] = useState('');
  const [holdTouched, setHoldTouched] = useState(false);
  const [holdChoice, setHoldChoice] = useState(false);
  const [files, setFiles] = useState<FilePayload[]>([]);
  const [reading, setReading] = useState(false);
  const [readNote, setReadNote] = useState<string | null>(null);
  const [receiptTotal, setReceiptTotal] = useState<number | null>(null);
  const [unmatched, setUnmatched] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // On a phone it is a sheet over the screen: a centered dialog there ran under the status bar and the tab bar.
  const phone = usePhone();

  useEffect(() => {
    getBankAccounts().then(list => setAccounts((list as any[])
      .filter(a => a.accountType !== 'CREDIT_CARD' && a.isActive !== false)
      .map(a => { const name = a.nickname || a.name; return { id: a.id, label: `${name}${a.last4 && !String(name).includes(a.last4) ? ` ··${a.last4}` : ''}` }; }))).catch(() => setAccounts([]));
  }, []);

  const propName = (id: string) => { const p = properties.find(x => x.id === id); return p ? (p.nickname || p.address) : 'Another property'; };
  const byProp = useMemo(() => {
    const m = new Map<string, Item[]>();
    for (const i of items) { if (!m.has(i.propertyId)) m.set(i.propertyId, []); m.get(i.propertyId)!.push(i); }
    return [...m.entries()];
  }, [items]);

  const ticked = items.filter(i => picked[i.key] != null);
  const partsTotal = r2(ticked.reduce((t, i) => t + (parseFloat(picked[i.key]) || 0), 0));
  const feeNum = parseFloat(fee) || 0;
  const total = r2(partsTotal + feeNum);
  // Unless the owner says otherwise: a check, or a payment from the last few days, has likely not come out yet.
  const recent = Date.now() - new Date(`${date}T12:00:00`).getTime() < 4 * 86_400_000;
  const hold = holdTouched ? holdChoice : !!fromAcct && (method === 'CHECK' || recent);

  const toggle = (i: Item) => setPicked(p => {
    const next = { ...p };
    if (next[i.key] != null) delete next[i.key]; else next[i.key] = String(i.amount || '');
    return next;
  });

  async function readReceipt() {
    if (!files.length) return;
    setReading(true); setErr(null); setReadNote(null);
    try {
      const r = await readTaxReceipt(files);
      const known = new Set(payables.map(p => p.key));
      setExtras(r.parts.filter(p => !known.has(partKey(p))).map(extraItem));
      setPicked(prev => {
        const next = { ...prev };
        for (const p of r.parts) if (!p.alreadyPaid) next[partKey(p)] = String(p.amount);
        return next;
      });
      if (r.read.date) setDate(r.read.date);
      if (r.read.confirmation) setConfirmation(r.read.confirmation);
      if (r.read.method) setMethod(r.read.method);
      if (r.read.fee) setFee(String(r.read.fee));
      if (r.bankAccountId) setFromAcct(r.bankAccountId);
      setReceiptTotal(r.read.total);
      setUnmatched(r.unmatched.map(u => `${fmtMoney(u.line.amount)}${u.line.taxYear ? ` (${u.line.taxYear})` : ''} — ${u.why}`));
      const already = r.parts.filter(p => p.alreadyPaid).length;
      setReadNote(`Read ${r.read.lines.length} line${r.read.lines.length === 1 ? '' : 's'}: ${r.parts.length - already} ticked on your parcels${already ? `, ${already} already marked paid (left unticked)` : ''}${r.unmatched.length ? `, ${r.unmatched.length} not matched` : ''}. Check them, then log it.`);
    } catch (e) { setErr(describeApiError(e, 'Could not read the receipt.')); }
    finally { setReading(false); }
  }

  async function save() {
    if (!ticked.length) { setErr('Tick what the payment paid.'); return; }
    if (ticked.some(i => !(parseFloat(picked[i.key]) > 0))) { setErr('Each part ticked needs its amount.'); return; }
    setSaving(true); setErr(null);
    try {
      const r = await logTaxPayment({
        date, method: method || null, confirmation: confirmation || null, bankAccountId: fromAcct || null, notOutYet: !!fromAcct && hold,
        fee: feeNum > 0 ? feeNum : null, notes: notes || null,
        parts: ticked.map(i => ({ propertyId: i.propertyId, kind: i.kind, taxYear: i.taxYear, taxAssessmentId: i.taxAssessmentId, installment: i.installment, taxDefaultId: i.taxDefaultId, amount: r2(parseFloat(picked[i.key])) })),
      });
      const parcels = new Set(ticked.map(i => i.propertyId)).size;
      onSaved(`Logged ${fmtMoney(r.total)} paid ${fmtDate(date)} on ${parcels === 1 ? propName(ticked[0].propertyId) : `${parcels} parcels`}.`);
    } catch (e) { setErr(describeApiError(e, 'Could not log the payment.')); }
    finally { setSaving(false); }
  }

  const body = (
    <>
        <p className="text-xs text-gray-500">One payment to the county — tick each parcel&rsquo;s installment or unpaid year it paid. Each is marked paid and counted in costs.</p>

        <div className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px dashed rgba(255,255,255,0.1)' }}>
          <p className="text-xs text-gray-400 mb-2">Have the county&rsquo;s receipt or confirmation? Add a screenshot or PDF and Sollux ticks what it paid, by parcel number.</p>
          <div className="flex items-center gap-2 flex-wrap">
            <label className="btn text-xs cursor-pointer">Add receipt
              <input type="file" accept="application/pdf,image/*" multiple className="hidden" onChange={async e => { const f = await filesToPayload(e.target.files); setFiles(p => [...p, ...f]); e.target.value = ''; }} />
            </label>
            {files.map((f, i) => <span key={i} className="text-xs text-gray-400 px-2 py-1 rounded" style={{ background: 'rgba(255,255,255,0.05)' }}>{f.name} <button onClick={() => setFiles(fs => fs.filter((_, j) => j !== i))} className="text-gray-600 hover:text-red-400 ml-1">✕</button></span>)}
            {files.length > 0 && <button onClick={() => void readReceipt()} disabled={reading} className="btn btn-primary text-xs disabled:opacity-50">{reading ? 'Reading…' : 'Read it'}</button>}
          </div>
          {readNote && <p className="text-xs text-emerald-400 mt-2">{readNote}</p>}
          {unmatched.length > 0 && <ul className="text-xs text-amber-300 mt-1 list-disc pl-5">{unmatched.map((u, i) => <li key={i}>{u}</li>)}</ul>}
        </div>

        {items.length === 0 ? (
          <p className="text-sm text-gray-400">Nothing owed is on file. Add the tax year first — upload the county&rsquo;s bill or look the parcel up — then log what you paid.</p>
        ) : (
          <div className="space-y-3">
            {byProp.map(([pid, list]) => (
              <div key={pid}>
                <p className="text-xs font-medium text-gray-300 mb-1">{propName(pid)}{(() => { const p = properties.find(x => x.id === pid); return p?.apn ? <span className="text-gray-600 font-normal"> · APN {p.apn}</span> : null; })()}</p>
                <div className="space-y-1">
                  {list.map(i => {
                    const on = picked[i.key] != null;
                    return (
                      <div key={i.key} className="flex items-center gap-3 rounded px-2 py-1.5" style={{ background: on ? 'rgba(245,166,35,0.07)' : 'rgba(255,255,255,0.02)' }}>
                        <input type="checkbox" className="shrink-0" checked={on} onChange={() => toggle(i)} aria-label={`${propName(pid)} ${i.label}`} />
                        <button type="button" onClick={() => toggle(i)} className="flex-1 min-w-0 text-left">
                          <span className="block text-sm text-gray-200">{i.label}</span>
                          {i.sub && <span className={`block text-xs ${i.note ? 'text-amber-300' : i.late ? 'text-red-300' : 'text-gray-500'}`}>{i.sub}</span>}
                        </button>
                        {on
                          ? <div className="w-28 shrink-0"><input type="number" step="0.01" inputMode="decimal" className="input-dark text-sm w-full text-right" value={picked[i.key]} onChange={e => setPicked(p => ({ ...p, [i.key]: e.target.value }))} aria-label={`Amount for ${i.label}`} /></div>
                          : <span className="text-sm text-gray-400 w-28 shrink-0 text-right">{i.amount ? fmtMoney(i.amount) : '—'}</span>}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          <div><span className={label}>Date paid</span><input type="date" className={input} value={date} onChange={e => setDate(e.target.value)} /></div>
          <div>
            <span className={label}>How</span>
            <select className={input} value={method} onChange={e => setMethod(e.target.value as TaxPaymentMethod | '')}>
              <option value="">—</option>
              {METHODS.map(m => <option key={m.v} value={m.v}>{m.label}</option>)}
            </select>
          </div>
          <div><span className={label}>Service fee added</span><input type="number" step="0.01" className={input} value={fee} onChange={e => setFee(e.target.value)} placeholder="0.00" /></div>
          <div><span className={label}>Confirmation / check #</span><input className={input} value={confirmation} onChange={e => setConfirmation(e.target.value)} /></div>
          <div className="col-span-2">
            <span className={label}>Paid from</span>
            <select className={input} value={fromAcct} onChange={e => setFromAcct(e.target.value)}>
              <option value="">—</option>
              {accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
            </select>
          </div>
          {fromAcct && (
            <label className="col-span-2 md:col-span-3 flex items-start gap-2 text-xs text-gray-300 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={hold} onChange={e => { setHoldTouched(true); setHoldChoice(e.target.checked); }} />
              <span>
                It hasn&rsquo;t come out of the account yet — show it as pending there
                <span className="block text-gray-500 mt-0.5">It clears when the bank shows {fmtMoney(total)} out of that account{method === 'CHECK' ? ' (a check waits until it is cashed)' : ', or a few days after the date'}.</span>
              </span>
            </label>
          )}
          <div className="col-span-2 md:col-span-3"><span className={label}>Notes</span><input className={input} value={notes} onChange={e => setNotes(e.target.value)} /></div>
        </div>

        <div className="flex items-baseline justify-between text-sm">
          <span className="text-gray-400">{ticked.length} part{ticked.length === 1 ? '' : 's'} on {new Set(ticked.map(i => i.propertyId)).size} parcel{new Set(ticked.map(i => i.propertyId)).size === 1 ? '' : 's'}</span>
          <span className="text-white font-semibold">Total {fmtMoney(total)}{feeNum > 0 ? <span className="text-xs text-gray-500 font-normal"> (fee {fmtMoney(feeNum)})</span> : null}</span>
        </div>
        {receiptTotal != null && Math.abs(receiptTotal - total) > 0.01 && ticked.length > 0 && (
          <p className="text-xs text-amber-300">The receipt&rsquo;s total is {fmtMoney(receiptTotal)}; what is ticked comes to {fmtMoney(total)}.</p>
        )}
        {err && <p className="text-xs text-red-400">{err}</p>}
    </>
  );

  if (phone) return (
    <Sheet open onClose={onClose} title="Log a tax payment" right={{ label: 'Log', onClick: () => void save(), disabled: !ticked.length, busy: saving }}>
      <div className="ios-form-legacy space-y-4 px-4 pb-8">{body}</div>
    </Sheet>
  );
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="card p-5 w-full max-w-2xl space-y-4 max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <p className="text-sm font-semibold text-white">Log a tax payment</p>
        {body}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn text-xs">Cancel</button>
          <button onClick={() => void save()} disabled={saving || !ticked.length} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : `Log ${fmtMoney(total)} payment`}</button>
        </div>
      </div>
    </Overlay>
  );
}
