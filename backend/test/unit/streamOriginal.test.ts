import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { archiveId } from '../../src/services/archiveReview';
import { stageLarge, storedDigest } from '../../src/services/streamOriginal';

test('large original matches existing PDF identity across arbitrary chunk boundaries',async()=>{
  const bytes=Buffer.concat([Buffer.from('%PDF-1.7'),Buffer.alloc(300000)]);
  const parts=()=>Readable.from([bytes.subarray(0,1),bytes.subarray(1,2),bytes.subarray(2)]);
  const staged=await stageLarge(parts(),bytes.length,'alice','park');
  try{
    assert.equal(staged.id,archiveId('alice','park',bytes));
    assert.equal(staged.fingerprint,await storedDigest(staged.open()));
  }finally{await staged.clean()}
  await assert.rejects(stageLarge(parts(),bytes.length-2,'alice','park'));
  await assert.rejects(stageLarge(parts(),bytes.length+2,'alice','park'));
  await assert.rejects(stageLarge(Readable.from([Buffer.from('wrong')]),5,'alice','park'));
});
