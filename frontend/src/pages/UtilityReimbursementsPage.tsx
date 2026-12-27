import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  getUtilityPayback, saveUtilityPayback, setReimbursementPaymentMonth, getStatementDownloadUrl,
  type PaybackMonth, type PaybackPayment, type PaybackTenant, type UtilityPayback,
} from '../api/client';
import { EmptyState, isGone, LoadFailed, Modal, PageHeader } from '../components/ui';
import LogRentPaymentModal from '../components/tenant/LogRentPaymentModal';
import { usePhone, Screen } from '../ios';
import { RENT_PAYMENT_METHOD_LABELS, type RentPaymentMethod } from '../types';
import { fmtDate } from '../lib/date';
import { fmtMoney } from '../lib/money';
import { openFetched } from '../lib/native';
import { describeApiError } from '../lib/apiError';
import { useDataRefresh } from '../lib/dataChanged';
import { comparedNames, diffWords, monthName, monthsWithSomething, monthWords, newestWithBill, type Tone } from '../lib/utilityPayback';

/**
 * Rent & tenants → Utility reimbursements (backend services/utilityPayback.ts): each month's utility bill for a
 * property — a trailer park's one electric bill — against what every tenant paid back for it, and whether it adds up.
 * A month opens under its row to the bills behind it and who paid what; a payment is logged from the tenant's line.
 */

type Property = NonNullable<UtilityPayback['property']>;
const TONE: Record<Tone, string> = { good: 'text-emerald-400', bad: 'text-red-400', plain: 'text-gray-400' };
const line = { borderTop: '1px solid rgba(255,255,255,0.06)' };

export default function UtilityReimbursementsPage() {
  const phone = usePhone();
  const [params, setParams] = useSearchParams();
  const propertyId = params.get('property') || undefined;
  const [data, setData] = useState<UtilityPayback | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  // The open month: the address's, else the newest whose bills are in; '' once the owner closes it.
  const [open, setOpen] = useState<string | null>(params.get('month'));
  const [settings, setSettings] = useState(false);

  const load = useCallback(() => getUtilityPayback({ propertyId }).then(d => { setData(d); setFailed(null); }), [propertyId]);
  useEffect(() => {
    let live = true;
    setLoading(true);
    getUtilityPayback({ propertyId }).then(d => { if (live) { setData(d); setFailed(null); } })
      // A property since deleted or merged (an old link): the one whose tenants pay the most back instead.
      .catch(e => { if (live) { if (propertyId && isGone(e)) setParams({}, { replace: true }); else setFailed(e); } }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [propertyId]);   // eslint-disable-line react-hooks/exhaustive-deps
  useDataRefresh(() => { void load().catch(() => {}); });

  const p = data?.property ?? null;
  const months = p ? monthsWithSomething(p.months) : [];
  const openMonth = open ?? (p ? newestWithBill(p.months) : null);

  const body = (
    <div className={phone ? 'pb-8' : 'px-8 pb-10 max-w-5xl'}>
      {data && (data.properties.length > 1 || p) && (
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <select className="input-dark text-sm" aria-label="Property" value={p?.id ?? ''} onChange={e => { setOpen(null); setParams({ property: e.target.value }, { replace: true }); }}>
            {!p && <option value="">Pick a property</option>}
            {data.properties.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
          {p && p.accounts.length > 0 && (
            <button onClick={() => setSettings(true)} className="btn text-xs">Compared with: {comparedNames(p.accounts) || 'no bill'}</button>
          )}
        </div>
      )}
      {failed != null && !data && <LoadFailed what="utility reimbursements" error={failed} onRetry={() => { void load().catch(setFailed); }} />}
      {!data && failed == null && <p className="text-sm text-gray-500">Loading…</p>}
      {data && !p && <EmptyState title="No tenant pays utilities back yet" body="Pick a property to see its utility bills by month. When a tenant pays you back, log it there against the bill." />}
      {p && !p.accounts.length && <EmptyState title="No utility accounts here" body="Add this property's electric, water or trash account under Bills & accounts, and its bills are compared with what tenants pay back." />}
      {data && p && p.accounts.length > 0 && (
        <div style={{ opacity: loading ? 0.5 : 1, transition: 'opacity 150ms' }}>
          {months.length === 0
            ? <EmptyState title="No bills or payments in the last 12 months" body="Months appear here once a bill is on file for the accounts compared, or a tenant pays utilities back." />
            : <>
              <Total p={p} />
              <div className="card overflow-hidden">
                <div className="hidden md:grid grid-cols-[1.3fr_1fr_1fr_1.2fr_16px] gap-3 px-4 py-2 text-xs text-gray-500">
                  <span>Month</span><span className="text-right">Bill</span><span className="text-right">Tenants paid back</span><span className="text-right">Difference</span><span />
                </div>
                {months.map(m => (
                  <Month key={m.month} m={m} p={p} thisMonth={data.thisMonth} open={openMonth === m.month} toggle={() => setOpen(openMonth === m.month ? '' : m.month)} />
                ))}
              </div>
              {p.otherBills > 0.005 && <p className="text-xs text-gray-500 mt-3">Another {fmtMoney(p.otherBills)} tenants paid went to bills not compared here.</p>}
            </>}
        </div>
      )}
      {settings && p && <Settings p={p} onClose={() => setSettings(false)} />}
    </div>
  );

  if (phone) return <Screen title="Utility reimbursements" back onRefresh={load}>{body}</Screen>;
  return (
    <div>
      <PageHeader title="Utility reimbursements" subtitle="Each month's utility bill, and what your tenants paid back for it" />
      <div className="pt-4">{body}</div>
    </div>
  );
}

/** The year in one line: what the bills came to, what came back, and the gap. */
function Total({ p }: { p: Property }) {
  const d = diffWords(p.total.difference);
  const waiting = p.months.filter(m => m.waiting.length).map(m => monthName(m.month));
  return (
    <div className="card p-4 mb-4">
      <p className="text-xs text-gray-500 mb-2">The last {p.count} months</p>
      <div className="grid grid-cols-3 gap-3">
        <div><p className="text-base md:text-xl font-semibold text-white">{fmtMoney(p.total.billed)}</p><p className="text-xs text-gray-500">{comparedNames(p.accounts)} billed</p></div>
        <div><p className="text-base md:text-xl font-semibold text-white">{fmtMoney(p.total.paid)}</p><p className="text-xs text-gray-500">tenants paid back</p></div>
        <div><p className={`text-base md:text-xl font-semibold ${TONE[d.tone]}`}>{d.tone === 'good' ? d.text : fmtMoney(Math.abs(p.total.difference))}</p><p className="text-xs text-gray-500">{d.tone === 'bad' ? 'short, so you covered it' : d.tone === 'good' ? 'within a dollar' : 'more than the bills'}</p></div>
      </div>
      {waiting.length > 0 && <p className="text-xs text-gray-500 mt-3">{waiting.join(' and ')} not counted: the bill isn&rsquo;t in yet.</p>}
    </div>
  );
}

function Month({ m, p, thisMonth, open, toggle }: { m: PaybackMonth; p: Property; thisMonth: string; open: boolean; toggle: () => void }) {
  const w = monthWords(m);
  return (
    <div style={line}>
      <button onClick={toggle} aria-expanded={open} className="w-full text-left px-4 py-3 hover:bg-white/5 grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[1.3fr_1fr_1fr_1.2fr_16px] gap-x-3 gap-y-0.5 items-center">
        <span className="text-sm font-medium text-white">{monthName(m.month)}</span>
        <span className="hidden md:block text-sm text-right text-gray-300">{m.billed == null ? '—' : fmtMoney(m.billed)}</span>
        <span className="hidden md:block text-sm text-right text-gray-300">{m.paid > 0.004 ? fmtMoney(m.paid) : '—'}</span>
        <span className={`text-sm text-right font-medium ${TONE[w.tone]}`}>{w.text}</span>
        <span className="md:hidden col-span-2 text-xs text-gray-500">{m.billed == null ? 'No bill' : `Bill ${fmtMoney(m.billed)}`} · paid back {fmtMoney(m.paid)}</span>
        <svg className={`hidden md:block text-gray-500 transition-transform ${open ? 'rotate-180' : ''}`} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
      </button>
      {open && <MonthDetail m={m} p={p} thisMonth={thisMonth} />}
    </div>
  );
}

function MonthDetail({ m, p, thisMonth }: { m: PaybackMonth; p: Property; thisMonth: string }) {
  const [logFor, setLogFor] = useState<PaybackTenant | null>(null);
  const [error, setError] = useState('');
  const shares = m.tenants.some(t => t.asked != null);
  const asked = m.tenants.reduce((t, x) => t + (x.asked ?? 0), 0);
  // Money can only be moved to a month that has come: this one and the twelve before.
  const choices = p.months.map(x => x.month);

  async function move(pay: PaybackPayment, month: string) {
    setError('');
    try { await setReimbursementPaymentMonth(pay.id, month || null); }
    catch (e) { setError(describeApiError(e, 'The month was not changed.')); }
  }
  const openPdf = (id: string) => { setError(''); openFetched(async () => (await getStatementDownloadUrl(id)).url).catch(() => setError('Could not open the bill.')); };

  return (
    <div className="px-4 pb-4" style={{ background: 'rgba(255,255,255,0.02)' }}>
      <h3 className="text-xs text-gray-500 pt-3 pb-1">{m.bills.length === 1 ? 'The bill' : 'The bills'}</h3>
      {m.bills.map(b => (
        <div key={b.id} className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
          <span className="min-w-0">
            <Link to={b.link} className="text-white hover:underline">{b.label}</Link>
            <span className="text-xs text-gray-500"> · billed {fmtDate(b.date, 'MMM d')}</span>
            {b.hasPdf && <button onClick={() => openPdf(b.id)} className="text-xs text-amber-300 hover:underline ml-2">View bill</button>}
            {b.leftOut > 0.005 && <span className="block text-xs text-gray-500">Printed as {fmtMoney(b.charge + b.leftOut)}. The {fmtMoney(b.leftOut)} in late fees or payment plan isn&rsquo;t the tenants&rsquo; to pay back.</span>}
          </span>
          <span className="text-white shrink-0">{fmtMoney(b.charge)}</span>
        </div>
      ))}
      {m.waiting.length > 0 && <p className="text-sm text-gray-400 py-1.5">{m.waiting.join(' and ')}: this month&rsquo;s bill isn&rsquo;t in yet.</p>}
      {!m.bills.length && !m.waiting.length && <p className="text-sm text-gray-400 py-1.5">No bill on file for this month.</p>}

      <h3 className="text-xs text-gray-500 pt-3 pb-1">What each tenant paid back</h3>
      {m.tenants.map(t => <TenantLine key={t.leaseId} t={t} month={m.month} choices={choices} onMove={move} onLog={m.month <= thisMonth ? () => setLogFor(t) : undefined} />)}
      {!m.tenants.length && <p className="text-sm text-gray-400 py-1.5">No tenants that month.</p>}
      {m.tenants.length > 0 && (
        <div className="flex items-baseline justify-between gap-3 pt-2 mt-1 text-sm font-medium" style={line}>
          <span className="text-gray-300">All tenants{shares && asked > 0.004 ? <span className="text-xs font-normal text-gray-500"> · their shares come to {fmtMoney(asked)}</span> : null}</span>
          <span className="text-white">{fmtMoney(m.paid)}</span>
        </div>
      )}
      {!shares && m.tenants.length > 0 && m.billed != null && (
        <p className="text-xs text-gray-500 mt-2">No tenant has a share set, so only the total is compared. Set one on a tenant&rsquo;s page, under Utility reimbursement, and this says who is short.</p>
      )}
      {error && <p className="text-xs text-red-400 mt-2">{error}</p>}
      {logFor && <LogUtilities t={logFor} property={p.name} month={m.month} onClose={() => setLogFor(null)} />}
    </div>
  );
}

function TenantLine({ t, month, choices, onMove, onLog }: { t: PaybackTenant; month: string; choices: string[]; onMove: (p: PaybackPayment, month: string) => void; onLog?: () => void }) {
  // The payment whose month is being changed.
  const [moving, setMoving] = useState<string | null>(null);
  const short = t.asked != null ? Math.round((t.asked - t.paid) * 100) / 100 : 0;
  const how = (p: PaybackPayment) => p.from === 'rent' ? 'with the rent' : p.from === 'invoice' ? 'on an invoice' : RENT_PAYMENT_METHOD_LABELS[p.method as RentPaymentMethod] ?? p.method;
  return (
    <div className="flex items-start justify-between gap-3 py-2" style={line}>
      <div className="min-w-0">
        <p className="text-sm text-gray-200">
          {t.unit && <span className="text-gray-500">{t.unit} · </span>}
          {t.tenantId ? <Link to={`/tenants/${t.tenantId}`} className="hover:underline">{t.tenant}</Link> : t.tenant}
        </p>
        {t.payments.map((p, i) => (
          <p key={`${p.id}-${i}`} className="text-xs text-gray-500 mt-0.5">
            {fmtDate(p.received, 'MMM d')} · {how(p)}{t.payments.length > 1 ? ` · ${fmtMoney(p.amount)}` : ''}
            {/* Matched to no bill: the owner can say which month's bill it was for. */}
            {p.from === 'payment' && p.by !== 'bill' && (moving !== p.id
              ? <button onClick={() => setMoving(p.id)} className="ml-2 underline decoration-dotted text-gray-500 hover:text-gray-300">Change month</button>
              : (
                <select autoFocus className="ml-2 input-dark text-xs" aria-label={`Which month's bill ${fmtMoney(p.amount)} from ${t.tenant} paid back`} value={month}
                  onBlur={() => setMoving(null)} onChange={e => { setMoving(null); onMove(p, e.target.value); }}>
                  {[...new Set([month, ...choices])].map(c => <option key={c} value={c}>{monthName(c)}&rsquo;s bill</option>)}
                  {p.by === 'owner' && <option value="">Go by the date received</option>}
                </select>
              ))}
          </p>
        ))}
        {onLog && (t.asked != null ? short > 0.004 : t.paid < 0.005) && <button onClick={onLog} className="text-xs text-amber-300 hover:underline mt-1">Log payment</button>}
      </div>
      <div className="text-right shrink-0">
        <p className={`text-sm ${t.paid > 0.004 ? 'text-white' : 'text-gray-500'}`}>{t.paid > 0.004 ? fmtMoney(t.paid) : 'Nothing logged'}</p>
        {t.asked != null && t.asked > 0.004 && (
          <p className={`text-xs ${short > 1 ? 'text-red-400' : 'text-gray-500'}`}>{short > 1 && t.paid > 0.004 ? `${fmtMoney(short)} short of ${fmtMoney(t.asked)}` : `share ${fmtMoney(t.asked)}`}</p>
        )}
      </div>
    </div>
  );
}

function LogUtilities({ t, property, month, onClose }: { t: PaybackTenant; property: string; month: string; onClose: () => void }) {
  const [utilities] = useState(() => ({ month, amount: t.asked != null && t.asked - t.paid > 0.004 ? Math.round((t.asked - t.paid) * 100) / 100 : null }));
  return <LogRentPaymentModal target={{ leaseId: t.leaseId, tenant: t.tenant, unit: t.unit, property, rent: t.rent, arrears: t.arrears }} utilities={utilities} onClose={onClose} onSaved={onClose} />;
}

/** Which of the property's bills tenants pay back, and which month money that names no bill is for. */
function Settings({ p, onClose }: { p: Property; onClose: () => void }) {
  const [picked, setPicked] = useState(() => new Set(p.accounts.filter(a => a.compared).map(a => a.id)));
  const [lag, setLag] = useState<0 | 1>(p.lag);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function save() {
    if (!picked.size) { setError('Pick at least one bill.'); return; }
    setSaving(true); setError('');
    try { await saveUtilityPayback(p.id, { accountIds: [...picked], lag }); onClose(); }
    catch (e) { setError(describeApiError(e, 'Not saved.')); setSaving(false); }
  }
  return (
    <Modal title={`What to compare at ${p.name}`} onClose={onClose} footer={<>
      <button onClick={onClose} className="btn text-xs">Cancel</button>
      <button onClick={save} disabled={saving} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : 'Save'}</button>
    </>}>
      <fieldset>
        <legend className="text-sm text-white mb-2">Bills your tenants pay back</legend>
        {p.accounts.map(a => (
          <label key={a.id} className="flex items-center gap-2 py-1 text-sm text-gray-300 cursor-pointer">
            <input type="checkbox" checked={picked.has(a.id)} onChange={e => setPicked(s => { const n = new Set(s); if (e.target.checked) n.add(a.id); else n.delete(a.id); return n; })} />
            {a.label}
          </label>
        ))}
      </fieldset>
      <fieldset className="mt-4">
        <legend className="text-sm text-white mb-2">Money logged with no month is for</legend>
        {([[0, 'the bill of the month it came in'], [1, 'the bill from the month before']] as const).map(([v, words]) => (
          <label key={v} className="flex items-center gap-2 py-1 text-sm text-gray-300 cursor-pointer">
            <input type="radio" name="lag" checked={lag === v} onChange={() => setLag(v)} />{words}
          </label>
        ))}
      </fieldset>
      {error && <p className="text-xs text-red-400 mt-3">{error}</p>}
    </Modal>
  );
}
