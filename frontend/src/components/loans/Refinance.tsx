import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  getRefinanceOptions, createRefinance, undoRefinance, getBankAccounts, getTaxAssessments, getTaxDefaults, redoManagerStatements,
  addLoanCollateral, releaseLoanCollateral, removeLoanCollateral,
  type RefinanceOptions, type RefinanceInput, type RefinanceResult, type RefinanceUseKind, type TaxPaymentPart,
} from '../../api/client';
import type { BankAccount, Loan, Property } from '../../types';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { taxPayables, type Payable } from '../../lib/taxPayments';
import Overlay from '../ui/Overlay';

/**
 * Refinancing a loan (backend services/refinance.ts): the old loans paid off from the new loan's proceeds, the new
 * loan under a lender already on file (paid the way their other loan is — the manager deducts it, say) or a new one,
 * the properties it secures (the others released, free and clear), and where the rest went — property tax paid at
 * closing (installments marked paid), closing costs, another bill, held back by the lender, kept as cash. Nothing is
 * saved until the proceeds add up; Undo on the loan takes it all back.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (s: string) => { const n = parseFloat(s.replace(/[$,\s]/g, '')); return Number.isFinite(n) ? n : 0; };
const lenderBase = (l: string) => l.replace(/\s*\([^)]*\)\s*$/, '').trim() || l.trim();
const street = (s: string) => s.split(',')[0].trim();
const input = 'input-dark text-xs py-1 px-1.5';
const label = 'text-[11px] text-gray-500 block mb-0.5';

const USE_KINDS: { kind: RefinanceUseKind; label: string }[] = [
  { kind: 'PROPERTY_TAX', label: 'Property tax paid at closing' },
  { kind: 'CLOSING_COSTS', label: 'Closing costs, points, lender fees' },
  { kind: 'EXPENSE', label: 'Another bill or expense paid' },
  { kind: 'HELD_BY_LENDER', label: 'Held back by the lender (interest reserve)' },
  { kind: 'CASH_OUT', label: 'Kept as cash' },
  { kind: 'OTHER', label: 'Something else' },
];
const EXPENSE_CATEGORIES = [['REPAIRS_MAINTENANCE', 'Repairs'], ['CAPITAL_IMPROVEMENT', 'Improvement'], ['INSURANCE', 'Insurance'], ['HOA', 'HOA'], ['UTILITIES', 'Utilities'], ['LEGAL', 'Legal'], ['OTHER', 'Other']] as const;
const LOAN_TYPES = [['HARD_MONEY', 'Hard money'], ['MORTGAGE', 'Mortgage'], ['DSCR', 'DSCR'], ['COMMERCIAL', 'Commercial'], ['SELLER_FINANCING', 'Seller financing'], ['HELOC', 'HELOC'], ['OTHER', 'Private / other']] as const;

type Use = { key: number; kind: RefinanceUseKind; amount: string; label: string; propertyId: string; bankAccountId: string; inAccount: boolean; category: string; taxKeys: string[] };
let nextKey = 1;
const blankUse = (kind: RefinanceUseKind, propertyId: string, amount = ''): Use => ({ key: nextKey++, kind, amount, label: '', propertyId, bankAccountId: '', inAccount: false, category: 'OTHER', taxKeys: [] });

function monthAfter(iso: string): string {
  const [y, m] = iso.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}
function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

export function RefinanceDialog({ loan, properties, onClose, onDone }: {
  loan: Loan; properties: Property[];
  onClose: () => void;
  onDone: (r: RefinanceResult) => void;
}) {
  const [o, setO] = useState<RefinanceOptions | null>(null);
  const [banks, setBanks] = useState<BankAccount[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<RefinanceResult | null>(null);
  const [redoing, setRedoing] = useState<string | null>(null);
  const [redone, setRedone] = useState<Record<string, string>>({});

  const [date, setDate] = useState(todayISO());
  const [payoffs, setPayoffs] = useState<{ loanId: string; lender: string; amount: string }[]>([]);
  const [addPayoff, setAddPayoff] = useState('');
  // The new loan.
  const [mode, setMode] = useState<'lender' | 'new' | 'existing'>('lender');
  const [lenderFrom, setLenderFrom] = useState('');
  const [existingId, setExistingId] = useState('');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [loanType, setLoanType] = useState('HARD_MONEY');
  const [amount, setAmount] = useState('');
  const [rate, setRate] = useState('');
  const [io, setIo] = useState(true);
  const [termMonths, setTermMonths] = useState('12');
  const [payment, setPayment] = useState('');
  const [paymentTouched, setPaymentTouched] = useState(false);
  const [firstPayment, setFirstPayment] = useState('');
  const [dueDay, setDueDay] = useState('1');
  const [grace, setGrace] = useState('');
  const [last4, setLast4] = useState('');
  // Collateral, uses, escrow.
  const [keep, setKeep] = useState<string[]>([]);
  const [addProp, setAddProp] = useState('');
  // Properties the old loan also covered that are not on file (released unless ticked).
  const [oldAlso, setOldAlso] = useState<string[]>([]);
  const [addOld, setAddOld] = useState('');
  const [uses, setUses] = useState<Use[]>([]);
  const [escrow, setEscrow] = useState<'drop' | 'move'>('drop');
  const [notes, setNotes] = useState('');
  const [payables, setPayables] = useState<Record<string, Payable[]>>({});

  useEffect(() => {
    getRefinanceOptions(loan.id).then(x => {
      setO(x);
      setPayoffs([{ loanId: x.loan.id, lender: x.loan.lender, amount: x.loan.balance != null ? String(x.loan.balance) : '' }]);
      setKeep(x.secured.map(s => s.propertyId));
      if (!x.lenders.length) setMode('new');
    }).catch(e => setErr(describeApiError(e, 'Could not load the loan.')));
    getBankAccounts().then(b => setBanks(b.filter(a => a.isActive && a.accountType !== 'CREDIT_CARD'))).catch(() => {});
  }, [loan.id]);

  const propName = (id: string) => { const p = properties.find(x => x.id === id); return p ? p.nickname || p.address : 'Property'; };
  const lender = o?.lenders.find(l => l.copyFrom === lenderFrom) ?? null;
  // The new loan's name: the lender's own convention when they have loans already, "Lender (street)".
  useEffect(() => {
    if (nameTouched || mode !== 'lender' || !lender) return;
    const p = properties.find(x => x.id === keep[0]);
    setName(lender.loans.length > 0 && p ? `${lender.name} (${street(p.address)})` : lender.name);
    if (lender.dueDay) setDueDay(String(lender.dueDay));
    if (lender.gracePeriodDays != null) setGrace(String(lender.gracePeriodDays));
  }, [lender, keep, mode, nameTouched, properties]);
  // The payment from the amount and rate, until one is typed.
  const amt = num(amount);
  useEffect(() => {
    if (paymentTouched || !(amt > 0) || !(num(rate) > 0)) return;
    const r = num(rate) / 100 / 12, n = num(termMonths);
    setPayment(String(io || !(n > 0) ? r2(amt * r) : r2((amt * r) / (1 - Math.pow(1 + r, -n)))));
  }, [amt, rate, io, termMonths, paymentTouched]);

  // Tax installments on file for the properties a tax line is for.
  const taxProps = [...new Set(uses.filter(u => u.kind === 'PROPERTY_TAX' && u.propertyId).map(u => u.propertyId))];
  useEffect(() => {
    for (const pid of taxProps) {
      if (payables[pid]) continue;
      setPayables(p => ({ ...p, [pid]: [] }));
      Promise.all([getTaxAssessments({ propertyId: pid }), getTaxDefaults({ propertyId: pid }).catch(() => [])])
        .then(([t, d]) => setPayables(p => ({ ...p, [pid]: taxPayables(t, d, { money: fmtMoney, date: x => fmtDate(x) }) })))
        .catch(() => {});
    }
  }, [taxProps.join(','), payables]); // eslint-disable-line react-hooks/exhaustive-deps

  const paidOff = r2(payoffs.reduce((t, p) => t + num(p.amount), 0));
  const used = r2(uses.reduce((t, u) => t + num(u.amount), 0));
  const left = r2(amt - paidOff - used);
  const oldProps = [...(o?.secured.map(s => s.propertyId) ?? []), ...oldAlso];
  const released = oldProps.filter(p => !keep.includes(p));
  const candidates = useMemo(() => (o?.otherLoans ?? []).filter(x => !payoffs.some(p => p.loanId === x.id)), [o, payoffs]);

  const setUse = (key: number, patch: Partial<Use>) => setUses(us => us.map(u => (u.key === key ? { ...u, ...patch } : u)));
  function toggleTax(u: Use, p: Payable) {
    const keys = u.taxKeys.includes(p.key) ? u.taxKeys.filter(k => k !== p.key) : [...u.taxKeys, p.key];
    const list = payables[u.propertyId] ?? [];
    const total = r2(list.filter(x => keys.includes(x.key)).reduce((t, x) => t + x.amount, 0));
    setUse(u.key, { taxKeys: keys, amount: keys.length ? String(total) : u.amount });
  }

  async function save() {
    setErr(null);
    if (!(amt > 0)) { setErr('Give the new loan’s amount.'); return; }
    if (!keep.length) { setErr('Pick the property the new loan is secured by.'); return; }
    if (Math.abs(left) >= 1) { setErr(left > 0 ? `${fmtMoney(left)} of the loan is not placed yet — add where it went.` : `The payoffs and uses come to ${fmtMoney(-left)} more than the loan.`); return; }
    const body: RefinanceInput = {
      date, amount: amt,
      payoffs: payoffs.map(p => ({ loanId: p.loanId, amount: num(p.amount) })),
      newLoan: mode === 'existing' ? { mode: 'existing', loanId: existingId } : {
        mode: 'create', lenderFrom: mode === 'lender' ? lenderFrom || null : null, lender: name.trim() || null, loanType,
        interestRate: num(rate) || null, paymentType: io ? 'INTEREST_ONLY' : 'PRINCIPAL_AND_INTEREST', monthlyPayment: num(payment) || null,
        maturityDate: num(termMonths) > 0 ? addMonths(date, num(termMonths)) : null, firstPaymentDate: firstPayment || null,
        dueDay: num(dueDay) || null, gracePeriodDays: grace !== '' ? num(grace) : null, accountLast4: last4 || null,
      },
      keep, oldAlso, escrow, notes: notes || null,
      uses: uses.filter(u => num(u.amount) > 0).map(u => {
        const list = payables[u.propertyId] ?? [];
        const parts: TaxPaymentPart[] = u.kind === 'PROPERTY_TAX' ? list.filter(p => u.taxKeys.includes(p.key)).map(p => ({
          propertyId: p.propertyId, kind: p.kind, taxYear: p.taxYear, taxAssessmentId: p.taxAssessmentId, installment: p.installment, taxDefaultId: p.taxDefaultId, amount: p.amount,
        })) : [];
        return {
          kind: u.kind, amount: num(u.amount), label: u.label || null, propertyId: u.propertyId || null,
          bankAccountId: u.kind === 'CASH_OUT' ? u.bankAccountId || null : null, inAccount: u.inAccount,
          category: u.kind === 'EXPENSE' ? u.category : null, taxParts: parts.length ? parts : null,
        };
      }),
    };
    if (mode === 'existing' && !existingId) { setErr('Pick the new loan.'); return; }
    if (mode !== 'existing' && !name.trim() && !lenderFrom) { setErr('Give the new loan’s lender.'); return; }
    setBusy(true);
    try { setDone(await createRefinance(body)); }
    catch (x) { setErr(describeApiError(x, 'Could not record the refinance.')); }
    finally { setBusy(false); }
  }

  const shell = (children: React.ReactNode) => (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="card p-4 w-full max-w-3xl max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <p className="text-sm font-semibold text-white">Refinance · {loan.lender}</p>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300 text-sm" aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </Overlay>
  );

  if (done) return shell(
    <div className="text-sm space-y-3">
      <p className="text-emerald-400">Recorded. {payoffs.map(p => p.lender).join(', ')} {payoffs.length > 1 ? 'are' : 'is'} paid off{done.released.length ? `, and ${done.released.join(', ')} ${done.released.length > 1 ? 'are' : 'is'} released — free and clear` : ''}.</p>
      {done.managers.map(m => (
        <div key={m.id} className="rounded-lg p-3 text-xs" style={{ background: 'rgba(255,255,255,0.03)' }}>
          <p className="text-gray-300">{m.name}’s statements now list the new loan, so its payments on them are recorded to it.</p>
          {m.statementsSince > 0 && (redone[m.id] ? <p className="text-emerald-400 mt-1">{redone[m.id]}</p> : (
            <button disabled={redoing === m.id} onClick={async () => {
              setRedoing(m.id);
              try { await redoManagerStatements(m.id); setRedone(r => ({ ...r, [m.id]: 'Recorded again.' })); }
              catch (x) { setRedone(r => ({ ...r, [m.id]: describeApiError(x, 'Could not record them again.') })); }
              finally { setRedoing(null); }
            }} className="mt-1 text-amber-400 hover:text-amber-300 disabled:opacity-50">
              {redoing === m.id ? 'Recording…' : `Record the ${m.statementsSince} statement${m.statementsSince > 1 ? 's' : ''} since closing again`}
            </button>
          ))}
        </div>
      ))}
      <div className="flex items-center gap-3">
        <Link to={`/loans/${done.newLoanId}`} onClick={() => onDone(done)} className="btn btn-primary text-xs">Open the new loan</Link>
        <button onClick={() => onDone(done)} className="text-xs text-gray-400 hover:text-gray-200">Done</button>
      </div>
    </div>,
  );

  if (!o) return shell(err ? <p className="text-xs text-red-400">{err}</p> : <p className="text-xs text-gray-500">Loading…</p>);

  const otherProps = properties.filter(p => !keep.includes(p.id) && !oldProps.includes(p.id));
  return shell(
    <div className="space-y-4 text-xs">
      <div className="flex flex-wrap items-end gap-3">
        <label><span className={label}>Closing date</span><input type="date" value={date} onChange={e => setDate(e.target.value)} className={`${input} w-36`} /></label>
        <label><span className={label}>New loan amount</span><input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder="$0" className={`${input} w-32`} /></label>
      </div>

      {/* What it paid off */}
      <section>
        <p className="text-gray-300 font-medium mb-1">Paid off</p>
        {payoffs.map((p, i) => (
          <div key={p.loanId} className="flex flex-wrap items-center gap-2 mb-1">
            <span className="text-gray-200 min-w-[180px]">{p.lender}</span>
            <span className="text-gray-500">payoff</span>
            <input inputMode="decimal" value={p.amount} onChange={e => setPayoffs(ps => ps.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} className={`${input} w-32`} />
            {i > 0 && <button onClick={() => setPayoffs(ps => ps.filter((_, j) => j !== i))} className="text-gray-500 hover:text-red-400">Remove</button>}
          </div>
        ))}
        <p className="text-gray-600">The payoff from the lender’s payoff statement: the balance, interest to the payoff day and their fees.</p>
        {candidates.length > 0 && (
          <div className="flex items-center gap-2 mt-1">
            <select value={addPayoff} onChange={e => setAddPayoff(e.target.value)} className={input}>
              <option value="">It paid off another loan too…</option>
              {candidates.map(c => <option key={c.id} value={c.id}>{c.lender}{c.property ? ` · ${c.property}` : ''}{c.balance != null ? ` · ${fmtMoney(c.balance)}` : ''}</option>)}
            </select>
            {addPayoff && <button onClick={() => {
              const c = candidates.find(x => x.id === addPayoff)!;
              setPayoffs(ps => [...ps, { loanId: c.id, lender: c.lender, amount: c.balance != null ? String(c.balance) : '' }]);
              if (c.propertyId && !keep.includes(c.propertyId)) setKeep(k => [...k, c.propertyId!]);
              setAddPayoff('');
            }} className="text-amber-400 hover:text-amber-300">Add</button>}
          </div>
        )}
      </section>

      {/* The new loan */}
      <section>
        <p className="text-gray-300 font-medium mb-1">The new loan</p>
        <div className="flex flex-wrap gap-3 mb-2">
          {o.lenders.length > 0 && <label className="flex items-center gap-1.5 text-gray-300"><input type="radio" checked={mode === 'lender'} onChange={() => setMode('lender')} /> Under a lender you have</label>}
          <label className="flex items-center gap-1.5 text-gray-300"><input type="radio" checked={mode === 'new'} onChange={() => { setMode('new'); if (!nameTouched) setName(''); }} /> A new lender</label>
          <label className="flex items-center gap-1.5 text-gray-300"><input type="radio" checked={mode === 'existing'} onChange={() => setMode('existing')} /> It’s already in Sollux</label>
        </div>
        {mode === 'existing' ? (
          <select value={existingId} onChange={e => setExistingId(e.target.value)} className={`${input} w-full max-w-md`}>
            <option value="">Pick the loan…</option>
            {candidates.map(c => <option key={c.id} value={c.id}>{c.lender}{c.property ? ` · ${c.property}` : ''}{c.balance != null ? ` · ${fmtMoney(c.balance)}` : ''}</option>)}
          </select>
        ) : (
          <div className="space-y-2">
            {mode === 'lender' && (
              <div>
                <select value={lenderFrom} onChange={e => { setLenderFrom(e.target.value); setNameTouched(false); }} className={`${input} w-full max-w-md`}>
                  <option value="">Pick the lender…</option>
                  {o.lenders.map(l => <option key={l.copyFrom} value={l.copyFrom}>{l.name} · {l.loans.length} loan{l.loans.length > 1 ? 's' : ''}</option>)}
                </select>
                {lender && (
                  <p className="text-gray-500 mt-1">
                    Their loans: {lender.loans.map(l => `${l.lender}${l.isActive ? '' : ' (paid off)'}`).join(' · ')}.
                    {(lender.paymentMethods.length > 0 || lender.paymentInstructions) && <> Paid the same way: {[lender.paymentMethods.join(', ').toLowerCase(), lender.paymentInstructions].filter(Boolean).join(' — ')}.</>}
                  </p>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex-1 min-w-[220px]"><span className={label}>Name on the loan</span><input value={name} onChange={e => { setName(e.target.value); setNameTouched(true); }} placeholder={mode === 'new' ? 'Lender' : lender?.name ?? ''} className={`${input} w-full`} /></label>
              <label><span className={label}>Kind</span><select value={loanType} onChange={e => setLoanType(e.target.value)} className={input}>{LOAN_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
              <label><span className={label}>Rate %</span><input inputMode="decimal" value={rate} onChange={e => setRate(e.target.value)} className={`${input} w-16`} /></label>
              <label><span className={label}>Payments</span><select value={io ? 'io' : 'pi'} onChange={e => setIo(e.target.value === 'io')} className={input}><option value="io">Interest only</option><option value="pi">Principal + interest</option></select></label>
              <label><span className={label}>Term (months)</span><input inputMode="numeric" value={termMonths} onChange={e => setTermMonths(e.target.value)} className={`${input} w-16`} /></label>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <label><span className={label}>Monthly payment</span><input inputMode="decimal" value={payment} onChange={e => { setPayment(e.target.value); setPaymentTouched(true); }} className={`${input} w-28`} /></label>
              <label><span className={label}>First payment</span><input type="date" value={firstPayment} onChange={e => setFirstPayment(e.target.value)} placeholder={monthAfter(date)} className={`${input} w-36`} /></label>
              <label><span className={label}>Due day</span><input inputMode="numeric" value={dueDay} onChange={e => setDueDay(e.target.value)} className={`${input} w-12`} /></label>
              <label><span className={label}>Grace days</span><input inputMode="numeric" value={grace} onChange={e => setGrace(e.target.value)} className={`${input} w-12`} /></label>
              <label><span className={label}>Loan # last 4</span><input value={last4} onChange={e => setLast4(e.target.value)} className={`${input} w-16`} /></label>
            </div>
            {num(termMonths) > 0 && <p className="text-gray-600">Matures {fmtDate(addMonths(date, num(termMonths)))}{io ? ' — the balance is due then' : ''}. With no first payment given, it is the month after closing.</p>}
          </div>
        )}
      </section>

      {/* What secures it */}
      <section>
        <p className="text-gray-300 font-medium mb-1">What the new loan is secured by</p>
        {[...oldProps, ...keep.filter(k => !oldProps.includes(k))].map(pid => (
          <label key={pid} className="flex items-center gap-2 mb-0.5">
            <input type="checkbox" checked={keep.includes(pid)} onChange={e => setKeep(k => (e.target.checked ? [...k, pid] : k.filter(x => x !== pid)))} />
            <span className="text-gray-200">{propName(pid)}</span>
            {keep[0] === pid && <span className="text-[10px] text-gray-500">its property</span>}
            {!keep.includes(pid) && oldProps.includes(pid) && <span className="text-emerald-400">released — free and clear</span>}
          </label>
        ))}
        {otherProps.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 mt-1">
            {/* The old loan covered another property too (cross-collateral not on file): released unless ticked. */}
            <select value={addOld} onChange={e => setAddOld(e.target.value)} className={input}>
              <option value="">The old loan also covered…</option>
              {otherProps.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
            </select>
            {addOld && <button onClick={() => { setOldAlso(a => [...a, addOld]); setAddOld(''); }} className="text-amber-400 hover:text-amber-300">Add</button>}
            <select value={addProp} onChange={e => setAddProp(e.target.value)} className={input}>
              <option value="">The new loan also covers…</option>
              {otherProps.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
            </select>
            {addProp && <button onClick={() => { setKeep(k => [...k, addProp]); setAddProp(''); }} className="text-amber-400 hover:text-amber-300">Add</button>}
          </div>
        )}
        <p className="text-gray-600 mt-1">Untick a property the new loan does not cover: it is released — free and clear.</p>
      </section>

      {/* Where the rest went */}
      <section>
        <p className="text-gray-300 font-medium mb-1">Where the rest went {amt > 0 && <span className="text-gray-500 font-normal">· {fmtMoney(r2(amt - paidOff))} after the payoff{payoffs.length > 1 ? 's' : ''}</span>}</p>
        {uses.map(u => (
          <div key={u.key} className="rounded-lg p-2 mb-1.5" style={{ background: 'rgba(255,255,255,0.03)' }}>
            <div className="flex flex-wrap items-center gap-2">
              <select value={u.kind} onChange={e => setUse(u.key, { kind: e.target.value as RefinanceUseKind, taxKeys: [] })} className={input}>{USE_KINDS.map(k => <option key={k.kind} value={k.kind}>{k.label}</option>)}</select>
              <input inputMode="decimal" value={u.amount} onChange={e => setUse(u.key, { amount: e.target.value })} placeholder="$0" className={`${input} w-28`} />
              {(u.kind === 'PROPERTY_TAX' || u.kind === 'CLOSING_COSTS' || u.kind === 'EXPENSE') && (
                <select value={u.propertyId} onChange={e => setUse(u.key, { propertyId: e.target.value, taxKeys: [] })} className={input}>
                  {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
                </select>
              )}
              {u.kind === 'EXPENSE' && <select value={u.category} onChange={e => setUse(u.key, { category: e.target.value })} className={input}>{EXPENSE_CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}
              {u.kind === 'CASH_OUT' && (
                <>
                  <select value={u.bankAccountId} onChange={e => setUse(u.key, { bankAccountId: e.target.value })} className={input}>
                    <option value="">Into which account?</option>
                    {banks.map(b => <option key={b.id} value={b.id}>{b.nickname || b.name}{b.last4 ? ` ••${b.last4}` : ''}</option>)}
                  </select>
                  {u.bankAccountId && <label className="flex items-center gap-1 text-gray-400"><input type="checkbox" checked={u.inAccount} onChange={e => setUse(u.key, { inAccount: e.target.checked })} /> the bank shows it already</label>}
                </>
              )}
              {u.kind !== 'CASH_OUT' && <input value={u.label} onChange={e => setUse(u.key, { label: e.target.value })} placeholder={u.kind === 'PROPERTY_TAX' ? 'Which year (when none is picked)' : u.kind === 'HELD_BY_LENDER' ? 'Interest reserve, holdback…' : 'What it was'} className={`${input} flex-1 min-w-[140px]`} />}
              <button onClick={() => setUses(us => us.filter(x => x.key !== u.key))} className="text-gray-500 hover:text-red-400">Remove</button>
            </div>
            {u.kind === 'PROPERTY_TAX' && (payables[u.propertyId]?.length ?? 0) > 0 && (
              <div className="mt-1.5 space-y-0.5">
                <p className="text-gray-500">Which it paid (marked paid on the Taxes page):</p>
                {payables[u.propertyId].map(p => (
                  <label key={p.key} className="flex items-center gap-2 text-gray-300">
                    <input type="checkbox" checked={u.taxKeys.includes(p.key)} onChange={() => toggleTax(u, p)} />
                    {p.label} · {fmtMoney(p.amount)}{p.sub ? <span className="text-gray-500"> · {p.sub}</span> : null}
                  </label>
                ))}
              </div>
            )}
            {u.kind === 'HELD_BY_LENDER' && <p className="text-gray-600 mt-1">Noted on the refinance; nothing else is recorded.</p>}
            {u.kind === 'CASH_OUT' && u.bankAccountId && !u.inAccount && <p className="text-gray-600 mt-1">Pending on the account until the bank shows the money.</p>}
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-3">
          <button onClick={() => setUses(us => [...us, blankUse('PROPERTY_TAX', keep[0] ?? properties[0]?.id ?? '')])} className="text-amber-400 hover:text-amber-300">+ Where some went</button>
          {amt > 0 && Math.abs(left) >= 0.005 && (
            <span className={left > 0 ? 'text-amber-300' : 'text-red-400'}>
              {left > 0 ? `${fmtMoney(left)} not placed yet` : `${fmtMoney(-left)} more than the loan`}
              {left > 0 && <> · <button onClick={() => {
                const cash = uses.find(u => u.kind === 'CASH_OUT');
                if (cash) setUse(cash.key, { amount: String(r2(num(cash.amount) + left)) });
                else setUses(us => [...us, blankUse('CASH_OUT', '', String(left))]);
              }} className="text-amber-400 hover:text-amber-300">put it in Kept as cash</button></>}
            </span>
          )}
          {amt > 0 && Math.abs(left) < 0.005 && <span className="text-emerald-400">Adds up</span>}
        </div>
      </section>

      {(o.escrowed.accounts.length > 0 || o.escrowed.taxYears > 0) && (
        <section>
          <p className="text-gray-300 font-medium mb-1">Paid from the old loan’s escrow</p>
          <p className="text-gray-500 mb-1">{[...o.escrowed.accounts.map(a => a.name), o.escrowed.taxYears ? `${o.escrowed.taxYears} tax year${o.escrowed.taxYears > 1 ? 's' : ''} not yet paid` : null].filter(Boolean).join(' · ')}</p>
          <label className="flex items-center gap-2 text-gray-300"><input type="radio" checked={escrow === 'drop'} onChange={() => setEscrow('drop')} /> I pay them myself now</label>
          <label className="flex items-center gap-2 text-gray-300"><input type="radio" checked={escrow === 'move'} onChange={() => setEscrow('move')} /> The new loan escrows them</label>
        </section>
      )}

      <label className="block"><span className={label}>Notes</span><input value={notes} onChange={e => setNotes(e.target.value)} placeholder="Title company, escrow number…" className={`${input} w-full`} /></label>

      {released.length > 0 && <p className="text-emerald-400">{released.map(propName).join(', ')} will be free and clear.</p>}
      <div className="flex items-center gap-3">
        <button onClick={() => void save()} disabled={busy} className="btn btn-primary text-xs disabled:opacity-50">{busy ? 'Recording…' : 'Record the refinance'}</button>
        <button onClick={onClose} className="text-gray-500 hover:text-gray-300">Cancel</button>
        {err && <span className="text-red-400">{err}</span>}
      </div>
    </div>,
  );
}

/** The refinance that paid this loan off, and the one that made it: what each did, with Undo. */
export function RefinanceHistory({ loan, onChanged }: { loan: Loan; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  if (!loan.refinances?.length) return null;
  return (
    <div className="card p-4 mt-4 text-xs space-y-3">
      {loan.refinances.map(r => (
        <div key={r.id}>
          <p className="text-gray-200 font-medium">
            {r.role === 'paid-off'
              ? <>Paid off {fmtDate(r.date)} by a refinance with <Link to={`/loans/${r.newLoan.id}`} className="text-amber-400 hover:text-amber-300">{r.newLoan.lender}</Link></>
              : <>Made by a refinance {fmtDate(r.date)} that paid off {r.paidOff.map((p, i) => <span key={p.loanId}>{i ? ', ' : ''}<Link to={`/loans/${p.loanId}`} className="text-amber-400 hover:text-amber-300">{p.lender}</Link></span>)}</>}
          </p>
          <p className="text-gray-500 mt-0.5">
            {fmtMoney(r.newLoan.amount)} loan · {r.paidOff.map(p => `${fmtMoney(p.payoff)} to ${p.lender}`).join(' · ')}
            {r.uses.map(u => ` · ${fmtMoney(u.amount)} ${u.kind === 'CASH_OUT' ? 'kept as cash' : u.kind === 'PROPERTY_TAX' ? `property tax${u.property ? ` (${u.property})` : ''}` : u.kind === 'CLOSING_COSTS' ? 'closing costs' : u.kind === 'HELD_BY_LENDER' ? 'held by the lender' : (u.label || 'other')}`).join('')}
          </p>
          <p className="text-gray-500">Secured by {r.kept.join(', ') || '—'}{r.released.length ? <> · <span className="text-emerald-400">released: {r.released.join(', ')}</span></> : null}{r.notes ? ` · ${r.notes}` : ''}</p>
          <button disabled={busy === r.id} onClick={async () => {
            if (!confirm('Undo this refinance? The old loan comes back as it was, and what the refinance recorded (the new loan if nothing else is on it, the tax payment, closing costs, the pending cash) is removed.')) return;
            setBusy(r.id); setMsg(null);
            try { const u = await undoRefinance(r.id); setMsg(u.keptNewLoan ? 'Undone. The new loan has payments logged, so it was kept.' : 'Undone.'); onChanged(); }
            catch (x) { setMsg(describeApiError(x, 'Could not undo it.')); }
            finally { setBusy(null); }
          }} className="mt-1 text-gray-400 hover:text-red-400 disabled:opacity-50">{busy === r.id ? 'Undoing…' : 'Undo the refinance'}</button>
        </div>
      ))}
      {msg && <p className="text-gray-300">{msg}</p>}
    </div>
  );
}

/** What a loan is secured by: its property and the others (cross-collateral), each released on a day or put back. */
export function CollateralCard({ loan, properties, onChanged }: { loan: Loan; properties: Property[]; onChanged: () => void }) {
  const [adding, setAdding] = useState('');
  const [releasing, setReleasing] = useState<string | null>(null);
  const [releaseDate, setReleaseDate] = useState(todayISO());
  const [err, setErr] = useState<string | null>(null);
  const rows = loan.collateral ?? [];
  const others = properties.filter(p => p.id !== loan.propertyId && !rows.some(c => c.propertyId === p.id));
  if (!loan.property && !rows.length && !loan.isActive) return null;
  const act = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); onChanged(); } catch (x) { setErr(describeApiError(x, 'That did not go through.')); } };
  return (
    <div className="card p-4 mt-4 text-xs">
      <p className="text-sm font-medium text-white mb-2">Secured by</p>
      {loan.property && <p className="text-gray-200">{loan.property.nickname || loan.property.address} <span className="text-gray-500">· its property</span></p>}
      {rows.map(c => (
        <div key={c.id} className="flex flex-wrap items-center gap-2 mt-1">
          <span className={c.releasedAt ? 'text-gray-500 line-through' : 'text-gray-200'}>{c.property.nickname || c.property.address}</span>
          {c.releasedAt
            ? <span className="text-emerald-400">released {fmtDate(c.releasedAt)}{c.releaseNote ? ` · ${c.releaseNote}` : ''}</span>
            : <span className="text-gray-500">also secures it</span>}
          {releasing === c.propertyId ? (
            <>
              <input type="date" value={releaseDate} onChange={e => setReleaseDate(e.target.value)} className={`${input} w-36`} />
              <button onClick={() => void act(async () => { await releaseLoanCollateral(loan.id, c.propertyId, releaseDate); setReleasing(null); })} className="text-amber-400 hover:text-amber-300">Release</button>
              <button onClick={() => setReleasing(null)} className="text-gray-500">Cancel</button>
            </>
          ) : c.releasedAt ? (
            <button onClick={() => void act(() => releaseLoanCollateral(loan.id, c.propertyId, null))} className="text-gray-400 hover:text-amber-400">Put back</button>
          ) : (
            <>
              {loan.isActive && <button onClick={() => setReleasing(c.propertyId)} className="text-gray-400 hover:text-amber-400">Released…</button>}
              <button onClick={() => { if (confirm('Take this property off the loan? (For one entered by mistake — use Released… when the lender let it go.)')) void act(() => removeLoanCollateral(loan.id, c.propertyId)); }} className="text-gray-500 hover:text-red-400">Remove</button>
            </>
          )}
        </div>
      ))}
      {loan.isActive && others.length > 0 && (
        <div className="flex items-center gap-2 mt-2">
          <select value={adding} onChange={e => setAdding(e.target.value)} className={input}>
            <option value="">Also secured by another property…</option>
            {others.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
          </select>
          {adding && <button onClick={() => void act(async () => { await addLoanCollateral(loan.id, adding); setAdding(''); })} className="text-amber-400 hover:text-amber-300">Add</button>}
        </div>
      )}
      {err && <p className="text-red-400 mt-1">{err}</p>}
    </div>
  );
}
