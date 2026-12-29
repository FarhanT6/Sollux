import { useEffect, useState } from 'react';
import api, { type CreditCardT } from '../../api/client';
import { calendar, cents, type Plan } from '../../lib/personalCalendar';
import { simulatePayoff } from '../../lib/payoff';
import { shiftMonth } from '../../lib/monthlyPayments';
import { fmtMoney } from '../../lib/money';

const money = (x:number|null) => x == null ? '—' : fmtMoney(x/100);
const amount = (v:string) => Math.max(0,Number(v)||0);
const small = 'text-xs text-gray-400 leading-relaxed';
const block = 'card p-4 space-y-3';
const heading = 'font-semibold cursor-pointer';
const fields = ['Other assets','Receivables','Other debts'] as const;

export default function PersonalPlan({month,today,member,labels,revision,positions,missing}:{
  month:string; today:string; member?:string; labels:Map<string,string>; revision:number;
  positions:CreditCardT[]; missing:number;
}) {
  const [data,setData] = useState<{month:string; plan?:Plan}>();
  const [combined,combine] = useState(false);
  const [cash,select] = useState<string[]>([]);
  const [extra,setExtra] = useState('');
  const [assets,setAssets] = useState(['','','']);
  useEffect(()=>{
    const abort = new AbortController();
    api.get<Plan>('/credit-cards/payment-plan-data',{params:{member,month},signal:abort.signal})
      .then(r=>{ if (!abort.signal.aborted) setData({month,plan:r.data}); })
      .catch(()=>{ if (!abort.signal.aborted) setData({month}); });
    return ()=>abort.abort();
  },[month,member,revision]);
  if (!data || data.month!==month) return <p role="status">Loading calendar…</p>;
  if (!data.plan) return <p role="alert">Calendar unavailable. Use Refresh to retry.</p>;
  const plan = data.plan;
  const current = month===today.slice(0,7);
  const result = calendar(plan,labels,month,today,combined);
  const cards = positions.filter(c=>labels.has(c.id));
  const debt = cards.filter(c=>c.position.balance>0).map(c=>({
    id:c.id,name:c.name,balance:c.position.balance,apr:Number(c.purchaseApr ?? c.position.apr ?? 0),
    promoApr:c.position.introActive && c.introApr!=null ? Number(c.introApr) : null,
    promoEndsInMonths:c.position.promoEndsInDays==null?null:Math.floor(c.position.promoEndsInDays/30.44),
    minimum:c.position.minimumPayment || 0,
  }));
  const budget = debt.reduce((n,c)=>n+Math.min(c.balance,c.minimum),0)+amount(extra);
  const cashTotal = plan.cash.filter(c=>cash.includes(c.id)).reduce((n,c)=>n+cents(c.balances[0]?.balance??0),0);
  const cardDebt = cards.reduce((n,c)=>n+Math.max(0,cents(c.position.balance)),0);
  const credits = cards.reduce((n,c)=>n+Math.max(0,-cents(c.position.balance)),0);
  const loanDebt = plan.loans.reduce((n,l)=>n+cents(l.currentBalance),0);
  const worth = cashTotal + credits + cents(amount(assets[0])) + cents(amount(assets[1])) - cents(amount(assets[2])) - loanDebt - cardDebt;
  const metrics = [['minimum','Minimums'],['paid','Net payments'],['purchases','Purchases'],['interest','Interest']] as const;
  const incomplete = missing + result.missing.length + result.selected.filter(r=>r.kind!=='Card' && r.due==null).length;
  return <>
    <div className={block}>
      <div className="flex flex-wrap gap-2 items-center justify-between">
        <h3 className="font-semibold">Payment calendar</h3>
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={combined} onChange={e=>combine(e.target.checked)}/>Include personal loans &amp; bills</label>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 tabular-nums">
        <div><p className={small}>Known due</p><strong>{result.selected.some(r=>r.due!=null)?money(result.due):'—'}</strong></div>
        <div><p className={small}>Recorded paid</p><strong>{money(result.now.paid+result.otherPaid)}</strong></div>
        <div><p className={small}>Uncovered by due date</p><strong>{result.selected.some(r=>r.left!=null)?money(result.left):'—'}</strong></div>
      </div>
      {incomplete>0 && <p className="text-xs text-amber-500">Partial totals · {incomplete} missing amounts or due dates {result.missing.join(', ')}</p>}
      {current && <div className="grid grid-cols-3 gap-2 border-y border-gray-500/20 py-3">
        {result.cash.map((v,i)=><div key={i}><p className={small}>Next {[7,14,30][i]} days</p><strong>{money(v)}</strong></div>)}
      </div>}
      {current && <details><summary className={heading}>Next 30 days · due dates</summary>
        {result.upcoming.map((r,i)=><p className="mt-2 text-xs" key={i}>{r.date} · {r.name} · {money(r.left)}</p>)}
        {!result.upcoming.length && <p>No recorded amounts left in this window.</p>}
      </details>}
      {result.scheduled.length>0 && <details><summary className={heading}>Pending or future card entries · {result.scheduled.length}</summary>
        {result.scheduled.map((p,i)=><p key={i}>{p.date} · {p.name} · {money(p.amount)} · {p.pending?'Pending':'Future date'}</p>)}
        <p className={small}>Excluded from payments and coverage. Check with the bank before making another payment.</p>
      </details>}
      <p className={small}>Estimates from recorded activity. Card payments count from statement close through the earlier of today or the due date. Late payments may have since settled a gap. Email dates can differ from closing dates. {current && 'Forecasts start today and exclude past dates, unknown dates and unissued bills.'} {combined && 'Includes active personal loans and bills for this household filter. Linked bills replace their loan installment. Loan and bill balances reflect recorded payments to date.'}</p>
      {!result.selected.length && <p>No due dates on file.</p>}
      {result.selected.map((r,i)=><div className="flex justify-between gap-3 border-t border-gray-500/20 pt-2" key={i}>
        <div className="min-w-0 break-words"><div className={small}>{r.date} · {r.kind} {r.note}</div>{r.name}</div>
        <div className="text-right shrink-0 tabular-nums">{money(r.due)}
          <div className={r.left && r.date<today?'text-xs text-amber-500':small}>
            {r.left==null?'Check amount':!r.left?'Covered':money(r.left)+(r.date<today?' gap':' left')}
          </div>
        </div>
      </div>)}
    </div>
    <details className={block}>
      <summary className={heading}>Card trends &amp; interest</summary>
      <div className="grid grid-cols-3 gap-2 text-right tabular-nums text-xs">
        <span/><span>{shiftMonth(month,-1)}</span><span>{month}</span>
        {metrics.map(([key,label])=><div className="contents" key={key}><span className="text-left">{label}</span>
          <span>{money(result.previous[key])}</span><span>{money(result.now[key])}</span></div>)}
      </div>
      <p className={small}>Purchases and interest use statements closing each month ({result.previous.coverage} then {result.now.coverage}), excluding email notices. Missing figures make comparisons partial.</p>
      {plan.cards.filter(c=>labels.has(c.id)).map(c=><div key={c.id} className="flex justify-between gap-2 text-xs">
        <span>{labels.get(c.id)}</span><span>{money(calendar({...plan,cards:[c]},labels,month,today,false).now.interest)}</span>
      </div>)}
    </details>
    {current && cards.length===labels.size && <>
      <details className={block}>
        <summary className={heading}>Promotional deadlines · {result.promos.length}</summary>
        {result.promos.map((p,i)=><p key={i}>{p}</p>)}
        <p className={small}>Intro APR dates and deferred interest offers from the latest full statement in this reporting window. Check the issuer for missing offers and current payoff amounts.</p>
      </details>
      <details className={block}>
        <summary className={heading}>Payoff simulator · selected cards</summary>
        <label className="block">Extra per month ($)<input type="number" min="0" className="input-dark w-full mt-1" placeholder="0" value={extra} onChange={e=>setExtra(e.target.value)}/></label>
        <p>Monthly budget including minimums · {fmtMoney(budget)}</p>
        {cards.some(c=>c.position.balance>0 && (c.purchaseApr??c.position.apr)==null) && <p className="text-amber-500 text-xs">Missing APRs are modeled at 0%. Interest may be understated.</p>}
        {debt.length>0 && (['avalanche','snowball'] as const).map(method=>{
          const sim = simulatePayoff(debt,budget,method);
          const target = [...debt].sort((a,b)=>method==='snowball'?a.balance-b.balance:(b.promoApr??b.apr)-(a.promoApr??a.apr)||a.balance-b.balance)[0];
          return <div key={method}><strong>{method==='avalanche'?'Highest APR':'Smallest balance'} first</strong>
            <p>{sim.months==null?'No payoff within 50 years':sim.months+' months · '+fmtMoney(sim.totalInterest)+' interest'}</p>
            <p className={small}>First target · {target.name}</p></div>;
        })}
        <p className={small}>Fixed budget with latest minimums, no new spending or deferred-interest penalties. Missing minimums count as zero. Estimates only.</p>
      </details>
      <details className={block}>
        <summary className={heading}>Net worth estimate</summary>
        <p className={small}>Choose cash accounts for this person. Bank ownership is separate from card ownership. Includes selected cards and all active personal loans for this filter. Inputs last until you leave this view.</p>
        {plan.cash.map(c=><label key={c.id} className="flex items-center gap-2 text-xs">
          <input type="checkbox" disabled={!c.balances.length} checked={cash.includes(c.id)} onChange={e=>select(e.target.checked?[...cash,c.id]:cash.filter(id=>id!==c.id))}/>
          {c.name} {c.last4} {c.ownerLabel} · {c.balances.length?money(cents(c.balances[0].balance))+' as of '+c.balances[0].asOfDate.slice(0,10):'No balance'}
        </label>)}
        <div className="grid gap-2 sm:grid-cols-3">{fields.map((f,i)=><label key={f}>{f} ($)
          <input className="input-dark w-full mt-1" type="number" min="0" value={assets[i]} placeholder="0" onChange={e=>setAssets(assets.map((v,j)=>i===j?e.target.value:v))}/>
        </label>)}</div>
        <p>Cash {money(cashTotal)} · Card credits {money(credits)} · Cards {money(cardDebt)} · Loans {money(loanDebt)}</p>
        <p className="font-semibold text-lg">Estimated net worth {money(worth)}</p>
        <p className={small}>Only entered or recorded balances are included. Missing or outdated balances can change this estimate.</p>
      </details>
    </>}
  </>;
}
