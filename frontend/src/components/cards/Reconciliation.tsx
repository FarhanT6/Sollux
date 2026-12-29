import { useState } from 'react';
import api from '../../api/client';
import type { MonthCard } from '../../lib/monthlyPayments';

export default function Reconciliation({cards,title,refresh,month,today}:{
  cards: MonthCard[]; title:(c:MonthCard)=>string; refresh:()=>void; month:string; today:string;
}) {
  const [kind,setKind]=useState('statement');
  const [fields,setFields]=useState<Record<string,string>>({});
  const [preview,show]=useState('');
  const [busy,setBusy]=useState(false);
  const [saved,setSaved]=useState(false);
  const payments=cards.flatMap(c=>c.payments.filter(p=>!p.pending && p.date.slice(0,10)<=today && Number(p.amount)>0));
  const needs=cards.filter(c=>!c.statements.length || c.statements.some(s=>s.minimumPayment==null));
  const notice=kind==='notice'||kind==='statement';
  const pair=kind==='receipts';
  const update=(k:string,v:string)=>{setFields({...fields,[k]:v});show('');setSaved(false);};
  const input=(key:string,label:string,type='text')=><label className="block">{label}
    <input required className="input-dark w-full mt-1" type={type} step={type==='number'?'0.01':undefined}
      value={fields[key]||''} onChange={e=>update(key,e.target.value)}/></label>;
  const account=(k:string,label:string)=><label className="block">{label}
    <select required className="input-dark w-full mt-1" value={fields[k]||''} onChange={e=>update(k,e.target.value)}>
      <option value="">Choose card</option>{cards.map(c=><option key={c.id} value={c.id}>{title(c)}</option>)}
    </select></label>;
  const run=async(apply:boolean)=>{
    if(busy)return;
    setBusy(true);
    try {
      const {data}=await api.post<{result:string}>('/credit-cards/reconcile',{
        kind,apply,date:fields.date,amount:Number(fields.amount),due:notice?fields.due:undefined,
        balance:kind==='statement'?Number(fields.balance):undefined,
        bank:pair?fields.bank:undefined,bankDate:pair?fields.bankDate:undefined,
        targets:[{id:fields.card,ref:fields.ref},...(pair?[{id:fields.second,ref:fields.other}]:[])],
      });
      show(data.result);
      if(apply){setSaved(true);refresh();}
    }catch{show('Could not complete the check. Refresh and review the entries before retrying.');}
    finally{setBusy(false);}
  };
  return <details className="card p-4 space-y-3">
    <summary className="font-semibold cursor-pointer">Reconciliation · {needs.length} minimums to review</summary>
    <p>{payments.filter(p=>p.corroborated).length} of {payments.length} recorded payments have a checking debit plus other evidence. {payments.filter(p=>p.repeat).length} same-day entries share an amount on one card.</p>
    <p className="text-xs text-gray-400">Checks run when the month loads or refreshes. Expand Activity below for each payment’s sources. A single source or a repeated amount does not prove a duplicate.</p>
    <p className="text-xs text-gray-400">On inbox sync, supported posted-payment emails from Wells Fargo, Synchrony and Capital One are compared with this month’s payments by card, amount and date (within three days). Overlaps stay open. No receipt does not imply nonpayment.</p>
    {cards.flatMap(c=>(c.receipts??[]).map((r,i)=><p className="text-xs" key={c.id+i}>{title(c)} · {r.day} · ${r.amount.toFixed(2)} · {r.state}</p>))}
    {needs.map(c=><div key={c.id} className="text-xs">{title(c)} · {c.notice? 'Remaining due $'+Number(c.notice.amount).toFixed(2)+' as of '+c.notice.date+' · original minimum unknown':'Check issuer statement'}</div>)}
    <form className="space-y-3" onSubmit={e=>{e.preventDefault();void run(false);}}>
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2 text-xs">
        <label>Issuer evidence<select className="input-dark w-full mt-1" value={kind} onChange={e=>{setKind(e.target.value);setFields({});show('');setSaved(false);}}>
          <option value="statement">Statement summary</option><option value="notice">Remaining due reminder</option>
          <option value="receipts">Two receipts against two bank debits</option><option value="payment">Posted payment receipt</option>
        </select></label>
        {account('card','First card')}
        {input('date',notice?'Statement or notice date':'Issuer payment date','date')}
        {input('amount',kind==='statement'?'Original minimum ($)':notice?'Remaining amount ($)':'Amount per payment ($)','number')}
        {notice && input('due','Due date','date')}
        {kind==='statement' && input('balance','Statement balance ($)','number')}
        {input('ref',notice?'Source reference':'First receipt reference')}
        {pair && <>{account('second','Second card')}{input('other','Second receipt reference')}
          {input('bank','Checking last four')}{input('bankDate','Bank posting date','date')}</>}
      </fieldset>
      <p className="text-xs text-gray-400">Use verified issuer records only for {month}. Never enter full card numbers. Receipt pairs require two matching posted bank rows. Payments already recorded are protected.</p>
      <button className="btn btn-secondary text-xs" disabled={busy}>Preview match</button>
      {preview && <p role="status">{saved?'Checked · ':''}{preview}</p>}
      {!saved && /^(Allocate |Save |Add |Move )/.test(preview) && <button type="button" className="btn btn-primary" disabled={busy} onClick={()=>void run(true)}>Apply verified evidence</button>}
    </form>
  </details>;
}
