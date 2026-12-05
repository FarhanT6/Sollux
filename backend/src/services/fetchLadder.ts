/**
 * Each account's place on the fallback list (lib/fetchLadder.ts), gathered from what is on file: its
 * fetch outcomes, the owner's connector and inbox, how its recent bills came in, and whether the bill
 * that is due is here. Shown on the account page and put to the owner in Needs you when only they can help.
 */
import { db } from '../config/db';
import { ladderFor, type Ladder } from '../lib/fetchLadder';
import { statementVia } from '../lib/fetchPlan';
import { isLookupPage } from '../lib/providerDirectory';
import type { FetchCode } from '../lib/fetchOutcome';
import { nextBillExpected } from './nextFetch';

const DAY = 86_400_000;

export async function laddersFor(userId: string, accountIds?: string[]): Promise<Map<string, Ladder>> {
  const accounts = await db.utilityAccount.findMany({
    where: { property: { userId }, isActive: true, ...(accountIds ? { id: { in: accountIds } } : {}) },
    select: {
      id: true, providerName: true, usernameEnc: true, loginUrl: true, lookupCustomerId: true, syncEnabled: true, codeFrom: true, billingCadence: true, termMonths: true, escrowLoanId: true,
      statements: { where: { statementDate: { gte: new Date(Date.now() - 200 * DAY) } }, orderBy: { statementDate: 'desc' }, select: { statementDate: true, rawDataJson: true, sourceType: true } },
      fetchOutcomes: { where: { code: { not: 'CANCELLED' } }, orderBy: { at: 'desc' }, take: 6, select: { code: true, via: true, at: true } },
    },
  });
  const [devices, inboxes] = await Promise.all([
    db.connectorDevice.findMany({ where: { userId }, select: { lastSeenAt: true } }),
    db.gmailToken.count({ where: { userId } }),
  ]);
  const connector = { setUp: devices.length > 0, online: devices.some(d => d.lastSeenAt && d.lastSeenAt.getTime() > Date.now() - 90_000) };
  const out = new Map<string, Ladder>();
  for (const a of accounts) {
    if (a.escrowLoanId) continue; // paid from the mortgage escrow: nothing to fetch for payment
    const via = a.statements.map(s => statementVia({ rawDataJson: s.rawDataJson, sourceType: String(s.sourceType) }));
    const expected = await nextBillExpected(a.id, a.billingCadence, a.termMonths).catch(() => null);
    const overdueDays = expected?.on && expected.on.getTime() < Date.now() ? Math.floor((Date.now() - expected.on.getTime()) / DAY) : 0;
    out.set(a.id, ladderFor({
      provider: a.providerName,
      fetchable: a.syncEnabled && (!!a.usernameEnc || isLookupPage(a.loginUrl) || !!a.lookupCustomerId),
      outcomes: a.fetchOutcomes.map(o => ({ code: o.code as FetchCode, via: o.via, at: o.at })),
      connector, email: { connected: inboxes > 0, billsByEmail: via.filter(v => v === 'email').length },
      uploads: via.filter(v => v === 'upload').length, overdueDays, ownerCode: a.codeFrom === 'OWNER',
      fetchOff: !a.syncEnabled && (!!a.usernameEnc || isLookupPage(a.loginUrl) || !!a.lookupCustomerId),
    }));
  }
  return out;
}
