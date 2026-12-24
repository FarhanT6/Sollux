import { Fragment, useEffect, useMemo, useState } from 'react';
import DepositRead from '../components/income/DepositRead';
import LogRentPaymentModal from '../components/tenant/LogRentPaymentModal';
import { getWallets, getLeases, addWalletMovement, updateWalletMovement, noteWalletRent, deleteWalletMovement, updateRentPayment, getBankAccounts, getProperties, depositChecks, undoCheckDeposit, type WalletsT, type WalletT, type WalletEntryT, type WalletMovementType, type WalletKind } from '../api/client';
import type { BankAccount, Lease, Property, RentPaymentMethod } from '../types';
import { fmtMoney } from '../lib/money';
import { fmtDate, todayISO } from '../lib/date';
import { describeApiError } from '../lib/apiError';
import { bankAccountLabel } from '../lib/bankAccountLabel';
import { Link } from 'react-router-dom';
import { moneyPicture, BANKING_PAGE } from '../lib/moneyPicture';
import LeasePicker from '../components/ui/LeasePicker';
import WalletFreshStart from '../components/income/WalletFreshStart';
import { walletPeriod, periodChoices, type WalletPeriod, type PeriodView } from '../lib/walletPeriods';
import { useDataRefresh } from '../lib/dataChanged';

/**
 * Cash, checks & apps: what's sitting in cash, checks not yet deposited, Venmo,
 * Cash App, PayPal and Apple Cash (backend services/wallets.ts). A rent check or
 * money order stays on hand until it is marked deposited into a bank account. Rent logged by that method since the wallet's
 * start date counts in; a "transferred to your bank" email from the app takes it
 * out to that bank account; the owner records the rest — cash deposited or
 * spent, money moved between apps, a correction.
 *
 * Looked at running (from each wallet's start, no month or year break), by month or by year
 * (lib/walletPeriods.ts) — each period begins with the balance the one before ended on. Start fresh
 * from a date (components/income/WalletFreshStart.tsx) when the records got away from the owner: what
 * came before stays listed as history, out of the balance.
 */

/** Where an entry came from, when Sollux recorded it on its own. */
const SOURCE_NOTE: Record<string, string> = {
  email: "from the app's email", bank: "from the bank's feed", 'email+bank': "from the app's email and the bank's feed",
  'bank+email': "from the bank's feed and the app's email", 'manual+bank': "matched to the bank's feed", 'manual+email': "matched to the app's email",
};
const TYPE_LABEL: Record<string, string> = {
  RENT: 'Rent received', CHECK_DEPOSIT: 'Deposited', TO_BANK: 'To a bank account', FROM_BANK: 'From a bank account', SPENT: 'Spent', TO_WALLET: 'Moved to another app / cash',
  FROM_WALLET: 'Moved in from another app / cash', ADJUSTMENT: 'Correction', OTHER_IN: 'Other money in',
};

export default function WalletsPage() {
  const [data, setData] = useState<WalletsT | null>(null);
  const [banks, setBanks] = useState<BankAccount[]>([]);
  const [allAccounts, setAllAccounts] = useState<BankAccount[] | null>(null);
  const [properties, setProperties] = useState<Property[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [period, setPeriod] = useState<WalletPeriod>({ kind: 'running' });
  const [fresh, setFresh] = useState<{ only?: string } | null>(null);
  useEffect(() => {
    void getWallets().then(setData).catch(e => setErr(describeApiError(e, 'Could not load balances.')));
    void getBankAccounts().then(b => { setAllAccounts(b); setBanks(b.filter(x => x.accountType !== 'CREDIT_CARD')); }).catch(() => {});
    void getProperties().then(setProperties).catch(() => {});
  }, []);
  useDataRefresh(() => {
    void getWallets().then(setData).catch(() => {});
    void getBankAccounts().then(b => { setAllAccounts(b); setBanks(b.filter(x => x.accountType !== 'CREDIT_CARD')); }).catch(() => {});
  });
  if (!data) return err ? <p className="text-sm text-red-400">{err}</p> : <p className="text-sm text-gray-500">Loading…</p>;
  const choices = periodChoices(data.wallets);
  const views = new Map(data.wallets.map(w => [w.id, walletPeriod(w, period)]));
  // The bank accounts beside this: one total, the same as Settings → Banking and the Overview.
  const picture = allAccounts ? moneyPicture(allAccounts as any[], data) : null;
  const bankAfter = picture ? picture.banks.accounts.reduce((t, a: any) => t + Number(a.afterPending ?? a.available ?? a.balance ?? 0), 0) : 0;

  return (
    <div className="space-y-4">
      <div className="rounded-xl p-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
        <p className="text-sm font-semibold text-white">Cash, checks and payment apps: {fmtMoney(data.total)}</p>
        {picture && picture.banks.accounts.length > 0 && (
          <p className="text-xs text-gray-400 mt-1">
            With your bank accounts — <Link to={BANKING_PAGE} className="text-[#F5A623] hover:underline">{fmtMoney(picture.banks.total)} in {picture.banks.accounts.length} account{picture.banks.accounts.length === 1 ? '' : 's'}</Link>
            {Math.abs(bankAfter - picture.banks.total) > 0.5 && <span className="text-gray-500"> ({fmtMoney(bankAfter)} after pending)</span>}
            {picture.handTyped.total ? <span className="text-gray-500"> and {fmtMoney(picture.handTyped.total)} entered by hand</span> : null}
            : <span className="text-white font-medium">{fmtMoney(picture.total)}</span> in all.
          </p>
        )}
        <p className="text-xs text-gray-500 mt-0.5">Rent you log as cash, a check or money order, Venmo, Cash App, PayPal or Apple Cash adds to that balance. A check stays under Checks until you mark it deposited (or pick the bank account when you log it). Sollux watches your connected banks and the apps' emails and records on its own: an app's transfer to your bank, money added to an app from your bank, ATM and cash withdrawals (into Cash) and cash deposits (out of Cash) — the same move seen in both is recorded once. Record the rest yourself: cash spent, money moved between apps, a correction.</p>
      </div>
      {err && <p className="text-sm text-red-400">{err}</p>}
      <PeriodSwitch period={period} onChange={setPeriod} choices={choices} onFresh={() => setFresh({})} />
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {data.wallets.map(w => {
          const v = views.get(w.id)!;
          const bal = period.kind === 'running' ? w.balance : v.closing;
          return (
            <button key={w.id} onClick={() => setOpen(open === w.id ? null : w.id)} className={`stat-card text-left ${open === w.id ? 'ring-1 ring-amber-400/60' : ''}`}>
              <p className="text-xs text-gray-500">{w.label}{period.kind !== 'running' && <span className="text-gray-600"> · {v.to < todayISO() ? 'ended' : 'now'}</span>}</p>
              <p className={`text-lg font-semibold ${bal != null && bal < 0 ? 'text-red-400' : bal == null ? 'text-gray-600' : 'text-white'}`}>{bal == null ? '—' : fmtMoney(bal)}</p>
              <p className="text-xs text-gray-500">
                {v.beforeCount === 'all' ? `Before the count (from ${fmtDate(w.startedAt, 'MMM d')})`
                  : period.kind === 'running' && w.kind === 'CHECK' ? `${w.onHand?.length ?? 0} on hand · ${fmtMoney(w.movedOut)} deposited`
                  : period.kind === 'running' ? `${fmtMoney(w.rentIn)} rent in · ${fmtMoney(w.movedOut)} out`
                  : `+${fmtMoney(v.moneyIn)} in · −${fmtMoney(v.moneyOut)} out`}
              </p>
              <p className="text-[11px] text-gray-600 mt-0.5">from {fmtDate(w.startedAt, 'MMM d, yyyy')}</p>
            </button>
          );
        })}
      </div>
      {open && <WalletDetail w={data.wallets.find(x => x.id === open)!} view={views.get(open)!} period={period} all={data.wallets} banks={banks} properties={properties} cats={data.categories} onChange={setData} onFresh={() => setFresh({ only: open })} />}
      {fresh && <WalletFreshStart data={data} only={fresh.only} onClose={() => setFresh(null)} onSaved={d => { setData(d); setFresh(null); }} />}
      <OtherMoney data={data} properties={properties} onChange={setData} />
    </div>
  );
}

/**
 * Running (no month or year break), one month or one year — and Start fresh, for when the records
 * got away and counting should begin again from a day.
 */
function PeriodSwitch({ period, onChange, choices, onFresh }: { period: WalletPeriod; onChange: (p: WalletPeriod) => void; choices: { months: string[]; years: string[] }; onFresh: () => void }) {
  const chip = (on: boolean) => `text-xs px-2.5 py-1 rounded-lg ${on ? 'text-white' : 'text-gray-500 hover:text-gray-300'}`;
  const bg = (on: boolean) => ({ background: on ? 'rgba(255,255,255,0.08)' : 'transparent' });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex gap-1 items-center">
        <button className={chip(period.kind === 'running')} style={bg(period.kind === 'running')} onClick={() => onChange({ kind: 'running' })} title="From each wallet's start, carried on with no month or year break">Running</button>
        <button className={chip(period.kind === 'month')} style={bg(period.kind === 'month')} onClick={() => onChange({ kind: 'month', ym: period.kind === 'month' ? period.ym : choices.months[0] })}>By month</button>
        <button className={chip(period.kind === 'year')} style={bg(period.kind === 'year')} onClick={() => onChange({ kind: 'year', y: period.kind === 'year' ? period.y : choices.years[0] })}>By year</button>
      </div>
      {period.kind === 'month' && (
        <select className="input-dark text-xs" value={period.ym} onChange={e => onChange({ kind: 'month', ym: e.target.value })}>
          {choices.months.map(m => <option key={m} value={m}>{fmtDate(`${m}-01`, 'MMMM yyyy')}</option>)}
        </select>
      )}
      {period.kind === 'year' && (
        <select className="input-dark text-xs" value={period.y} onChange={e => onChange({ kind: 'year', y: e.target.value })}>
          {choices.years.map(y => <option key={y} value={y}>{y}</option>)}
        </select>
      )}
      <button onClick={onFresh} className="ml-auto text-xs text-amber-400 hover:text-amber-300" title="Lost track for a while? Count again from a date — what came before stays listed as history">Start fresh from a date…</button>
    </div>
  );
}

type Cats = WalletsT['categories'];
/** The rent payment method each wallet holds (a money order is chosen in the dialog for Checks). */
const RENT_METHOD: Record<WalletKind, RentPaymentMethod> = { CASH: 'CASH', CHECK: 'CHECK', VENMO: 'VENMO', CASH_APP: 'CASH_APP', PAYPAL: 'PAYPAL', APPLE_CASH: 'APPLE_CASH' };
const leaseLabel = (l: Lease) => {
  const who = l.leaseTenants?.map(lt => lt.tenant.fullName).join(', ') || 'Tenant';
  const where = `${l.unit?.property?.nickname || l.unit?.property?.address || ''}${l.unit?.unitLabel ? ` ${l.unit.unitLabel}` : ''}`;
  return where ? `${who} · ${where}` : who;
};
/** The categories that fit an entry: income kinds for money in, spending kinds for spending. */
const catsFor = (cats: Cats, kind: string) => (kind === 'OTHER_IN' ? cats.income : kind === 'SPENT' ? cats.spending : []);

/**
 * The owner's note of what an entry was for — cash taken out for the plumber, a transfer that paid a contractor —
 * added or changed in place on any entry: a movement keeps its own note, rent received keeps it on the payment.
 */
function EntryNote({ e, onChange }: { e: WalletEntryT; onChange: (d: WalletsT) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(e.note ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // A rent check's deposit line has no note of its own: the note is on the check received, above it.
  const target = e.movementId ? 'movement' : e.kind === 'RENT' && e.rentPaymentId ? 'rent' : null;
  if (!target) return null;
  // A rent check's number is shown already; the note shows without it.
  const shown = (e.note ?? '').replace(e.checkNumber ? new RegExp(`^#\\s*${e.checkNumber}\\s*(—\\s*)?`) : /^$/, '').trim();
  async function save() {
    setBusy(true); setErr('');
    try {
      onChange(target === 'movement' ? await updateWalletMovement(e.movementId!, { note: text.trim() || null }) : await noteWalletRent(e.rentPaymentId!, text.trim() || null));
      setEditing(false);
    } catch (x) { setErr(describeApiError(x, 'Not saved.')); }
    finally { setBusy(false); }
  }
  if (!editing) {
    return (
      <span className="block">
        {shown && <span className="text-gray-300 italic">“{shown}”</span>}
        <button onClick={() => { setText(shown); setEditing(true); }} className={`text-[11px] ${shown ? 'ml-1.5 text-gray-600 hover:text-amber-400' : 'text-gray-600 hover:text-amber-400'}`} title="Note what this was for">
          {shown ? 'edit note' : '+ note'}
        </button>
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-1 mt-1">
      <input autoFocus value={text} onChange={ev => setText(ev.target.value)} onKeyDown={ev => { if (ev.key === 'Enter') void save(); if (ev.key === 'Escape') setEditing(false); }}
        placeholder="What it was for" maxLength={480} className="input-dark text-[11px] py-0.5 px-1.5 flex-1 min-w-[160px]" />
      <button onClick={() => void save()} disabled={busy} className="text-[11px] text-amber-400 hover:text-amber-300">{busy ? 'Saving…' : 'Save'}</button>
      <button onClick={() => setEditing(false)} disabled={busy} className="text-[11px] text-gray-500 hover:text-white">Cancel</button>
      {err && <span className="text-[11px] text-red-400">{err}</span>}
    </span>
  );
}

/** Which entries can be edited here, and what of each: a movement (its date, amount, wording, bank account, note) or rent received (the payment's date and amount). */
function editableOf(e: WalletEntryT): 'movement' | 'rent' | null {
  if (e.movementId) return 'movement';
  if (e.kind === 'RENT' && e.rentPaymentId) return 'rent';
  return null;
}

/**
 * Change an entry after it was recorded: the date, the amount, what it was for, the bank account it went to or
 * came from, its note. Rent received is the tenant's rent payment, changed there (back rent follows it); a move
 * between wallets changes both sides together. A check already deposited keeps its amount: its deposit slip,
 * pending at the bank, carries it — undo the deposit first.
 */
function EntryEdit({ e, w, banks, onChange, onDone }: { e: WalletEntryT; w: WalletT; banks: BankAccount[]; onChange: (d: WalletsT) => void; onDone: () => void }) {
  const what = editableOf(e);
  const isMove = what === 'movement';
  const describes = e.kind === 'SPENT' || e.kind === 'OTHER_IN' || e.kind === 'ADJUSTMENT';
  const bankable = (e.kind === 'TO_BANK' || e.kind === 'FROM_BANK') && e.source !== 'check-deposit';
  const amountLocked = e.source === 'check-deposit' ? "A check's deposit is the check's own amount — undo the deposit to change it."
    : (e.kind === 'OTHER_IN' || e.kind === 'RENT') && w.kind === 'CHECK' && e.deposited ? 'Deposited already — undo the deposit, change the amount, then deposit it again.' : null;
  const [date, setDate] = useState(e.date.slice(0, 10));
  // A correction keeps its sign; everything else is typed as a plain amount and keeps its direction.
  const [amount, setAmount] = useState(String(e.kind === 'ADJUSTMENT' ? e.amount : Math.abs(e.amount)));
  const [text, setText] = useState(describes ? e.description ?? '' : (e.note ?? ''));
  const [bank, setBank] = useState(e.bankAccountId ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const input = 'input-dark text-xs w-full';
  const label = 'block text-[11px] text-gray-500 mb-0.5';

  async function save() {
    const n = Number(amount);
    if (!amountLocked && (!Number.isFinite(n) || n === 0 || (e.kind !== 'ADJUSTMENT' && n < 0))) { setErr('Enter the amount.'); return; }
    if (!date) { setErr('Enter the date.'); return; }
    setBusy(true); setErr('');
    try {
      const sameAmount = Math.abs((e.kind === 'ADJUSTMENT' ? n : Math.abs(n)) - (e.kind === 'ADJUSTMENT' ? e.amount : Math.abs(e.amount))) < 0.005;
      if (isMove) {
        const patch: Parameters<typeof updateWalletMovement>[1] = {};
        if (date !== e.date.slice(0, 10)) patch.date = date;
        if (!amountLocked && !sameAmount) patch.amount = n;
        if (describes && text.trim() !== (e.description ?? '')) patch.description = text.trim() || null;
        if (!describes && text.trim() !== (e.note ?? '')) patch.note = text.trim() || null;
        if (bankable && bank !== (e.bankAccountId ?? '')) patch.bankAccountId = bank || null;
        if (Object.keys(patch).length) onChange(await updateWalletMovement(e.movementId!, patch));
      } else {
        const patch: { paidDate?: string; amount?: number } = {};
        if (date !== e.date.slice(0, 10)) patch.paidDate = date;
        if (!amountLocked && !sameAmount) patch.amount = Math.abs(n);
        if (Object.keys(patch).length) { await updateRentPayment(e.rentPaymentId!, patch); onChange(await getWallets()); }
      }
      onDone();
    } catch (x) { setErr(describeApiError(x, 'Not saved.')); }
    finally { setBusy(false); }
  }

  return (
    <div className="rounded-lg p-3 space-y-2" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
      <div className="grid grid-cols-2 md:grid-cols-6 gap-2 items-end">
        <div><span className={label}>Date</span><input type="date" className={input} value={date} onChange={ev => setDate(ev.target.value)} /></div>
        <div><span className={label}>{e.kind === 'ADJUSTMENT' ? 'Amount (+ or −)' : 'Amount'}</span>
          <input type="number" step="0.01" className={input} value={amount} disabled={!!amountLocked} onChange={ev => setAmount(ev.target.value)} title={amountLocked ?? undefined} /></div>
        {isMove && <div className="col-span-2"><span className={label}>{e.kind === 'OTHER_IN' ? 'From / for' : 'What for'}</span>
          <input className={input} value={text} maxLength={describes ? 300 : 480} onChange={ev => setText(ev.target.value)} placeholder={describes ? '' : 'Optional'} /></div>}
        {bankable && <div className="col-span-2"><span className={label}>Bank account</span>
          <select className={input} value={bank} onChange={ev => setBank(ev.target.value)}>
            <option value="">— Not recorded —</option>{banks.map(b => <option key={b.id} value={b.id}>{bankAccountLabel(b)}</option>)}
          </select></div>}
      </div>
      {amountLocked && <p className="text-[11px] text-gray-500">{amountLocked}</p>}
      {what === 'rent' && <p className="text-[11px] text-gray-500">This is the tenant&apos;s rent payment: changing it here changes it on their payment history too, and their back rent follows.</p>}
      {isMove && (e.kind === 'TO_WALLET' || e.kind === 'FROM_WALLET') && <p className="text-[11px] text-gray-500">A move between wallets: the other side changes with it.</p>}
      <div className="flex items-center gap-3">
        <button onClick={() => void save()} disabled={busy} className="btn btn-primary text-xs">{busy ? 'Saving…' : 'Save'}</button>
        <button onClick={onDone} disabled={busy} className="text-xs text-gray-500 hover:text-white">Cancel</button>
        {err && <span className="text-xs text-red-400">{err}</span>}
      </div>
    </div>
  );
}

/** What an entry was for: its category (and the property, for spending), changed in place. */
function CategoryTag({ e, cats, properties, onChange }: { e: WalletEntryT; cats: Cats; properties: Property[]; onChange: (d: WalletsT) => void }) {
  const [editing, setEditing] = useState(false);
  const list = catsFor(cats, e.kind);
  if (!e.movementId || !list.length) return null;
  const save = async (patch: { category?: string | null; propertyId?: string | null }) => { onChange(await updateWalletMovement(e.movementId!, patch)); };
  if (!editing) {
    return (
      <button onClick={() => setEditing(true)} className={`text-[11px] px-1.5 py-0.5 rounded mr-1 ${e.category ? 'text-sky-300' : 'text-amber-400'}`} style={{ background: 'rgba(255,255,255,0.05)' }} title="What it was for">
        {e.categoryLabel ?? 'Add a category'}{e.propertyName ? ` · ${e.propertyName}` : ''}
      </button>
    );
  }
  return (
    <span className="inline-flex gap-1 flex-wrap items-center">
      <select autoFocus className="input-dark text-[11px] py-0.5" value={e.category ?? ''} onChange={ev => void save({ category: ev.target.value || null })}>
        <option value="">— No category —</option>{list.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
      </select>
      {e.kind === 'SPENT' && (
        <select className="input-dark text-[11px] py-0.5" value={e.propertyId ?? ''} onChange={ev => void save({ propertyId: ev.target.value || null })} title="A property's spending is recorded as its expense">
          <option value="">No property</option>{properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
        </select>
      )}
      <button onClick={() => setEditing(false)} className="text-[11px] text-gray-500 hover:text-white">Done</button>
    </span>
  );
}

/**
 * Other money in and spending, across every wallet: the appliance business's checks, handyman work for
 * others, what was paid out in cash — filtered by money in or out, category, wallet and period, with
 * totals by category. Each one's category can be set here.
 */
function OtherMoney({ data, properties, onChange }: { data: WalletsT; properties: Property[]; onChange: (d: WalletsT) => void }) {
  const [dir, setDir] = useState<'all' | 'in' | 'out'>('all');
  const [cat, setCat] = useState<string>('all');
  const [wallet, setWallet] = useState<string>('all');
  const [period, setPeriod] = useState<'month' | 'last' | 'year' | 'all'>('all');
  const today = todayISO();
  const month = today.slice(0, 7);
  const lastMonth = (() => { const [y, m] = month.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; })();
  const rows = useMemo(() => data.wallets.flatMap(w => w.entries.filter(e => e.movementId && (e.kind === 'OTHER_IN' || e.kind === 'SPENT')).map(e => ({ ...e, walletId: w.id, walletLabel: w.label })))
    .sort((a, b) => b.date.localeCompare(a.date)), [data]);
  const inPeriod = (d: string) => period === 'all' || (period === 'month' ? d.startsWith(month) : period === 'last' ? d.startsWith(lastMonth) : d.startsWith(today.slice(0, 4)));
  const base = rows.filter(r => inPeriod(r.date) && (wallet === 'all' || r.walletId === wallet) && (dir === 'all' || (dir === 'in' ? r.kind === 'OTHER_IN' : r.kind === 'SPENT')));
  const shown = base.filter(r => cat === 'all' || (cat === 'none' ? !r.category : r.category === cat));
  // Totals by category, for the chips.
  const byCat = new Map<string, { label: string; total: number; n: number }>();
  for (const r of base) {
    const k = r.category ?? 'none';
    const x = byCat.get(k) ?? { label: r.categoryLabel ?? 'No category', total: 0, n: 0 };
    x.total += r.amount; x.n++; byCat.set(k, x);
  }
  const totalIn = shown.filter(r => r.amount > 0).reduce((t, r) => t + r.amount, 0);
  const totalOut = shown.filter(r => r.amount < 0).reduce((t, r) => t - r.amount, 0);
  const chip = (on: boolean) => `text-xs px-2.5 py-1 rounded-lg ${on ? 'text-white' : 'text-gray-500 hover:text-gray-300'}`;
  const chipBg = (on: boolean) => ({ background: on ? 'rgba(255,255,255,0.08)' : 'transparent' });

  return (
    <div className="rounded-xl p-4 space-y-3" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
      <div className="flex flex-wrap items-baseline gap-2">
        <p className="text-sm font-semibold text-white mr-auto">Other money in & spending</p>
        <span className="text-xs text-emerald-400">+{fmtMoney(totalIn)} in</span>
        <span className="text-xs text-red-300">−{fmtMoney(totalOut)} out</span>
      </div>
      <p className="text-xs text-gray-500">Everything recorded as other money in or spent, from every wallet. Give each a category: income ones (appliance business, handyman work for others…) count as other income; spending on a property is recorded as that property's expense.</p>
      <div className="flex flex-wrap gap-x-4 gap-y-2 items-center">
        <div className="flex gap-1">{([['all', 'All'], ['in', 'Money in'], ['out', 'Spending']] as const).map(([k, l]) => <button key={k} onClick={() => { setDir(k); setCat('all'); }} className={chip(dir === k)} style={chipBg(dir === k)}>{l}</button>)}</div>
        <div className="flex gap-1">{([['month', 'This month'], ['last', 'Last month'], ['year', 'This year'], ['all', 'All']] as const).map(([k, l]) => <button key={k} onClick={() => setPeriod(k)} className={chip(period === k)} style={chipBg(period === k)}>{l}</button>)}</div>
        <select className="input-dark text-xs" value={wallet} onChange={e => setWallet(e.target.value)}>
          <option value="all">Every wallet</option>{data.wallets.map(w => <option key={w.id} value={w.id}>{w.label}</option>)}
        </select>
      </div>
      {byCat.size > 0 && (
        <div className="flex gap-1 flex-wrap">
          <button onClick={() => setCat('all')} className={chip(cat === 'all')} style={chipBg(cat === 'all')}>Every category <span className="text-gray-500">{base.length}</span></button>
          {[...byCat.entries()].sort((a, b) => Math.abs(b[1].total) - Math.abs(a[1].total)).map(([k, v]) => (
            <button key={k} onClick={() => setCat(k)} className={chip(cat === k)} style={chipBg(cat === k)}>
              {v.label} <span className={v.total >= 0 ? 'text-emerald-400/80' : 'text-red-300/80'}>{v.total >= 0 ? '+' : '−'}{fmtMoney(Math.abs(v.total))}</span>
            </button>
          ))}
        </div>
      )}
      <table className="table-base">
        <thead><tr><th className="pl-0">Date</th><th>Wallet</th><th>What for</th><th className="text-right">Amount</th></tr></thead>
        <tbody>
          {shown.map(e => (
            <tr key={e.id}>
              <td className="pl-0 text-gray-400 whitespace-nowrap">{fmtDate(e.date, 'MMM d, yyyy')}</td>
              <td className="text-gray-400 text-xs whitespace-nowrap">{e.walletLabel}</td>
              <td className="text-xs"><CategoryTag e={e} cats={data.categories} properties={properties} onChange={onChange} /><span className="text-gray-300">{e.description}</span><EntryNote key={`${e.id}:${e.note ?? ''}`} e={e} onChange={onChange} /></td>
              <td className={`text-right tabular-nums ${e.amount < 0 ? 'text-red-300' : 'text-emerald-400'}`}>{e.amount < 0 ? '−' : '+'}{fmtMoney(Math.abs(e.amount))}</td>
            </tr>
          ))}
          {!shown.length && <tr><td colSpan={4} className="pl-0 text-sm text-gray-500">{rows.length ? 'Nothing matches these filters.' : 'Nothing recorded as other money in or spent yet.'}</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function WalletDetail({ w, view, period, all, banks, properties, cats, onChange, onFresh }: { w: WalletT; view: PeriodView; period: WalletPeriod; all: WalletT[]; banks: BankAccount[]; properties: Property[]; cats: Cats; onChange: (d: WalletsT) => void; onFresh: () => void }) {
  // RENT is not an entry of the wallet's own: it is logged on the tenant as rent paid this way, and shows here from there.
  const [form, setForm] = useState({ date: todayISO(), amount: '', type: 'TO_BANK' as WalletMovementType | 'RENT', bankAccountId: '', toWalletId: '', description: '', category: '', propertyId: '', note: '' });
  const [leases, setLeases] = useState<Lease[] | null>(null);
  const [leaseId, setLeaseId] = useState('');
  const [logging, setLogging] = useState<Lease | null>(null);
  // The entry being changed (its row opens its fields under it).
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => {
    if (form.type !== 'RENT' || leases) return;
    getLeases({ status: 'ACTIVE', view: 'rent' })
      .then(ls => setLeases([...ls].sort((a, b) => leaseLabel(a).localeCompare(leaseLabel(b)))))
      .catch(e => { setLeases([]); setErr(describeApiError(e, 'Could not load tenants.')); });
  }, [form.type, leases]);
  const [err, setErr] = useState('');
  const input = 'input-dark text-sm w-full';
  const label = 'block text-xs text-gray-500 mb-1';

  async function add() {
    if (form.type === 'RENT') {
      const l = leases?.find(x => x.id === leaseId);
      if (!l) { setErr('Choose the tenant.'); return; }
      setErr(''); setLogging(l); return;
    }
    const amount = Number(form.amount);
    if (!amount) { setErr('Enter the amount.'); return; }
    if (form.type === 'TO_WALLET' && !form.toWalletId) { setErr('Choose where it went.'); return; }
    setErr('');
    try {
      const categorized = form.type === 'OTHER_IN' || form.type === 'SPENT';
      onChange(await addWalletMovement(w.id, {
        date: form.date, amount, type: form.type, bankAccountId: form.type === 'TO_BANK' || form.type === 'FROM_BANK' ? form.bankAccountId || null : null, toWalletId: form.type === 'TO_WALLET' ? form.toWalletId : null, description: form.description || null,
        category: categorized ? form.category || null : null, propertyId: form.type === 'SPENT' ? form.propertyId || null : null,
        note: form.note.trim() || null,
      }));
      setForm(f => ({ ...f, amount: '', description: '', note: '' }));
    } catch (e) { setErr(describeApiError(e, 'Not saved.')); }
  }

  return (
    <div className="rounded-xl p-4 space-y-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
      {w.kind === 'CHECK' && <ChecksOnHand w={w} banks={banks} onChange={onChange} />}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="text-sm font-semibold text-white mr-auto">{w.label}</p>
        <p className="text-xs text-gray-400">Counting from {fmtDate(w.startedAt, 'MMM d, yyyy')} with {fmtMoney(w.openingBalance)} that day</p>
        <button onClick={onFresh} className="text-xs text-amber-400 hover:text-amber-300">Start fresh…</button>
      </div>
      <PeriodLine w={w} view={view} period={period} />

      <div className="grid grid-cols-2 md:grid-cols-6 gap-3 items-end">
        <div className="md:col-span-2"><span className={label}>Where it went (or came from)</span>
          <select className={input} value={form.type} onChange={e => { setErr(''); setForm({ ...form, type: e.target.value as WalletMovementType | 'RENT' }); }}>
            <option value="RENT">{w.kind === 'CHECK' ? 'Rent check or money order received' : 'Rent received from a tenant'}</option>
            <option value="TO_BANK">{w.kind === 'CASH' || w.kind === 'CHECK' ? 'Deposited into a bank account' : 'Transferred to a bank account'}</option>
            {w.kind !== 'CHECK' && <option value="FROM_BANK">{w.kind === 'CASH' ? 'Withdrawn from a bank account (ATM, teller)' : 'Added from a bank account'}</option>}
            <option value="SPENT">Spent (paid for something)</option>
            <option value="TO_WALLET">Moved to another app / cash</option>
            <option value="OTHER_IN">{w.kind === 'CHECK' ? 'A check received (not logged as rent)' : 'Other money in'}</option>
            <option value="ADJUSTMENT">Correction (+ or −)</option>
          </select>
        </div>
        {form.type === 'RENT' && <div className="md:col-span-3"><span className={label}>Tenant</span>
          <LeasePicker leases={leases ?? []} value={leaseId} onChange={setLeaseId} emptyLabel={leases ? (leases.length ? 'Choose…' : 'No active leases') : 'Loading…'} /></div>}
        {(form.type === 'TO_BANK' || form.type === 'FROM_BANK') && <div className="md:col-span-2"><span className={label}>Bank account</span>
          <select className={input} value={form.bankAccountId} onChange={e => setForm({ ...form, bankAccountId: e.target.value })}>
            <option value="">— Not recorded —</option>{banks.map(b => <option key={b.id} value={b.id}>{bankAccountLabel(b)}</option>)}
          </select></div>}
        {form.type === 'TO_WALLET' && <div className="md:col-span-2"><span className={label}>To</span>
          <select className={input} value={form.toWalletId} onChange={e => setForm({ ...form, toWalletId: e.target.value })}>
            <option value="">Choose…</option>{all.filter(x => x.id !== w.id).map(x => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select></div>}
        {(form.type === 'SPENT' || form.type === 'OTHER_IN') && <div className="md:col-span-2"><span className={label}>Kind</span>
          <select className={input} value={form.category} onChange={e => setForm({ ...form, category: e.target.value })}>
            <option value="">— Choose —</option>{catsFor(cats, form.type).map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
          </select></div>}
        {form.type === 'SPENT' && <div className="md:col-span-2"><span className={label}>For a property (its expense)</span>
          <select className={input} value={form.propertyId} onChange={e => setForm({ ...form, propertyId: e.target.value })}>
            <option value="">No property</option>{properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
          </select></div>}
        {(form.type === 'SPENT' || form.type === 'OTHER_IN' || form.type === 'ADJUSTMENT') && <div className="md:col-span-2"><span className={label}>{form.type === 'OTHER_IN' ? 'From / for' : 'What for'}</span><input className={input} value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} placeholder={form.type === 'SPENT' ? 'e.g. Paid Santiago — fence repair' : form.type === 'OTHER_IN' ? 'e.g. Dryer repair — Sample Customer, check #2210' : ''} /></div>}
        {form.type !== 'RENT' && <>
          <div><span className={label}>Amount</span><input type="number" step="0.01" className={input} value={form.amount} onChange={e => setForm({ ...form, amount: e.target.value })} /></div>
          <div><span className={label}>Date</span><input type="date" className={input} value={form.date} onChange={e => setForm({ ...form, date: e.target.value })} /></div>
          {/* One "what for" field: spending, money in and corrections have it above (the entry's description); a move to or
              from a bank or another wallet keeps it as its note. Both showed on spending — the same question twice. */}
          {form.type !== 'SPENT' && form.type !== 'OTHER_IN' && form.type !== 'ADJUSTMENT' &&
            <div className="col-span-2 md:col-span-3"><span className={label}>What for <span className="text-gray-600">(optional)</span></span><input className={input} value={form.note} onChange={e => setForm({ ...form, note: e.target.value })} maxLength={480} placeholder={form.type === 'FROM_BANK' ? 'e.g. Cash for the plumber at Unit B' : form.type === 'TO_BANK' ? 'e.g. Rent cash from the 15th' : 'e.g. Venmo balance to pay the cleaner'} /></div>}
        </>}
        <button className="btn btn-primary text-xs" onClick={() => void add()}>{form.type === 'RENT' ? 'Log rent…' : 'Record'}</button>
      </div>
      {form.type === 'RENT' && <p className="text-xs text-gray-500">Logged on the tenant as rent paid by {w.kind === 'CHECK' ? 'check or money order' : w.label}: it counts toward their rent{w.kind === 'CHECK' ? ' and waits under Checks on hand until it’s deposited' : ` and adds to ${w.label} here`}.</p>}
      {err && <p className="text-xs text-red-400">{err}</p>}
      {logging && (
        <LogRentPaymentModal
          target={{ leaseId: logging.id, tenant: logging.leaseTenants?.map(lt => lt.tenant.fullName).join(', ') || 'Tenant', unit: logging.unit?.unitLabel ?? '', property: logging.unit?.property?.nickname || logging.unit?.property?.address || '', rent: Number(logging.rentAmount), arrears: Number(logging.arrearsBalance) }}
          method={RENT_METHOD[w.kind]}
          onClose={() => setLogging(null)}
          onSaved={async () => { setLogging(null); setLeaseId(''); try { onChange(await getWallets()); } catch { /* the entry shows on the next load */ } }}
        />
      )}

      <table className="table-base">
        <thead><tr><th className="pl-0">Date</th><th>What</th><th>Details</th><th className="text-right">Amount</th><th className="text-right hidden sm:table-cell">Balance</th><th /></tr></thead>
        <tbody>
          {view.entries.map((e, i) => (
            <Fragment key={e.id}>
            {!e.counted && (i === 0 || view.entries[i - 1].counted) && (
              <tr><td colSpan={6} className="pl-0 pt-3 text-xs text-gray-500" style={{ borderTop: '1px dashed rgba(255,255,255,0.12)' }}>
                {i > 0 && <span className="block text-gray-400 mb-0.5">Counting starts {fmtDate(w.startedAt, 'MMM d, yyyy')} with {fmtMoney(w.openingBalance)}</span>}
                Before {fmtDate(w.startedAt, 'MMM d, yyyy')} — history, kept for the record and not in the balance
              </td></tr>
            )}
            <tr className={e.counted ? '' : 'opacity-60'}>
              <td className="pl-0 text-gray-400 whitespace-nowrap">{fmtDate(e.date, 'MMM d, yyyy')}</td>
              <td className="text-gray-300">{e.kind === 'RENT' && e.method === 'MONEY_ORDER' ? 'Money order received' : e.kind === 'RENT' && w.kind === 'CHECK' ? 'Check received' : e.kind === 'OTHER_IN' && w.kind === 'CHECK' ? 'Check received (by hand)' : e.kind === 'FROM_BANK' && w.kind === 'CASH' ? 'Withdrawn from a bank' : e.kind === 'FROM_BANK' ? 'Added from a bank' : TYPE_LABEL[e.kind] ?? e.kind}{e.source && SOURCE_NOTE[e.source] && <span className="block text-xs text-gray-600">{SOURCE_NOTE[e.source]}</span>}</td>
              <td className="text-gray-400 text-xs"><CategoryTag e={e} cats={cats} properties={properties} onChange={onChange} />{(e.kind === 'TO_BANK' || e.kind === 'FROM_BANK' || e.kind === 'CHECK_DEPOSIT') && e.bankAccountName ? `${e.kind === 'CHECK_DEPOSIT' ? `${e.description} → ` : ''}${e.bankAccountName}` : `${e.checkNumber ? `#${e.checkNumber} · ` : ''}${e.description}`}
                {(e.kind === 'RENT' || e.kind === 'OTHER_IN') && w.kind === 'CHECK' && <span className={`block ${e.deposited ? 'text-gray-600' : 'text-amber-400'}`}>{e.deposited ? `Deposited ${fmtDate(e.deposited.date, 'MMM d')}${e.deposited.bankAccountName ? ` into ${e.deposited.bankAccountName}` : ''}` : 'On hand — not deposited yet'}</span>}
                <EntryNote key={`${e.id}:${e.note ?? ''}`} e={e} onChange={onChange} /></td>
              <td className={`text-right tabular-nums ${e.amount < 0 ? 'text-red-300' : 'text-emerald-400'}`}>{e.amount < 0 ? '−' : '+'}{fmtMoney(Math.abs(e.amount))}</td>
              <td className="text-right tabular-nums text-gray-400 hidden sm:table-cell">{e.balanceAfter == null ? '' : fmtMoney(e.balanceAfter)}</td>
              <td className="text-right whitespace-nowrap">{editableOf(e) && <button onClick={() => setEditing(editing === e.id ? null : e.id)} className={`text-xs mr-2 ${editing === e.id ? 'text-amber-400' : 'text-gray-500 hover:text-amber-400'}`} title="Change the date, amount or what it was for">Edit</button>}
                {e.movementId && <button onClick={async () => { if (confirm('Remove this entry?')) onChange(await deleteWalletMovement(e.movementId!)); }} className="text-xs text-gray-600 hover:text-red-400" title="Remove">✕</button>}
                {e.kind === 'CHECK_DEPOSIT' && e.rentPaymentId && <button onClick={async () => { if (confirm('Not deposited after all? The check goes back on hand.')) onChange(await undoCheckDeposit(e.rentPaymentId!)); }} className="text-xs text-gray-600 hover:text-amber-400" title="Undo the deposit">Undo</button>}</td>
            </tr>
            {editing === e.id && <tr><td colSpan={6} className="pl-0 pb-3"><EntryEdit key={`${e.id}:${e.amount}:${e.date}`} e={e} w={w} banks={banks} onChange={onChange} onDone={() => setEditing(null)} /></td></tr>}
            </Fragment>
          ))}
          {!view.entries.length && <tr><td colSpan={6} className="pl-0 text-sm text-gray-500">{period.kind === 'running' ? `Nothing since ${fmtDate(w.startedAt, 'MMM d, yyyy')}.` : `Nothing in ${view.label}.`}</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

/** The period in one line: what it began with, what came in and went out, what it ended with. */
function PeriodLine({ w, view, period }: { w: WalletT; view: PeriodView; period: WalletPeriod }) {
  if (view.beforeCount === 'all') {
    return <p className="text-xs text-gray-500">{view.label} is before {w.label} started counting ({fmtDate(w.startedAt, 'MMM d, yyyy')}): listed for the record — {`+${fmtMoney(view.moneyIn)} in · −${fmtMoney(view.moneyOut)} out`} — not in the balance.</p>;
  }
  const ended = period.kind === 'running' || view.to >= todayISO() ? 'now' : 'ended';
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs rounded-lg px-3 py-2" style={{ background: 'rgba(255,255,255,0.03)' }}>
      <span className="text-gray-400 font-medium">{view.label}</span>
      <span className="text-gray-400">began {fmtMoney(view.opening ?? 0)}{view.beforeCount === 'part' && period.kind !== 'running' ? ` (on ${fmtDate(w.startedAt, 'MMM d')}, when counting starts)` : ''}</span>
      <span className="text-emerald-400">+{fmtMoney(view.moneyIn)} in</span>
      <span className="text-red-300">−{fmtMoney(view.moneyOut)} out</span>
      <span className="text-white">{ended} {fmtMoney(view.closing ?? 0)}</span>
    </div>
  );
}

/** The checks not deposited yet: tick the ones going to the bank together, choose the account, Deposit. */
function ChecksOnHand({ w, banks, onChange }: { w: WalletT; banks: BankAccount[]; onChange: (d: WalletsT) => void }) {
  const [readingDeposit, setReadingDeposit] = useState(false);
  const onHand = w.onHand ?? [];
  // Rent checks by their payment, checks recorded here by their entry.
  const keyOf = (c: { rentPaymentId: string | null; movementId: string | null }) => c.rentPaymentId ? `r:${c.rentPaymentId}` : `m:${c.movementId}`;
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bankAccountId, setBankAccountId] = useState('');
  const [date, setDate] = useState(todayISO());
  const [err, setErr] = useState('');
  const total = onHand.filter(c => picked.has(keyOf(c))).reduce((t, c) => t + c.amount, 0);
  const [done, setDone] = useState('');
  const toggle = (id: string) => setPicked(p => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  async function deposit() {
    if (!picked.size) { setErr('Tick the checks you deposited.'); return; }
    if (!bankAccountId) { setErr('Choose the bank account.'); return; }
    setErr('');
    try {
      const keys = [...picked];
      onChange(await depositChecks(keys.filter(k => k.startsWith('r:')).map(k => k.slice(2)), bankAccountId, date, keys.filter(k => k.startsWith('m:')).map(k => k.slice(2))));
      setDone(`Deposited ${fmtMoney(total)}. It shows as pending on that account (Settings → Banking) until the bank has it.`);
      setPicked(new Set());
    }
    catch (e) { setErr(describeApiError(e, 'Not saved.')); }
  }
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-semibold text-white">Checks on hand {onHand.length > 0 && <span className="text-gray-500 font-normal">· {onHand.length} · {fmtMoney(onHand.reduce((t, c) => t + c.amount, 0))}</span>}</p>
        <button className="text-xs text-amber-400 hover:text-amber-300" onClick={() => setReadingDeposit(true)}>Deposited checks you didn&rsquo;t log? Read the bank&rsquo;s deposit…</button>
      </div>
      {readingDeposit && <DepositRead onClose={() => setReadingDeposit(false)} />}
      {!onHand.length ? <p className="text-xs text-gray-500">None — every check logged since {fmtDate(w.startedAt, 'MMM d, yyyy')} has been deposited. Log a check or money order as rent and it waits here until it's deposited.</p> : (
        <>
          <table className="table-base">
            <thead><tr><th className="pl-0 w-8"><input type="checkbox" checked={picked.size === onHand.length} onChange={e => setPicked(e.target.checked ? new Set(onHand.map(keyOf)) : new Set())} /></th><th>Received</th><th>Check</th><th>From</th><th className="text-right">Amount</th></tr></thead>
            <tbody>
              {onHand.map(c => (
                <tr key={keyOf(c)} className="cursor-pointer" onClick={() => toggle(keyOf(c))}>
                  <td className="pl-0"><input type="checkbox" checked={picked.has(keyOf(c))} onChange={() => toggle(keyOf(c))} onClick={e => e.stopPropagation()} /></td>
                  <td className="text-gray-400 whitespace-nowrap">{fmtDate(c.date, 'MMM d, yyyy')}</td>
                  <td className="text-gray-300">{c.checkNumber ? `#${c.checkNumber}` : '—'}</td>
                  <td className="text-gray-400 text-xs">{c.description}{c.manual && <span className="block text-gray-600" title="Recorded here, not as a rent payment — log it as rent on the tenant to count toward their rent">recorded here, not as rent</span>}</td>
                  <td className="text-right tabular-nums text-white">{fmtMoney(c.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex flex-wrap items-end gap-3">
            <div><span className="block text-xs text-gray-500 mb-1">Deposited into</span>
              <select className="input-dark text-sm" value={bankAccountId} onChange={e => setBankAccountId(e.target.value)}>
                <option value="">Choose…</option>{banks.map(b => <option key={b.id} value={b.id}>{bankAccountLabel(b)}</option>)}
              </select></div>
            <div><span className="block text-xs text-gray-500 mb-1">On</span><input type="date" className="input-dark text-sm" value={date} onChange={e => setDate(e.target.value)} /></div>
            <button className="btn btn-primary text-xs disabled:opacity-50" disabled={!picked.size} onClick={() => void deposit()}>
              {picked.size ? `Deposit ${picked.size} check${picked.size === 1 ? '' : 's'} · ${fmtMoney(total)}` : 'Deposit'}
            </button>
          </div>
          {err && <p className="text-xs text-red-400">{err}</p>}
        </>
      )}
      {done && <p className="text-xs text-emerald-400">{done}</p>}
    </div>
  );
}
