/**
 * What a policy's term costs, part by part, from its own text: the premium, each tax and fee, the company's total,
 * the agency's fee and the grand total — taken only when they add up — and the limits and deductible. Made-up policy.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { premiumBreakdownFromText, coverageLimitsFromText, deductibleFromText, termCost, monthlyEquivalent } from '../../src/lib/policyPremium';

const QUOTE = `Company Premium and Fees  $  1,429.43
Agency Fee  $  75.00
Total Amount  $  1,504.43
See attached company quote for coverage details.
COMMERCIAL GENERAL LIABILITY COVERAGE
EACH OCCURRENCE LIMIT  $1,000,000
GENERAL AGGREGATE LIMIT  $2,000,000
DAMAGE TO PREMISES RENTED BY YOU LIMIT  $100,000  ANY ONE PREMISES
MEDICAL EXPENSE LIMIT  $5,000  ANY ONE PERSON
DEDUCTIBLE: BI $1,000    PD $1,000
GENERAL LIABILITY PREMIUM  $1,240
Premium  $1,240
TRIA Charge   (If Elected)  $
Premium Excluding TRIA  $1,240
Surplus Lines Tax  $37.20
Stamping Fee  $2.23
Policy Fee  $150.00
Premium including Taxes and Fees  $1,429.43
APPLICANT INFORMATION
COMMERCIAL GENERAL LIABILITY GENERAL AGGREGATE  $2,000,000  premiums`;

test('the premium part by part, with the agency fee and the grand total', () => {
  const b = premiumBreakdownFromText(QUOTE)!;
  assert.deepEqual(b.lines, [
    { label: 'Premium', amount: 1240 }, { label: 'Surplus Lines Tax', amount: 37.2 }, { label: 'Stamping Fee', amount: 2.23 },
    { label: 'Policy Fee', amount: 150 }, { label: 'Agency fee', amount: 75 },
  ]);
  assert.deepEqual([b.companyTotal, b.agencyFee, b.total], [1429.43, 75, 1504.43]);
});

test('parts that do not add up are not taken; the total alone still is', () => {
  const b = premiumBreakdownFromText('Premium  $1,240\nPolicy Fee  $150.00\nPremium including Taxes and Fees  $1,500.00')!;
  assert.deepEqual(b.lines, [{ label: 'Premium, taxes and fees', amount: 1500 }]);
  assert.equal(b.companyTotal, 1500);
  assert.equal(premiumBreakdownFromText('Amount due  $120.00\nTotal  $120.00'), null);
});

test('amounts on the next line (pdf-parse) read the same', () => {
  const b = premiumBreakdownFromText('Premium\n$1,240\nSurplus Lines Tax\n$37.20\nStamping Fee\n$2.23\nPolicy Fee\n$150.00\nPremium including Taxes and Fees\n$1,429.43')!;
  assert.equal(b.lines.length, 4);
  assert.equal(b.total, 1429.43);
});

test('one coverage section of limits, with their notes, and the deductible', () => {
  assert.deepEqual(coverageLimitsFromText(QUOTE), [
    { label: 'Each Occurrence', amount: 1_000_000 }, { label: 'General Aggregate', amount: 2_000_000 },
    { label: 'Damage To Premises Rented By You', amount: 100_000, note: 'any one premises' }, { label: 'Medical Expense', amount: 5_000, note: 'any one person' },
  ]);
  assert.equal(deductibleFromText(QUOTE), 1000);
});

test('what the term costs in all, and a month of it', () => {
  assert.equal(termCost({ termPremium: 1429.43, agencyFee: 75, totalCost: 1504.43 }), 1504.43);
  assert.equal(termCost({ termPremium: 1429.43, agencyFee: 75 }), 1504.43);
  assert.equal(termCost({ termPremium: 900 }), 900);
  assert.equal(monthlyEquivalent(1504.43, new Date('2026-05-16'), new Date('2027-05-16')), 125.37);
});

test('a term premium by month: each part its share, adding up to the cent, the days of the term', async () => {
  const { termShares } = await import('../../src/lib/policyPremium');
  const lines = [{ label: 'Premium', amount: 1240 }, { label: 'Surplus Lines Tax', amount: 37.2 }, { label: 'Stamping Fee', amount: 2.23 }, { label: 'Policy Fee', amount: 150 }, { label: 'Agency fee', amount: 75 }];
  const s = termShares(lines, '2025-05-16', '2026-05-16');
  assert.equal(s.length, 12);
  assert.deepEqual([s[0].from, s[0].to, s[11].from, s[11].to], ['2025-05-16', '2025-06-16', '2026-04-16', '2026-05-16']);
  assert.equal(Math.round(s.reduce((t, x) => t + x.amount, 0) * 100), 150443);
  for (const l of lines) assert.equal(Math.round(s.reduce((t, x) => t + x.lines.find(y => y.label === l.label)!.amount, 0) * 100), Math.round(l.amount * 100));
  assert.equal(termShares([{ label: 'Premium', amount: 600 }], '2026-01-31', '2026-07-31').length, 6);
  assert.equal(termShares([{ label: 'Premium', amount: 600 }], '2026-01-31', '2026-07-31')[1].from, '2026-02-28');
});
