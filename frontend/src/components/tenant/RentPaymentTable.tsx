import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { updateRentPayment, deleteRentPayment, rentPaymentToUtilities, getBankAccounts, getPastDueHistory, getLeases, setPastDueAfter, undoPastDueSet, type PastDueSet } from '../../api/client';
import LeasePicker, { type PickableLease } from '../ui/LeasePicker';
import type { BankAccount, RentPayment, RentPaymentMethod } from '../../types';
import { RENT_PAYMENT_METHOD_LABELS, BANK_LINKED_METHODS, creditLabel } from '../../types';
import { fmtDate } from '../../lib/date';
import { bankAccountLabel } from '../../lib/bankAccountLabel';
import { WALLET_PAGE } from '../../lib/moneyPicture';

/**
 * Logged rent payments with Edit on each row — the same table under a rent
 * row (Finances → Income → Rent) and on the tenant's page, so a payment can
 * be corrected wherever it is looked at.
 */
const money = (n: number) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

/** Rent paid this way stays in that wallet (Cash, checks & apps) until it is moved. */
const WALLET_OF: Partial<Record<RentPaymentMethod, string>> = { CASH: 'Cash on hand', VENMO: 'Venmo', CASH_APP: 'Cash App', PAYPAL: 'PayPal', APPLE_CASH: 'Apple Cash' };
const ON_HAND = new Set<RentPaymentMethod>(['CHECK', 'MONEY_ORDER']);

/** Where the money went: the bank account it was deposited into, the wallet it sits in, or a check still on hand. */
function DepositedTo({ p }: { p: RentPayment }) {
  if (p.method === 'CREDIT') return <span className="text-gray-600">—</span>;
  const deposited = p.depositedAt;
  if (p.bankAccount) {
    const day = deposited && deposited.slice(0, 10) !== String(p.paidDate).slice(0, 10) ? ` · ${fmtDate(deposited, 'MMM d')}` : '';
    return <span className="text-gray-300" title={bankAccountLabel(p.bankAccount)}>{bankAccountLabel(p.bankAccount)}{day}</span>;
  }
  if (ON_HAND.has(p.method) && p.status === 'RECEIVED') {
    return <Link to={WALLET_PAGE} className="text-amber-400 hover:underline" title="Mark it deposited under Cash, checks & apps → Checks, or pick the account with Edit">On hand — not deposited</Link>;
  }
  const wallet = WALLET_OF[p.method];
  if (wallet) return <Link to={WALLET_PAGE} className="text-gray-400 hover:underline">{wallet}</Link>;
  return <span className="text-gray-600" title="Edit to say which account it went into">Not recorded</span>;
}

/** The past due right after a payment: red while something is owed, "paid up" at zero, a credit below it. */
function PastDueCell({ value, pending }: { value: number | null | undefined; pending: boolean }) {
  if (pending) return <span className="font-sans text-gray-600" title="Not received yet: it changes nothing until it arrives">—</span>;
  if (value === undefined) return <span className="text-gray-700">…</span>;
  if (value === null) return <span className="text-gray-600">—</span>;
  if (value > 0.005) return <span className="text-red-400">{money(value)}</span>;
  if (value < -0.005) return <span className="text-sky-300" title="Paid ahead: a credit toward rent not due yet">{money(-value)} credit</span>;
  return <span className="font-sans text-emerald-500">paid up</span>;
}

/**
 * The bank's pending and posted copies of one transfer were both logged before Oct 31, 2026 (#400 stopped it for new
 * ones): the later of two payments from a bank or payment-email match, the same day, amount and account, is likely
 * the other's copy. Only flagged — two real payments of the same amount on one day do happen.
 */
const COPIES_STOPPED = '2026-11-01';
const FROM_MATCH = /^(Matched from|Auto-logged|Logged from)\b/;
function likelyCopies(payments: RentPayment[]): Set<string> {
  const out = new Set<string>();
  const key = (p: RentPayment) => `${String(p.paidDate).slice(0, 10)}|${Number(p.amount).toFixed(2)}|${p.bankAccountId ?? ''}|${p.periodDate.slice(0, 7)}`;
  const seen = new Map<string, RentPayment>();
  const byLogged = [...payments].sort((a, b) => String((a as any).createdAt ?? '').localeCompare(String((b as any).createdAt ?? '')));
  for (const p of byLogged) {
    if (String(p.paidDate).slice(0, 10) >= COPIES_STOPPED || !FROM_MATCH.test(p.notes ?? '') || p.status !== 'RECEIVED') continue;
    const k = key(p);
    if (seen.has(k)) out.add(p.id); else seen.set(k, p);
  }
  return out;
}

// The owner's bank accounts, loaded once for the account picker.
let accountsOnce: Promise<BankAccount[]> | null = null;
const loadAccounts = () => (accountsOnce ??= getBankAccounts().then(a => a.filter(x => x.accountType !== 'CREDIT_CARD')).catch(() => { accountsOnce = null; return []; }));

export default function RentPaymentTable({ payments, onEdited }: {
  payments: RentPayment[];
  /** A payment was changed or deleted: reload whatever shows it. */
  onEdited: () => void;
}) {
  const monthOf = (iso: string) => fmtDate(iso, 'MMM yyyy');
  const day = (iso: string) => fmtDate(iso, 'MMM d, yyyy');
  const [editing, setEditing] = useState<string | null>(null);
  // What the tenant owed right after each payment, walked back from today's balance
  // (GET /api/leases/:id/past-due-history). Loaded again whenever the payments change.
  const leaseId = payments.length && payments.every(p => p.leaseId === payments[0].leaseId) ? payments[0].leaseId : null;
  const [pastDue, setPastDue] = useState<Record<string, number | null> | null>(null);
  // Past dues the owner set by hand on a payment (Set past due here…), and the row being set.
  const [sets, setSets] = useState<PastDueSet[]>([]);
  const [setting, setSetting] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!leaseId) { setPastDue(null); setSets([]); return; }
    let live = true;
    getPastDueHistory(leaseId).then(r => { if (live) { setPastDue(r.byPayment); setSets(r.adjustments ?? []); } }).catch(() => { if (live) setPastDue(null); });
    return () => { live = false; };
  }, [leaseId, payments, reload]);
  const copies = likelyCopies(payments);
  const setOn = (id: string) => sets.filter(a => a.afterPaymentId === id);
  // Set on a payment deleted since: still in force, listed below the table so it can be undone.
  const orphanSets = sets.filter(a => !a.afterPaymentId || !payments.some(p => p.id === a.afterPaymentId));
  async function undoSet(a: PastDueSet) {
    if (!leaseId || !confirm(`Undo the past due set by hand (${money(a.setTo)})? The payments from there on go back to Sollux's figures.`)) return;
    await undoPastDueSet(leaseId, a.id);
    setReload(n => n + 1); onEdited();
  }
  // Newest first by the day paid; two payments the same day show the later
  // month on top (August above July), then the one logged last.
  const rows = [...payments].sort((a, b) =>
    String(b.paidDate).slice(0, 10).localeCompare(String(a.paidDate).slice(0, 10))
    || String(b.periodDate).slice(0, 10).localeCompare(String(a.periodDate).slice(0, 10))
    || String((b as any).createdAt ?? '').localeCompare(String((a as any).createdAt ?? '')));
  return (
    <table className="text-xs w-full max-w-5xl">
      <thead>
        <tr className="text-gray-500">
          <th className="text-left pb-1 font-normal">For month</th>
          <th className="text-left pb-1 font-normal">Paid on</th>
          <th className="text-right pb-1 font-normal">Amount</th>
          <th className="text-right pb-1 font-normal">To arrears</th>
          <th className="text-right pb-1 pl-3 font-normal" title="What the tenant owed right after this payment: all rent due by then (on the due day) less everything paid by then">Past due after</th>
          <th className="text-left pb-1 pl-4 font-normal">Method</th>
          <th className="text-left pb-1 pl-4 font-normal">Deposited to</th>
          <th className="text-left pb-1 pl-4 font-normal">Status</th>
          <th className="text-left pb-1 pl-4 font-normal">Notes</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map(p => editing === p.id ? (
          <PaymentEditRow key={p.id} payment={p} onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); onEdited(); }} />
        ) : (<Fragment key={p.id}>
          <tr className="border-t border-white/5">
            <td className="py-1 text-gray-200">{monthOf(p.periodDate)}</td>
            <td className="py-1 text-gray-400">{day(p.paidDate)}</td>
            <td className="py-1 text-right text-emerald-500 font-mono">{money(Number(p.amount))}</td>
            <td className="py-1 text-right text-gray-500 font-mono">{p.applyTo === 'HISTORY' ? <span className="font-sans" title="Logged for the record; back rent was left as it is">record only</span> : Number(p.appliedToArrears) > 0 ? money(Number(p.appliedToArrears)) : '—'}</td>
            <td className="py-1 pl-3 text-right font-mono">
              {leaseId && p.status === 'RECEIVED' && pastDue?.[p.id] != null ? (
                <button type="button" onClick={() => setSetting(setting === p.id ? null : p.id)} className="hover:underline decoration-dotted"
                  title="Set the past due right after this payment, as you know it: this payment and the ones after follow it, the ones before stay">
                  <PastDueCell value={pastDue[p.id]} pending={false} />
                </button>
              ) : <PastDueCell value={pastDue ? pastDue[p.id] : undefined} pending={p.status !== 'RECEIVED'} />}
              {setOn(p.id).map(a => (
                <div key={a.id} className="font-sans text-[10px] text-gray-500">set by hand · <button type="button" onClick={() => void undoSet(a)} className="hover:text-amber-400 underline">undo</button></div>
              ))}
            </td>
            <td className="py-1 pl-4 text-gray-400">{p.method === 'CREDIT' ? <span className="text-sky-300" title="A credit toward rent — no money received">Credit · {creditLabel(p.creditFor)}</span> : RENT_PAYMENT_METHOD_LABELS[p.method] ?? p.method}</td>
            <td className="py-1 pl-4 max-w-[220px] truncate"><DepositedTo p={p} /></td>
            <td className={`py-1 pl-4 ${p.status === 'RECEIVED' ? 'text-emerald-500' : 'text-amber-500'}`}>{p.status === 'RECEIVED' ? 'received' : 'pending'}</td>
            <td className="py-1 pl-4 text-gray-500 truncate max-w-[200px]">
              {copies.has(p.id) && (
                <span className="mr-1.5 rounded px-1 py-px text-[10px] text-amber-300" style={{ background: 'rgba(245,166,35,0.12)' }}
                  title="Same day, amount and account as another payment matched from the bank. Before Oct 31, 2026 the bank's pending and posted copies of one transfer were both logged. If it is the same transfer, delete this one (Edit → Delete): back rent moves from this payment on.">logged twice?</span>
              )}
              {p.notes || ''}
            </td>
            <td className="py-1 pl-4 text-right"><button onClick={() => setEditing(p.id)} className="text-gray-500 hover:text-amber-400">Edit</button></td>
          </tr>
          {setting === p.id && leaseId && (
            <SetPastDueRow leaseId={leaseId} payment={p} current={pastDue?.[p.id] ?? 0}
              onCancel={() => setSetting(null)} onSaved={() => { setSetting(null); setReload(n => n + 1); onEdited(); }} />
          )}
        </Fragment>))}
        {orphanSets.map(a => (
          <tr key={a.id} className="border-t border-white/5 text-gray-500">
            <td colSpan={10} className="py-1">Past due set by hand to {money(a.setTo)} on {day(a.onDate)}, on a payment deleted since · <button type="button" onClick={() => void undoSet(a)} className="hover:text-amber-400 underline">undo</button></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * The past due right after one payment, as the owner knows it (a ledger, a notice, their own count): saved, the
 * back-rent balance moves by the difference, so this payment reads that figure, the ones after follow from it and
 * the ones before stay as they were. Undone from the row ("set by hand · undo").
 */
function SetPastDueRow({ leaseId, payment, current, onCancel, onSaved }: { leaseId: string; payment: RentPayment; current: number; onCancel: () => void; onSaved: () => void }) {
  const [amount, setAmount] = useState(String(Math.max(0, current)));
  const [preview, setPreview] = useState<{ delta: number; balanceNow: number } | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const n = parseFloat(amount);
  useEffect(() => {
    setPreview(null); setErr('');
    if (!(n >= 0)) return;
    const t = setTimeout(() => {
      setPastDueAfter(leaseId, { paymentId: payment.id, amount: n })
        .then(r => setPreview({ delta: r.delta, balanceNow: r.balanceNow }))
        .catch(e => setErr(e?.response?.data?.error ?? 'Could not work it out.'));
    }, 300);
    return () => clearTimeout(t);
  }, [leaseId, payment.id, n]);
  async function save() {
    setBusy(true); setErr('');
    try { await setPastDueAfter(leaseId, { paymentId: payment.id, amount: n, save: true }); onSaved(); }
    catch (e: any) { setErr(e?.response?.data?.error ?? 'Could not save it.'); }
    finally { setBusy(false); }
  }
  const moved = preview && Math.abs(preview.delta) >= 0.005;
  return (
    <tr className="border-t border-white/5" style={{ background: 'rgba(245,166,35,0.04)' }}>
      <td colSpan={10} className="py-2 px-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-gray-300">Past due right after the {money(Number(payment.amount))} paid {fmtDate(payment.paidDate, 'MMM d')}:</span>
          <input type="number" min={0} step="0.01" value={amount} onChange={e => setAmount(e.target.value)} className="input-dark text-xs w-28 py-0.5" autoFocus />
          <button type="button" onClick={() => void save()} disabled={busy || !moved} className="btn-primary text-xs px-3 py-1 disabled:opacity-40">{busy ? 'Saving…' : 'Set it'}</button>
          <button type="button" onClick={onCancel} className="text-gray-500 hover:text-white">Cancel</button>
        </div>
        <p className="text-[11px] mt-1 text-gray-500">
          {err ? <span className="text-red-400">{err}</span>
            : !preview ? `Sollux has ${money(current)} here.`
            : !moved ? `That is what Sollux has here (${money(current)}).`
            : `Sollux has ${money(current)} here. This payment and the ones after it go ${preview.delta > 0 ? 'up' : 'down'} by ${money(Math.abs(preview.delta))}; the ones before stay. Back rent today becomes ${money(preview.balanceNow)}.`}
        </p>
      </td>
    </tr>
  );
}

/** One logged payment opened for correction: month, date, amount, where it
 *  goes, method, status and notes. The server re-splits current rent and
 *  arrears on save, and puts back what a deleted payment took off arrears. */
function PaymentEditRow({ payment: p, onCancel, onSaved }: { payment: RentPayment; onCancel: () => void; onSaved: () => void }) {
  const [f, setF] = useState({
    month: p.periodDate.slice(0, 7),
    paidDate: p.paidDate.slice(0, 10),
    amount: String(Number(p.amount)),
    applyTo: (p.applyTo ?? (Number(p.appliedToArrears) > 0 && Number(p.appliedToArrears) >= Number(p.amount) ? 'ARREARS' : 'CURRENT')) as 'CURRENT' | 'ARREARS',
    method: p.method as RentPaymentMethod,
    status: p.status as 'PENDING' | 'RECEIVED',
    notes: p.notes ?? '',
    bankAccountId: p.bankAccountId ?? '',
  });
  const [accounts, setAccounts] = useState<BankAccount[]>([]);
  useEffect(() => { void loadAccounts().then(setAccounts); }, []);
  const bankLinked = BANK_LINKED_METHODS.includes(f.method);
  const [busy, setBusy] = useState(false);
  // Logged on the wrong tenant: moved to the right one (its back rent comes off theirs, the first one's goes back).
  const [moving, setMoving] = useState<PickableLease[] | null>(null);
  async function startMove() {
    setErr(null);
    try { setMoving((await getLeases()).filter(l => l.id !== p.leaseId) as PickableLease[]); }
    catch { setErr('Could not load the tenants.'); }
  }
  async function moveTo(leaseId: string) {
    if (!leaseId || !moving) return;
    const l = moving.find(x => x.id === leaseId);
    const who = l?.leaseTenants?.map(t => t.tenant.fullName).join(', ') || 'that tenant';
    if (!confirm(`Move this ${money(Number(p.amount))} payment to ${who}? It comes off this tenant's record (what it paid toward their back rent is owed again) and counts for ${who} instead.`)) return;
    setBusy(true); setErr(null);
    try { await updateRentPayment(p.id, { leaseId }); onSaved(); }
    catch (e: any) { setErr(e?.response?.data?.error ?? 'Could not move that payment.'); setBusy(false); }
  }
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF(x => ({ ...x, [k]: e.target.value }));
  const input = 'input-dark text-xs py-1 px-1.5';

  async function save() {
    const amount = parseFloat(f.amount);
    if (!(amount > 0)) { setErr('Enter an amount greater than zero.'); return; }
    if (!/^\d{4}-\d{2}$/.test(f.month) || !f.paidDate) { setErr('Pick the month and the date paid.'); return; }
    setBusy(true); setErr(null);
    try {
      // The account only when it changed (a method that does not go to a bank has none).
      const account = bankLinked ? f.bankAccountId || null : null;
      await updateRentPayment(p.id, {
        periodDate: `${f.month}-01`, paidDate: f.paidDate, amount, applyTo: f.applyTo,
        method: f.method, status: f.status, notes: f.notes || null,
        ...(account !== (p.bankAccountId ?? null) ? { bankAccountId: account } : {}),
      });
      onSaved();
    } catch (e: any) { setErr(e?.response?.data?.error ?? 'Could not save that payment.'); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!confirm(`Delete this ${money(Number(p.amount))} payment? What it paid is owed again: the past due after it and after every later payment goes up by it, and the ones before stay.`)) return;
    setBusy(true); setErr(null);
    try { await deleteRentPayment(p.id); onSaved(); }
    catch (e: any) { setErr(e?.response?.data?.error ?? 'Could not delete that payment.'); setBusy(false); }
  }

  async function toUtilities() {
    if (!confirm(`Was this ${money(Number(p.amount))} the tenant paying utilities back? It comes off the rent and is recorded as a utility payment.`)) return;
    setBusy(true); setErr(null);
    try { await rentPaymentToUtilities(p.id); onSaved(); }
    catch (e: any) { setErr(e?.response?.data?.error ?? 'Could not move that payment.'); setBusy(false); }
  }

  const tint = { background: 'rgba(245,166,35,0.04)' };
  return (
    <>
    <tr className="border-t border-white/5 align-top" style={tint}>
      <td className="py-1.5 pr-2"><input type="month" value={f.month} onChange={set('month')} className={`${input} w-32`} /></td>
      <td className="py-1.5 pr-2"><input type="date" value={f.paidDate} onChange={set('paidDate')} className={`${input} w-32`} /></td>
      <td className="py-1.5 pr-2 text-right"><input type="number" step="0.01" min="0" value={f.amount} onChange={set('amount')} className={`${input} w-20 text-right`} /></td>
      <td className="py-1.5 pr-2 text-right">
        <select value={f.applyTo} onChange={set('applyTo')} className={input} title="Where the payment goes first">
          <option value="CURRENT">Month first</option>
          <option value="ARREARS">Arrears first</option>
          <option value="HISTORY">Record only</option>
        </select>
      </td>
      <td />
      <td className="py-1.5 pl-4">
        <select value={f.method} onChange={set('method')} className={`${input} w-28`}>
          {Object.entries(RENT_PAYMENT_METHOD_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </td>
      <td className="py-1.5 pl-4">
        {bankLinked ? (
          <select value={f.bankAccountId} onChange={set('bankAccountId')} className={`${input} w-32`} title="The account it was deposited into">
            <option value="">{ON_HAND.has(f.method) ? 'On hand' : 'Not recorded'}</option>
            {accounts.map(a => <option key={a.id} value={a.id}>{bankAccountLabel(a)}</option>)}
            {f.bankAccountId && !accounts.some(a => a.id === f.bankAccountId) && p.bankAccount && <option value={f.bankAccountId}>{bankAccountLabel(p.bankAccount)}</option>}
          </select>
        ) : <span className="text-gray-500">{WALLET_OF[f.method] ?? '—'}</span>}
      </td>
      <td className="py-1.5 pl-4">
        <select value={f.status} onChange={set('status')} className={input}>
          <option value="RECEIVED">received</option>
          <option value="PENDING">pending</option>
        </select>
      </td>
      <td className="py-1.5 pl-4"><input value={f.notes} onChange={set('notes')} placeholder="Notes" className={`${input} w-full min-w-[90px]`} /></td>
      <td />
    </tr>
    {/* The buttons on their own line: with every column open, a row no longer fits beside them. */}
    <tr style={tint}>
      <td colSpan={10} className="pb-2 pt-0.5 whitespace-nowrap">
        <button onClick={save} disabled={busy} className="text-amber-400 hover:text-amber-300 disabled:opacity-50">{busy ? 'Saving…' : 'Save'}</button>
        <button onClick={onCancel} disabled={busy} className="text-gray-500 hover:text-gray-300 ml-3">Cancel</button>
        {p.method !== 'CREDIT' && (
          <button onClick={toUtilities} disabled={busy} className="text-sky-400 hover:text-sky-300 ml-3" title="The tenant paid utilities back with this, not rent">It was utilities</button>
        )}
        <button onClick={() => (moving ? setMoving(null) : void startMove())} disabled={busy} className="text-amber-400 hover:text-amber-300 ml-3" title="Logged on the wrong tenant">{moving ? 'Keep it here' : 'Move to another tenant…'}</button>
        <button onClick={remove} disabled={busy} className="text-red-400 hover:text-red-300 ml-3">Delete</button>
        {err && <span className="text-red-400 ml-3 whitespace-normal">{err}</span>}
        {moving && (
          <div className="mt-2 max-w-xl whitespace-normal">
            <LeasePicker leases={moving} value="" onChange={id => void moveTo(id)} emptyLabel="Choose the tenant it belongs to…" />
          </div>
        )}
      </td>
    </tr>
    </>
  );
}

