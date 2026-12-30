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

test('preserve printer lines and leading whitespace without accepting arbitrary prefixes', async()=>{
  for(const prefix of ['\n','%%BILLID : ABC123\r\n']){
    const bytes=Buffer.from(prefix+'%PDF-1.7\nbody');
    const staged=await stageLarge(Readable.from([...bytes].map(n=>Buffer.from([n]))),bytes.length,'alice','park');
    try {
      assert.equal(staged.id,archiveId('alice','park',bytes));
      assert.equal(staged.fingerprint,await storedDigest(staged.open()));
    } finally {await staged.clean()}
  }
  for(const prefix of ['<html>', '%%BILLID : <script>\n', ' '.repeat(200)]){
    await assert.rejects(stageLarge(Readable.from([Buffer.from(prefix+'%PDF-1.7\n')]),null,'alice','park'));
  }
});
