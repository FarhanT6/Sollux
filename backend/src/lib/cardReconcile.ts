// Deterministic comparisons used on every month load and before issuer imports.
export type PaymentProof = {
  amount: unknown; date: Date; pending: boolean; confirmation: string|null;
  paidLineId: string|null; cardLineId: string|null; postedStatementId: string|null;
};
export function proofFor(payment: PaymentProof) {
  if (payment.pending) return 'Pending';
  const sources = [
    payment.paidLineId && 'Bank', payment.cardLineId && 'Card feed',
    payment.postedStatementId && 'Statement', payment.confirmation && 'Reference',
  ].filter(Boolean);
  return sources.join(' + ') || 'Logged only';
}
export function reconcileLines<T extends PaymentProof>(payments:T[]) {
  const seen = new Map<string,number>();
  for (const p of payments) {
    const key = p.date.toISOString().slice(0,10)+'/'+Number(p.amount);
    seen.set(key,(seen.get(key)??0)+1);
  }
  return payments.map(p=>({
    date:p.date, amount:p.amount, pending:p.pending, proof:proofFor(p),
    repeat:(seen.get(p.date.toISOString().slice(0,10)+'/'+Number(p.amount))??0)>1,
    corroborated:!p.pending && !!p.paidLineId && !!(p.cardLineId||p.postedStatementId||p.confirmation),
  }));
}

// Two identical checking debits are not duplicates just because they have the
// same amount. Only allocate a complete, balanced set of distinct references.
export function pairReceipts<T extends PaymentProof & {cardId:string;fromBankAccountId:string|null;method:string|null}>(
  bank:T[], receipts:{cardId:string;ref:string}[], bankMethod:string
) {
  if (bank.length!==receipts.length || bank.length<2 ||
      new Set(receipts.map(r=>r.ref)).size!==receipts.length ||
      new Set(receipts.map(r=>r.cardId)).size!==receipts.length ||
      new Set(bank.map(p=>p.paidLineId)).size!==bank.length ||
      new Set(bank.map(p=>p.fromBankAccountId)).size!==1 ||
      bank.some(p=>!p.fromBankAccountId || !p.paidLineId || p.pending || p.method!==bankMethod ||
        p.postedStatementId || p.cardLineId || p.confirmation || !receipts.some(r=>r.cardId===p.cardId))) return null;
  const pool = bank.slice();
  const matches = receipts.map(r=>{
    const i = pool.findIndex(p=>p.cardId===r.cardId);
    return {receipt:r, payment:i<0?undefined:pool.splice(i,1)[0]};
  });
  return matches.map(m=>({receipt:m.receipt,payment:m.payment??pool.shift()!}));
}

export type Receipt = { suffix:string; amount:number; day:string; issuer:string };
export function readReceipt(auth:string, subject:string, body:string):Receipt|null {
  if(!/^mx\.google\.com;/i.test(auth.trim()) || !/\bdmarc=pass\b/i.test(auth) ||
    !/\bdkim=pass\b/i.test(auth) || /return|fail|cancel|revers|scheduled|^fwd:/i.test(subject)) return null;
  const domain=auth.match(/\bheader\.from=([a-z0-9.-]+)/i)?.[1]?.toLowerCase();
  const text=body.replace(/&(?:nbsp|shy|#\d+);/gi,' ').replace(/\s+/g,' ');
  if(/scheduled posting|payment (?:failed|returned|reversed|canceled)/i.test(text))return null;
  const rules:[string,RegExp][] = [
    ['wellsfargo.com',/payment posted to your credit card account\s+[X*-]*(\d{4}):?\s*Payment amount:\s*\$\s*([\d,.]+)\s*Date posted:\s*(\d{1,2}\/\d{1,2}\/\d{4})/i],
    ['servicing.synchrony.com',/Account ending in:\s*(\d{4})\b.{0,420}?Payment Amount:\s*\$\s*([\d,.]+)\s*Processed Date:\s*(\d{1,2}\/\d{1,2}\/\d{4})/i],
    ['notification.capitalone.com',/Card\s*[.•]*(\d{4})\b.{0,340}?Payment amount:\s*\$\s*([\d,.]+)\s*Posted date:\s*([a-z]+ \d{1,2}, \d{4})/i],
  ];
  for(const [issuer,pattern] of rules){
    if(domain!==issuer)continue;
    const hit=pattern.exec(text);
    if(!hit)continue;
    const amount=Number(hit[2].replace(/,/g,''));
    const date=new Date(hit[3]+' UTC');
    if(Number.isFinite(date.getTime()) && Number.isFinite(amount) && amount>0)
      return {suffix:hit[1],amount,day:date.toISOString().slice(0,10),issuer};
  }
  return null;
}

// One-to-one in both directions. Never infer that a scheduled payment settled.
export function compareReceipts(rows:PaymentProof[], receipts:Receipt[]){
  const matches=receipts.map(r=>rows.filter(p=>!p.pending && Number(p.amount)===r.amount &&
    Math.abs(+p.date-Date.parse(r.day))<=3*86400000));
  return receipts.map((r,i)=>{
    const [p]=matches[i];
    const state=!p?'Not in this month':matches[i].length!==1 || matches.filter(m=>m.includes(p)).length!==1
      ?'Review overlaps':'Matched';
    return {amount:r.amount,day:r.day,state};
  });
}

// Keep the index local to one owner/month query. Preserve source order and
// every receipt, including identical amounts awaiting manual review.
export function indexReceipts(rows: (Receipt & { cardId: string })[]) {
  const byCard = new Map<string, Receipt[]>();
  for (const row of rows) {
    const id = row.cardId;
    const bucket = byCard.get(id);
    if (bucket) bucket.push(row);
    else byCard.set(id, [row]);
  }
  return (id: string, suffix: string | null) =>
    (byCard.get(id) ?? []).filter(row => row.suffix === suffix);
}
