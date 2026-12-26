/**
 * The provider's own record of an account — its charges (date, what, amount, what is still open of each) and the
 * payments it has credited — set against Sollux's: the bills on file and the payments the owner logged (with their
 * confirmations). Pure, so the rules are tested without a database (services/providerActivity.ts gathers both sides).
 *
 * What it finds:
 *  - misapplied: a payment the provider did credit, made for a charge that still shows open for exactly that amount,
 *    while a newer charge shows that money taken off it — the payment went on the newer charge instead of the oldest.
 *    The older charge then reads as months unpaid, and a provider that charges for being two months behind adds a
 *    fee for it.
 *  - fee_after: a late or "additional service" charge dated after such a payment — likely caused by it.
 *  - not_credited: a payment the owner logged (not one read off a bill) that the provider's list does not have,
 *    though its dates cover it.
 *  - not_logged: a payment the provider lists that Sollux has no record of.
 *  - gap: what the provider says is open against what Sollux says is owed.
 * And the words to send the provider, with dates, amounts and confirmation numbers.
 */

export interface ProviderCharge {
  date: string;              // YYYY-MM-DD
  description: string;
  /** The charge's whole amount, when the page prints it (a closed charge's "Amount"). */
  amount: number | null;
  /** What is still open of it (an open charge's "Balance"); 0 for a closed one. */
  balance: number;
}
export interface ProviderPayment {
  date: string; amount: number; description?: string | null; reference?: string | null;
  /** A credit the provider gave (an adjustment, a waived fee), not money paid in: never paired or asked about. */
  credit?: boolean;
}
export interface ProviderActivity { charges: ProviderCharge[]; payments: ProviderPayment[] }

export interface MyBill {
  id: string; date: string; dueDate: string | null; label: string;
  /** Its own charge (what it billed for its period), fees on it included. */
  charge: number;
  /** The late fees and penalties in that charge (a provider lists them as charges of their own). */
  fees?: number;
}
export interface MyPayment {
  id: string; date: string; amount: number; confirmation: string | null;
  /** Not one the owner logged: read off a bill's printed payments, or recorded for autopay. */
  inferred: boolean;
}

export type FindingKind = 'misapplied' | 'fee_after' | 'not_credited' | 'not_logged' | 'gap';
export interface ActivityFinding {
  kind: FindingKind;
  /** One sentence, in the owner's words. */
  text: string;
  amount: number;
  payment?: { date: string; amount: number; confirmation: string | null; id?: string };
  charge?: { date: string; description: string; balance: number };
  /** The newer charge the money went on. */
  wentTo?: { date: string; description: string; balance: number; amount: number | null };
  /** Found from a bill (no activity page): its date, and the fee it charged. */
  billDate?: string;
  fee?: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const DAY = 86_400_000;
const at = (d: string) => Date.parse(`${d.slice(0, 10)}T12:00:00Z`);
const days = (a: string, b: string) => Math.round((at(b) - at(a)) / DAY);
const money = (n: number) => `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const shortDay = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}`;

/** A charge that is a fee for paying late (or being behind), not service: "Additional Service Charge", "Late Fee", a penalty. */
export const FEE_CHARGE = /additional service charge|late|penalt|finance charge|interest|reconnect|disconnect|collection|returned|\bnsf\b|delinquen|door ?hanger/i;
export const isFeeCharge = (c: { description: string }) => FEE_CHARGE.test(c.description);

/** Sollux's bill for a provider charge: issued within five days of it, the nearest. */
function billFor(c: ProviderCharge, bills: MyBill[]): MyBill | null {
  const near = bills.filter(b => Math.abs(days(b.date, c.date)) <= 5).sort((x, y) => Math.abs(days(x.date, c.date)) - Math.abs(days(y.date, c.date)));
  return near[0] ?? null;
}
/** A charge's whole amount: printed, else Sollux's bill of that date (a service charge only). */
function wholeOf(c: ProviderCharge, bills: MyBill[]): number | null {
  if (c.amount != null) return c.amount;
  if (isFeeCharge(c)) return null;
  const b = billFor(c, bills);
  return b ? r2(b.charge - (b.fees ?? 0)) : null;
}

/** The provider's payments and the owner's, paired: the same amount within a cent, a week apart at most (the reference, when both have one, decides). */
export function pairPayments(theirs: ProviderPayment[], mine: MyPayment[]) {
  const used = new Set<number>();
  const pairs: { theirs: ProviderPayment; mine: MyPayment | null }[] = [];
  const byRef = (p: ProviderPayment, m: MyPayment) => !!p.reference && !!m.confirmation && p.reference.replace(/\D/g, '').length >= 5 && m.confirmation.replace(/\D/g, '').endsWith(p.reference.replace(/\D/g, '').replace(/^0+/, ''));
  for (const p of [...theirs].sort((a, b) => a.date.localeCompare(b.date))) {
    let best = -1, bestGap = Infinity;
    mine.forEach((m, k) => {
      if (used.has(k) || Math.abs(m.amount - p.amount) > 0.01) return;
      const gap = Math.abs(days(m.date, p.date));
      const score = byRef(p, m) ? -1 : gap;
      if (gap <= 7 && score < bestGap) { best = k; bestGap = score; }
    });
    if (best >= 0) used.add(best);
    pairs.push({ theirs: p, mine: best >= 0 ? mine[best] : null });
  }
  const unmatched = mine.filter((_, k) => !used.has(k));
  return { pairs, unmatched };
}

export function compareActivity(activity: ProviderActivity, bills: MyBill[], myPayments: MyPayment[], owedNow: number | null, provider: string) {
  const findings: ActivityFinding[] = [];
  const charges = [...activity.charges].sort((a, b) => a.date.localeCompare(b.date));
  const open = charges.filter(c => c.balance > 0.005);
  const paidIn = activity.payments.filter(p => !p.credit);
  const { pairs, unmatched } = pairPayments(paidIn, myPayments);
  const mineFor = (p: ProviderPayment) => pairs.find(x => x.theirs === p)?.mine ?? null;

  // ── A payment put on a newer charge: the oldest open charge still shows exactly what was paid for it. ──
  const misapplied: ActivityFinding[] = [];
  for (const c of open) {
    if (isFeeCharge(c)) continue;
    // Still open in full where the page prints its amount: nothing of the payment reached it. (Sollux's bill is not
    // asked: a provider may list one bill as several charges — a service charge and a fee the same day.)
    if (c.amount != null && Math.abs(c.amount - c.balance) > 0.05) continue;
    const paid = paidIn
      .filter(p => p.date > c.date && Math.abs(p.amount - c.balance) <= 0.05)
      .sort((a, b) => a.date.localeCompare(b.date))[0];
    if (!paid) continue;
    // A newer charge that money came off: its whole amount less what is open of it covers the payment.
    const newer = open.filter(n => n.date > c.date && !isFeeCharge(n)).map(n => ({ n, whole: wholeOf(n, bills) }))
      .find(x => x.whole != null && x.whole - x.n.balance >= paid.amount - 0.05) ?? null;
    const mine = mineFor(paid);
    const f: ActivityFinding = {
      kind: 'misapplied', amount: paid.amount,
      payment: { date: mine?.date ?? paid.date, amount: paid.amount, confirmation: mine?.confirmation ?? paid.reference ?? null, ...(mine ? { id: mine.id } : {}) },
      charge: { date: c.date, description: c.description, balance: c.balance },
      ...(newer ? { wentTo: { date: newer.n.date, description: newer.n.description, balance: newer.n.balance, amount: newer.whole } } : {}),
      text: `Your ${money(paid.amount)} payment on ${shortDay(paid.date)}${mine?.confirmation ? ` (confirmation ${mine.confirmation})` : ''} matches the ${shortDay(c.date)} charge to the cent, yet that charge still shows ${money(c.balance)} open — ${newer
        ? `${provider} put it on the ${shortDay(newer.n.date)} charge instead (${money(newer.whole!)} → ${money(newer.n.balance)})`
        : `${provider} credited it, but not to this charge (a newer charge, or held as a credit)`}.`,
    };
    misapplied.push(f);
  }
  findings.push(...misapplied);

  // ── Fees charged after such a payment: the older charge read as months unpaid. ──
  const firstWrong = misapplied.map(f => f.payment!.date).sort()[0];
  if (firstWrong) {
    for (const c of charges.filter(x => isFeeCharge(x) && x.date >= firstWrong)) {
      const amt = c.amount ?? c.balance;
      findings.push({
        kind: 'fee_after', amount: amt, charge: { date: c.date, description: c.description, balance: c.balance },
        text: `The ${money(amt)} ${c.description} on ${shortDay(c.date)} came after that payment — with it on the oldest charge, the account would not have been that far behind. Ask for it to be taken off.`,
      });
    }
  }

  // ── Payments the owner logged that the provider does not list, though its dates cover them. ──
  const listed = paidIn.map(p => p.date).sort();
  if (listed.length) {
    const from = listed[0], to = listed[listed.length - 1];
    for (const m of unmatched) {
      if (m.inferred || m.date < from || days(m.date, to) < 3) continue;
      findings.push({
        kind: 'not_credited', amount: m.amount, payment: { date: m.date, amount: m.amount, confirmation: m.confirmation, id: m.id },
        text: `Your ${money(m.amount)} payment on ${shortDay(m.date)}${m.confirmation ? ` (confirmation ${m.confirmation})` : ''} is not in ${provider}'s list of payments, though the list runs past it — it may not have been credited.`,
      });
    }
  }
  // ── Payments the provider lists that Sollux has no record of. ──
  for (const x of pairs.filter(p => !p.mine)) {
    findings.push({
      kind: 'not_logged', amount: x.theirs.amount, payment: { date: x.theirs.date, amount: x.theirs.amount, confirmation: x.theirs.reference ?? null },
      text: `${provider} lists a ${money(x.theirs.amount)} payment on ${shortDay(x.theirs.date)} that is not in Sollux — log it so the account reads as they do.`,
    });
  }

  // ── What is open, theirs against Sollux's. ──
  const providerOpen = r2(open.reduce((t, c) => t + c.balance, 0));
  if (owedNow != null && Math.abs(providerOpen - owedNow) >= 1) {
    const diff = r2(providerOpen - owedNow);
    findings.push({
      kind: 'gap', amount: diff,
      text: `${provider} shows ${money(providerOpen)} open; Sollux reads ${money(owedNow)} owed — ${money(diff)} ${diff > 0 ? 'more on their side' : 'less on their side'}${misapplied.length || findings.some(f => f.kind === 'fee_after') ? ' (the fee above is part of it)' : ''}.`,
    });
  }

  return { findings, providerOpen, message: disputeMessage(findings, provider) };
}

/** The words to send the provider: each payment put on the wrong charge or not credited, and the fees to take off. */
export function disputeMessage(findings: ActivityFinding[], provider: string): string | null {
  const wrong = findings.filter(f => f.kind === 'misapplied');
  const fees = findings.filter(f => f.kind === 'fee_after');
  const missing = findings.filter(f => f.kind === 'not_credited');
  if (!wrong.length && !missing.length) return null;
  const lines = [`Hello ${provider},`, ''];
  const conf = (f: ActivityFinding) => f.payment!.confirmation ? ` (confirmation ${f.payment!.confirmation})` : '';
  for (const f of wrong) {
    if (f.charge) {
      lines.push(`On ${shortDay(f.payment!.date)} I paid ${money(f.payment!.amount)}${conf(f)} for the ${shortDay(f.charge.date)} charge of ${money(f.charge.balance)}. My account activity still shows that charge open for ${money(f.charge.balance)}${f.wentTo ? `, and the payment was applied to the ${shortDay(f.wentTo.date)} charge instead` : ''}. Please apply it to the ${shortDay(f.charge.date)} charge.`);
    } else {
      lines.push(`On ${shortDay(f.payment!.date)} I paid ${money(f.payment!.amount)}${conf(f)} toward my oldest unpaid charge. ${f.billDate ? `The ${shortDay(f.billDate)} bill` : 'My latest bill'} still counts ${money(f.amount)} as two or more months past due, so the payment appears to have gone on a newer charge. Please apply it to the oldest charge.`);
    }
  }
  for (const f of missing) {
    lines.push(`On ${shortDay(f.payment!.date)} I paid ${money(f.payment!.amount)}${conf(f)}. ${f.billDate ? `The ${shortDay(f.billDate)} bill does not count it` : 'It does not appear among the payments on my account'}; please credit it.`);
  }
  const feeWords = [
    ...fees.map(f => `a ${money(f.amount)} ${f.charge!.description} on ${shortDay(f.charge!.date)}`),
    ...(fees.length ? [] : [...wrong, ...missing].filter(f => (f.fee ?? 0) > 0.005).slice(0, 1).map(f => `the ${money(f.fee!)} fee on the ${shortDay(f.billDate!)} bill`)),
  ];
  if (feeWords.length) {
    lines.push(`Because of this, ${feeWords.join(' and ')} ${feeWords.length === 1 ? 'was' : 'were'} added to my account. Please remove ${feeWords.length === 1 ? 'it' : 'them'}.`);
  }
  lines.push('', 'Thank you.');
  return lines.join('\n');
}

// ── From a bill alone (no activity page): what Sollux can tell when the next bill comes ──

export interface BillCheckInput {
  provider: string;
  /** The bill just filed, as it printed: what it carried in as past due, its aging table, the payments it lists. */
  bill: { date: string; pastDue: number | null; aging: { days30?: number; days60?: number; days90plus?: number } | null; printedPayments: number[] | null; fee: number };
  /** The bill before, as it printed: the total it asked and what of that was already past due. */
  prior: { date: string; total: number | null; pastDue: number | null } | null;
  /** The owner's payments on the account (with how they were paid: a mailed check takes longer to post). */
  payments: (MyPayment & { method?: string | null })[];
}

/** Days before a bill a payment must be made for the bill to have counted it: a card or a transfer posts in days, a mailed check in weeks. */
const postsWithin = (method: string | null | undefined) => /check|mail|money ?order/i.test(method ?? '') ? 14 : 5;

/**
 * When a bill comes in: a payment the owner logged since the bill before that it does not show credited, or that it
 * counts against a newer bill. Read from the provider's own printed figures (its bill before and this one), so how
 * Sollux spread the payments over bills does not matter. Each only where the bill prints what it needs:
 *  - its aging table holds more two-months-old balance than the bill before's past due leaves after the payments
 *    since — by about a payment: the money went on a newer bill and the old one reads as two months unpaid;
 *  - it lists the payments it received, and a confirmed payment made in time is not among them;
 *  - what it carries as past due is the bill before's total less the payments since, plus exactly one of them.
 */
export function checkBillCredits(x: BillCheckInput): ActivityFinding[] {
  const out: ActivityFinding[] = [];
  if (!x.prior) return out;
  const prior = x.prior;
  const since = x.payments.filter(p => !p.inferred && p.date > prior.date && p.date <= x.bill.date);
  const inTime = since.filter(p => days(p.date, x.bill.date) >= postsWithin(p.method));
  const paidSince = r2(since.reduce((t, p) => t + p.amount, 0));
  const feeNote = x.bill.fee > 0.005 ? ` The ${money(x.bill.fee)} fee on this bill may be from it.` : '';
  const conf = (p: MyPayment) => p.confirmation ? ` (confirmation ${p.confirmation})` : '';
  const onBill = { billDate: x.bill.date, ...(x.bill.fee > 0.005 ? { fee: r2(x.bill.fee) } : {}) };

  // 1. Aging: two or more months old, beyond what the bill before's past due leaves after the payments since.
  const old = r2((x.bill.aging?.days60 ?? 0) + (x.bill.aging?.days90plus ?? 0));
  if (x.bill.aging && prior.pastDue != null && old > 0.005) {
    const expected = Math.max(0, r2(prior.pastDue - paidSince));
    const extra = r2(old - expected);
    const paid = inTime.filter(p => p.amount >= extra - 1).sort((a, b) => Math.abs(a.amount - extra) - Math.abs(b.amount - extra))[0];
    if (extra >= 5 && paid) {
      out.push({
        kind: 'misapplied', amount: extra, payment: { date: paid.date, amount: paid.amount, confirmation: paid.confirmation, id: paid.id }, ...onBill,
        text: `${x.provider}'s ${shortDay(x.bill.date)} bill still counts ${money(extra)} as two or more months old, though your ${money(paid.amount)} payment on ${shortDay(paid.date)}${conf(paid)} was enough to clear it — they likely put it on a newer bill.${feeNote}`,
      });
    }
  }
  // 2. A confirmed payment the bill does not list.
  if (x.bill.printedPayments && !out.length) {
    const printed = [...x.bill.printedPayments];
    const total = r2(printed.reduce((t, a) => t + a, 0));
    for (const p of inTime.filter(q => !!q.confirmation)) {
      const k = printed.findIndex(a => Math.abs(a - p.amount) <= 0.01);
      if (k >= 0) { printed.splice(k, 1); continue; }
      if (total >= paidSince - 0.01) continue;   // listed as one total, or split differently
      out.push({
        kind: 'not_credited', amount: p.amount, payment: { date: p.date, amount: p.amount, confirmation: p.confirmation, id: p.id }, ...onBill,
        text: `${x.provider}'s ${shortDay(x.bill.date)} bill does not list your ${money(p.amount)} payment on ${shortDay(p.date)}${conf(p)} — it may not have been credited.${feeNote}`,
      });
    }
  }
  // 3. Past due higher than the bill before's total less the payments since, by exactly one of them.
  if (x.bill.pastDue != null && prior.total != null && !out.length) {
    const extra = r2(x.bill.pastDue - (prior.total - paidSince));
    const paid = inTime.find(p => Math.abs(p.amount - extra) <= 1);
    if (extra >= 5 && paid) {
      out.push({
        kind: 'not_credited', amount: extra, payment: { date: paid.date, amount: paid.amount, confirmation: paid.confirmation, id: paid.id }, ...onBill,
        text: `${x.provider}'s ${shortDay(x.bill.date)} bill carries ${money(extra)} more past due than its bill before less your payments since — exactly your ${money(paid.amount)} payment on ${shortDay(paid.date)}${conf(paid)}. It may not have been credited.${feeNote}`,
      });
    }
  }
  return out;
}
