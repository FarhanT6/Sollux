import { todayISO } from './date';
import { paymentFees } from './feeKinds';

/**
 * What a payment put toward bills. A fee logged on a payment against no bill
 * (an extra pickup paid on its own) is a charge of its own that the payment
 * covered, so it never pays down a bill.
 */
export function towardBills(p: any): number {
  const amount = Number(p?.amount ?? 0);
  if (p?.statementId) return amount;
  const fees = paymentFees(p).reduce((t, f) => t + f.amount, 0);
  return Math.max(0, Number((amount - fees).toFixed(2)));
}

/**
 * Whether a bill is paid, and what an account owes right now — one
 * answer, used by the account page, the property page's account cards and
 * the properties list alike. Three pages each had their own version and
 * disagreed: a bill the account page showed Paid still read "Past due:
 * $1,661.62" on the property card, because that card only summed payments
 * dated after the bill and knew nothing of what the payment was for.
 */

// All statement figures come from the dedicated, editable columns
// (amountDue, amountPaid, pastDueCarried, chargesExcludingFees,
// penaltiesFees) — never from rawDataJson, which is a frozen import-time
// snapshot that user edits can't change. Reading rawDataJson here is what
// made edits appear to "not stick".

// Open balance a statement is asking for: this period's charge plus any
// prior balance carried into it.
/** The part of a bill's charge deferred to a net-metering true-up — not payable now. */
/** Overdue only once the due day itself has passed (Pacific time): a bill due today is due, not overdue. */
function pastDue(due: string | Date): boolean {
  const day = typeof due === 'string' ? due.slice(0, 10) : due.toISOString().slice(0, 10);
  return todayISO() > day;
}

export function deferredOf(s: any): number {
  return s?.trueUpDeferred != null ? Number(s.trueUpDeferred) : 0;
}

export function openBalanceOf(s: any): number | null {
  if (!s) return null;
  if (s.amountDue == null && s.pastDueCarried == null) return null;
  return Number(s.amountDue ?? 0) - deferredOf(s) + Number(s.pastDueCarried ?? 0);
}

/**
 * Money paid toward OLDER bills since this bill was issued. The balance a
 * bill carried in is a snapshot from the day it was printed; a payment made
 * after that against one of the bills that make up the arrears reduces
 * them. Paying February's $900.00 in September used to leave August's
 * "$5,400.00 past due" untouched.
 */
export function arrearsPaidSince(s: any, payments: any[] = [], statements: any[] = []): number {
  if (!s?.statementDate) return 0;
  payments = asOfNewestBill(statements, payments);
  const since = new Date(s.statementDate).getTime();
  const issued = new Map(statements.map(x => [x.id, new Date(x.statementDate).getTime()]));
  return payments
    .filter(p => {
      if (p.status === 'FAILED' || p.status === 'PENDING') return false;
      if (!p.statementId || p.statementId === s.id) return false;
      // Only bills OLDER than this one make up its arrears; a payment toward
      // a newer bill is that bill's own money. A caller holding only the
      // newest few statements (the property cards) reads the bill's date off
      // the payment itself, so the card and the account page agree.
      const at = issued.get(p.statementId) ?? (p.statement?.statementDate ? new Date(p.statement.statementDate).getTime() : undefined);
      if (at == null || at >= since) return false;
      return new Date(p.paymentDate).getTime() >= since;
    })
    .reduce((t, p) => t + Number(p.amount ?? 0), 0);
}

/**
 * Money paid since a bill was printed that was not filed against any bill.
 * It pays the account's running balance, oldest debt first — the way the
 * provider applies it — so it comes off what this bill's figures still
 * represent: its arrears first, then its own charge. A $2,000 payment
 * logged "not against a specific bill" used to change nothing but the
 * total paid.
 */
export function unlinkedPaidSince(s: any, payments: any[] = [], statements?: any[]): number {
  if (!s?.statementDate) return 0;
  payments = asOfNewestBill(statements, payments);
  const since = new Date(s.statementDate).getTime() - 86400000;
  return payments
    .filter(p => !p.statementId && p.status !== 'FAILED' && p.status !== 'PENDING' && new Date(p.paymentDate).getTime() >= since)
    .reduce((t, p) => t + towardBills(p), 0);
}

/**
 * What has been paid since a bill was printed that counts against it, split
 * the way the provider applies it. Money paid toward an OLDER bill can only
 * pay this bill's carried-in arrears — never its own charge: Capital Premium
 * Financing's Sep 15 payment, made toward the September bill, read as paying
 * October's whole $645.77 ("Owed now: $0.00") although October carried
 * nothing in. Money filed against no bill pays the arrears first, then this
 * bill's own charge.
 */
export function paidSinceSplit(s: any, payments: any[] = [], statements: any[] = []): { towardArrears: number; towardCharge: number; total: number } {
  const carried = s?.pastDueCarried != null ? Math.max(0, Number(s.pastDueCarried)) : 0;
  const older = arrearsPaidSince(s, payments, statements);
  const unlinked = unlinkedPaidSince(s, payments, statements);
  const fromOlder = Math.min(carried, older);
  const fromUnlinked = Math.min(carried - fromOlder, unlinked);
  const towardArrears = Number((fromOlder + fromUnlinked).toFixed(2));
  const towardCharge = Number(Math.max(0, unlinked - fromUnlinked).toFixed(2));
  return { towardArrears, towardCharge, total: Number((towardArrears + towardCharge).toFixed(2)) };
}

/** What a bill carried in that is still owed: the carried arrears less what has been paid toward older bills since. */
export function liveCarriedOf(s: any, payments: any[] = [], statements: any[] = []): number {
  const carried = s?.pastDueCarried != null ? Number(s.pastDueCarried) : 0;
  if (carried <= 0) return carried;
  return Math.max(0, Number((carried - arrearsPaidSince(s, payments, statements)).toFixed(2)));
}

// Determine if a statement is paid, including reconciliation against payments that
// may not yet have posted on the provider's API. Sums all payments dated on/after
// the statement date; if the sum covers the open balance, treat as paid.
export function isStatementPaid(s: any, payments: any[] = [], priorSettled = false, statements: any[] = []): boolean {
  payments = asOfNewestBill(statements, payments);
  // What this bill still needs: its own charge, plus what it carried in —
  // unless the bill that balance came from is already settled, in which
  // case the carried figure is stale and only the charge counts. Paying
  // the July bill's $1,661.62 in full left it Overdue because the check
  // demanded $3,210.77, half of which the prior bill had already cleared.
  // A carried credit always applies.
  const carried = liveCarriedOf(s, payments, statements);
  const openBalance = s == null || (s.amountDue == null && s.pastDueCarried == null)
    ? null
    : Number(s.amountDue ?? 0) - deferredOf(s) + (carried < 0 ? carried : priorSettled ? 0 : carried);
  // A bill with no amount on file cannot be measured against payments, but
  // a payment made against it, or a mark-paid, still settles it.
  if (openBalance == null) {
    if (Number(s.amountPaid ?? 0) > 0) return true;
    const marker = `[marked-paid:${s.id}]`;
    return payments.some(p => typeof p.notes === 'string' && p.notes.includes(marker));
  }
  if (openBalance <= 0.01) return true;
  // amountPaid is what the bill says was received during its cycle — on most
  // layouts that is the payment that settled the PREVIOUS bill ("Payments
  // Received, Thank You"), and it says nothing about whether THIS bill was
  // paid. Treating its mere presence as "paid" stamped an account with
  // $1,042 outstanding as fully paid, row by row, because every imported
  // statement records some payment. A payment only proves this bill paid
  // when it covers this bill's own open balance.
  // …and only when that money is not already a payment in Sollux (counted against the bill before).
  const prior = s.statementDate ? statements
    .filter(x => x.id !== s.id && x.statementDate && new Date(x.statementDate) < new Date(s.statementDate))
    .sort((x, y) => new Date(y.statementDate).getTime() - new Date(x.statementDate).getTime())[0] : undefined;
  const printed = printedPaidNotLogged(s, prior, payments);
  if (printed > 0.005 && printed >= openBalance - 0.01) return true;
  const stmtDate = s.statementDate ? new Date(s.statementDate) : null;
  if (!stmtDate) return false;
  // A payment logged against a specific bill is that bill's alone; one
  // logged "toward Jul 2026" must not also count as paying August.
  const sumSinceStmt = payments
    .filter(p => new Date(p.paymentDate) >= stmtDate && (!p.statementId || p.statementId === s.id) && p.status !== 'FAILED' && p.status !== 'PENDING')
    .reduce((acc, p) => acc + towardBills(p), 0);
  return sumSinceStmt >= openBalance - 0.01;
}

// Whether an arrears balance was ever cleared, looked up across the WHOLE
// forward chain of later statements — not just the very next one. A past-due
// amount routinely takes more than one billing cycle to clear (e.g. Dec's
// balance still shows up on Jan's bill, but is gone by Feb's). Checking only
// one statement ahead meant Dec would show "Overdue" forever the moment Jan
// didn't fully clear it, even though Feb proves it eventually did.
// `statements` must be sorted newest-first (as the API already returns it).
/**
 * An installment filed ahead of time from a policy's payment schedule whose
 * due date has not arrived. It is not a bill yet: it proves nothing about
 * older bills, cannot be paid by inference, and is never "the latest bill".
 */
export function isUpcoming(s: any): boolean {
  if (!s?.isScheduled || !s.dueDate) return false;
  const endOfToday = new Date(); endOfToday.setHours(23, 59, 59, 999);
  return new Date(s.dueDate) > endOfToday;
}

/** The newest bill that has actually fallen due — statements newest-first. */
export function newestIssued<T extends { statementDate?: string | null }>(statements: T[]): T | null {
  const sorted = [...(statements ?? [])].sort((a, b) => new Date(b.statementDate ?? 0).getTime() - new Date(a.statementDate ?? 0).getTime());
  return sorted.find(s => !isUpcoming(s)) ?? sorted[0] ?? null;
}

/**
 * Payments as the newest bill stands. Every rule here takes a payment dated before a bill as already on
 * it — counted in the balance it carried. A payment made in the days before a bill prints often is not:
 * the provider had not received it yet. A water bill carried the past due the owner had
 * paid the day before its date, and Owed now, every bill's Owed now and what to pay this month stayed
 * as they were. The bill says what it counted: the payments received it printed, else what
 * the bill before asked less what it carried in. Payments in its cycle (from the bill before) beyond
 * that are not on it, newest first, and count as paid since it: they are moved to its date (a part of one
 * when only a part is missing). Nothing moves when the bill gives neither figure. The same rule is
 * `notOnBill` in backend/src/lib/notOnBill.ts. Idempotent: what it returns comes back unchanged.
 */
const AS_OF_BILL = new WeakSet<any[]>();
const asOfBillMemo = new WeakMap<any[], WeakMap<any[], any[]>>();
export function asOfNewestBill(statements: any[] | undefined, payments: any[] | undefined): any[] {
  const pays = payments ?? [];
  if (!pays.length || !statements?.length || AS_OF_BILL.has(pays)) return pays;
  const hit = asOfBillMemo.get(pays)?.get(statements);
  if (hit) return hit;
  const out = movePaymentsNotOnBill(statements, pays);
  if (out !== pays) AS_OF_BILL.add(out);
  if (!asOfBillMemo.has(pays)) asOfBillMemo.set(pays, new WeakMap());
  asOfBillMemo.get(pays)!.set(statements, out);
  return out;
}

/** What the newest bill counted of the money paid in its cycle: its printed payments received, else what the bill before asked less what this one carried in. */
export function countedByBill(latest: any, prior: any | undefined, payments: any[] = []): number | null {
  if (latest?.amountPaid != null) return Math.max(0, Number(latest.amountPaid));
  if (!prior || latest?.pastDueCarried == null) return null;
  const before = printedTotalOf(prior, payments);
  if (before == null) return null;
  return Math.max(0, Number((before - Number(latest.pastDueCarried)).toFixed(2)));
}

function movePaymentsNotOnBill(statements: any[], payments: any[]): any[] {
  const issued = statements.filter(s => s?.statementDate && !isUpcoming(s))
    .sort((a, b) => new Date(b.statementDate).getTime() - new Date(a.statementDate).getTime());
  const latest = issued[0];
  if (!latest) return payments;
  const at = new Date(latest.statementDate).getTime();
  const from = issued[1] ? new Date(issued[1].statementDate).getTime() : at - 35 * 86400000;
  const inCycle = payments
    .filter(p => p.status !== 'FAILED' && p.status !== 'PENDING' && p.paymentDate)
    .filter(p => { const t = new Date(p.paymentDate).getTime(); return t >= from && t < at; })
    .sort((a, b) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime());
  if (!inCycle.length) return payments;
  const counted = countedByBill(latest, issued[1], payments);
  if (counted == null) return payments;
  let left = Number((inCycle.reduce((t, p) => t + towardBills(p), 0) - counted).toFixed(2));
  if (left <= 0.005) return payments;
  const moved = new Map<any, number>();
  for (const p of inCycle) {
    if (left <= 0.005) break;
    const take = Math.min(towardBills(p), left);
    if (take <= 0.005) continue;
    moved.set(p, Number(take.toFixed(2)));
    left = Number((left - take).toFixed(2));
  }
  if (!moved.size) return payments;
  return payments.flatMap(p => {
    const m = moved.get(p);
    if (m == null) return [p];
    const asOfBill = { ...p, paymentDate: latest.statementDate, notOnBill: true };
    if (m >= towardBills(p) - 0.005) return [asOfBill];
    // Only a part is missing from the bill: that part moves; its fees stay with the rest.
    return [{ ...p, amount: Number((Number(p.amount ?? 0) - m).toFixed(2)) }, { ...asOfBill, amount: m, feesAddedJson: null, lateFeeAdded: null }];
  });
}

export function computeResolvedByFutureCheckpoint(statements: any[]): Set<string> {
  const resolved = new Set<string>();
  let sawZeroCheckpoint = false;
  // Iterate newest -> oldest; sawZeroCheckpoint tracks whether any statement
  // strictly newer than the current one carried in a zero balance (its
  // pastDueCarried is 0/empty), proving the prior bill was cleared.
  for (const s of statements) {
    // A scheduled installment still in the future says nothing about the past.
    if (isUpcoming(s)) continue;
    if (sawZeroCheckpoint) resolved.add(s.id);
    // A missing past-due figure is not evidence of a zero one — an extractor
    // that found no such line proves nothing about the balance. A bill only
    // counts as carrying in nothing when it says so: an explicit zero, or a
    // balance equal to its own charge (nothing older rolled in).
    const carried = s.pastDueCarried != null ? Number(s.pastDueCarried) : null;
    const balance = s.balance != null ? Number(s.balance) : null;
    const due = s.amountDue != null ? Number(s.amountDue) : null;
    // A credit carried in (negative) proves nothing older is owed, as a zero does.
    // A bill page saved from the provider's website proves nothing: a portal that lists bills one by
    // one (City of El Centro's Tyler site) shows each bill's own balance, so a December page reading
    // $3.56 owed, its own charge, said nothing of November's $3.56 still open — and marked it Paid.
    const page = !!(s.pageSaved ?? s.rawDataJson?.pageSaved);
    const provenZero = !page && ((carried != null && carried <= 0)
      || (carried == null && balance != null && due != null && Math.abs(balance - due) < 0.01));
    if (provenZero) sawZeroCheckpoint = true;
  }

  // The provider's own arrears figure also says how far back the debt
  // reaches. A newest bill carrying $191.36 past due, over bills of $95.68
  // each, accounts for exactly the two preceding cycles — so everything
  // older is settled, even though no intervening bill ever carried zero.
  // Without this, one long-running balance kept every historical bill
  // marked Overdue forever.
  //
  // For each statement that reports what it carried in, walk older bills
  // accumulating their charges: once the accumulated newer charges reach the
  // carried amount, the debt is fully attributed and every older bill is
  // resolved. Attribution is newest-debt-first, which matches how providers
  // roll balances forward.
  for (let k = 0; k < statements.length; k++) {
    if (isUpcoming(statements[k])) continue;
    const carried = statements[k].pastDueCarried != null ? Number(statements[k].pastDueCarried) : null;
    if (carried == null || carried <= 0) continue;
    let accounted = 0;
    for (let j = k + 1; j < statements.length; j++) {
      if (isUpcoming(statements[j])) continue;
      if (accounted >= carried - 0.01) {
        resolved.add(statements[j].id);
      } else {
        accounted += Number(statements[j].amountDue ?? 0);
      }
    }
  }
  return resolved;
}

/**
 * What each bill still owes on an account billed on a running balance (WM,
 * most utilities): every bill prints the balance carried in, and a payment
 * pays the account, oldest charges first — so whatever is still owed is the
 * newest bills'. The balance now is the newest bill's total less what has
 * been paid since it printed; it is laid on the bills newest first, each up
 * to its own charge, and the bills it does not reach are paid. Per-bill
 * guesses ("$845.02 paid since, $180.11 still owed" on a bill the account
 * had long paid) disagreed with the provider's own balance; this cannot.
 *
 * The newest bill read from a portal often has only its own charge, with no
 * balance carried in. Then the balance starts from the newest bill that did
 * print one: its total, plus every bill after it, less every payment since.
 *
 * Null when the account is not billed that way, or has what this does not
 * model: no bill prints a carried balance, a payment plan, net-metering
 * deferrals, or scheduled installments.
 */
/**
 * What each bill still owes on a running-balance account, with the owner's
 * mark beating the arithmetic: a bill marked unpaid owes its charge (less
 * what was logged against it), one marked paid owes nothing. One rule for the
 * statement list's Owed now and the bills offered when logging a payment —
 * the payment form used the arithmetic alone, so bills marked unpaid were
 * offered at $0.00.
 */
export function owedByBillWithMarks(statements: any[], payments: any[]): Map<string, number> | null {
  const running = runningBalanceOwed(statements, payments);
  if (!running) return null;
  const out = new Map<string, number>();
  for (const s of statements) {
    if (!running.has(s.id)) continue;
    const linked = payments.filter((p: any) => p.statementId === s.id && p.status !== 'FAILED' && p.status !== 'PENDING').reduce((t: number, p: any) => t + Number(p.amount ?? 0), 0);
    const owed = s.paidOverride === 'PAID' ? 0
      : s.paidOverride === 'UNPAID' ? Math.max(running.get(s.id)!, Number(s.amountDue ?? 0) - linked)
      : running.get(s.id)!;
    out.set(s.id, Number(Math.max(0, owed).toFixed(2)));
  }
  return out;
}

export function runningBalanceOwed(statements: any[], payments: any[]): Map<string, number> | null {
  return runningBalance(statements, payments)?.owed ?? null;
}

/** runningBalanceOwed, with what is left of the balance once the bills given have taken their charges (older bills not loaded). */
function runningBalance(statements: any[], payments: any[]): { owed: Map<string, number>; left: number } | null {
  payments = asOfNewestBill(statements, payments);
  const issued = statements.filter(s => s?.statementDate && !isUpcoming(s))
    .sort((a, b) => new Date(b.statementDate).getTime() - new Date(a.statementDate).getTime());
  if (!issued.length || issued[0].amountDue == null) return null;
  if (statements.some(s => s.isScheduled || Number(s.paymentPlanAmount ?? 0) > 0 || Number(s.trueUpDeferred ?? 0) !== 0)) return null;
  const anchorAt = issued.findIndex(s => s.pastDueCarried != null && s.amountDue != null);
  // Only a recent anchor: a carried balance printed a year ago says little about now.
  if (anchorAt < 0 || anchorAt > 3) return null;
  const anchor = issued[anchorAt];
  const printed = Number(anchor.amountDue) + Number(anchor.pastDueCarried)
    + issued.slice(0, anchorAt).reduce((t, s) => t + Number(s.amountDue ?? 0), 0);
  const since = new Date(String(anchor.statementDate).slice(0, 10) + 'T00:00:00Z').getTime();
  const paidSince = payments
    .filter(p => p.status !== 'FAILED' && p.status !== 'PENDING' && new Date(p.paymentDate).getTime() >= since)
    .reduce((t, p) => t + towardBills(p), 0);
  let left = Number((printed - paidSince).toFixed(2));
  const owed = new Map<string, number>();
  for (const s of issued) {
    const own = Math.max(0, Number(s.amountDue ?? 0));
    const take = Math.max(0, Math.min(left, own));
    owed.set(s.id, Number(take.toFixed(2)));
    left -= take;
  }
  return { owed, left: Number(left.toFixed(2)) };
}

/**
 * The "payments received" a bill printed, when that money is not already in
 * Sollux as a payment. A bill prints the payment that came in during its
 * cycle — usually the one that paid the PREVIOUS bill. When that payment is
 * logged (dated in the cycle, from the bill before up to this one), it was
 * counted there already; taking the printed figure off this bill as well
 * paid a $180.67 bill with a $164.02 payment, the September payment being
 * counted twice.
 */
function printedPaidNotLogged(s: any, prior: any, payments: any[]): number {
  const printed = Number(s.amountPaid ?? 0);
  if (printed <= 0.005 || !s.statementDate) return printed;
  // The same money filed against this very bill is that payment, not a second one: a statement that
  // shows the premium, "Payments received $700.00" and the $500.00 left, with the owner's $700.00
  // logged toward it, read Paid — the $700 counted once as printed and again as logged.
  const own = payments.filter(p => p.status !== 'FAILED' && p.status !== 'PENDING' && p.statementId === s.id);
  if (own.some(p => Math.abs(Number(p.amount ?? 0) - printed) <= 0.01)
    || (own.length > 1 && Math.abs(own.reduce((t, p) => t + Number(p.amount ?? 0), 0) - printed) <= 0.01)) return 0;
  const end = new Date(s.statementDate).getTime() + 86400000;
  const start = prior?.statementDate ? new Date(prior.statementDate).getTime() - 86400000 : end - 45 * 86400000;
  const logged = payments
    .filter(p => p.status !== 'FAILED' && p.status !== 'PENDING' && p.statementId !== s.id)
    .filter(p => { const t = new Date(p.paymentDate).getTime(); return t >= start && t <= end; })
    .reduce((t, p) => t + Number(p.amount ?? 0), 0);
  return logged >= printed - 0.01 ? 0 : printed;
}

/**
 * Paid state for every statement, decided oldest-first so each bill knows
 * whether the bill before it is settled. `statements` newest-first, as the
 * API returns them.
 */
export function computePaidMap(statements: any[], payments: any[], resolvedByFuture: Set<string>, upcomingLeft?: Map<string, number>): Map<string, boolean> {
  payments = asOfNewestBill(statements, payments);
  const paid = new Map<string, boolean>();
  // A dollar pays one bill. Payments tied to a bill go to that bill only;
  // the rest are a pool, drawn down oldest bill first, so a payment that
  // cleared July is not counted again as clearing August.
  const counted = (p: any) => p.status !== 'FAILED' && p.status !== 'PENDING';
  // On a running-balance account the provider's balance decides (runningBalanceOwed).
  const running = runningBalanceOwed(statements, payments);
  const pool = payments
    .filter(p => counted(p) && !p.statementId)
    .map(p => ({ date: new Date(p.paymentDate).getTime(), left: towardBills(p) }))
    .sort((a, b) => a.date - b.date);
  for (let i = statements.length - 1; i >= 0; i--) {
    const s = statements[i];
    const prior = statements[i + 1];
    const priorSettled = prior ? (paid.get(prior.id) ?? false) : false;
    // The owner's word beats every inference.
    if (s.paidOverride === 'UNPAID') { paid.set(s.id, false); continue; }
    if (s.paidOverride === 'PAID') { paid.set(s.id, true); continue; }
    // An installment not yet due is paid by money logged against it, or by
    // money left over once every bill before it is paid, when that money was
    // paid in the run-up to its due date (45 days): paying November's
    // installment on Oct 15 without filing it against November still pays
    // November. Older money, and the installments after the next, are not
    // paid by inference.
    if (isUpcoming(s)) {
      const due = Number(s.amountDue ?? 0);
      const toIt = payments.filter(p => counted(p) && p.statementId === s.id).reduce((t, p) => t + Number(p.amount ?? 0), 0);
      let need = due - toIt;
      const from = new Date(s.dueDate).getTime() - 45 * 86400000;
      for (const p of pool) {
        if (need <= 0.01) break;
        if (p.left <= 0 || p.date < from) continue;
        const take = Math.min(p.left, need); p.left -= take; need -= take;
      }
      paid.set(s.id, due > 0 && need <= 0.01);
      upcomingLeft?.set(s.id, Math.max(0, Number(need.toFixed(2))));
      continue;
    }
    if (running?.has(s.id)) { paid.set(s.id, running.get(s.id)! <= 0.01); continue; }
    if (resolvedByFuture.has(s.id)) { paid.set(s.id, true); continue; }
    const carried = liveCarriedOf(s, payments, statements);
    if (s.amountDue == null && s.pastDueCarried == null) {
      paid.set(s.id, isStatementPaid(s, payments, priorSettled, statements));
      continue;
    }
    const open = Number(s.amountDue ?? 0) + (carried < 0 ? carried : priorSettled ? 0 : carried);
    // A payment logged against a bill pays that bill and nothing else — it
    // never runs on to the next one, whatever the bill needed. Letting the
    // surplus flow forward marked September paid off a payment the owner
    // had deliberately filed against August.
    const linked = payments.filter(p => counted(p) && p.statementId === s.id);
    let need = open - printedPaidNotLogged(s, prior, payments) - linked.reduce((t, p) => t + Number(p.amount ?? 0), 0);
    const since = new Date(s.statementDate).getTime() - 86400000;
    for (const p of pool) {
      if (need <= 0.01) break;
      if (p.left <= 0 || p.date < since) continue;
      const take = Math.min(p.left, need); p.left -= take; need -= take;
    }
    paid.set(s.id, need <= 0.01);
  }
  return paid;
}

export function isEffectivelyPaid(s: any, payments: any[], resolvedByFuture: Set<string>, paidMap?: Map<string, boolean>): boolean {
  // The owner's word beats every inference.
  if (s?.paidOverride === 'UNPAID') return false;
  if (s?.paidOverride === 'PAID') return true;
  if (paidMap?.has(s.id)) return paidMap.get(s.id)!;
  return isStatementPaid(s, payments) || resolvedByFuture.has(s.id);
}

// Past due carried on a statement reflects an older unpaid balance. Once the
// prior (chronologically older) statement is marked paid in Sollux, that
// carried-forward figure is stale — suppress the past-due display for it.
export function isPriorStatementPaid(current: any, all: any[], payments: any[] = [], resolvedByFuture: Set<string> = new Set(), paidMap?: Map<string, boolean>): boolean {
  const idx = all.findIndex(x => x.id === current.id);
  if (idx === -1 || idx + 1 >= all.length) return false;
  return isEffectivelyPaid(all[idx + 1], payments, resolvedByFuture, paidMap);
}

/** A credit carried into the bill that covers its whole charge: nothing to pay. */
export function coveredByCredit(s: any): boolean {
  const carried = s?.pastDueCarried != null ? Number(s.pastDueCarried) : 0;
  const open = openBalanceOf(s);
  return carried < -0.005 && open != null && open <= 0.01;
}

export function statementStatus(s: any, payments: any[] = [], newerStmt?: any, isLatest = false, resolvedByFuture: Set<string> = new Set(), paidMap?: Map<string, boolean>): { color: 'green' | 'amber' | 'red'; label: string } {
  // Settled by the provider's own credit, not by a payment — say so rather
  // than "Paid", which reads as money having gone out.
  if (s?.paidOverride !== 'UNPAID' && coveredByCredit(s)) return { color: 'green', label: 'Credit' };
  if (isEffectivelyPaid(s, payments, resolvedByFuture, paidMap)) return { color: 'green', label: 'Paid' };
  // A scheduled installment whose date has not come: nothing owed yet.
  if (isUpcoming(s)) return { color: 'amber', label: 'Upcoming' };

  // "Paid" comes only from the paid-state rule above, the same one that
  // decides whether the row offers Mark paid or Mark unpaid. This used to
  // guess from the next bill too — less carried in than this bill's charge
  // read as "Paid" — so a Prescott HOA bill whose arrears were growing
  // ($130, then $260) showed Paid beside a Mark paid button. The next bill
  // can still say a part was paid: that is "Part paid", not "Paid".
  const overdue = !!s.dueDate && pastDue(s.dueDate);
  if (!isLatest && newerStmt && newerStmt.pastDueCarried != null) {
    const carriedIn = Number(newerStmt.pastDueCarried);
    const thisDue = Number(s.amountDue ?? 0);
    if (carriedIn > 0.01 && thisDue > 0 && carriedIn < thisDue - 0.01) {
      return { color: overdue ? 'red' : 'amber', label: 'Part paid' };
    }
  }

  if (s.dueDate && pastDue(s.dueDate)) return { color: 'red', label: 'Overdue' };
  return { color: 'amber', label: 'Due' };
}


export interface AccountView {
  latest: any | null;
  /** The newest bill is settled. */
  isPaid: boolean;
  /** The bill before the newest is settled, so its carried balance is stale. */
  priorSettled: boolean;
  /** Arrears actually still owed (0 when the prior bill is settled). */
  pastDue: number;
  /** A credit carried into the newest bill, as a positive number. */
  credit: number;
  /** The newest bill's own charge. */
  current: number;
  /** What the account owes now: 0 when paid, else charge + live arrears − credit. */
  owed: number;
}

/**
 * Older bills still open that the newest bill does not carry. A bill that prints what it carried in
 * (arrears, or a credit) accounts for everything before it, and so does one whose balance is more
 * than its own charge. One that does not — a portal that lists bills one by one (City of El
 * Centro's Tyler site) shows each bill's own balance — leaves an overdue bill outside its total:
 * Owed now read $3.56, the newest bill, while November's $3.56 above it read Overdue.
 */
export function olderOpenBills(statements: any[], payments: any[], paidMap: Map<string, boolean>): { total: number; count: number } {
  const latest = newestIssued(statements);
  if (!latest) return { total: 0, count: 0 };
  const carried = latest.pastDueCarried != null ? Number(latest.pastDueCarried) : 0;
  const balance = latest.balance != null ? Number(latest.balance) : null;
  if (Math.abs(carried) > 0.005 || (balance != null && balance - Number(latest.amountDue ?? 0) > 0.005)) return { total: 0, count: 0 };
  const counted = (p: any) => p.status !== 'FAILED' && p.status !== 'PENDING';
  let total = 0, count = 0;
  for (const s of statements) {
    if (s.id === latest.id || isUpcoming(s) || s.isDownPayment || new Date(s.statementDate) > new Date(latest.statementDate)) continue;
    if (paidMap.get(s.id) !== false) continue;
    const own = Number(s.amountDue ?? 0) - deferredOf(s);
    const linked = payments.filter(p => counted(p) && p.statementId === s.id).reduce((t, p) => t + Number(p.amount ?? 0), 0);
    const left = Number((own - linked).toFixed(2));
    if (left > 0.005) { total += left; count++; }
  }
  return { total: Number(total.toFixed(2)), count };
}

/** Money filed against this bill itself (not failed or pending). */
/**
 * Late fees on a bill that the bill itself never printed: one Sollux found folded into the next bill
 * (statements.carriedFee, services/carriedFees.ts) and ones logged with a payment filed against it
 * ("Late fee (paid late)"). They count toward what the bill cost and what is owed, but the row shows
 * the bill as printed with the fees on their own line — a water district's $400.00 bill read as
 * $420.00, and a $900.00 one as $1,173.00, matching no bill.
 */
export function addedFeeOf(s: any, payments: any[] = []): number {
  const carried = Math.max(0, Number(s?.carriedFee ?? 0));
  const logged = payments.filter(p => p.statementId === s?.id && p.status !== 'FAILED')
    .reduce((t, p) => t + paymentFees(p).reduce((u, f) => u + f.amount, 0), 0);
  const f = carried + logged;
  return f > 0.005 ? Number(f.toFixed(2)) : 0;
}

/** "late fee" when every fee the bill never printed is a late fee, else "fee" (a contamination fee logged with a payment). */
export function addedFeeLabel(s: any, payments: any[] = []): string {
  const kinds = payments.filter(p => p.statementId === s?.id && p.status !== 'FAILED').flatMap(p => paymentFees(p).map(f => f.kind));
  return kinds.every(k => k === 'late') ? 'late fee' : 'fee';
}

/** What the statement itself printed as its total: its total less the late fees it never printed. */
export function printedTotalOf(s: any, payments: any[] = []): number | null {
  const t = openBalanceOf(s);
  return t == null ? null : Number((t - addedFeeOf(s, payments)).toFixed(2));
}

/**
 * What "Mark paid" records for a bill: its total, less what has been paid since it printed toward the
 * older bills it carried in, less what is already filed against it. Marking August paid and then
 * October recorded October's whole $780.00 — August's $400.00 inside it a second time — and the
 * $400.00 too many paid the bill after it.
 */
export function leftToMarkPaid(s: any, payments: any[] = [], statements: any[] = []): number {
  const t = openBalanceOf(s);
  if (t == null) return 0;
  const carried = Math.max(0, Number(s?.pastDueCarried ?? 0));
  const towardCarried = Math.min(carried, arrearsPaidSince(s, payments, statements));
  return Math.max(0, Number((t - towardCarried - linkedTo(s, payments)).toFixed(2)));
}

export function linkedTo(s: any, payments: any[] = []): number {
  if (!s?.id) return 0;
  return Number(payments.filter(p => p.statementId === s.id && p.status !== 'FAILED' && p.status !== 'PENDING')
    .reduce((t, p) => t + Number(p.amount ?? 0), 0).toFixed(2));
}

/**
 * The account's position from its statements (newest first) and payments.
 * Works with however many statements the caller loaded; with only the
 * newest, the prior bill is treated as unsettled, as before.
 */
export function accountView(statements: any[], payments: any[] = []): AccountView {
  // Installments still in the future are not the account's position; the
  // newest bill is the newest one that has fallen due.
  const sorted = [...(statements ?? [])].filter(s => !isUpcoming(s)).sort((a, b) => new Date(b.statementDate).getTime() - new Date(a.statementDate).getTime());
  const latest = sorted[0] ?? null;
  if (!latest) return { latest: null, isPaid: false, priorSettled: false, pastDue: 0, credit: 0, current: 0, owed: 0 };
  // Payments the newest bill did not count are paid since it (asOfNewestBill).
  payments = asOfNewestBill(statements, payments);
  const resolved = computeResolvedByFutureCheckpoint(sorted);
  const paid = computePaidMap(sorted, payments, resolved);
  const isPaid = paid.get(latest.id) ?? false;
  const priorSettled = sorted[1] ? (paid.get(sorted[1].id) ?? false) : false;
  // An account billed on a running balance: what each bill still owes, as the account page reads it. Money filed
  // against no bill that settled the older bills was taken off twice here — the carried balance dropped because
  // they read settled, and the money off the newest bill's charge as well — so a property card read $0.00.
  // Only when the bills given hold the whole balance: a card that loads the newest bill or six would lose older arrears.
  const byBill = (runningBalance(sorted, payments)?.left ?? 1) <= 0.01 ? owedByBillWithMarks(sorted, payments) : null;
  if (byBill) {
    const owedAll = Number([...byBill.values()].reduce((t, v) => t + v, 0).toFixed(2));
    const own = byBill.get(latest.id) ?? 0;
    const carriedIn = latest.pastDueCarried != null ? Number(latest.pastDueCarried) : 0;
    return { latest, isPaid, priorSettled, pastDue: Number((owedAll - own).toFixed(2)), credit: carriedIn < 0 ? -carriedIn : 0,
      current: Number(latest.amountDue ?? 0) - deferredOf(latest), owed: owedAll };
  }
  const carried = liveCarriedOf(latest, payments, sorted);
  // Only the part of the charge not deferred to a true-up is payable now.
  const current = Number(latest.amountDue ?? 0) - deferredOf(latest);
  // Unfiled money paid since the newest bill comes off its arrears first,
  // then its own charge.
  const unlinked = unlinkedPaidSince(latest, payments);
  const pastDue = carried > 0 && !priorSettled ? Math.max(0, Number((carried - unlinked).toFixed(2))) : 0;
  const credit = carried < 0 ? -carried : 0;
  // Money filed against the newest bill itself comes off it too: a part payment toward it left Owed
  // now at the whole bill.
  const linked = linkedTo(latest, payments);
  const ownOwed = isPaid ? 0 : Math.max(Number((current + (carried > 0 && !priorSettled ? carried : 0) - credit - unlinked - linked).toFixed(2)), 0);
  // Older bills still open that the newest one does not carry (a portal listing bills one by one).
  const older = olderOpenBills(sorted, payments, paid).total;
  return { latest, isPaid, priorSettled, pastDue: Number((pastDue + older).toFixed(2)), credit, current, owed: Number((ownOwed + older).toFixed(2)) };
}

/**
 * The next scheduled installment and whether it is already paid (filed
 * against it, or covered by money left over) — for "Next: … due Nov 14 ·
 * paid ahead" on the account card.
 */
export function nextInstallment(statements: any[], payments: any[] = []): { next: any | null; paid: boolean; left: number } {
  const upcoming = (statements ?? []).filter(isUpcoming).sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());
  const next = upcoming[0] ?? null;
  if (!next) return { next: null, paid: false, left: 0 };
  const all = [...(statements ?? [])].sort((a, b) => new Date(b.statementDate).getTime() - new Date(a.statementDate).getTime());
  const issued = all.filter(x => !isUpcoming(x));
  const left = new Map<string, number>();
  const paid = computePaidMap(all, payments, computeResolvedByFutureCheckpoint(issued), left);
  return { next, paid: paid.get(next.id) ?? false, left: left.get(next.id) ?? Number(next.amountDue ?? 0) };
}
