/**
 * Has the provider cancelled the payment arrangement? A provider that cancels one — an installment missed — puts
 * everything it deferred back into the past due and sends a disconnection notice, but rarely says so plainly, and
 * Sollux went on reading the plan as in force: Owed now split into "on the plan" and "not on the plan", the next
 * installment asked for, the shut-off notice read as covered. What the records show (pure; services/planCheck.ts
 * gathers them):
 *  - said: a notice or bill after the plan began says the arrangement was cancelled, broken, terminated, defaulted;
 *  - missed: a bill that charged an installment came due (three days' grace) with less than the installment paid;
 *  - dropped: the newest bill read from its statement charges no installment though earlier ones did (an email
 *    bill, with no breakdown, is not counted);
 *  - shutoff: a disconnection or past-due notice dated after the plan began.
 * Sure when it was said; likely when an installment was missed or dropped and a notice followed, or both.
 */

export interface PlanFacts { startDate: string; monthlyAmount: number; installmentFee?: number | null }
export interface PlanBill { id: string; date: string; dueDate: string | null; installment: number | null; fromEmail: boolean; text?: string | null }
export interface PlanNotice { id: string; date: string; kind: string; summary: string | null }
export interface PlanPayment { date: string; amount: number }

export interface PlanCheck {
  sure: boolean;
  likely: boolean;
  /** Each sign, in the owner's words. */
  signs: string[];
  /** The day it most likely ended: what was said, else the first missed installment's due date, else the notice. */
  on: string;
  /** What showed it, so an owner's "it's still on" is not asked again for the same signs. */
  key: string;
  quote?: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const short = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** The verb the words used, said plainly: "cancelled", "broken", "ended". */
const ended = (m: RegExpExecArray) => {
  const w = (m[3] ?? m[4] ?? '').toLowerCase();
  return /cancel/.test(w) ? 'cancelled' : /no longer/.test(w) ? 'ended' : w || 'cancelled';
};
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Words that say an arrangement ended: "your payment arrangement has been cancelled", "broken arrangement". */
export const PLAN_ENDED = /\b(payment\s+)?(arrangement|agreement|installment plan|payment plan)\b[^.]{0,80}?\b(cancel+ed|cancel+ation|broken|terminated|defaulted|voided|revoked|no longer (?:in effect|active|valid))\b|\b(cancel+ed|broken|terminated|defaulted|voided|revoked)\s+(?:your\s+|the\s+)?(payment\s+)?(arrangement|agreement|installment plan|payment plan)\b/i;

export function planCancelCheck(plan: PlanFacts, bills: PlanBill[], notices: PlanNotice[], payments: PlanPayment[], today: string): PlanCheck | null {
  const start = plan.startDate.slice(0, 10);
  const after = bills.filter(b => b.date >= start).sort((a, b) => a.date.localeCompare(b.date));
  const later = notices.filter(n => n.date >= addDays(start, 3)).sort((a, b) => a.date.localeCompare(b.date));
  const signs: string[] = [];
  const keys: string[] = [];

  // Said: a notice or a bill after the plan began says it ended.
  let quote: string | undefined; let saidOn: string | null = null;
  for (const n of later) {
    const m = PLAN_ENDED.exec(n.summary ?? '');
    if (m) { quote = m[0]; saidOn = n.date; keys.push(`said:${n.id}`); signs.push(`The ${short(n.date)} notice says the arrangement was ${ended(m)}.`); break; }
  }
  if (!saidOn) for (const b of after) {
    const m = PLAN_ENDED.exec(b.text ?? '');
    if (m) { quote = m[0]; saidOn = b.date; keys.push(`said:${b.id}`); signs.push(`The ${short(b.date)} bill says the arrangement was ${ended(m)}.`); break; }
  }

  // Missed: a bill that charged an installment came due with less than it paid in its window.
  let missedOn: string | null = null;
  for (const b of after) {
    const inst = Number(b.installment ?? 0);
    if (inst <= 0.005 || !b.dueDate) continue;
    const late = addDays(b.dueDate.slice(0, 10), 3);
    if (late >= today) continue;
    const paid = payments.filter(p => p.date >= b.date && p.date <= late).reduce((t, p) => t + p.amount, 0);
    if (paid + 0.5 < inst) {
      missedOn = b.dueDate.slice(0, 10);
      keys.push(`missed:${b.id}`);
      signs.push(`The ${money(inst)} installment on the ${short(b.date)} bill was due ${short(b.dueDate)}${paid > 0.005 ? ` and only ${money(paid)} was paid by then` : ' and no payment was logged by then'}.`);
      break;
    }
  }

  // Dropped: the newest bill read from its statement charges no installment, though earlier ones did.
  const read = after.filter(b => !b.fromEmail);
  const newest = read[read.length - 1];
  const dropped = !!newest && Number(newest.installment ?? 0) <= 0.005 && read.slice(0, -1).some(b => Number(b.installment ?? 0) > 0.005);
  if (dropped) { keys.push(`dropped:${newest!.id}`); signs.push(`The ${short(newest!.date)} bill charges no arrangement installment, though the bills before it did.`); }

  // A disconnection or past-due notice after the plan began.
  const shut = later.find(n => /DISCONNECT|PAST_DUE|SHUT|FINAL/i.test(n.kind) && !/CANCELLATION/i.test(n.kind));
  if (shut) { keys.push(`notice:${shut.id}`); signs.push(`A ${shut.kind === 'DISCONNECTION' ? 'disconnection' : 'past-due'} notice came ${short(shut.date)}, after the arrangement began.`); }

  const sure = !!saidOn;
  const likely = sure || ((!!missedOn || dropped) && !!shut) || (!!missedOn && dropped);
  if (!likely) return null;
  const on = saidOn ?? missedOn ?? (dropped ? newest!.date : null) ?? shut!.date;
  return { sure, likely, signs, on, key: keys.sort().join('|'), ...(quote ? { quote } : {}) };
}

/**
 * What a cancelled arrangement puts back that no bill shows yet. Where the bills charged the installment (SDG&E) the
 * deferred balance was kept out of their past due, so until the provider's next bill adds it back it is owed beside
 * the bills: the plan's remaining balance. Nothing once a bill dated after the cancellation that charges no installment is on file (it carries it),
 * nor where the plan was an agreement on the side of a past due that already held it (an HOA ledger).
 */
export function cancelledDeferred(
  plan: { status: string; remainingBalance: unknown; startDate: Date | string; cancelledAt: Date | string | null } | null | undefined,
  bills: { statementDate: Date | string; paymentPlanAmount?: unknown; isScheduled?: boolean | null }[],
): number {
  if (!plan || plan.status !== 'CANCELLED' || !plan.cancelledAt) return 0;
  const left = Number(plan.remainingBalance ?? 0);
  if (!(left > 0.005)) return 0;
  const day = (d: Date | string) => (typeof d === 'string' ? d : d.toISOString()).slice(0, 10);
  const start = day(plan.startDate), ended = day(plan.cancelledAt);
  const real = bills.filter(b => !b.isScheduled);
  if (!real.some(b => day(b.statementDate) >= start && Number(b.paymentPlanAmount ?? 0) > 0.005)) return 0;
  // A bill since that still charges the installment was printed under the plan: it carries none of it back.
  if (real.some(b => day(b.statementDate) > ended && !(Number(b.paymentPlanAmount ?? 0) > 0.005))) return 0;
  return Math.round(left * 100) / 100;
}
