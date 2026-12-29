import { useState } from 'react';
import type { CardPaymentT, CardStatementT, CardTxnT } from '../../api/client';
import { createCardPayment, createCardTransaction, deleteCardPayment, deleteCardStatement, deleteCardTransaction, updateCardPayment, updateCardStatement, updateCardTransaction, updateCreditCard } from '../../api/client';
import { Modal } from '../ui';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';

/**
 * Every record of a card, added or edited in one dialog each: a payment, a purchase or credit, a statement's figures
 * and the balance as the card's app shows it. What a statement printed stays known on the server, so reading that
 * statement again finds an edited line instead of adding it back.
 */

export interface CardBank { id: string; name: string; last4?: string | null; accountType?: string }
/** The account's name with its last four, said once when the bank's own name already ends with them. */
export const bankName = (b: CardBank) => (b.last4 && !b.name.includes(b.last4) ? `${b.name} ••${b.last4}` : b.name);

export const TXN_CATEGORIES = ['Groceries', 'Dining', 'Gas', 'Travel', 'Shopping', 'Utilities', 'Home improvement', 'Insurance', 'Medical', 'Subscriptions', 'Entertainment', 'Services', 'Fees & interest', 'Other'];
/** What a line can be; credits take the balance down. */
const KINDS: [string, string][] = [
  ['PURCHASE', 'Purchase'], ['CREDIT', 'Refund, credit or adjustment'], ['FEE', 'Fee'], ['INTEREST', 'Interest'], ['CASH_ADVANCE', 'Cash advance'], ['BALANCE_TRANSFER', 'Balance transfer'],
];

const input = 'input-dark text-sm w-full';
const F = ({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }) => (
  <label className={`block ${wide ? 'col-span-2' : ''}`}><span className="text-xs text-gray-500 block mb-1">{label}</span>{children}</label>
);
const num = (s: string) => (s.trim() === '' ? null : Number(s));

function useSave(onDone: () => void, onClose: () => void) {
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (check: string | null, go: () => Promise<unknown>) => {
    if (check) { setErr(check); return; }
    setSaving(true); setErr(null);
    try { await go(); onDone(); onClose(); } catch (e) { setErr(describeApiError(e, 'Could not save it.')); setSaving(false); }
  };
  const remove = (ask: string, go: () => Promise<unknown>) => { if (confirm(ask)) void run(null, go); };
  return { saving, err, run, remove };
}
const Buttons = ({ saving, onClose, onSave, onDelete, label = 'Save' }: { saving: boolean; onClose: () => void; onSave: () => void; onDelete?: () => void; label?: string }) => (
  <>{onDelete && <button onClick={onDelete} disabled={saving} className="text-xs text-red-400 hover:text-red-300 mr-auto">Delete</button>}<button onClick={onClose} className="btn text-xs">Cancel</button><button onClick={onSave} disabled={saving} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : label}</button></>
);

/** Log a payment, or change any part of one. `suggest`: amounts one tap fills in. */
export function PaymentDialog({ cardId, payment, banks, suggest = [], from, onClose, onDone }: {
  cardId: string; payment?: CardPaymentT | null; banks: CardBank[]; suggest?: { label: string; amount: number }[]; from?: string | null; onClose: () => void; onDone: () => void;
}) {
  const returned = Number(payment?.amount ?? 0) < 0;
  const [date, setDate] = useState(payment ? payment.date.slice(0, 10) : todayISO());
  const [amount, setAmount] = useState(payment ? Math.abs(Number(payment.amount)).toFixed(2) : suggest[0]?.label === 'Statement' ? suggest[0].amount.toFixed(2) : '');
  const [bank, setBank] = useState(payment ? payment.fromBankAccountId ?? '' : from ?? '');
  const [confirmation, setConfirmation] = useState(payment?.confirmation ?? '');
  const [notes, setNotes] = useState(payment?.notes ?? '');
  const { saving, err, run, remove } = useSave(onDone, onClose);
  const save = () => run(!(Number(amount) > 0) ? 'Enter the amount.' : !date ? 'Enter the day.' : null, () => {
    const body = { date, amount: returned ? -Number(amount) : Number(amount), fromBankAccountId: bank || null, confirmation: confirmation.trim() || null, notes: notes.trim() || null };
    return payment ? updateCardPayment(payment.id, body) : createCardPayment(cardId, body);
  });
  return (
    <Modal title={payment ? 'Edit payment' : 'Log a payment'} onClose={onClose} footer={<Buttons saving={saving} onClose={onClose} onSave={save} onDelete={payment ? () => remove('Delete this payment?', () => deleteCardPayment(payment.id)) : undefined} label={payment ? 'Save' : 'Save payment'} />}>
      <div className="grid grid-cols-2 gap-3">
        <F label={returned ? 'Came back on' : 'Paid on'}><input type="date" className={input} value={date} onChange={e => setDate(e.target.value)} /></F>
        <F label="Amount"><input type="number" step="0.01" inputMode="decimal" className={input} value={amount} onChange={e => setAmount(e.target.value)} /></F>
        {suggest.length > 0 && (
          <div className="col-span-2 flex gap-1.5 flex-wrap">
            {suggest.map(s => <button key={s.label} type="button" onClick={() => setAmount(s.amount.toFixed(2))} className="text-xs px-2 py-1 rounded text-gray-400" style={{ background: 'rgba(255,255,255,0.05)' }}>{s.label} {fmtMoney(s.amount)}</button>)}
          </div>
        )}
        <F label="Paid from" wide><select className={input} value={bank} onChange={e => setBank(e.target.value)}><option value="">Not set</option>{banks.filter(b => b.accountType !== 'CREDIT_CARD').map(b => <option key={b.id} value={b.id}>{bankName(b)}</option>)}</select></F>
        <F label="Confirmation number" wide><input className={input} value={confirmation} onChange={e => setConfirmation(e.target.value)} /></F>
        <F label="Note" wide><input className={input} value={notes} onChange={e => setNotes(e.target.value)} /></F>
        {payment?.postedStatementId && <p className="col-span-2 text-xs text-gray-500">This payment is on its statement, so the statement’s balance already counts it. Changing it here does not change the statement.</p>}
        {err && <p className="col-span-2 text-xs text-red-400">{err}</p>}
      </div>
    </Modal>
  );
}

/** Add a purchase, fee or credit, or change any part of one. */
export function TransactionDialog({ cardId, txn, onClose, onDone }: { cardId: string; txn?: CardTxnT | null; onClose: () => void; onDone: () => void }) {
  const isPay = txn?.kind === 'PAYMENT';
  const [date, setDate] = useState(txn ? txn.date.slice(0, 10) : todayISO());
  const [kind, setKind] = useState(txn?.kind ?? 'PURCHASE');
  const [amount, setAmount] = useState(txn ? Math.abs(Number(txn.amount)).toFixed(2) : '');
  const [description, setDescription] = useState(txn?.description ?? '');
  const [merchant, setMerchant] = useState(txn?.merchant ?? '');
  const [category, setCategory] = useState(txn?.category ?? '');
  const [notes, setNotes] = useState(txn?.notes ?? '');
  const { saving, err, run, remove } = useSave(onDone, onClose);
  const save = () => run(!(Number(amount) > 0) ? 'Enter the amount.' : !description.trim() ? 'Say what it was.' : !date ? 'Enter the day.' : null, () => {
    // A payment line keeps the sign its statement gave it (a returned one raises the balance).
    const sign = isPay ? Math.sign(Number(txn!.amount)) || -1 : kind === 'CREDIT' ? -1 : 1;
    const body = { date, kind, amount: sign * Number(amount), description: description.trim(), category: category || (kind === 'FEE' || kind === 'INTEREST' ? 'Fees & interest' : null), notes: notes.trim() || null, ...(txn ? { merchant: merchant.trim() || null } : {}) };
    return txn ? updateCardTransaction(txn.id, body) : createCardTransaction(cardId, body);
  });
  return (
    <Modal title={txn ? 'Edit transaction' : 'Add a purchase or credit'} onClose={onClose} footer={<Buttons saving={saving} onClose={onClose} onSave={save} onDelete={txn ? () => remove('Delete this transaction?', () => deleteCardTransaction(txn.id)) : undefined} />}>
      <div className="grid grid-cols-2 gap-3">
        <F label="Date"><input type="date" className={input} value={date} onChange={e => setDate(e.target.value)} /></F>
        <F label="Amount"><input type="number" step="0.01" inputMode="decimal" autoFocus={!txn} className={input} value={amount} onChange={e => setAmount(e.target.value)} /></F>
        {!isPay && <F label="Kind" wide><select className={input} value={kind} onChange={e => setKind(e.target.value)}>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></F>}
        <F label={txn ? 'Description' : 'What it was'} wide><input className={input} value={description} onChange={e => setDescription(e.target.value)} placeholder={kind === 'CREDIT' ? 'Refund from the store' : 'Store or company'} /></F>
        {txn && <F label="Merchant" wide><input className={input} value={merchant} onChange={e => setMerchant(e.target.value)} /></F>}
        <F label="Category" wide><select className={input} value={category} onChange={e => setCategory(e.target.value)}><option value="">Not set</option>{TXN_CATEGORIES.map(c => <option key={c}>{c}</option>)}</select></F>
        <F label="Note" wide><input className={input} value={notes} onChange={e => setNotes(e.target.value)} /></F>
        {kind === 'CREDIT' && !txn && <p className="col-span-2 text-xs text-gray-500">A credit lowers the balance. Log money you paid with Log payment instead.</p>}
        {err && <p className="col-span-2 text-xs text-red-400">{err}</p>}
      </div>
    </Modal>
  );
}

const STATEMENT_FIELDS: [keyof CardStatementT, string][] = [
  ['previousBalance', 'Previous balance'], ['paymentsCredits', 'Payments and credits'], ['purchases', 'Purchases'], ['cashAdvances', 'Cash advances'], ['balanceTransfers', 'Balance transfers'],
  ['feesCharged', 'Fees'], ['interestCharged', 'Interest'], ['newBalance', 'New balance'], ['minimumPayment', 'Minimum payment'], ['pastDueAmount', 'Past due'],
];
/** A statement's dates and figures, put right. */
export function StatementDialog({ statement, onClose, onDone }: { statement: CardStatementT; onClose: () => void; onDone: () => void }) {
  const [closing, setClosing] = useState(statement.closingDate.slice(0, 10));
  const [due, setDue] = useState(statement.dueDate?.slice(0, 10) ?? '');
  const [v, setV] = useState<Record<string, string>>(() => Object.fromEntries(STATEMENT_FIELDS.map(([k]) => [k, statement[k] == null ? '' : Number(statement[k]).toFixed(2)])));
  const { saving, err, run, remove } = useSave(onDone, onClose);
  const n = (k: string) => Number(v[k] || 0);
  const sum = n('previousBalance') - n('paymentsCredits') + n('purchases') + n('cashAdvances') + n('balanceTransfers') + n('feesCharged') + n('interestCharged');
  const off = v.previousBalance !== '' && v.newBalance !== '' && Math.abs(sum - n('newBalance')) > 0.02;
  const save = () => run(v.newBalance === '' ? 'The new balance is needed.' : !closing ? 'The closing date is needed.' : null, () =>
    updateCardStatement(statement.id, { closingDate: closing, dueDate: due || null, ...Object.fromEntries(STATEMENT_FIELDS.map(([k]) => [k, num(v[k])])) }));
  return (
    <Modal title={`Edit the ${fmtDate(statement.closingDate, 'MMM d, yyyy')} statement`} onClose={onClose} footer={<Buttons saving={saving} onClose={onClose} onSave={save} onDelete={() => remove('Delete this statement and the transactions read from it?', () => deleteCardStatement(statement.id))} />}>
      <div className="grid grid-cols-2 gap-3">
        <F label="Closed"><input type="date" className={input} value={closing} onChange={e => setClosing(e.target.value)} /></F>
        <F label="Payment due"><input type="date" className={input} value={due} onChange={e => setDue(e.target.value)} /></F>
        {STATEMENT_FIELDS.map(([k, l]) => <F key={k} label={l}><input type="number" step="0.01" inputMode="decimal" className={input} value={v[k]} onChange={e => setV(x => ({ ...x, [k]: e.target.value }))} /></F>)}
        {off && <p className="col-span-2 text-xs text-amber-400">These come to {fmtMoney(sum)}, not {fmtMoney(n('newBalance'))}.</p>}
        <p className="col-span-2 text-xs text-gray-500">Your figures stay if Sollux reads this statement again.</p>
        {err && <p className="col-span-2 text-xs text-red-400">{err}</p>}
      </div>
    </Modal>
  );
}

/** The balance as the card's app or website shows it, on a day. */
export function BalanceDialog({ cardId, balance, onClose, onDone }: { cardId: string; balance: number; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState(balance.toFixed(2));
  const [day, setDay] = useState(todayISO());
  const { saving, err, run } = useSave(onDone, onClose);
  const save = () => run(amount.trim() === '' || !Number.isFinite(Number(amount)) ? 'Enter the balance.' : null, () => updateCreditCard(cardId, { currentBalance: Number(amount), balanceAsOf: day }));
  return (
    <Modal title="Set the balance" onClose={onClose} footer={<Buttons saving={saving} onClose={onClose} onSave={save} label="Set balance" />}>
      <div className="grid grid-cols-2 gap-3">
        <F label="Current balance"><input type="number" step="0.01" inputMode="decimal" autoFocus className={input} value={amount} onChange={e => setAmount(e.target.value)} onFocus={e => e.target.select()} /></F>
        <F label="As of"><input type="date" max={todayISO()} className={input} value={day} onChange={e => setDay(e.target.value)} /></F>
        <p className="col-span-2 text-xs text-gray-500">Copy it from the card’s app or website. Everything up to then is taken as included; what you log after counts on top, and the next statement replaces it.</p>
        {err && <p className="col-span-2 text-xs text-red-400">{err}</p>}
      </div>
    </Modal>
  );
}
