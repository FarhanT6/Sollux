/**
 * Every fetch checks its own result. After a portal run, each account it fetched for gets one outcome
 * (lib/fetchOutcome.ts) decided from what is on file afterwards — is the bill that was due in, is it the
 * provider's own document, do its figures add up — not from what the agent said. Kept in `fetch_outcomes`
 * with the portal and its software, so the same failure on many accounts reads as one problem (the
 * auditor's report, routes/audit.ts), and the account shows where its bills stand (services/fetchLadder.ts).
 * The run also teaches the portal's playbook (services/portalPlaybooks.ts).
 */
import { agentSaid } from '../lib/fetchRoute';
import { db } from '../config/db';
import { classifyOutcome, DEFECT_CODES, type FetchCode } from '../lib/fetchOutcome';
import { nextBillExpected } from './nextFetch';
import { reconcileStatement } from './billIdentity';
import { learnFromRun } from './portalPlaybooks';
import type { PortalRun } from '../scrapers/portalAgent';

const DAY = 86_400_000;
const rawOf = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** When each account's next bill was due to be out, taken before the run (a bill it brings moves the date on). */
export async function expectedBefore(ids: string[]): Promise<Map<string, Date | null>> {
  const accounts = await db.utilityAccount.findMany({ where: { id: { in: ids } }, select: { id: true, billingCadence: true, termMonths: true } });
  const out = new Map<string, Date | null>();
  for (const a of accounts) out.set(a.id, (await nextBillExpected(a.id, a.billingCadence, a.termMonths).catch(() => null))?.on ?? null);
  return out;
}

export async function recordRunOutcomes(input: {
  accounts: { id: string; last4: string }[]; run: PortalRun; expected: Map<string, Date | null>; now?: Date;
}): Promise<{ accountId: string; code: FetchCode; detail: string }[]> {
  const now = input.now ?? new Date();
  const r = input.run;
  const out: { accountId: string; code: FetchCode; detail: string }[] = [];
  for (const a of input.accounts) {
    const acct = await db.utilityAccount.findUnique({ where: { id: a.id }, select: { id: true, property: { select: { userId: true } } } });
    if (!acct) continue;
    // What this run filed for the account, by the dates it reported.
    const dates = (r.filedList ?? []).filter(f => f.accountId === a.id && f.statementDate).map(f => f.statementDate!.slice(0, 10));
    const filedRows = dates.length ? await db.statement.findMany({
      where: { utilityAccountId: a.id, OR: dates.map(d => ({ statementDate: { gte: new Date(new Date(`${d}T00:00:00Z`).getTime() - DAY), lte: new Date(new Date(`${d}T00:00:00Z`).getTime() + DAY) } })) },
      orderBy: { statementDate: 'desc' }, select: { id: true, rawDataJson: true },
    }) : [];
    const filed = [];
    for (const s of filedRows.slice(0, 4)) {
      const raw = rawOf(s.rawDataJson);
      const identity = await reconcileStatement(s.id, { dryRun: true }).catch(() => null);
      filed.push({ pageSaved: !!raw.pageSaved, pdfToCome: raw.pdfToCome === true, identity });
    }
    const newestRow = await db.statement.findFirst({
      where: { utilityAccountId: a.id, isScheduled: false, isDownPayment: false }, orderBy: { statementDate: 'desc' },
      select: { statementDate: true, rawDataJson: true },
    });
    const newest = newestRow ? { statementDate: newestRow.statementDate, pageSaved: !!rawOf(newestRow.rawDataJson).pageSaved, pdfToCome: rawOf(newestRow.rawDataJson).pdfToCome === true } : null;
    const { code, detail } = classifyOutcome({
      runOk: r.ok, error: r.error ?? null, agentSaid: agentSaid(r, a) ?? null,
      filed, newest, expectedOn: input.expected.get(a.id) ?? null, now,
    });
    await db.fetchOutcome.create({ data: { userId: acct.property.userId, utilityAccountId: a.id, code, detail: detail.slice(0, 500), host: r.host ?? null, vendor: r.vendor?.key ?? null, via: r.via ?? null } }).catch(() => {});
    out.push({ accountId: a.id, code, detail });
  }
  // What the run taught the portal's software, once for the run.
  const codes = out.map(o => o.code);
  const runCode = codes.find(c => c !== 'GOT' && c !== 'NOTHING_DUE') ?? codes[0] ?? 'ERROR';
  await learnFromRun(r.vendor ?? null, {
    gotPdf: !!r.gotPdf, pageOnly: !r.gotPdf && (!!r.savedPage || codes.includes('PAGE_ONLY')),
    failed: codes.some(c => DEFECT_CODES.includes(c) && c !== 'PAGE_ONLY'), code: runCode,
    toPdf: r.route?.toPdf ?? null, clicked: r.route?.clicked ?? [],
  }, r.host).catch(() => {});
  return out;
}

/** Each account's latest outcome. */
export async function latestOutcomes(accountIds: string[]): Promise<Map<string, { code: FetchCode; detail: string | null; at: Date; via: string | null; vendor: string | null }>> {
  if (!accountIds.length) return new Map();
  const rows = await db.fetchOutcome.findMany({
    where: { utilityAccountId: { in: accountIds }, code: { not: 'CANCELLED' } },
    orderBy: { at: 'desc' }, distinct: ['utilityAccountId'],
    select: { utilityAccountId: true, code: true, detail: true, at: true, via: true, vendor: true },
  });
  return new Map(rows.map(r => [r.utilityAccountId, { code: r.code as FetchCode, detail: r.detail, at: r.at, via: r.via, vendor: r.vendor }]));
}

/**
 * The fetching problems of the last `days`, grouped by kind and portal software — one problem per group,
 * not one per account — for the auditor (routes/audit.ts): each account counted once, by its latest
 * outcome. Sollux's own failures (DEFECT_CODES) are groups to fix once per software; the owner's (a login,
 * a blocking site) are counted apart. `accountWhere` limits whose accounts are read; `withDetail` false
 * gives counts only (no provider names or messages), for every owner's accounts.
 */
export async function outcomeGroups(accountWhere: object, days = 14, withDetail = true) {
  const since = new Date(Date.now() - days * DAY);
  const rows = await db.fetchOutcome.findMany({
    where: { at: { gte: since }, code: { not: 'CANCELLED' }, utilityAccount: accountWhere },
    orderBy: { at: 'desc' }, distinct: ['utilityAccountId'],
    select: { utilityAccountId: true, userId: true, code: true, detail: true, vendor: true, host: true, at: true, utilityAccount: { select: { providerName: true } } },
  });
  const byCode: Record<string, number> = {};
  for (const r of rows) byCode[r.code] = (byCode[r.code] ?? 0) + 1;
  const groups = new Map<string, { vendor: string; code: string; accounts: number; owners: Set<string>; providers: Set<string>; details: string[]; lastAt: Date }>();
  for (const r of rows.filter(x => DEFECT_CODES.includes(x.code as FetchCode))) {
    const vendor = r.vendor ?? (r.host ? `site:${r.host}` : 'unknown');
    const k = `${vendor}|${r.code}`;
    const g = groups.get(k) ?? { vendor, code: r.code, accounts: 0, owners: new Set<string>(), providers: new Set<string>(), details: [], lastAt: r.at };
    g.accounts++; g.owners.add(r.userId); g.providers.add(r.utilityAccount.providerName);
    if (r.detail && g.details.length < 3 && !g.details.includes(r.detail)) g.details.push(r.detail);
    groups.set(k, g);
  }
  const names = new Map((await db.portalPlaybook.findMany({ where: { key: { in: [...new Set([...groups.values()].map(g => g.vendor))] } }, select: { key: true, name: true, givesPdfs: true, pdfRuns: true, pageRuns: true, failedRuns: true } }))
    .map(p => [p.key, p]));
  return {
    windowDays: days, accounts: rows.length, byCode,
    ownerOnly: { signIn: byCode.SIGN_IN ?? 0, blocked: byCode.BLOCKED ?? 0 },
    groups: [...groups.values()].sort((a, b) => b.accounts - a.accounts).map(g => ({
      vendor: g.vendor, software: names.get(g.vendor)?.name ?? g.vendor, code: g.code, accounts: g.accounts, owners: g.owners.size,
      ...(withDetail ? { providers: [...g.providers].slice(0, 8), details: g.details, lastAt: g.lastAt } : {}),
      playbook: names.get(g.vendor) ? { givesPdfs: names.get(g.vendor)!.givesPdfs, pdfRuns: names.get(g.vendor)!.pdfRuns, pageRuns: names.get(g.vendor)!.pageRuns, failedRuns: names.get(g.vendor)!.failedRuns } : null,
    })),
  };
}
