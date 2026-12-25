/**
 * A document uploaded on a property's Documents tab that is not a bill — an insurance policy's declarations, a
 * broker's signed proposal, a premium finance agreement — is read and put where Add would put it: the policy's
 * term, premium part by part, limits and the document itself on the account's policy, and what the term bills on
 * the account. The upload stays on the Documents tab, linked to the policy, so the file is listed once. Bills
 * uploaded there are left as they are (Add files bills). It went the other way only: Add put a policy on its
 * account but not on the property's Documents, and an upload there was a file and nothing more.
 */
import pdfParse from 'pdf-parse';
import { db } from '../config/db';
import { downloadDocument } from './s3Service';
import { parseBill, applyPolicyDocument } from './pdfImportService';
import { providersLookAlike } from './providerMatch';
import { withAiContext } from '../ai/meter';

export type FilingOutcome =
  | { outcome: 'policy'; accountId: string; provider: string; policyId: string | null; note: string }
  | { outcome: 'no-account'; note: string }
  | { outcome: 'bill' | 'other' | 'skipped'; note: string | null };

const INSURANCE_WORDS = /\bpolicy\b|premium|declarations?|insured|coverage|underwrit|premium\s+financ/i;

/** Worth reading: filed as insurance, or a PDF whose words are a policy's. A photo filed as something else is left. */
async function worthReading(buffer: Buffer, category: string): Promise<boolean> {
  if (category === 'INSURANCE') return true;
  if (buffer.subarray(0, 5).toString() !== '%PDF-') return false;
  try { return INSURANCE_WORDS.test((await pdfParse(buffer)).text.slice(0, 20000)); } catch { return false; }
}

/**
 * Read one uploaded document and, when it describes an insurance policy, put it on that policy's account on the
 * same property. Returns what was done, which is also kept on the document's notes.
 */
export async function fileUploadedDocument(userId: string, documentId: string, given?: Buffer, opts: { force?: boolean } = {}): Promise<FilingOutcome> {
  const doc = await db.document.findFirst({ where: { id: documentId, userId }, select: { id: true, propertyId: true, title: true, s3Key: true, category: true, notes: true, linkedType: true } });
  if (!doc?.propertyId) return { outcome: 'skipped', note: null };
  if (doc.linkedType && doc.linkedType !== 'InsurancePolicy') return { outcome: 'skipped', note: null };
  const buffer = given ?? await downloadDocument(doc.s3Key);
  if (!opts.force && !(await worthReading(buffer, doc.category))) return { outcome: 'skipped', note: null };

  const parsed = await withAiContext({ userId, source: 'documents' }, () => parseBill(buffer, doc.title || 'document.pdf', userId));
  const ex = parsed.extracted;
  const isPolicy = ex.documentKind === 'policy_document' || !!ex.premiumFinance;
  const keep = async (note: string, link?: { policyId: string | null }) => {
    await db.document.update({
      where: { id: doc.id },
      data: {
        notes: [doc.notes?.replace(/\s*Read:[^\n]*$/m, '').trim() || null, `Read: ${note}`].filter(Boolean).join('\n'),
        ...(link?.policyId ? { linkedType: 'InsurancePolicy', linkedId: link.policyId } : {}),
        ...(isPolicy && doc.category === 'OTHER' ? { category: 'INSURANCE' } : {}),
      },
    });
  };
  if (!isPolicy) {
    const kind: 'bill' | 'other' = ex.documentKind == null || ex.documentKind === 'bill' ? 'bill' : 'other';
    return { outcome: kind, note: null };
  }

  // Its account on this property: the one the importer matched, else the insurance account whose company or policy it names, else the only one.
  const accounts = await db.utilityAccount.findMany({
    where: { propertyId: doc.propertyId, category: 'INSURANCE' },
    select: { id: true, providerName: true, isActive: true, insurancePolicy: { select: { policyNumber: true } }, loan: { select: { lender: true } } },
    orderBy: { isActive: 'desc' },
  });
  const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');
  const number = digits(ex.insurance?.policyNumber);
  const names = [ex.providerName, ex.insurance?.carrier, ex.premiumFinance?.lender].filter((n): n is string => !!n);
  const account = accounts.find(a => a.id === parsed.match.utilityAccountId)
    ?? accounts.find(a => number.length >= 5 && digits(a.insurancePolicy?.policyNumber) === number)
    ?? accounts.find(a => names.some(n => providersLookAlike(a.providerName, n) || (a.loan?.lender && providersLookAlike(a.loan.lender, n))))
    ?? (accounts.filter(a => a.isActive).length === 1 ? accounts.find(a => a.isActive) : null)
    ?? null;
  const what = ex.premiumFinance ? 'a premium finance agreement' : `a${ex.insurance?.insuranceType ? ` ${ex.insurance.insuranceType.toLowerCase()}` : 'n insurance'} policy document${ex.insurance?.policyNumber ? ` (policy ${ex.insurance.policyNumber})` : ''}`;
  if (!account) {
    const note = `${what}${names[0] ? ` from ${names[0]}` : ''}. No insurance account on this property to put it on — add the account, or import it from Add and pick one.`;
    await keep(note);
    return { outcome: 'no-account', note };
  }
  // The upload is the policy's document: no second copy is stored.
  await applyPolicyDocument(account.id, ex, doc.s3Key);
  const policy = await db.insurancePolicy.findFirst({ where: { documentUrl: doc.s3Key }, select: { id: true } })
    ?? await db.insurancePolicy.findUnique({ where: { utilityAccountId: account.id }, select: { id: true } });
  const note = `${what}, put on ${account.providerName}${ex.premiumFinance ? "'s premium financing" : "'s policy"}.`;
  await keep(note, { policyId: policy?.id ?? null });
  return { outcome: 'policy', accountId: account.id, provider: account.providerName, policyId: policy?.id ?? null, note };
}
