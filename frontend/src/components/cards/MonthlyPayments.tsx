import Reconciliation from './Reconciliation';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import PersonalPlan from './PersonalPlan';
import api, { type CreditCardT } from '../../api/client';
import { useDataRefresh } from '../../lib/dataChanged';
import { fmtMoney } from '../../lib/money';
import { shiftMonth, summarize, type MonthCard } from '../../lib/monthlyPayments';

const money = (cents: number) => fmtMoney(cents / 100);
const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', {
  month: 'short', day: 'numeric', timeZone: 'UTC',
});
const valid = /^(19|20)\d\d-(0[1-9]|1[0-2])$/;
const button = 'rounded-lg border border-gray-500/30 px-3 py-2 text-xs hover:text-amber-400';

export default function MonthlyPayments({ member, whose, positions }: {
  positions: CreditCardT[]; member?: string; whose: (id: string | null) => string | null;
}) {
  const [params, setParams] = useSearchParams();
  const now = new Date();
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const current = today.slice(0, 7);
  const raw = params.get('month') || '';
  const month = valid.test(raw) ? raw : current;
  const change = (v: string) => {
    if (valid.test(v)) setParams(p => { p.set('month', v); return p; }, { replace: true });
  };
  const [chosen, choose] = useState<string[] | null>(null);
  const [revision, refresh] = useState(0);
  const reload = () => refresh(n => n + 1);
  useDataRefresh(reload);
  const [result, setResult] = useState<{ month: string; stale?:boolean; cards?: MonthCard[] }>();
  useEffect(() => {
    const controller = new AbortController();
    api.get<MonthCard[]>('/credit-cards/monthly-payments', { params: { month, member }, signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setResult({ month, cards: data });
      }).catch(() => { if (!controller.signal.aborted) setResult(old=>old?.month===month ? {...old,stale:true} : {month}); });
    return () => controller.abort();
  }, [month, member, revision]);
  const cards = result?.month === month ? result.cards : undefined;
  const s = summarize(cards ?? [], chosen, today);
  const title = (c: MonthCard) => [c.name, c.last4 && !c.name.includes(c.last4) && '••' + c.last4, whose(c.memberId),
    c.status === 'CLOSED' && 'Closed'].filter(Boolean).join(' · ');
  const toggle = (id: string) => {
    const ids = chosen ?? (cards ?? []).map(c => c.id);
    choose(ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]);
  };

  return <section className="space-y-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-semibold">Monthly card payments</h2>
      <div className="flex items-center gap-1 flex-wrap">
        <button className={button} aria-label="Previous month" disabled={month === '1900-01'} onClick={() => change(shiftMonth(month, -1))}>‹</button>
        <input aria-label="Payment month" className="bg-transparent text-sm" type="month" min="1900-01" max="2099-12"
          value={month} onChange={e => change(e.target.value)} />
        <button className={button} aria-label="Next month" disabled={month === '2099-12'} onClick={() => change(shiftMonth(month, 1))}>›</button>
        {month !== current && <button className={button} onClick={() => change(current)}>This month</button>}
        <button className={button} onClick={reload}>Refresh</button>
      </div>
    </div>
    {result?.month===month && result.stale && cards && <p role="alert" className="text-amber-500">Refresh failed. Showing the last loaded records. Retry before relying on the totals.</p>}
    {result?.month !== month ? <p role="status">Loading payments…</p> :
      !cards ? <p role="alert">Couldn’t load payments. Try Refresh.</p> :
      !cards.length ? <><p>No cards for this person and month.</p>
        <PersonalPlan month={month} today={today} member={member} revision={revision} positions={positions} missing={0} labels={new Map()} /></> : <>
      <details className="card p-3">
        <summary className="cursor-pointer font-medium">Choose accounts · {s.rows.length} of {cards.length}</summary>
        <div className="flex gap-2 my-3">
          <button className={button} onClick={() => choose(null)}>All accounts</button>
          <button className={button} onClick={() => choose([])}>Clear</button>
        </div>
        <div className="grid sm:grid-cols-2 gap-2">
          {cards.map(c => <label key={c.id} className="flex items-center gap-2 py-1">
            <input type="checkbox" checked={chosen === null || chosen.includes(c.id)} onChange={() => toggle(c.id)} />
            {title(c)}
          </label>)}
        </div>
      </details>
      {!s.rows.length ? <p>Select at least one account to see totals.</p> : <>
        <div className="grid sm:grid-cols-2 gap-3 tabular-nums" aria-live="polite">
          <div className="card p-4">
            <div className="text-xs text-gray-400">{s.unknown ? 'Known minimums due' : 'Minimums due'}</div>
            <div className="text-2xl font-semibold my-1">{s.rows.every(r => r.due === null) ? 'Unknown' : money(s.minimum)}</div>
            {s.unknown > 0 ? <p className="text-xs text-amber-500">Incomplete for {s.unknown} of {s.rows.length} accounts. Check statement due dates and minimums.</p> :
              <p className="text-xs text-gray-400">Original statement amounts due this month</p>}
          </div>
          <div className="card p-4">
            <div className="text-xs text-gray-400">Net payments recorded</div>
            <div className="text-2xl font-semibold my-1">{money(s.net)}</div>
            <p className="text-xs text-gray-400">{s.count} payments · {money(s.gross)} less {money(s.reversed)} reversed</p>
            {s.pending > 0 && <p>Pending entries excluded · {s.pending}</p>}
            {s.future > 0 && <p className="text-xs">Excluded {s.future} future payment(s)</p>}
          </div>
        </div>
        <p className="text-xs text-gray-400">Minimums use the due date. Payments use the recorded payment date through today and may cover another cycle. Missing records can affect totals. Open a card to check what’s still due.</p>
        <Reconciliation key={month} cards={s.rows.map(r=>r.card)} title={title} month={month} today={today} refresh={reload}/>
        <PersonalPlan month={month} today={today} member={member} revision={revision} positions={positions}
          missing={s.unknown} labels={new Map(s.rows.map(r=>[r.card.id,title(r.card)]))} />
        <div className="card p-3 space-y-2 tabular-nums">
          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 gap-y-3 items-start">
            <span>Account</span><span className="text-right">Minimum</span><span className="text-right">Net paid</span>
            {s.rows.map(({ card, due, incomplete, paid }) => <div className="contents" key={card.id}>
              <div className="break-words">
                <Link className="font-medium hover:underline" to={'/personal/cards/' + card.id}>{title(card)} ↗</Link>
                {card.payments.some((p,i,all)=>!p.pending && all.slice(0,i).some(q=>!q.pending && q.date.slice(0,10)===p.date.slice(0,10) && Number(q.amount)===Number(p.amount))) && <p className="text-xs text-amber-500">Same day and amount · review both payments</p>}
                <div className="text-xs text-gray-400">{card.statements.map(st => 'Due ' + day(st.dueDate) + (st.fromEmail ? ' (email)' : '') + (st.conflict ? ' · conflicting minimums' : st.copies > 1 ? ' · counted once' : '')).join(', ') || 'No due date on file this month'}</div>
                {card.payments.length > 0 && <details className="text-xs mt-1">
                  <summary className="cursor-pointer">Activity ({card.payments.length})</summary>
                  {card.payments.map((p, i) => <div key={i}>{day(p.date)} · {fmtMoney(p.amount)} · {p.proof}
                    {Number(p.amount) < 0 && ' reversal'}{p.pending ? ' (pending, excluded)' : p.date.slice(0, 10) > today && ' (excluded)'}</div>)}
                </details>}
              </div>
              <span className="text-right">{due === null ? '—' : money(due)}{incomplete && <small className="block text-amber-500">{due === null ? 'Missing' : 'Partial'}</small>}</span>
              <span className="text-right">{money(paid)}</span>
            </div>)}
          </div>
        </div>
      </>}
    </>}
  </section>;
}
