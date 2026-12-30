import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewSummary } from '../../src/services/originalQueue';

test('warning index identifies pages without copying amounts or extracted text',()=>{
  assert.equal(reviewSummary([]),null);
  assert.equal(reviewSummary(['Page 9 listed charges minus printed total = $12.49','Page 2 electric detail differs from summary','Page 4 KWH reading change 99 vs billed 87']), '3 review flags · Amount check p. 2, 9 · Meter check p. 4');
  assert.equal(reviewSummary(['Check OCR on pages 14, 3, 3','Partial review. Inspect remaining pages in original.','Could not read page 11']), '3 review flags · Low confidence p. 3, 14 · Partial review · Page error p. 11');
  assert.match(reviewSummary(['Page 1 needs OCR or visual review'])||'',/Visual check p. 1/);
  assert.match(reviewSummary(['Unknown issue'])||'',/Manual check/);
});
