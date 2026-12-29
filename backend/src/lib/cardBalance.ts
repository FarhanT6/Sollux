/**
 * What is owed on a credit card now, between statements. A statement is right the day it closes and then the card is
 * used: purchases put the balance up; payments, refunds and adjustments take it down. It starts from the newest figure
 * known — the statement, a balance the owner set from the card's app, or the balance the card company gives a
 * connected card — and counts what came after it. The next statement takes over, and what it lists is not counted twice.
 *
 * The breakdown always runs from the last statement: its balance + charges − credits − payments = now. What a set or
 * a connected balance holds beyond the lines on record (interest, a purchase nobody listed) is "not itemized".
 * Pure: services/creditCards.ts gathers the statement, the balances and the lines.
 */

export interface CardLine {
  id: string;
  type: 'CHARGE' | 'PAYMENT';
  /** The day it was made or, from the bank, posted (YYYY-MM-DD). */
  day: string;
  /** What it does to the balance: positive raises it (a purchase, a payment returned), negative lowers it. */
  amount: number;
  kind: string;
  what: string;
  /** The card company has it but has not posted it. */
  pending: boolean;
  /** It is on the connected card's own list. */
  fed: boolean;
  /** When it was put in Sollux (ms). */
  addedAt: number;
}

export interface CardBalanceIn {
  /** The newest statement; `lines`, what it lists near its closing day (none when its lines were never read). */
  statement: { day: string; balance: number; lines: { day: string; amount: number }[]; linesRead: boolean } | null;
  /** The balance the owner set: true at the end of `day`, or at the moment it was set when that is the same day. */
  entered: { amount: number; day: string; setAt: number; setDay: string } | null;
  /** The card company's own balance; `lists`, whether it also gives the card's lines. */
  bank: { amount: number; day: string; at: number; available: number | null; limit: number | null; lists: boolean } | null;
  /** Everything on the card that is on no statement. */
  lines: CardLine[];
}

export interface CardNowLine extends CardLine {
  /** In the balance shown. */
  counted: boolean;
  /** Logged by the owner, not on the card's own list yet: on its way (counted), or so old it is not coming (not counted). */
  seen: 'yes' | 'coming' | 'no';
}

export interface CardNow {
  balance: number;
  source: 'BANK' | 'ENTERED' | 'STATEMENT' | 'NONE';
  /** The day of the figure it starts from, and when it was given (ms) for a set or connected balance. */
  asOf: string | null;
  at: number | null;
  /** The figure it starts from, before what came after. */
  from: number;
  statement: { day: string; balance: number } | null;
  charges: { amount: number; count: number };
  credits: { amount: number; count: number };
  payments: { amount: number; count: number };
  /** Lines the card has not posted; `inBalance` when the balance shown holds them. */
  pending: { amount: number; count: number; inBalance: boolean };
  /** The balance less the statement and every line listed since. */
  notItemized: number;
  /** More was paid than everything listed: purchases are missing, and the balance is not under nothing for it. */
  purchasesMissing: boolean;
  lines: CardNowLine[];
}

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const gap = (a: string, b: string) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);

/** A purchase or a payment made this many days before a statement closed can post after it. */
const IN_TRANSIT_DAYS = 4;
/** A payment or purchase the owner logged that the connected card does not list yet is on its way this long. */
const ON_ITS_WAY_DAYS = 5;

/** Not in the statement's balance: made after it closed, or in its last days and not among its lines. */
function afterStatement(l: CardLine, st: CardBalanceIn['statement']): boolean {
  if (!st || l.day > st.day) return true;
  if (l.fed) return l.pending;
  if (!st.linesRead || gap(st.day, l.day) > IN_TRANSIT_DAYS) return false;
  // A payment typed a few cents off, or a purchase before its tip, is the line the statement lists near it.
  const near = l.type === 'PAYMENT' ? 1 : Math.max(1, Math.abs(l.amount) * 0.2);
  return !st.lines.some(x => Math.sign(x.amount) === Math.sign(l.amount) && Math.abs(gap(x.day, l.day)) <= 10 && Math.abs(x.amount - l.amount) <= near);
}

export function cardNow(i: CardBalanceIn): CardNow {
  const st = i.statement;
  const since = i.lines.filter(l => afterStatement(l, st)).sort((a, b) => b.day.localeCompare(a.day) || b.addedAt - a.addedAt);

  // The newest figure: a statement stands from the day it closes until something later says more.
  const entered = i.entered && (!st || i.entered.day > st.day) ? i.entered : null;
  const bank = i.bank && (!st || i.bank.day > st.day) ? i.bank : null;
  const useBank = !!bank && (!entered || bank.day > entered.day || (bank.day === entered.day && bank.at >= entered.setAt));
  const source: CardNow['source'] = useBank ? 'BANK' : entered ? 'ENTERED' : st ? 'STATEMENT' : 'NONE';
  const from = useBank ? bank!.amount : entered ? entered.amount : st ? st.balance : 0;
  const asOf = useBank ? bank!.day : entered ? entered.day : st?.day ?? null;

  const pendings = since.filter(l => l.fed && l.pending);
  const pendingSum = r2(pendings.reduce((t, l) => t + l.amount, 0));
  // Most card companies leave pending charges out of the balance and take them off the available credit. One whose
  // limit less available is the balance itself has no room for them: they are in it.
  const pendingInBank = useBank && bank!.available != null && bank!.limit != null && Math.abs(bank!.limit - bank!.available - bank!.amount) < 0.01;

  let sum = 0;
  const lines = since.map((l): CardNowLine => {
    // `add`: on top of the figure started from; `held`: already in it.
    let add = false, held = false, seen: CardNowLine['seen'] = 'yes';
    if (source === 'BANK') {
      if (l.fed) { if (l.pending) { add = !pendingInBank; held = pendingInBank; } else { add = l.day > bank!.day; held = !add; } }
      else if (!bank!.lists) { add = l.day > bank!.day; held = !add; }
      else if (gap(bank!.day, l.day) < ON_ITS_WAY_DAYS) { add = true; seen = 'coming'; }
      else seen = 'no';
    } else if (source === 'ENTERED') {
      const sameDayAfter = l.day === entered!.day && entered!.setDay === entered!.day && !l.fed && l.addedAt > entered!.setAt;
      add = l.day > entered!.day || sameDayAfter;
      held = !add;
    } else add = true;
    if (add) sum += l.amount;
    return { ...l, counted: add || held, seen };
  });

  // Payments beyond everything listed paid for purchases nobody listed: they do not make the card owe the owner. Only a
  // refund, or a balance already in their favor, does. The card company's own balance is taken as it is.
  const raw = r2(from + sum);
  const refunds = lines.filter(l => l.counted && l.type === 'CHARGE' && l.amount < 0).reduce((t, l) => t + l.amount, 0);
  const balance = source === 'BANK' ? raw : Math.max(raw, r2(Math.min(0, from) + refunds));
  const tally = (f: (l: CardNowLine) => boolean) => { const xs = lines.filter(l => l.counted && f(l)); return { amount: r2(Math.abs(xs.reduce((t, l) => t + l.amount, 0))), count: xs.length }; };
  const charges = tally(l => l.type === 'CHARGE' && l.amount > 0);
  const credits = tally(l => l.type === 'CHARGE' && l.amount < 0);
  const paid = lines.filter(l => l.counted && l.type === 'PAYMENT');
  const payments = { amount: r2(-paid.reduce((t, l) => t + l.amount, 0)), count: paid.filter(l => l.amount < 0).length };
  const listed = r2((st?.balance ?? 0) + charges.amount - credits.amount - payments.amount);
  return {
    balance, source, asOf, at: useBank ? bank!.at : entered ? entered.setAt : null, from: r2(from),
    statement: st ? { day: st.day, balance: r2(st.balance) } : null,
    charges, credits, payments,
    pending: { amount: pendingSum, count: pendings.length, inBalance: pendings.length > 0 && lines.some(l => l.fed && l.pending && l.counted) },
    notItemized: r2(balance - listed), purchasesMissing: balance !== raw, lines,
  };
}

/**
 * What the card has usually been charged by this point of the month, for one whose purchases nobody lists: the average
 * of its last six statements' purchases over the days since the figure the balance starts from, less what is listed.
 * Null with under three statements, or when the balance is a day or two old.
 */
export function usualPace(purchases: number[], fromDay: string | null, today: string, listed: number): { aMonth: number; more: number } | null {
  const past = purchases.slice(0, 6);
  if (!fromDay || past.length < 3) return null;
  const days = gap(today, fromDay);
  const aMonth = r2(past.reduce((t, x) => t + x, 0) / past.length);
  if (days < 4 || aMonth < 20) return null;
  const more = r2(Math.max(0, (aMonth * Math.min(days, 31)) / 30.4 - listed));
  return more >= 10 ? { aMonth, more } : null;
}
