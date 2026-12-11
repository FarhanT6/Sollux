/**
 * To-dos from the owner's email (services/todos.ts). Each connected mailbox's new mail since the last read
 * (`app_settings` `todo-mail:<token id>`; two weeks back the first time) — not promotions, social or forums,
 * not the owner's own sent mail, not an email the inbox agent already filed as a bill or a payment — is
 * pre-filtered for free (lib/todoMail.ts `worthReading`), then read a dozen at a time in one metered model
 * call (`email-todos`) with the owner's properties, accounts, leases, loans, policies and open to-dos by id.
 * A to-do it finds goes on its property's list, linked to the email; one already on the list is not added
 * again (`alreadyListed`). An email that shows an open to-do done closes it when Sollux's records agree, and
 * otherwise asks the owner (`proposeDone`).
 */
import Anthropic from '@anthropic-ai/sdk';
import { google } from 'googleapis';
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { oauthFor, walk, htmlToText, header, decode } from './inboxAgent';
import { askClaude, jsonIn, needsJson } from './models';
import { withAiContext } from './meter';
import { worthReading, todoPrompt, TODO_SYSTEM, type MailContext, type MailItem } from '../lib/todoMail';
import { cleanEmailTodos } from '../lib/todoChecks';
import { alreadyListed, knownIdsFor, proposeDone, verifyTodos } from '../services/todos';

const DAY = 86_400_000;
/** At most this many new emails looked at per mailbox each run; the rest wait for the next. */
const PER_RUN = 60;
const PER_CALL = 12;

async function contextFor(userId: string): Promise<MailContext> {
  const [properties, accounts, leases, loans, policies, taxYears, repairs, open] = await Promise.all([
    db.property.findMany({ where: { userId }, select: { id: true, nickname: true, address: true, city: true } }),
    db.utilityAccount.findMany({ where: { property: { userId }, isActive: true }, select: { id: true, providerName: true, category: true, accountNumber: true, propertyId: true, isPersonal: true } }),
    db.lease.findMany({ where: { unit: { property: { userId } }, status: { in: ['ACTIVE', 'PENDING'] } }, select: { id: true, unit: { select: { unitLabel: true, propertyId: true } }, leaseTenants: { select: { tenant: { select: { fullName: true, email: true } } } } } }),
    db.loan.findMany({ where: { userId, isActive: true }, select: { id: true, lender: true, propertyId: true } }),
    db.insurancePolicy.findMany({ where: { property: { userId }, isActive: true }, select: { id: true, carrier: true, policyType: true, propertyId: true, expirationDate: true } }),
    db.taxAssessment.findMany({ where: { property: { userId }, status: { not: 'PAID' } }, select: { id: true, propertyId: true, taxYear: true } }),
    db.maintenanceRequest.findMany({ where: { ownerUserId: userId, status: { notIn: ['COMPLETED', 'CANCELLED'] } }, select: { id: true, propertyId: true, title: true } }),
    db.propertyTask.findMany({ where: { userId, status: { in: ['OPEN', 'REVIEW'] } }, select: { id: true, propertyId: true, title: true, dueDate: true }, take: 150 }),
  ]);
  return {
    properties: properties.map(p => ({ id: p.id, name: p.nickname || p.address, address: p.address, city: p.city })),
    accounts: accounts.map(a => ({ id: a.id, provider: a.providerName, category: a.category, last4: (a.accountNumber ?? '').replace(/\D/g, '').slice(-4) || null, propertyId: a.isPersonal ? null : a.propertyId })),
    leases: leases.map(l => ({ id: l.id, propertyId: l.unit.propertyId, unit: l.unit.unitLabel, tenants: l.leaseTenants.map(t => t.tenant.fullName).filter(Boolean), tenantEmails: l.leaseTenants.map(t => t.tenant.email ?? '').filter(Boolean) })),
    loans: loans.map(l => ({ id: l.id, lender: l.lender, propertyId: l.propertyId })),
    policies: policies.map(p => ({ id: p.id, carrier: p.carrier, type: String(p.policyType), propertyId: p.propertyId, ends: p.expirationDate?.toISOString().slice(0, 10) ?? null })),
    taxYears: taxYears.map(t => ({ id: t.id, propertyId: t.propertyId, year: t.taxYear })),
    repairs,
    open: open.map(t => ({ id: t.id, propertyId: t.propertyId, title: t.title, due: t.dueDate?.toISOString().slice(0, 10) ?? null })),
  };
}

interface Pending extends MailItem { messageId: string; mailbox: string; receivedAt: Date | null; fromRaw: string }

export interface TodoMailRun { mailboxes: number; looked: number; read: number; made: number; asked: number; closed: number; errors: string[] }

export async function readEmailTodos(userId: string): Promise<TodoMailRun> {
  const run: TodoMailRun = { mailboxes: 0, looked: 0, read: 0, made: 0, asked: 0, closed: 0, errors: [] };
  const me = await db.user.findUnique({ where: { id: userId }, select: { isDemo: true } });
  if (!me || me.isDemo) return run;
  const tokens = await db.gmailToken.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
  if (!tokens.length || !process.env.ANTHROPIC_API_KEY) return run;
  run.mailboxes = tokens.length;
  let ctx = await contextFor(userId);

  for (const token of tokens) {
    const key = `todo-mail:${token.id}`;
    try {
      const gmail = google.gmail({ version: 'v1', auth: oauthFor(token) });
      const mark = await db.appSetting.findUnique({ where: { key } });
      const since = mark ? new Date(Number(mark.value)) : new Date(Date.now() - 14 * DAY);
      const q = `after:${Math.floor(since.getTime() / 1000)} -category:promotions -category:social -category:forums -in:sent -in:chats`;
      // Every id since the last read (newest first from Gmail), then the oldest first: a backlog is read in order
      // and what is left over stays after the mark for the next run.
      const all: string[] = [];
      let pageToken: string | undefined;
      do {
        const list = await gmail.users.messages.list({ userId: 'me', q, maxResults: 100, pageToken });
        for (const m of list.data.messages ?? []) if (m.id) all.push(m.id);
        pageToken = list.data.nextPageToken ?? undefined;
      } while (pageToken && all.length < 500);
      const ids = all.reverse().slice(0, PER_RUN);
      if (!ids.length) continue;
      // Bills and payments the inbox agent filed already are its; to-dos come from the rest.
      const handled = new Set((await db.inboxMessage.findMany({ where: { gmailTokenId: token.id, messageId: { in: ids }, outcome: { in: ['filed', 'applied', 'manager', 'review', 'notice', 'policy'] } }, select: { messageId: true } })).map(m => m.messageId));
      const pending: Pending[] = [];
      let lastAt = since.getTime();
      for (const id of ids) {
        const msg = (await gmail.users.messages.get({ userId: 'me', id, format: 'full' })).data;
        run.looked++;
        const receivedAt = msg.internalDate ? new Date(Number(msg.internalDate)) : null;
        if (receivedAt) lastAt = Math.max(lastAt, receivedAt.getTime());
        if (handled.has(id)) continue;
        const from = header(msg, 'From'), subject = header(msg, 'Subject');
        if (token.email && from.toLowerCase().includes(token.email.toLowerCase())) continue;
        const parts = walk(msg.payload);
        // A long body comes like an attachment (body.attachmentId, no body.data).
        const bodyOf = async (mime: string) => {
          const out: string[] = [];
          for (const p of parts.filter(x => x.mimeType === mime)) {
            if (p.body?.data) out.push(decode(p.body.data).toString('utf8'));
            else if (p.body?.attachmentId && !p.filename) out.push(decode((await gmail.users.messages.attachments.get({ userId: 'me', messageId: id, id: p.body.attachmentId })).data.data).toString('utf8'));
          }
          return out.join('\n');
        };
        const html = await bodyOf('text/html');
        const plain = html ? '' : await bodyOf('text/plain');
        const text = (html ? htmlToText(html) : plain || msg.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 1800);
        if (!worthReading({ from, subject, text }, ctx)) continue;
        pending.push({ n: 0, from: from.slice(0, 200), subject: subject.slice(0, 200), date: receivedAt?.toISOString().slice(0, 10) ?? '', text, messageId: id, mailbox: token.email ?? '', receivedAt, fromRaw: from });
      }

      for (let i = 0; i < pending.length; i += PER_CALL) {
        const batch = pending.slice(i, i + PER_CALL).map((e, k) => ({ ...e, n: k + 1 }));
        const today = new Date().toISOString().slice(0, 10);
        const { text } = await withAiContext({ userId, source: 'inbox' }, () => askClaude(new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }), {
          label: `to-dos from ${batch.length} email(s)`, feature: 'email-todos', maxTokens: 3000, check: needsJson, system: TODO_SYSTEM,
          messages: [{ role: 'user', content: todoPrompt(ctx, batch, today) }],
        }));
        run.read += batch.length;
        const r = await fileEmailTodos(userId, batch, jsonIn(text), new Set(ctx.open.map(t => t.id)), today);
        run.made += r.made; run.closed += r.closed; run.asked += r.asked;
        // The next batch knows what this one added.
        ctx = await contextFor(userId);
      }
      await db.appSetting.upsert({ where: { key }, create: { key, value: String(lastAt) }, update: { value: String(lastAt) } });
    } catch (err) {
      run.errors.push(`${token.email}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
  }
  if (run.read) console.log(`[TodoMail] ${userId}: ${run.looked} looked at, ${run.read} read, ${run.made} to-do(s) added, ${run.closed} closed, ${run.asked} to confirm`);
  return run;
}

/**
 * The model's answer for a batch of emails, filed: each to-do it found goes on its property's list linked to its
 * email (not one already listed; one Sollux can check is checked at once), and each open to-do an email shows
 * done is closed when the records agree, else put to the owner.
 */
export async function fileEmailTodos(userId: string, batch: Pick<Pending, 'messageId' | 'mailbox' | 'from' | 'fromRaw' | 'subject' | 'date' | 'receivedAt'>[], raw: unknown, open: Set<string>, today: string): Promise<{ made: number; closed: number; asked: number }> {
  const out = { made: 0, closed: 0, asked: 0 };
  const answer = cleanEmailTodos(raw, batch.length, await knownIdsFor(userId), open, today);
  for (const [k, t] of answer.tasks.entries()) {
    const e = batch[t.email - 1];
    if (await alreadyListed(userId, t.propertyId, t.title)) continue;
    const created = await db.propertyTask.create({
      data: {
        userId, source: 'EMAIL', sourceRef: `email:${e.messageId}:${k}`, title: t.title, detail: t.detail, propertyId: t.propertyId,
        dueDate: t.dueDate ? new Date(`${t.dueDate}T00:00:00Z`) : null, priority: t.priority, category: t.category,
        sourceFrom: e.fromRaw.slice(0, 300), sourceSubject: e.subject, sourceAt: e.receivedAt,
        sourceUrl: `https://mail.google.com/mail/u/${encodeURIComponent(e.mailbox || '0')}/#all/${e.messageId}`,
        checkJson: t.check ? (t.check as unknown as Prisma.InputJsonValue) : Prisma.DbNull, ...t.links,
      },
    }).catch((err: unknown) => (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' ? null : Promise.reject(err)));
    if (!created) continue;
    out.made++;
    if (t.check) await verifyTodos(userId, { ids: [created.id] });
  }
  for (const d of answer.done) {
    const e = batch[d.email - 1];
    const r = await proposeDone(userId, d.taskId, `${d.evidence} (email from ${e.from.replace(/<.*>/, '').trim() || e.from}, ${e.date})`);
    if (r === 'done') out.closed++; else if (r === 'asked') out.asked++;
  }
  return out;
}

/** Every owner: the records' to-dos, each checked, and new mail read for more. */
export async function refreshEveryonesTodos(): Promise<void> {
  const { refreshTodos } = await import('../services/todos');
  const owners = await db.user.findMany({ where: { ownerUserId: null, isDemo: false }, select: { id: true } });
  for (const o of owners) {
    await refreshTodos(o.id, { force: true }).catch(err => console.warn('[Todos]', o.id, err instanceof Error ? err.message : err));
    await readEmailTodos(o.id).catch(err => console.warn('[TodoMail]', o.id, err instanceof Error ? err.message : err));
  }
}
