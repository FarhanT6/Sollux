import test from 'node:test';
import assert from 'node:assert/strict';
import {compareText,comparePages} from '../../src/services/comparePages';

test('detect currency, dates, missing amounts and repeated charges',()=>{
  for(const [a,b] of [['-$12.32','$12.32'],['$ 55.00','$5500'],['11/2/26','12/2/26'],['$50 $50','$50'],['1 23','12 3']])
    assert.equal(compareText(a,b),'numbers');
  assert.equal(compareText('Tax paid','Tax due'),'wording');
  assert.equal(compareText('',''),'unread');
  assert.equal(compareText('Water $70.00','Water  $70.00'),'equal');
});

test('preserve page alignment, OCR and numeric differences, surface missing pages',async()=>{
  const result=await comparePages({pageCount:6,lines:['rent','water','gas $20','fee','x',''].map((text,i)=>({text,page:i+1})),issues:[],ocr:[2,3,4]},6,async(p,ocr,text)=>{
    if(p===5)throw Error();
    return {text:p===3?'gas $30':text,ocr,weak:p===4,blank:p===6};
  });
  assert.deepEqual(result.pages,{numbers:[3],uncertain:[4],unread:[5]});
  assert.equal(result.native,1);assert.equal(result.repeated,1);assert.equal(result.blank,1);
});
test('never clear an invoice discrepancy even if a second read agrees',async()=>{
  const r=await comparePages({pageCount:1,lines:[{text:'total $1',page:1}],issues:['Page 1 listed charges minus printed total = $1.99']},1,async()=>({text:'total $1'}));
  assert.equal(r.label,'Billing check');
  assert.ok(!JSON.stringify(r).includes('$'));
});
