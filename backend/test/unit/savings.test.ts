/** Where the owner can save: each rule against made-up accounts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSavings, type AccountFacts } from '../../src/lib/savings';

const acct = (o: Partial<AccountFacts>): AccountFacts => ({
  id: 'a', propertyId: 'p1', propertyName: '1200 Elm Grove Ln', providerName: 'Example Power', category: 'ELECTRIC', last4: '1234',
  charges: {}, feesLast12: 0, cardFeesLast12: 0, latePaid: 0, ...o,
});

test('late fees and card fees are what they cost a year', () => {
  const s = findSavings([acct({ feesLast12: 87.5, latePaid: 4, cardFeesLast12: 42 })], [], new Set(['p1']), '2026-10');
  assert.equal(s.find(x => x.kind === 'LATE_FEES')?.perYear, 88);
  assert.equal(s.find(x => x.kind === 'CARD_FEES')?.perYear, 42);
});

test('a bill well up on the same months last year is found; a small rise is not', () => {
  const charges = { '2025-07': 100, '2025-08': 100, '2025-09': 100, '2026-07': 150, '2026-08': 150, '2026-09': 150 };
  const s = findSavings([acct({ charges })], [], new Set(['p1']), '2026-10');
  assert.equal(s[0].kind, 'RISING_BILL');
  assert.equal(s[0].perYear, 600);
  const small = { ...charges, '2026-07': 105, '2026-08': 105, '2026-09': 105 };
  assert.equal(findSavings([acct({ charges: small })], [], new Set(['p1']), '2026-10').length, 0);
});

test('internet at a property with no tenant, and two internet accounts at one property', () => {
  const recent = { '2026-07': 80, '2026-08': 80, '2026-09': 80 };
  const idle = findSavings([acct({ category: 'INTERNET', charges: recent })], [], new Set(), '2026-10');
  assert.equal(idle[0].kind, 'IDLE_SERVICE');
  assert.equal(idle[0].perYear, 960);
  const dup = findSavings([
    acct({ id: 'x', category: 'INTERNET', charges: recent }),
    acct({ id: 'y', category: 'INTERNET', providerName: 'Example Fiber', charges: { '2026-07': 50, '2026-08': 50, '2026-09': 50 } }),
  ], [], new Set(['p1']), '2026-10');
  assert.equal(dup.find(x => x.kind === 'DUPLICATE_SERVICE')?.perYear, 600);
});

test('an insurance premium up on the year before, and a loan at a high rate', () => {
  const charges = { '2025-03': 1500, '2026-03': 1800 };
  const s = findSavings([acct({ category: 'INSURANCE', charges })], [{ id: 'l', lender: 'Example Lending', rate: 9.5, balance: 300000, propertyName: null }], new Set(['p1']), '2026-10');
  assert.equal(s.find(x => x.kind === 'INSURANCE_UP')?.perYear, 300);
  assert.equal(s.find(x => x.kind === 'HIGH_RATE_LOAN')?.perYear, 3000);
});

test('a yearly premium is its newest year against the one before, in its renewal month too', () => {
  const up = (charges: Record<string, number>, month: string) =>
    findSavings([acct({ category: 'INSURANCE', charges })], [], new Set(['p1']), month).find(x => x.kind === 'INSURANCE_UP');
  // January, before this year's renewal on the 20th: last year's premium against the one before (it was counted in both years).
  assert.equal(up({ '2025-01': 1500, '2026-01': 1800 }, '2027-01')?.perYear, 300);
  // After the renewal: this year's against last year's, not the two of them against last year's and the one before.
  const renewed = up({ '2025-01': 1500, '2026-01': 1800, '2027-01': 2100 }, '2027-01');
  assert.equal(renewed?.perYear, 300);
  assert.match(renewed!.detail, /\$2,100 billed .* against \$1,800/);
  // Monthly installments: the twelve months to the newest bill against the twelve before.
  const monthly: Record<string, number> = {};
  for (let i = 0; i < 24; i++) monthly[`${2025 + Math.floor((i + 9) / 12)}-${String(((i + 9) % 12) + 1).padStart(2, '0')}`] = i < 12 ? 100 : 125;
  assert.equal(up(monthly, '2027-10')?.perYear, 300);
  // A policy not billed for more than a year is not reported.
  assert.equal(up({ '2024-05': 1500, '2025-05': 1800 }, '2026-10'), undefined);
});

test('the owner\'s and the family\'s own bills are never idle or duplicates', () => {
  const months = { '2026-08': 70, '2026-09': 70, '2026-10': 70 };
  // A personal phone plan and a parent's phone at a property with no lease: neither idle nor a pair.
  const mine = acct({ id: 'p1', category: 'PHONE', providerName: 'Phone Co', charges: months, personal: true });
  const theirs = acct({ id: 'p2', category: 'PHONE', providerName: 'Other Phone Co', charges: months, personal: true });
  assert.deepEqual(findSavings([mine, theirs], [], new Set(), '2026-11').map(x => x.kind), []);
});
