/**
 * Add or edit a to-do (routes/todos.ts): what, which property, notes, due date, priority, kind, and — when
 * Sollux can tell from its records — what shows it done (a payment to an account, the account brought
 * current, a new statement, a month's rent, a loan payment, a document filed, a repair completed). One
 * Sollux can check closes itself; one it cannot stays until the owner marks it done.
 */
import { useEffect, useState } from 'react';
import { addTodo, updateTodo, getProperties, getUtilities, getLeases, getLoans, getRepairs, type Todo, type TodoCategory, type TodoCheck, type TodoFields, type TodoPriority } from '../../api/client';
import type { Property, UtilityAccount, Lease, Loan } from '../../types';
import { describeApiError } from '../../lib/apiError';
import { todayISO } from '../../lib/date';
import { usePhone, Sheet } from '../../ios';
import Overlay from '../ui/Overlay';

export const CATEGORY_LABEL: Record<TodoCategory, string> = {
  BILL: 'Bill', REPAIR: 'Repair', TENANT: 'Tenant', TAX: 'Tax', INSURANCE: 'Insurance', LOAN: 'Loan', LEGAL: 'Legal', PAPERWORK: 'Paperwork', OTHER: 'Other',
};

type CheckChoice = 'none' | 'account_paid' | 'account_current' | 'statement_filed' | 'rent_received' | 'loan_paid' | 'document_added' | 'repair_closed';
const CHECK_CHOICES: { key: CheckChoice; label: string }[] = [
  { key: 'none', label: "I'll mark it done myself" },
  { key: 'account_paid', label: 'A payment to an account is logged' },
  { key: 'account_current', label: 'An account has nothing past due' },
  { key: 'statement_filed', label: 'A new statement from an account is on file' },
  { key: 'rent_received', label: "A month's rent is received" },
  { key: 'loan_paid', label: "A loan's payment for a month is logged" },
  { key: 'document_added', label: 'A document is filed on the property' },
  { key: 'repair_closed', label: 'A repair request is completed' },
];

export default function TodoForm({ todo, propertyId: fixedProperty, accountId, onClose, onSaved }: {
  /** Editing this one; else a new one. */
  todo?: Todo | null;
  /** A new one starts on this property (the property page) or account (the account page). */
  propertyId?: string | null; accountId?: string | null;
  onClose: () => void; onSaved: (t: Todo) => void;
}) {
  const phone = usePhone();
  const c = todo?.check ?? null;
  const [title, setTitle] = useState(todo?.title ?? '');
  const [detail, setDetail] = useState(todo?.detail ?? '');
  const [propertyId, setPropertyId] = useState<string>(todo ? todo.propertyId ?? '' : fixedProperty ?? '');
  const [dueDate, setDueDate] = useState(todo?.dueDate?.slice(0, 10) ?? '');
  const [priority, setPriority] = useState<TodoPriority>(todo?.priority ?? 'NORMAL');
  const [category, setCategory] = useState<TodoCategory>(todo?.category ?? (accountId ? 'BILL' : 'OTHER'));
  const [choice, setChoice] = useState<CheckChoice>((c?.kind as CheckChoice | undefined) ?? 'none');
  const [account, setAccount] = useState<string>(c && 'utilityAccountId' in c ? c.utilityAccountId : todo?.utilityAccountId ?? accountId ?? '');
  const [lease, setLease] = useState<string>(c && 'leaseId' in c ? c.leaseId : todo?.leaseId ?? '');
  const [loan, setLoan] = useState<string>(c && 'loanId' in c ? c.loanId : todo?.loanId ?? '');
  const [repair, setRepair] = useState<string>(c && 'repairId' in c ? c.repairId : todo?.repairId ?? '');
  const [amount, setAmount] = useState<string>(c && 'amount' in c && c.amount ? String(c.amount) : '');
  const [month, setMonth] = useState<string>(c && 'month' in c ? c.month : todayISO().slice(0, 7));
  const [words, setWords] = useState<string>(c && c.kind === 'document_added' ? (c.words ?? []).join(', ') : '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [properties, setProperties] = useState<Property[]>([]);
  const [accounts, setAccounts] = useState<UtilityAccount[]>([]);
  const [leases, setLeases] = useState<Lease[]>([]);
  const [loans, setLoans] = useState<Loan[]>([]);
  const [repairs, setRepairs] = useState<{ id: string; title: string; propertyId?: string }[]>([]);
  useEffect(() => { getProperties().then(setProperties).catch(() => setProperties([])); }, []);
  // What the property has, for the check's pickers.
  useEffect(() => {
    if (!propertyId) { setAccounts([]); setLeases([]); setLoans([]); setRepairs([]); return; }
    getUtilities(propertyId).then(setAccounts).catch(() => setAccounts([]));
    getLeases({ propertyId }).then(setLeases).catch(() => setLeases([]));
    getLoans({ propertyId }).then(setLoans).catch(() => setLoans([]));
    getRepairs('active').then(r => setRepairs(r.filter(x => x.propertyId === propertyId))).catch(() => setRepairs([]));
  }, [propertyId]);

  const needs = { account: ['account_paid', 'account_current', 'statement_filed'].includes(choice), lease: choice === 'rent_received', loan: choice === 'loan_paid', repair: choice === 'repair_closed', month: choice === 'rent_received' || choice === 'loan_paid', amount: ['account_paid', 'rent_received', 'loan_paid'].includes(choice), words: choice === 'document_added' };

  function buildCheck(): TodoCheck | null | 'missing' {
    const amt = amount.trim() ? Number(amount) : null;
    const today = todayISO();
    switch (choice) {
      case 'none': return null;
      case 'account_paid': return account ? { kind: 'account_paid', utilityAccountId: account, amount: amt, since: c?.kind === 'account_paid' ? c.since : today } : 'missing';
      case 'account_current': return account ? { kind: 'account_current', utilityAccountId: account } : 'missing';
      case 'statement_filed': return account ? { kind: 'statement_filed', utilityAccountId: account, since: c?.kind === 'statement_filed' ? c.since : today } : 'missing';
      case 'rent_received': return lease && month ? { kind: 'rent_received', leaseId: lease, month, amount: amt } : 'missing';
      case 'loan_paid': return loan && month ? { kind: 'loan_paid', loanId: loan, month, amount: amt } : 'missing';
      case 'document_added': return propertyId ? { kind: 'document_added', propertyId, since: c?.kind === 'document_added' ? c.since : today, words: words.split(',').map(w => w.trim()).filter(Boolean) } : 'missing';
      case 'repair_closed': return repair ? { kind: 'repair_closed', repairId: repair } : 'missing';
    }
  }

  async function save() {
    setErr(null);
    if (!title.trim()) { setErr('Say what needs doing.'); return; }
    const check = buildCheck();
    if (check === 'missing') { setErr(choice === 'document_added' ? 'Pick the property the document goes on.' : 'Pick what Sollux should look at.'); return; }
    const fields: TodoFields = {
      title: title.trim(), detail: detail.trim() || null, propertyId: propertyId || null, dueDate: dueDate || null, priority, category, check,
      // What it is about, for its links.
      utilityAccountId: needs.account ? account : todo?.utilityAccountId ?? (accountId || null),
      leaseId: needs.lease ? lease : todo?.leaseId ?? null, loanId: needs.loan ? loan : todo?.loanId ?? null, repairId: needs.repair ? repair : todo?.repairId ?? null,
    };
    setSaving(true);
    try { onSaved(todo ? await updateTodo(todo.id, fields) : await addTodo(fields)); onClose(); }
    catch (e) { setErr(describeApiError(e, 'Could not save the to-do.')); }
    finally { setSaving(false); }
  }

  const input = 'input-dark w-full text-sm';
  const body = (
    <div className="space-y-3">
      <div>
        <label className="block text-xs text-gray-400 mb-1">What needs doing</label>
        <input className={input} value={title} onChange={e => setTitle(e.target.value)} placeholder="Schedule the backflow test" autoFocus={!phone} maxLength={200} />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-xs text-gray-400 mb-1">Property</label>
          <select className={input} value={propertyId} onChange={e => setPropertyId(e.target.value)}>
            <option value="">No property (yours)</option>
            {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs text-gray-400 mb-1">Due</label>
          <input type="date" className={input} value={dueDate} onChange={e => setDueDate(e.target.value)} />
        </div>
        <div>
          <label className="block text-xs text-gray-400 mb-1">Priority</label>
          <select className={input} value={priority} onChange={e => setPriority(e.target.value as TodoPriority)}>
            <option value="HIGH">High</option><option value="NORMAL">Normal</option><option value="LOW">Low</option>
          </select>
        </div>
        <div>
          <label className="block text-xs text-gray-400 mb-1">Kind</label>
          <select className={input} value={category} onChange={e => setCategory(e.target.value as TodoCategory)}>
            {(Object.keys(CATEGORY_LABEL) as TodoCategory[]).map(k => <option key={k} value={k}>{CATEGORY_LABEL[k]}</option>)}
          </select>
        </div>
      </div>
      <div>
        <label className="block text-xs text-gray-400 mb-1">Notes</label>
        <textarea className={`${input} min-h-[64px]`} value={detail} onChange={e => setDetail(e.target.value)} placeholder="Who to call, what they said, the reference number…" maxLength={2000} />
      </div>
      <div className="rounded-lg p-3 space-y-2" style={{ background: 'rgba(255,255,255,0.03)' }}>
        <label className="block text-xs text-gray-400">Sollux marks it done when…</label>
        <select className={input} value={choice} onChange={e => setChoice(e.target.value as CheckChoice)}>
          {CHECK_CHOICES.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
        </select>
        {choice !== 'none' && !propertyId && choice !== 'document_added' && <p className="text-xs text-amber-300">Pick the property first, then what to look at.</p>}
        {needs.account && propertyId && (
          <select className={input} value={account} onChange={e => setAccount(e.target.value)}>
            <option value="">Which account…</option>
            {accounts.map(a => <option key={a.id} value={a.id}>{a.providerName}{a.accountNumber ? ` ··${String(a.accountNumber).replace(/\D/g, '').slice(-4)}` : ''}</option>)}
          </select>
        )}
        {needs.lease && propertyId && (
          <select className={input} value={lease} onChange={e => setLease(e.target.value)}>
            <option value="">Which lease…</option>
            {leases.map(l => <option key={l.id} value={l.id}>{l.unit?.unitLabel ?? 'Unit'}{l.status !== 'ACTIVE' ? ` (${l.status.toLowerCase()})` : ''}</option>)}
          </select>
        )}
        {needs.loan && propertyId && (
          <select className={input} value={loan} onChange={e => setLoan(e.target.value)}>
            <option value="">Which loan…</option>
            {loans.map(l => <option key={l.id} value={l.id}>{l.lender}</option>)}
          </select>
        )}
        {needs.repair && propertyId && (
          <select className={input} value={repair} onChange={e => setRepair(e.target.value)}>
            <option value="">Which repair…</option>
            {repairs.map(r => <option key={r.id} value={r.id}>{r.title}</option>)}
          </select>
        )}
        <div className="flex gap-2">
          {needs.month && <input type="month" className={input} value={month} onChange={e => setMonth(e.target.value)} />}
          {needs.amount && <input className={input} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d.]/g, ''))} placeholder="At least $ (optional)" />}
        </div>
        {needs.words && <input className={input} value={words} onChange={e => setWords(e.target.value)} placeholder="Words in its name, e.g. permit, inspection (optional)" />}
      </div>
      {err && <p className="text-xs text-red-400">{err}</p>}
    </div>
  );

  const heading = todo ? 'Edit to-do' : 'Add a to-do';
  if (phone) return (
    <Sheet open onClose={onClose} title={heading} right={{ label: 'Save', onClick: () => void save(), disabled: !title.trim(), busy: saving }}>
      <div className="ios-form-legacy px-4 pb-8">{body}</div>
    </Sheet>
  );
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="card p-5 w-full max-w-lg space-y-4 max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <p className="text-sm font-semibold text-white">{heading}</p>
        {body}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn text-xs">Cancel</button>
          <button onClick={() => void save()} disabled={saving || !title.trim()} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : todo ? 'Save' : 'Add to-do'}</button>
        </div>
      </div>
    </Overlay>
  );
}
