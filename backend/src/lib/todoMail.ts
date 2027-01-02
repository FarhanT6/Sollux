/**
 * Which emails the to-do reader sends to the model, and what it tells it (ai/todoReader.ts). Free first: an
 * email is read only when it names one of the owner's properties, accounts, tenants, lenders or insurers, or
 * asks for something to be done — newsletters, receipts of nothing and codes cost nothing.
 */

export interface MailContext {
  properties: { id: string; name: string; address: string; city: string }[];
  accounts: { id: string; provider: string; category: string; last4: string | null; propertyId: string | null }[];
  leases: { id: string; propertyId: string; unit: string; tenants: string[]; tenantEmails: string[] }[];
  loans: { id: string; lender: string; propertyId: string | null }[];
  policies: { id: string; carrier: string; type: string; propertyId: string; ends: string | null }[];
  taxYears: { id: string; propertyId: string; year: string }[];
  repairs: { id: string; propertyId: string; title: string }[];
  open: { id: string; propertyId: string | null; title: string; due: string | null }[];
}

export interface MailItem { n: number; from: string; subject: string; date: string; text: string }

const ACTION = /\b(please|required|requires|must|action|due|deadline|by\s+(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d)|inspection|inspect|violation|notice|repair|leak|broken|schedule|appointment|sign|signature|renew|renewal|expir|permit|approve|approval|respond|reply|call us|contact us|overdue|past due|disconnect|shut.?off|cancel|reminder|final|hearing|court|summons|citation|fine|penalt|deposit|move.?out|move.?in|estimate|quote|invoice|w-?9|1099|insurance|claim|audit|verify|update your|confirm)\b/i;
const NOISE = /\b(unsubscribe from this newsletter|weekly digest|new arrivals|% off|sale ends|webinar|your order has shipped|verification code|one-time (?:passcode|code)|security code|sign-in attempt)\b/i;
const street = (address: string) => {
  // "1200 Elm Grove Ln" → "1200 elm grove": the number and the street's first words.
  const m = /^\s*(\d+[A-Z]?)(?:\s*-\s*\d+)?\s+(.+?)(?:\s+(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|way|blvd|boulevard|ct|court|pl|place|cir|circle|ter|terrace|pkwy|hwy)\b.*)?$/i.exec(address);
  return m ? `${m[1]} ${m[2]}`.toLowerCase().replace(/\s+/g, ' ') : null;
};

/** Worth a read: it names something of the owner's, or asks for something to be done (and is not plain noise). */
export function worthReading(e: { from: string; subject: string; text: string }, ctx: MailContext): boolean {
  const hay = `${e.from}\n${e.subject}\n${e.text}`.toLowerCase();
  if (NOISE.test(hay) && !ctx.properties.some(p => { const s = street(p.address); return s && hay.includes(s); })) return false;
  const names = [
    ...ctx.properties.map(p => street(p.address)),
    ...ctx.accounts.map(a => a.provider.toLowerCase()),
    ...ctx.accounts.map(a => (a.last4 ? `${a.last4}` : null)),
    ...ctx.leases.flatMap(l => [...l.tenants.map(t => t.toLowerCase()), ...l.tenantEmails.map(m => m.toLowerCase())]),
    ...ctx.loans.map(l => l.lender.toLowerCase()),
    ...ctx.policies.map(p => p.carrier.toLowerCase()),
  ].filter((s): s is string => !!s && s.length >= 4);
  if (names.some(n => hay.includes(n))) return true;
  return ACTION.test(`${e.subject}\n${e.text.slice(0, 1500)}`);
}

export const TODO_SYSTEM = `You read a landlord's new emails and keep the to-do list of each of their properties.
Answer with JSON only: {"tasks":[...],"done":[...]}.

A to-do is something the owner must do or decide: pay (when more than paying a bill on time — a shut-off, a final notice, a fine, a deposit, an estimate to approve), call, reply, sign, send, upload, schedule, fix, renew, inspect, attend, dispute, correct, file. Give the deadline the email states.
Not a to-do: an ordinary bill or statement (Sollux files bills itself), a receipt or confirmation of something already done, a newsletter, an offer, a login or verification code, shipping, a social or automated update that asks nothing.
Most emails make no to-do. Never repeat one already on the open list.

Each task: {"email": n, "propertyId": id or null, "title": short and specific in the imperative ("Schedule the backflow test with the City of Sampletown by Jan 15"), "detail": one or two sentences of what the email asks and who sent it, "dueDate": "YYYY-MM-DD" or null, "priority": "HIGH" (a shut-off, a legal notice, a deadline within a week, a safety issue) | "NORMAL" | "LOW", "category": "BILL"|"REPAIR"|"TENANT"|"TAX"|"INSURANCE"|"LOAN"|"LEGAL"|"PAPERWORK"|"OTHER", and the ids it is about when known: "utilityAccountId", "leaseId", "loanId", "policyId", "repairId", "taxAssessmentId"; and "check": how Sollux's records will show it done, or null}.
The property is the one whose address, account, tenant, unit, loan or policy the email names; null when it names none (the owner's own matter).
check kinds (use only ids given below): {"kind":"account_paid","utilityAccountId","amount","since":"YYYY-MM-DD"} a payment logged on the account; {"kind":"statement_filed","utilityAccountId","since"}; {"kind":"tax_paid","taxAssessmentId","installment":1|2}; {"kind":"policy_renewed","policyId","expiration":"YYYY-MM-DD"}; {"kind":"lease_renewed","leaseId","endDate"}; {"kind":"repair_closed","repairId"}; {"kind":"loan_paid","loanId","month":"YYYY-MM","amount"}; {"kind":"rent_received","leaseId","month","amount"}; {"kind":"document_added","propertyId","since","words":["..."]} a document filed on the property. Calls, replies, scheduling and the like have no check: null.

"done": [{"email": n, "taskId": id from the open list, "evidence": what this email says that shows it finished, "finished": true or false}] — only an open to-do this email shows is finished (the payment received, the work completed, the permit approved, the document received). "finished" is your answer to: does this email itself say it is over? An email that shows it still going on — another alert about the same leak, a reminder, a second notice — finishes nothing: leave it out of both lists.`;

/** The message: the owner's things by id, the open to-dos, and the emails numbered. */
export function todoPrompt(ctx: MailContext, emails: MailItem[], today: string): string {
  const props = ctx.properties.map(p => `${p.id}: ${p.name} — ${p.address}, ${p.city}`).join('\n');
  const accts = ctx.accounts.map(a => `${a.id}: ${a.provider} (${a.category.toLowerCase()}${a.last4 ? `, ending ${a.last4}` : ''}) at ${a.propertyId ?? 'personal'}`).join('\n');
  const leases = ctx.leases.map(l => `${l.id}: unit ${l.unit} at ${l.propertyId}${l.tenants.length ? ` — ${l.tenants.join(', ')}` : ''}`).join('\n');
  const loans = ctx.loans.map(l => `${l.id}: ${l.lender}${l.propertyId ? ` at ${l.propertyId}` : ''}`).join('\n');
  const pols = ctx.policies.map(p => `${p.id}: ${p.carrier} ${p.type.toLowerCase()} at ${p.propertyId}${p.ends ? `, ends ${p.ends}` : ''}`).join('\n');
  const taxes = ctx.taxYears.map(t => `${t.id}: ${t.year} tax at ${t.propertyId}`).join('\n');
  const repairs = ctx.repairs.map(r => `${r.id}: ${r.title} at ${r.propertyId}`).join('\n');
  const open = ctx.open.map(t => `${t.id}: ${t.title}${t.propertyId ? ` (at ${t.propertyId})` : ''}${t.due ? `, due ${t.due}` : ''}`).join('\n');
  const mails = emails.map(e => `--- email ${e.n} ---\nFrom: ${e.from}\nSubject: ${e.subject}\nDate: ${e.date}\n\n${e.text}`).join('\n\n');
  return `Today is ${today}.

Properties:\n${props || '(none)'}

Accounts:\n${accts || '(none)'}

Leases:\n${leases || '(none)'}

Loans:\n${loans || '(none)'}

Insurance policies:\n${pols || '(none)'}

Tax years open:\n${taxes || '(none)'}

Repairs open:\n${repairs || '(none)'}

Open to-dos:\n${open || '(none)'}

${mails}`;
}
