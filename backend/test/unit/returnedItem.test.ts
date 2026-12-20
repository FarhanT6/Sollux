/**
 * A check the owner deposited that came back, read from the bank's own words: its feed lines and its emails (made-up
 * accounts, amounts and wording in the shape banks use), never the owner's own payment that came back or a security
 * deposit paid back; and the rule that ties one to a single rent check. Plus the ledger's bounced rows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { returnedItemLine, parseReturnedDepositEmail, sureBounce, checkNumbersIn, returnReasonOf, type BounceCandidate } from '../../src/lib/returnedItem';
import { buildRentLedger, type LedgerPaymentIn } from '../../src/lib/rentLedger';

test('bank lines: a deposited item returned, and its fee', () => {
  for (const s of ['DEPOSITED ITEM RETURNED', 'Deposited Item Returned - Chk 1205', 'RETURN ITEM CHARGEBACK', 'RETURNED DEPOSIT ITEM', 'DEP ITEM RET', 'RETURNED DEPOSITED ITEM 12/03', 'CHARGEBACK DEPOSITED ITEM']) {
    assert.equal(returnedItemLine(s), 'RETURN', s);
  }
  for (const s of ['DEPOSITED ITEM RETURNED FEE', 'RETURNED DEPOSIT ITEM FEE', 'DEP ITEM RET SVC CHG', 'RETURN ITEM CHARGEBACK FEE']) {
    assert.equal(returnedItemLine(s), 'FEE', s);
  }
  // Not a deposit that came back: the owner's own payment returned, a security deposit paid back, an ordinary deposit.
  for (const s of ['MOBILE DEPOSIT', 'DEPOSIT ID NUMBER 100245', 'RETURN OF POSTED CHECK / ITEM', 'NSF RETURNED ITEM FEE', 'SECURITY DEPOSIT RETURNED', 'Zelle payment to Jordan', 'INSUFFICIENT FUNDS FEE']) {
    assert.equal(returnedItemLine(s), null, s);
  }
});

test('the bank\'s email: amount, the account, the check number, why, the fee and the day', () => {
  const e = parseReturnedDepositEmail(
    'Example Bank <alerts@bank.example>',
    'Deposited item returned',
    'Hi, a check you deposited into your account ending in 4821 was returned on 12/03/2026. Item amount: $950.00. Check number: 1205. Reason: Non-sufficient funds. A $15.00 Deposited Item Returned fee was charged. Your available balance is $2,310.44.',
    new Date('2026-12-03T22:00:00Z'),
  );
  assert.ok(e);
  assert.equal(e!.amount, 950);
  assert.equal(e!.last4, '4821');
  assert.equal(e!.checkNumber, '1205');
  assert.equal(e!.reason, 'NSF');
  assert.equal(e!.fee, 15);
  assert.equal(e!.on, '2026-12-03');

  const b = parseReturnedDepositEmail('Bank <notify@bank.example>', 'Returned Deposited Item Notice',
    'We were unable to collect a deposited check for $1,200.00 on account XXXXXX7702. The maker stopped payment.', new Date('2026-12-05T02:30:00Z'));
  assert.ok(b);
  assert.equal(b!.amount, 1200);
  assert.equal(b!.last4, '7702');
  assert.equal(b!.reason, 'STOP_PAYMENT');
  // Received at 6:30 pm Pacific on Dec 4: that day, not Dec 5 in UTC.
  assert.equal(b!.on, '2026-12-04');

  // The owner's own payment that came back (a card, a loan), a security deposit, a check deposit received: not these.
  assert.equal(parseReturnedDepositEmail('Card <card@card.example>', 'Important information regarding your payment', 'We have been notified that your payment in the amount of $91.00 was returned unpaid.', null), null);
  assert.equal(parseReturnedDepositEmail('Me <me@example.com>', 'Security deposit returned', 'Your security deposit of $1,500.00 was returned.', null), null);
  assert.equal(parseReturnedDepositEmail('Bank <a@bank.example>', 'Your deposit was received', 'We received your mobile deposit of $500.00.', null), null);
});

test('reasons in the bank\'s words', () => {
  assert.equal(returnReasonOf('NSF'), 'NSF');
  assert.equal(returnReasonOf('Insufficient funds'), 'NSF');
  assert.equal(returnReasonOf('stop payment'), 'STOP_PAYMENT');
  assert.equal(returnReasonOf('Account closed'), 'ACCOUNT_CLOSED');
  assert.equal(returnReasonOf('Refer to maker'), 'OTHER');
  assert.equal(returnReasonOf('returned'), null);
});

test('check numbers in a payment\'s notes', () => {
  assert.deepEqual(checkNumbersIn('Check #1205 from J. Rivera'), ['1205']);
  assert.deepEqual(checkNumbersIn('chk 3310'), ['3310']);
  assert.deepEqual(checkNumbersIn('Matched from ZELLE'), []);
});

const cand = (id: string, amount: number, bankAccountId: string | null, checkNumbers: string[] = []): BounceCandidate => ({
  paymentIds: [id], leaseId: `lease-${id}`, amount, paidDate: '2026-12-01', bankAccountId, checkNumbers,
});

test('sure: the one check of that amount into that account, or the one with the check number', () => {
  assert.equal(sureBounce({ amount: 950, bankAccountId: 'A', checkNumber: null }, [cand('x', 950, 'A'), cand('y', 700, 'A')])?.paymentIds[0], 'x');
  // Two of that amount: not sure, unless the check number picks one.
  assert.equal(sureBounce({ amount: 700, bankAccountId: 'A', checkNumber: null }, [cand('x', 700, 'A'), cand('y', 700, 'A')]), null);
  assert.equal(sureBounce({ amount: 700, bankAccountId: 'A', checkNumber: '3310' }, [cand('x', 700, 'A'), cand('y', 700, 'A', ['3310'])])?.paymentIds[0], 'y');
  // Its account was never recorded, or the bank did not say which account: never sure on the amount alone.
  assert.equal(sureBounce({ amount: 950, bankAccountId: 'A', checkNumber: null }, [cand('x', 950, null)]), null);
  assert.equal(sureBounce({ amount: 950, bankAccountId: null, checkNumber: null }, [cand('x', 950, 'A')]), null);
});

test('the ledger: a bounced payment shows as paid, then returned unpaid, and the balance agrees', () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const lease = { rentAmount: 1200, startDate: d('2026-10-01'), rentDueDay: 1, lateFeeGraceDays: 4, arrearsBalance: 0, arrearsCaughtUpThrough: d('2026-11-01'), status: 'ACTIVE' };
  const payments: LedgerPaymentIn[] = [
    { id: 'p1', amount: 1200, appliedToArrears: 0, periodDate: d('2026-10-01'), paidDate: d('2026-10-01'), status: 'RECEIVED', createdAt: d('2026-10-01'), method: 'CHECK' },
    { id: 'p2', amount: 1200, appliedToArrears: 0, periodDate: d('2026-11-01'), paidDate: d('2026-11-02'), status: 'RECEIVED', createdAt: d('2026-11-02'), method: 'CHECK' },
  ];
  const l = buildRentLedger({
    lease, payments, charges: [{ id: 'c1', amount: 25, periodDate: d('2026-12-01'), kind: 'RETURNED', chargedOn: d('2026-12-04') }], changes: [], today: '2026-12-10',
    bounced: [{ id: 'b1', amount: 1200, paidDate: d('2026-12-01'), returnedOn: d('2026-12-04'), method: 'CHECK', reason: 'NSF', periodDate: d('2026-12-01') }],
  });
  const paid = l.rows.find(r => r.id === 'bounced-paid:b1')!;
  const back = l.rows.find(r => r.id === 'bounced:b1')!;
  assert.equal(paid.payment, 1200);
  assert.match(paid.description, /bounced/);
  assert.equal(back.kind, 'RETURNED');
  assert.equal(back.charge, 1200);
  assert.match(back.note ?? '', /not enough money/);
  // December's rent and the fee are owed: the payment came back.
  assert.equal(l.now, 1225);
  assert.equal(l.closing, 1225);
  // Running forward from the balance forward lands on each row's balance.
  let run = l.balanceForward;
  for (const r of l.rows) {
    if (r.balance == null) continue;
    run = Math.round((run + (r.charge ?? 0) - (r.payment ?? 0)) * 100) / 100;
    assert.equal(run, r.balance, r.id);
  }
});
