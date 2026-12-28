import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveId, reviewPages, reviewPdf } from '../../src/services/archiveReview';
import { PDFDocument } from 'pdf-lib';

const form = 'Bill FOR MAY 2025\nSPACE/UNIT RENT: $150.00\nSPACE 1 ELECTRIC CHG: $20.10\nGAS CHG: $7.20\nWATER : $10.00\n';
test('credit signs, page positions, meter deltas and partial scans',()=>{
  const r=reviewPages(['',form+'REFUND: ($80.00)\nTOTAL DUE: $107.30\nPRIOR READING:100 CURRENT READING:155 KWH USED:55']);
  assert.equal(r.invoices[0].differenceCents,0);
  assert.equal(r.meters[0].delta,55);
  assert.equal(r.lines[0].page,2);
  assert.equal(r.issues.length,1);
  assert.match(r.issues[0],/Page 1 needs OCR/);
});
test('mismatches are flagged without rewriting printed charges',()=>{
  const r=reviewPages([form+'TOTAL DUE: $130.05\nPRIOR READING:8 CURRENT READING:10 THERMS USED:3']);
  assert.equal(r.invoices[0].chargesCents.total,13005);
  assert.equal(r.invoices[0].differenceCents,5725);
  assert.equal(r.issues.length,2);
});
test('deduplication is scoped to owner, property and bytes',()=>{
  const id=archiveId('a','b',Buffer.from('data'));
  assert.equal(id,archiveId('a','b',Buffer.from('data')));
  for(const args of [['a','b','new'],['z','b','data'],['a','c','data']])
    assert.notEqual(id,archiveId(args[0],args[1],Buffer.from(args[2])));
});
test('keeps original parcel text and values',()=>{
  const r=reviewPages(['APN 111-222-333-000 effective date 12/01/2025 premium $1,100.15']);
  assert.equal(r.lines[0].values.parcel[0],'111-222-333-000');
  assert.equal(r.lines[0].values.money[0],'$1,100.15');
});
test('renders actual pages, preserving blank ones',async()=>{
  const pdf=await PDFDocument.create();
  pdf.addPage().drawText('Property tax invoice installment due $100.00 December 10, 2025');
  pdf.addPage();
  const r=await reviewPdf(Buffer.from(await pdf.save({useObjectStreams:false})),2);
  assert.match(r.lines[0].text,/installment/);
  assert.ok(r.issues.some(t=>t.includes('Page 2')));
});
