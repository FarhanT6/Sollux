import { cycles, shiftMonth } from './monthlyPayments.ts';

type Amount = number | string | null;
type Cycle = { id:string; fromEmail:boolean; closingDate:string; dueDate:string|null; minimumPayment:Amount;
  purchases:Amount; interestCharged:Amount; promotions:{description:string; balance:number; payBy:string}[] | null };
type Card = { id:string; introAprEndDate:string|null; introApr:Amount; statements:Cycle[];
  payments:{ date:string; pending:boolean; amount:Amount; statementId:string|null; postedStatementId:string|null }[] };
type Loan = {id:string; lender:string; accountLast4:string|null; currentBalance:Amount; monthlyPayment:Amount;
  utilityAccountId:string|null; firstPaymentDate:string|null; originationDate:string|null; maturityDate:string|null; dueDay:number|null;
  loanPayments:{date:string; periodDate:string|null; amount:Amount; status:string; billAmount:Amount}[]};
type Bill = {id:string; providerName:string;
  statements:{id:string; dueDate:string; amountDue:Amount; amountPaid:Amount; paidOverride:string|null; pastDueCarried:Amount;
    trueUpDeferred:Amount; paymentPlanAmount:Amount; isScheduled:boolean}[];
  payments:{paymentDate:string; statementId:string|null; amount:Amount}[]};
export type Plan = {cards:Card[]; loans:Loan[]; bills:Bill[];
  cash:{id:string; name:string; last4:string|null; ownerLabel:string|null; balances:{balance:Amount; asOfDate:string}[]}[]};
export type Entry = {date:string; name:string; kind:string; due:number|null; left:number|null; note:string};
export const cents = (v:Amount) => Math.round(Number(v ?? 0)*100);
const day = (d:string) => d.slice(0,10);
const sum = (xs:number[]) => xs.reduce((a,b)=>a+b,0);
export function calendar(plan:Plan, labels:Map<string,string>, month:string, today:string, includeOther:boolean) {
  const rows:Entry[] = [];
  const missing:string[] = [];
  const current = today.slice(0,7) === month;
  const months = current ? [month,shiftMonth(month,1),shiftMonth(month,2)] : [month];
  const cards = plan.cards.filter(c=>labels.has(c.id));
  const prior = shiftMonth(month,-1);
  function stats(m:string) {
    const statements = cards.flatMap(c=>cycles(c.statements.filter(s=>s.dueDate?.startsWith(m))));
    const closed = cards.flatMap(c=>cycles(c.statements.filter(s=>s.closingDate.startsWith(m) && !s.fromEmail)));
    const values = (xs:Amount[]) => xs.some(x=>x!=null) ? sum(xs.map(cents)) : null;
    return {
      minimum:values(statements.map(s=>s.minimumPayment)),
      paid:sum(cards.flatMap(c=>c.payments.filter(p=>!p.pending && p.date.startsWith(m) && day(p.date)<=today).map(p=>cents(p.amount)))),
      purchases:values(closed.map(s=>s.purchases)), interest:values(closed.map(s=>s.interestCharged)),
      coverage:closed.length,
    };
  }
  const promos:string[] = [];
  for (const c of cards) {
    const name = labels.get(c.id)!;
    const statements = cycles(c.statements).map(s=>{
      if (!s.fromEmail || !s.dueDate) return s;
      const first = c.statements.filter(t=>t.dueDate===s.dueDate).map(t=>t.closingDate).sort()[0];
      return {...s,closingDate:first};
    }).sort((a,b)=>a.closingDate.localeCompare(b.closingDate));
    const last = statements.filter(s=>!s.fromEmail && day(s.closingDate)<=today).pop();
    if (c.introAprEndDate && day(c.introAprEndDate)>=today)
      promos.push(day(c.introAprEndDate)+' · '+name+' · '+(c.introApr ?? '—')+'% intro APR ends');
    if (Array.isArray(last?.promotions)) for (const p of last.promotions)
      if (p?.payBy) promos.push(p.payBy+' · '+name+' · '+(p.description || 'Deferred interest')+' · $'+Number(p.balance).toFixed(2)+' on '+day(last.closingDate));
    statements.forEach((s,i)=>{
      if (!s.dueDate || !months.includes(s.dueDate.slice(0,7))) return;
      const date = day(s.dueDate);
      const next = statements[i+1];
      const opening = s.closingDate;
      const through = date < today ? date : today;
      const amount = sum(c.payments.filter(p=>{
        const d = day(p.date);
        if (p.pending || d>through || p.postedStatementId===s.id) return false;
        // Imports can retain links to an older or a later statement.
        // Partition by close dates so the same payment never covers two cycles.
        if (d===day(opening) && i===0 && p.statementId===s.id) return true;
        return d>day(opening) && (!next || d<=day(next.closingDate));
      }).map(p=>cents(p.amount)));
      const due = s.minimumPayment==null ? null : cents(s.minimumPayment);
      rows.push({name,date,kind:'Card',due,left:due==null?null:Math.max(0,due-Math.max(0,amount)),
        note:s.conflict?'Check minimum':s.fromEmail?'Email estimate':amount<0?'Reversal':''});
    });
  }
  let otherPaid = 0;
  if (includeOther) {
    for (const l of plan.loans) {
      const name = l.lender+(l.accountLast4?' ••'+l.accountLast4:'');
      if (plan.bills.some(b=>b.id===l.utilityAccountId)) continue;
      const paid = l.loanPayments.filter(p=>p.status==='PAID' && day(p.date)<=today);
      otherPaid += sum(paid.filter(p=>p.date.startsWith(month)).map(p=>cents(p.amount)));
      for (const m of months) {
        const first = l.firstPaymentDate || l.originationDate;
        if ((first && first.slice(0,7)>m) || (l.maturityDate && l.maturityDate.slice(0,7)<m)) continue;
        const records = l.loanPayments.filter(p=>(p.periodDate || p.date).startsWith(m));
        const expected = records.find(p=>p.billAmount!=null)?.billAmount ?? l.monthlyPayment;
        const due = expected==null ? null : cents(expected);
        const paidFor = sum(paid.filter(p=>(p.periodDate || p.date).startsWith(m)).map(p=>cents(p.amount)));
        const n = l.dueDay || Number(l.firstPaymentDate?.slice(8,10));
        const max = new Date(Date.parse(shiftMonth(m,1)+'-01')-86400000).getUTCDate();
        const date = m+'-'+(n ? String(Math.min(n,max)).padStart(2,'0') : '??');
        rows.push({name,date,kind:'Loan',due,left:due==null?null:Math.max(0,due-paidFor),note:'Estimated installment'});
      }
    }
    for (const b of plan.bills) {
      if (!b.statements.some(s=>s.dueDate.startsWith(month))) missing.push(b.providerName);
      otherPaid += sum(b.payments.filter(p=>p.paymentDate.startsWith(month) && day(p.paymentDate)<=today).map(p=>cents(p.amount)));
      for(const s of b.statements.filter(s=>months.includes(s.dueDate.slice(0,7)))) {
        const due = s.paymentPlanAmount!=null ? cents(s.paymentPlanAmount) : s.amountDue==null ? null :
          Math.max(0,cents(s.amountDue)+cents(s.pastDueCarried)-cents(s.trueUpDeferred));
        const logged = sum(b.payments.filter(p=>p.statementId===s.id && day(p.paymentDate)<=today).map(p=>cents(p.amount)));
        const paid = s.paidOverride==='UNPAID'?0:Math.max(logged,cents(s.amountPaid));
        rows.push({date:day(s.dueDate),kind:'Bill',name:b.providerName,due,
          left:s.paidOverride==='PAID'?0:due==null?null:Math.max(0,due-paid),note:s.isScheduled?'Scheduled':''});
      }
    }
  }
  rows.sort((a,b)=>a.date.localeCompare(b.date));
  const selected = rows.filter(r=>r.date.startsWith(month));
  const cash = [7,14,30].map(days=>{
    const until = new Date(Date.parse(today)+days*86400000).toISOString().slice(0,10);
    return sum(rows.filter(r=>!r.date.includes('?') && r.date>=today && r.date<until).map(r=>r.left??0));
  });
  const horizon = new Date(Date.parse(today)+30*86400000).toISOString().slice(0,10);
  const upcoming = rows.filter(r=>!r.date.includes('?') && r.date>=today && r.date<horizon && r.left);
  const scheduled = cards.flatMap(c=>c.payments.filter(p=>p.date.startsWith(month) && (p.pending || day(p.date)>today))
    .map(p=>({date:day(p.date),name:labels.get(c.id),amount:cents(p.amount),pending:p.pending})));
  return {selected,cash,upcoming,scheduled,promos:promos.sort(),missing,otherPaid,now:stats(month),previous:stats(prior),
    due:sum(selected.map(r=>r.due??0)), left:sum(selected.map(r=>r.left??0)),
    cardLeft:sum(selected.filter(r=>r.kind==='Card').map(r=>r.left??0))};
}
