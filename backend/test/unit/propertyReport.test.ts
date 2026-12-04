/**
 * The research half of the property report, cleaned to what the page shows: ranges put in order, links
 * kept only when they are links, opportunities ranked by what they are worth. Made-up content.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanResearch } from '../../src/services/propertyReport';

test('a report is kept only with a summary; ranges, links and categories are tidied', () => {
  assert.equal(cleanResearch({ opportunities: [] }), null);
  const r = cleanResearch({
    summary: 'A fourplex on a lot zoned for more.',
    site: { zoning: 'R-3', sources: ['https://example.com/zoning', 'not a link'] },
    opportunities: [
      { title: 'Raise unit B to market', category: 'rent', annualGain: { low: 3600, high: 2400 }, confidence: 'high', why: 'Rents nearby are higher.', steps: ['Give notice'], sources: ['https://example.com/rents'] },
      { title: 'Add a detached ADU', category: 'expansion', annualGain: { low: 24000, high: 30000 }, valueGain: { low: 150000, high: 220000 }, cost: { low: 180000, high: 240000 }, confidence: 'medium', why: 'The zone allows it.', steps: [] },
      { title: '', why: 'no title' },
      { title: 'Something odd', category: 'made-up', why: 'Kept as other.' },
    ],
  })!;
  assert.deepEqual(r.site.sources, ['https://example.com/zoning']);
  assert.deepEqual(r.opportunities.map(o => o.title), ['Add a detached ADU', 'Raise unit B to market', 'Something odd']);
  assert.deepEqual(r.opportunities[1].annualGain, { low: 2400, high: 3600 });
  assert.equal(r.opportunities[2].category, 'other');
  assert.equal(r.opportunities[2].confidence, 'low');
  assert.deepEqual(r.risks, []);
});
