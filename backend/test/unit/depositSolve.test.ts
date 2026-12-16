/**
 * Which tenants' checks make up a deposit known only by its total. Made-up tenants and amounts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveDeposit, sureEnough, type DepositCandidate, type DepositOption } from '../../src/lib/depositSolve';

const owed = (amount: number, utilities = 0): DepositOption => ({ amount, rent: amount - utilities, utilities, month: '2026-11', kind: utilities ? 'OWED_WITH_UTILITIES' : 'OWED' });
const c = (leaseId: string, ...options: DepositOption[]): DepositCandidate => ({ leaseId, options });

// Space rents with utilities on the same check: amounts in cents, as the park's checks are.
const park = [
  c('sp1', owed(600), owed(652.43, 52.43)),
  c('sp2', owed(575), owed(611.08, 36.08)),
  c('sp3', owed(640), owed(698.17, 58.17)),
  c('sp4', owed(590), owed(633.9, 43.9)),
  c('sp5', owed(620), owed(679.55, 59.55)),
  c('sp6', owed(1200), owed(1267.31, 67.31)),
  c('sp7', owed(610)),
];

test('the one set of checks that makes the total, each tenant once', () => {
  const total = 652.43 + 611.08 + 1267.31 + 610;
  const s = solveDeposit(total, park);
  assert.equal(s.status, 'ONE');
  assert.deepEqual(s.picks.map(p => [p.leaseId, p.amount]), [['sp1', 652.43], ['sp2', 611.08], ['sp6', 1267.31], ['sp7', 610]]);
  assert.equal(sureEnough(s), true);
});

test('two ways to the total is no answer', () => {
  // Two tenants owe $600: $1,210.00 is either of them with the $610 one.
  const s = solveDeposit(1210, [c('a', owed(600)), c('b', owed(610)), c('d', owed(600))]);
  assert.equal(s.status, 'SEVERAL');
  assert.deepEqual(s.picks, []);
});

test('no set makes it: none; a tenant is never counted twice', () => {
  assert.equal(solveDeposit(1200, [c('a', owed(600))]).status, 'NONE');
  assert.equal(solveDeposit(1234.56, park).status, 'NONE');
  assert.equal(solveDeposit(0, park).status, 'NONE');
});

test('a single check deposit', () => {
  const s = solveDeposit(698.17, park);
  assert.deepEqual(s.picks.map(p => [p.leaseId, p.rent, p.utilities]), [['sp3', 640, 58.17]]);
});

test('a repeat of a last check is an answer to confirm, not to log alone', () => {
  const s = solveDeposit(700, [c('a', owed(650), { amount: 700, rent: 650, utilities: 50, month: '2026-11', kind: 'SAME_AS_LAST' })]);
  assert.equal(s.status, 'ONE');
  assert.equal(sureEnough(s), false);
});

test('too large a search is not tried', () => {
  assert.equal(solveDeposit(5000, park, { maxCells: 1000 }).status, 'TOO_BIG');
});
