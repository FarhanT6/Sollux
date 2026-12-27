import { useEffect, useMemo, useRef, useState } from 'react';
import MonthPicker, { monthsAround } from '../payments/MonthPicker';
import { createRentPayment, getLease, getBankAccounts, getReimbursableItems, payUtilityInvoice, createReimbursementPayment, logSplitPayment, type OpenInvoice } from '../../api/client';
import PaymentSplit, { emptySplit, splitProblem, splitParts, type SplitDraft } from '../payments/PaymentSplit';
import ExtraChoice, { defaultExtra, extraSplit, type ExtraPick } from '../payments/ExtraChoice';
import type { BankAccount, Lease, RentPaymentMethod } from '../../types';
import { RENT_PAYMENT_METHODS, RENT_PAYMENT_METHOD_LABELS, BANK_LINKED_METHODS, CREDIT_REASONS, type CreditReason } from '../../types';
import { todayISO, thisMonthISO } from '../../lib/date';
import { fmtMoney } from '../../lib/money';
import { bankAccountLabel } from '../../lib/bankAccountLabel';
import { describeApiError } from '../../lib/apiError';
import { owedByMonth, backRentMonths, type BackRentMonth } from '../../lib/rentMonths';
import Overlay from '../ui/Overlay';

/**
 * Logging a rent payment, the same form wherever it is opened (rent roll,
 * budget). Two dates matter and they are different things:
 *  - "Rent for" is the month's rent the payment pays — September's rent paid
 *    on October 3rd is still September's;
 *  - "Date received" is the day the money arrived.
 * Anything over the month's rent goes to back rent (arrears) on its own.
 *
 * Utilities: the same dialog logs a tenant paying back utilities, on their
 * open utility invoice (or on the lease's utility payments when none is open).
 * Split: one payment that is several things — the month's rent, its late fee,
 * the security deposit, utilities — each part as the owner types it, filled
 * in from what is owed (components/payments/PaymentSplit.tsx; a move-in's
 * rent and deposit, rent with the utilities paid back, rent with the fee).
 *
 * Credit: rent settled without money — the tenant paid for a repair or a bill,
 * a concession, a deposit applied. It says what for; a cost the tenant paid is
 * also recorded as that property's expense (rent income and the expense net out).
 */
export interface LogRentTarget {
  leaseId: string; tenant: string; unit: string; property: string;
  rent: number; arrears: number; remainingThisMonth?: number | null;
}

const monthLabel = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
};
const monthOptions = (center: string) => monthsAround(center);

export default function LogRentPaymentModal({ target, period, method: initialMethod, utilities, onClose, onSaved }: {
  /** method: how it was paid, when it is already known (opened from a wallet in Cash, checks & apps). */
  target: LogRentTarget; period?: string; method?: RentPaymentMethod; onClose: () => void; onSaved: () => void;
  /** Opened to log utilities paid back for a month's bill (Rent & tenants → Utility reimbursements), and what is left of the tenant's share. */
  utilities?: { month: string; amount: number | null };
}) {
  const thisMonth = thisMonthISO();
  const typed = useRef(false);
  const owedNow = target.remainingThisMonth ?? target.rent;
  const [amount, setAmount] = useState(utilities ? utilities.amount?.toFixed(2) ?? '' : String(owedNow > 0 ? owedNow : target.rent));
  const [forMonth, setForMonth] = useState(period || thisMonth);
  const [paidDate, setPaidDate] = useState(() => todayISO());
  const [method, setMethod] = useState<RentPaymentMethod>(initialMethod ?? 'ZELLE');
  const [pending, setPending] = useState(false);
  const [allToArrears, setAllToArrears] = useState(false);
  // A past payment logged only for the record: back rent is left as the owner has it.
  const [recordOnly, setRecordOnly] = useState(false);
  const [bankAccountId, setBankAccountId] = useState('');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [accounts, setAccounts] = useState<BankAccount[]>([]);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Rent, a utility payment (on the lease's utility invoices), a split across several, or a credit.
  const [kind, setKind] = useState<'rent' | 'split' | 'utilities' | 'credit'>(utilities ? 'utilities' : 'rent');
  // Split: each part as typed, filled in from what is owed.
  const [split, setSplit] = useState<SplitDraft>(emptySplit);
  // Credit toward rent: what for, and whether to record the property expense the tenant paid.
  const [creditFor, setCreditFor] = useState<CreditReason>('REPAIR');
  const [recordExpense, setRecordExpense] = useState(true);
  const reason = CREDIT_REASONS.find(r => r.key === creditFor)!;
  const [invoices, setInvoices] = useState<OpenInvoice[] | null>(null);
  const [invoiceId, setInvoiceId] = useState('');
  // Utilities on no invoice: the month whose bill they pay back; '' goes by the date received.
  const [billMonth, setBillMonth] = useState(utilities?.month ?? '');
  useEffect(() => {
    if (kind !== 'utilities' || invoices) return;
    getReimbursableItems(target.leaseId)
      .then(r => {
        const open = r.invoices.filter(i => i.outstanding > 0.005).sort((a, b) => a.periodStart.localeCompare(b.periodStart));
        setInvoices(open);
        // Opened for one month's bill: the invoice that covers it, if there is one.
        const first = utilities ? open.find(i => i.periodStart.slice(0, 7) <= utilities.month && i.periodEnd.slice(0, 7) >= utilities.month) : open[0];
        if (first) { setInvoiceId(first.id); if (kind === 'utilities' && !typed.current) setAmount(first.outstanding.toFixed(2)); }
      })
      .catch(() => setInvoices([]));
  }, [kind, invoices, target.leaseId, utilities]);
  const invoiceLabel = (i: OpenInvoice) => {
    const a = monthLabel(i.periodStart.slice(0, 7)), b = monthLabel(i.periodEnd.slice(0, 7));
    return a === b ? a : `${a} – ${b}`;
  };

  useEffect(() => { getBankAccounts().then(a => setAccounts(a.filter(x => x.accountType !== 'CREDIT_CARD'))).catch(() => {}); }, []);
  const months = useMemo(() => monthOptions(thisMonth), [thisMonth]);
  // What each month still owes, so the amount follows the month picked (September picked: September's rent, less what is logged for it).
  const [owed, setOwed] = useState<Map<string, { rent: number; owed: number }> | null>(null);
  // The months the back rent is for, to say where this payment goes and what stays owed.
  const [backMonths, setBackMonths] = useState<BackRentMonth[]>([]);
  useEffect(() => {
    getLease(target.leaseId).then(l => {
      setOwed(owedByMonth({ ...l, arrearsBalance: target.arrears }, months, thisMonth));
      if (target.arrears > 0.005) setBackMonths(backRentMonths({ ...l, arrearsBalance: target.arrears }, thisMonth));
    }).catch(() => setOwed(new Map()));
  }, [target.leaseId, months, thisMonth, target.arrears]);
  const monthFacts = (m: string): { rent: number; owed: number } | null =>
    m === thisMonth && target.remainingThisMonth != null ? { rent: target.rent, owed: target.remainingThisMonth } : owed?.get(m) ?? null;
  const owedFor = (m: string) => monthFacts(m)?.owed ?? null;
  // A month paid in full still offers its full rent (a second payment logged on purpose), as this month always has.
  const rentFor = (m: string) => { const f = monthFacts(m); return f && f.owed > 0.005 ? f.owed : f && f.rent > 0.005 ? f.rent : target.rent; };
  // Opened on another month (a month picked where it was opened): its amount, once known, unless one was typed.
  useEffect(() => {
    if (owed && !typed.current && forMonth !== thisMonth && kind === 'rent') setAmount(String(rentFor(forMonth)));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owed]);
  const pickMonth = (m: string) => {
    setForMonth(m);
    // The amount follows the month picked — unless the owner typed one: picking November after typing $300 kept $300.
    if (kind === 'rent' && !allToArrears && !typed.current) setAmount(String(rentFor(m)));
  };
  const owedNote = (() => {
    if (kind !== 'rent') return null;
    const f = monthFacts(forMonth);
    if (!f) return null;
    if (f.rent <= 0.005) return `The lease had not started in ${monthLabel(forMonth)}.`;
    if (f.owed <= 0.005) return `${monthLabel(forMonth)} is already paid in full.`;
    return f.owed < f.rent - 0.005 ? `${fmtMoney(f.owed)} still owed for ${monthLabel(forMonth)}.` : null;
  })();
  const amt = parseFloat(amount);
  const extra = kind === 'credit' && !allToArrears && !recordOnly && amt > target.rent ? amt - target.rent : 0;
  // Rent over what the month owes: the owner says what the extra is for (next month, back rent, utilities, a late
  // fee, something else), and it is logged as a split. Not for money promised (pending) or logged for the record.
  const [extraPick, setExtraPick] = useState<ExtraPick>(() => defaultExtra(target.arrears));
  const monthOwed = monthFacts(forMonth)?.owed ?? target.rent;
  const rentExtra = kind === 'rent' && !allToArrears && !recordOnly && !pending && amt > monthOwed + 0.005 ? Math.round((amt - monthOwed) * 100) / 100 : 0;

  async function save() {
    if (!(amt > 0)) { setErr(kind === 'credit' ? 'Enter the amount credited.' : 'Enter the amount received.'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paidDate)) { setErr('Enter the date the money was received.'); return; }
    setSaving(true); setErr(null);
    const note = [reference ? `Ref ${reference}` : null, notes || null].filter(Boolean).join(' · ') || null;
    const bank = bankAccountId && BANK_LINKED_METHODS.includes(method) ? bankAccountId : null;
    if (rentExtra > 0) {
      try {
        await logSplitPayment({ leaseId: target.leaseId, amount: amt, paidDate, method, bankAccountId: bank, notes: note, parts: extraSplit(extraPick, Math.max(0, monthOwed), rentExtra, forMonth) });
        onSaved();
      } catch (e) {
        setErr(describeApiError(e, 'The payment was not saved.'));
      } finally { setSaving(false); }
      return;
    }
    if (kind === 'split') {
      const problem = splitProblem(split, amt);
      if (problem) { setErr(problem); setSaving(false); return; }
      try {
        await logSplitPayment({ leaseId: target.leaseId, amount: amt, paidDate, method, bankAccountId: bank, notes: note, parts: splitParts(split, forMonth) });
        onSaved();
      } catch (e) {
        setErr(describeApiError(e, 'The payment was not saved.'));
      } finally { setSaving(false); }
      return;
    }
    if (kind === 'credit') {
      if (!notes.trim()) { setErr('Say what the credit is for — e.g. "replaced the water heater" or "move-in special".'); setSaving(false); return; }
      try {
        await createRentPayment({
          leaseId: target.leaseId, periodDate: `${forMonth}-01T00:00:00.000Z`, amount: amt, paidDate, method: 'CREDIT', status: 'RECEIVED',
          creditFor, recordExpense: !!reason.expense && recordExpense, notes: notes.trim(),
          ...(recordOnly ? { applyTo: 'HISTORY' as const } : allToArrears ? { appliedToArrears: amt } : {}),
        });
        onSaved();
      } catch (e) {
        setErr(describeApiError(e, 'The credit was not saved.'));
      } finally { setSaving(false); }
      return;
    }
    if (kind === 'utilities') {
      try {
        if (invoiceId) await payUtilityInvoice(invoiceId, { amount: amt, paidAt: paidDate, method, bankAccountId: bank, notes: note });
        else await createReimbursementPayment(target.leaseId, { amount: amt, paidDate, method, bankAccountId: bank, notes: note, allocations: [], forMonth: billMonth || null });
        onSaved();
      } catch (e) {
        setErr(describeApiError(e, 'The utility payment was not saved.'));
      } finally { setSaving(false); }
      return;
    }
    try {
      await createRentPayment({
        leaseId: target.leaseId,
        periodDate: `${forMonth}-01T00:00:00.000Z`,
        amount: amt,
        paidDate,
        method,
        status: pending ? 'PENDING' : 'RECEIVED',
        ...(recordOnly ? { applyTo: 'HISTORY' as const } : allToArrears ? { appliedToArrears: amt } : {}),
        ...(bankAccountId && BANK_LINKED_METHODS.includes(method) ? { bankAccountId } : {}),
        notes: [reference ? `Ref ${reference}` : null, notes || null].filter(Boolean).join(' · ') || undefined,
      });
      onSaved();
    } catch (e) {
      setErr(describeApiError(e, 'The payment was not saved.'));
    } finally { setSaving(false); }
  }

  const input = 'input-dark text-sm w-full';
  const label = 'block text-xs text-gray-500 mb-1';
  const quick = (l: string, v: number) => v > 0 && (
    <button type="button" onClick={() => { setAmount(v.toFixed(2)); setAllToArrears(l === 'Back rent only'); }}
      className="text-xs px-2 py-0.5 rounded-full border border-white/10 text-gray-400 hover:text-amber-300 hover:border-amber-500/50">{l} {fmtMoney(v)}</button>
  );

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="card p-5 w-full max-w-lg space-y-3 max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div>
          <p className="text-sm font-semibold text-white">{kind === 'credit' ? 'Credit toward rent' : `Log ${kind === 'utilities' ? 'utility' : kind === 'split' ? 'a split' : 'rent'} payment`} — {target.tenant}</p>
          <p className="text-xs text-gray-500">{target.unit} · {target.property} · rent {fmtMoney(target.rent)}{target.arrears > 0 ? <span className="text-red-400"> · {fmtMoney(target.arrears)} back rent owed</span> : null}</p>
        </div>
        {/* With back rent owed: which month it is for, and where this payment goes — a month paid beside back rent that did not move read as a mistake. */}
        {kind === 'rent' && target.arrears > 0.005 && !recordOnly && (
          <p className="text-[11px] rounded-lg px-2.5 py-1.5 text-gray-300" style={{ background: 'rgba(239,68,68,0.07)' }}>
            The {fmtMoney(target.arrears)} back rent is {backMonths.length ? <>for {backMonths.map(m => monthLabel(m.month)).join(', ')}</> : 'from earlier months'}.{' '}
            {allToArrears
              ? <>This payment pays it down; {monthLabel(forMonth)} is left as it is.</>
              : backMonths.some(m => m.month === forMonth)
                ? <>This payment is for {monthLabel(forMonth)}, so it pays that down.</>
                : <>This payment is for {monthLabel(forMonth)}; the back rent stays owed unless you pick {backMonths[0] ? monthLabel(backMonths[0].month) : 'that month'} below or tick &ldquo;All of it pays back rent&rdquo;.</>}
          </p>
        )}

        {/* What it pays: rent, or utilities the tenant pays back. */}
        <div className="flex gap-1 p-0.5 rounded-lg w-fit" style={{ background: 'rgba(255,255,255,0.05)' }}>
          {(['rent', 'split', 'utilities', 'credit'] as const).map(k => (
            <button key={k} type="button" onClick={() => {
              setKind(k); setAllToArrears(false); setPending(false);
              if (k === 'rent') setAmount(String(rentFor(forMonth)));
              else if (k === 'split') setSplit(emptySplit);
              else if (k === 'credit') setAmount('');
              else if (invoices?.[0]) { setInvoiceId(invoices[0].id); setAmount(invoices[0].outstanding.toFixed(2)); }
            }}
              title={k === 'split' ? 'One payment that is several things: rent, a late fee, the security deposit, utilities — each part as you type it' : undefined}
              className={`text-xs px-3 py-1 rounded-md ${kind === k ? 'bg-white/10 text-white' : 'text-gray-500 hover:text-gray-300'}`}>
              {k === 'rent' ? 'Rent' : k === 'split' ? 'Split: rent, deposit, utilities, fee' : k === 'utilities' ? 'Utilities' : 'Credit'}
            </button>
          ))}
        </div>

        <div>
          <span className={label}>{kind === 'credit' ? 'Amount credited toward rent' : 'Amount received'}</span>
          <input type="number" step="0.01" inputMode="decimal" className={input} value={amount} onChange={e => { typed.current = true; setAmount(e.target.value); }} autoFocus />
          {kind === 'rent' && <div className="flex flex-wrap gap-1.5 mt-1.5">
            {quick('Full rent', target.rent)}
            {target.remainingThisMonth != null && target.remainingThisMonth > 0 && target.remainingThisMonth < target.rent ? quick('Rest of this month', target.remainingThisMonth) : null}
            {quick('Rent + back rent', target.rent + target.arrears)}
            {quick('Back rent only', target.arrears)}
          </div>}
        </div>

        {kind === 'credit' && (
          <div className="space-y-2">
            <div>
              <span className={label}>Credit for</span>
              <select className={input} value={creditFor} onChange={e => setCreditFor(e.target.value as CreditReason)}>
                {CREDIT_REASONS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
              </select>
            </div>
            <div>
              <span className={label}>What for</span>
              <input className={input} value={notes} onChange={e => setNotes(e.target.value)} placeholder={creditFor === 'REPAIR' ? 'e.g. replaced the water heater, receipt from Home Depot' : creditFor === 'CONCESSION' ? 'e.g. half off first month, move-in special' : 'What the credit is for'} />
            </div>
            {reason.expense ? (
              <label className="flex items-start gap-2 text-xs text-gray-400 cursor-pointer">
                <input type="checkbox" className="mt-0.5" checked={recordExpense} onChange={e => setRecordExpense(e.target.checked)} />
                <span>Also record {amt > 0 ? fmtMoney(amt) : 'it'} as a {reason.expense.toLowerCase()} expense on this property. The tenant paid a cost that was yours: it counts as rent received and as the expense, so your books and Schedule E net out.</span>
              </label>
            ) : (
              <p className="text-[11px] text-gray-500">{reason.income ? 'Counts as rent received (income) — no money changes hands.' : "Settles rent owed but isn't income — left out of P&L, cash flow and Schedule E."}</p>
            )}
          </div>
        )}

        {kind === 'utilities' && (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <span className={label}>Utility invoice it pays</span>
              {invoices === null ? <p className="text-xs text-gray-500 py-2">Loading…</p> : (
                <select className={input} value={invoiceId} onChange={e => { setInvoiceId(e.target.value); const i = invoices.find(x => x.id === e.target.value); if (i) setAmount(i.outstanding.toFixed(2)); }}>
                  {invoices.map(i => <option key={i.id} value={i.id}>{invoiceLabel(i)} · {fmtMoney(i.outstanding)} open</option>)}
                  <option value="">Not on an invoice</option>
                </select>
              )}
            </div>
            <div>
              <span className={label}>Date received</span>
              <input type="date" className={input} value={paidDate} onChange={e => setPaidDate(e.target.value)} />
            </div>
            {invoices && !invoiceId && (
              <div className="col-span-2">
                <span className={label}>Which month&rsquo;s bill it pays back</span>
                <select className={input} value={billMonth} onChange={e => setBillMonth(e.target.value)}>
                  <option value="">Go by the date received</option>
                  {[...new Set([...(billMonth ? [billMonth] : []), ...months])].filter(m => m <= thisMonth).sort().reverse().map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
                </select>
              </div>
            )}
          </div>
        )}

        {kind !== 'utilities' && <>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <span className={label}>Rent for (which month it pays)</span>
            <MonthPicker months={months} value={forMonth} onChange={pickMonth} disabled={allToArrears} thisMonth={thisMonth}
              facts={m => { const f = monthFacts(m); return f ? { due: f.rent, owed: f.owed } : null; }} />
            {owedNote && <p className="text-[11px] text-amber-300/90 mt-1">{owedNote}</p>}
          </div>
          <div>
            <span className={label}>{kind === 'credit' ? 'Date of the credit' : 'Date received'}</span>
            <input type="date" className={input} value={paidDate} onChange={e => setPaidDate(e.target.value)} />
          </div>
        </div>

        {kind === 'split' && <PaymentSplit leaseId={target.leaseId} total={amt > 0 ? amt : 0} month={forMonth} value={split} onChange={setSplit} />}

        {(kind === 'rent' || kind === 'credit') && <label className="flex items-center gap-2 text-xs text-gray-400 cursor-pointer">
          <input type="checkbox" checked={allToArrears} onChange={e => setAllToArrears(e.target.checked)} />
          All of it pays back rent (none toward {monthLabel(forMonth)})
        </label>}
        {(kind === 'rent' || kind === 'credit') && <label className="flex items-center gap-2 text-xs text-gray-400 cursor-pointer" title="For backdating payment history when the back-rent figure you have is already right">
          <input type="checkbox" checked={recordOnly} onChange={e => setRecordOnly(e.target.checked)} />
          Record only — leave back rent as it is
        </label>}
        {kind === 'credit' && extra > 0.005 && <p className="text-xs text-gray-500">{fmtMoney(target.rent)} goes to {monthLabel(forMonth)}'s rent; the other {fmtMoney(extra)} pays down back rent.</p>}
        {rentExtra > 0 && (
          <div>
            <p className="text-xs text-gray-500 mb-1">{monthOwed > 0.005 ? `${fmtMoney(monthOwed)} goes to ${monthLabel(forMonth)}'s rent.` : `${monthLabel(forMonth)} is already paid.`}</p>
            <ExtraChoice extra={rentExtra} arrears={target.arrears} value={extraPick} onChange={setExtraPick} />
          </div>
        )}
        </>}

        {kind !== 'credit' && <>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <span className={label}>How it was paid</span>
            <select className={input} value={method} onChange={e => setMethod(e.target.value as RentPaymentMethod)}>
              {RENT_PAYMENT_METHODS.map(m => <option key={m} value={m}>{RENT_PAYMENT_METHOD_LABELS[m]}</option>)}
            </select>
          </div>
          {BANK_LINKED_METHODS.includes(method) && accounts.length > 0 ? (
            <div>
              <span className={label}>Deposited into</span>
              <select className={input} value={bankAccountId} onChange={e => setBankAccountId(e.target.value)}>
                <option value="">— Not recorded —</option>
                {accounts.map(a => <option key={a.id} value={a.id}>{bankAccountLabel(a)}</option>)}
              </select>
            </div>
          ) : <div />}
          <div>
            <span className={label}>{method === 'CHECK' || method === 'MONEY_ORDER' ? 'Check / money order #' : 'Confirmation # (optional)'}</span>
            <input className={input} value={reference} onChange={e => setReference(e.target.value)} />
          </div>
          {kind === 'rent' ? (
          <div className="flex items-end pb-2">
            <label className="flex items-center gap-2 text-xs text-gray-400 cursor-pointer">
              <input type="checkbox" checked={pending} onChange={e => setPending(e.target.checked)} />
              Promised / not received yet
            </label>
          </div>) : <div />}
        </div>
        <div><span className={label}>Notes</span><input className={input} value={notes} onChange={e => setNotes(e.target.value)} /></div>
        </>}

        {err && <p className="text-xs text-red-400">{err}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn text-xs">Cancel</button>
          <button onClick={save} disabled={saving} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : kind === 'credit' ? `Credit ${amt > 0 ? fmtMoney(amt) : ''}`.trim() : `Log ${amt > 0 ? fmtMoney(amt) : 'payment'}`}</button>
        </div>
      </div>
    </Overlay>
  );
}
