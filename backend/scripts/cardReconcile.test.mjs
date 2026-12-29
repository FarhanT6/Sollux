import test from 'node:test';
import assert from 'node:assert/strict';
import { pairReceipts,reconcileLines } from '../src/lib/cardReconcile.ts';
const p={method:'bank',date:new Date('2026-01-01'),amount:25,cardId:'a',fromBankAccountId:'check',paidLineId:'1',cardLineId:null,postedStatementId:null,pending:false,confirmation:null};
const rows=[p,{...p,paidLineId:'2'}];
const refs=[{cardId:'a',ref:'ref1'},{cardId:'b',ref:'ref2'}];
test('distinct receipts allocate equal debits exactly once',()=>{
  const result=pairReceipts(rows,refs,'bank');
  assert.deepEqual(result.map(x=>[x.receipt.cardId,x.payment.paidLineId]),[['a','1'],['b','2']]);
  assert.ok(reconcileLines(rows).every(x=>x.repeat&&!x.corroborated));
});
test('reject incomplete, ambiguous, pending and already matched records',()=>{
 for(const edit of [{pending:true},{confirmation:'old'},{cardLineId:'linked'},{postedStatementId:'s'},{paidLineId:'1'},{fromBankAccountId:'other'}])
  assert.equal(pairReceipts([p,{...rows[1],...edit}],refs,'bank'),null);
 assert.equal(pairReceipts(rows,[refs[0],refs[0]],'bank'),null);
 assert.equal(pairReceipts([p],refs,'bank'),null);
});
test('report independent sources without exposing internal references',()=>{
 const [line]=reconcileLines([{...p,confirmation:'xyz',postedStatementId:'s'}]);
 assert.equal(line.corroborated,true);
 assert.equal(line.proof,'Bank + Statement + Reference');
 assert.equal(line.paidLineId,undefined);
});

import {readReceipt,compareReceipts} from '../src/lib/cardReconcile.ts';
test('only scoped, posted notices are compared, and repeats stay ambiguous',()=>{
 const auth='mx.google.com; dkim=pass; dmarc=pass header.from=wellsfargo.com';
 const msg='Payment posted to your credit card account XXXX-XXXX-XXXX-9999: Payment amount: $25.00 Date posted: 01/02/2026';
 const r=readReceipt(auth,'Payment posted',msg);
 assert.equal(r.day,'2026-01-02');
 assert.equal(readReceipt('', 'Payment posted',msg),null);
 assert.equal(readReceipt(auth,'Payment scheduled',msg),null);
 assert.equal(compareReceipts([p],[r])[0].state,'Matched');
 assert.equal(compareReceipts(rows,[r])[0].state,'Review overlaps');
 assert.equal(compareReceipts([p],[r,r])[0].state,'Review overlaps');
 assert.equal(compareReceipts([{...p,pending:true}],[r])[0].state,'Not in this month');
});
