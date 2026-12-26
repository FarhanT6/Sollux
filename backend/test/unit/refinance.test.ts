/**
 * A refinance's arithmetic: the proceeds add up, the payment on the new loan, the lender a loan's name is, the
 * properties a loan secures, the months a paid-off loan shows in, and a statement's loan line finding a loan secured
 * by several properties. Made-up names and figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proceeds, addsUp, interestOnlyPayment, amortizedPayment, lenderBase, newLoanName, securedBy, inMonth, paidOffIn } from '../../src/lib/refinance';
import { pickLoan } from '../../src/lib/managerStatementMatch';

test('the proceeds add up: payoffs and uses against the new loan', () => {
  const p = proceeds(650000, [{ amount: 600000 }], [{ amount: 18250.4 }, { amount: 6500 }, { amount: 25249.6 }]);
  assert.deepEqual(p, { paidOff: 600000, used: 50000, left: 0 });
  assert.equal(addsUp(p.left), true);
  const short = proceeds(650000, [{ amount: 600000 }], [{ amount: 20000 }]);
  assert.equal(short.left, 30000);
  assert.equal(addsUp(short.left), false);
  assert.equal(addsUp(proceeds(650000, [{ amount: 600000.4 }], [{ amount: 50000 }]).left), true, 'a payoff quoted to the cent');
});

test('the new loan’s payment', () => {
  assert.equal(interestOnlyPayment(650000, 10), 5416.67);
  assert.equal(amortizedPayment(300000, 6, 360), 1798.65);
  assert.equal(amortizedPayment(12000, 0, 12), 1000);
});

test('the lender a loan’s name is, and a new loan’s name under them', () => {
  assert.equal(lenderBase('Dana Whitfield (1200 Elm Grove Ln)'), 'Dana Whitfield');
  assert.equal(lenderBase('Dana Whitfield (Canyon, ~$150k)'), 'Dana Whitfield');
  assert.equal(lenderBase('Coastline Mortgage Co.'), 'Coastline Mortgage Co.');
  assert.equal(newLoanName('Dana Whitfield', 2, '88 Canyon Rd'), 'Dana Whitfield (88 Canyon Rd)');
  assert.equal(newLoanName('Harbor Capital', 0, '88 Canyon Rd'), 'Harbor Capital');
});

test('what a loan is secured by now; the months a paid-off loan shows in', () => {
  assert.deepEqual(securedBy({ propertyId: 'a', collateral: [{ propertyId: 'b', releasedAt: null }, { propertyId: 'c', releasedAt: new Date() }] }), ['a', 'b']);
  const paidOff = { isActive: false, paidOffAt: new Date('2026-12-10T12:00:00Z') };
  assert.equal(inMonth(paidOff, '2026-11'), true);
  assert.equal(inMonth(paidOff, '2026-12'), true);
  assert.equal(inMonth(paidOff, '2027-01'), false);
  assert.equal(paidOffIn(paidOff, '2026-12'), true);
  assert.equal(inMonth({ isActive: true }, '2030-01'), true);
});

test('a statement’s loan line finds a loan on any property it secures', () => {
  const loans = [
    { id: 'old', lender: 'Dana Whitfield (Canyon)', propertyId: 'c', propertyIds: ['c'] },
    { id: 'new', lender: 'Dana Whitfield (1200 Elm Grove Ln)', propertyId: 'a', propertyIds: ['a', 'b'] },
  ];
  assert.equal(pickLoan('Loan interest - Dana Whitfield', loans, { propertyId: 'b', mine: [] })?.id, 'new');
  assert.equal(pickLoan('Loan interest - Dana Whitfield', loans, { propertyId: 'c', mine: [] })?.id, 'old');
  assert.equal(pickLoan('Mortgage payment', loans, { propertyId: 'b', mine: [] })?.id, 'new', 'the only loan on that property');
});
