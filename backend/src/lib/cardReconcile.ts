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
