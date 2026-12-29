import { db } from '../config/db';
import { getSignedDocumentUrl } from './s3Service';
import { repairStoredFile } from './repairUploads';
import { billMonthsFor } from './billMonths';
import { billMonthName } from '../lib/billMonths';
import {
  accountCategory, billMonth, dayName, dayOf, documentCategory, fileRef, isLink, monthName, parseRef, sortFiles,
  type FileCategory, type PropertyFile,
} from '../lib/propertyFiles';

/**
 * Every file Sollux holds for one property, wherever it was filed: the
 * documents uploaded or scanned for it, each tax year's bill, the PDFs of
 * its accounts' bills (utilities, insurance, HOA, loans, taxes) and their
 * shut-off notices, its leases and 3-day notices, receipts and invoices of
 * its expenses, its repairs' paperwork and photos, insurance policies,
 * citations and legal papers, the tax forms filed for it, and the property
 * manager's statements with lines for it. The Documents tab listed only the
 * uploaded ones, so a property with eight tax bills and years of statements
 * showed "No documents yet". The owner's personal bills kept on a property
 * are not the property's and are left out, as they are from its costs.
 */
export async function listPropertyFiles(userId: string, propertyId: string, stored?: Set<string>): Promise<PropertyFile[]> {
  const out: PropertyFile[] = [];
  const money = (v: unknown) => (v == null ? null : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  const join = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ') || null;

  const [accounts, leases, matters, loans] = await Promise.all([
    db.utilityAccount.findMany({ where: { propertyId, isPersonal: false }, select: { id: true, providerName: true, accountNumber: true, category: true } }),
    db.lease.findMany({
      where: { unit: { propertyId } },
      select: { id: true, documentUrl: true, startDate: true, createdAt: true, unit: { select: { unitLabel: true } },
        leaseTenants: { select: { isPrimary: true, tenant: { select: { fullName: true } } } } },
    }),
    db.legalMatter.findMany({ where: { userId, propertyId }, select: { id: true, title: true, documentUrl: true, filedDate: true, createdAt: true } }),
    db.loan.findMany({ where: { userId, propertyId }, select: { id: true } }),
  ]);
  // An account by its company and last 4 ("Sample Power ···4321"); the company alone names its bills.
  const last4 = (n: string | null) => (n ?? '').replace(/\D/g, '').slice(-4);
  const accountName = new Map(accounts.map(a => [a.id, `${a.providerName}${last4(a.accountNumber) ? ` ···${last4(a.accountNumber)}` : ''}`]));
  const company = new Map(accounts.map(a => [a.id, a.providerName]));
  const accountCat = new Map(accounts.map(a => [a.id, accountCategory(a.category)]));
  const accountIds = accounts.map(a => a.id);
  const leaseIds = leases.map(l => l.id);
  const who = (l: typeof leases[number]) => {
    const names = [...l.leaseTenants].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary)).map(t => t.tenant.fullName).filter(Boolean);
    return names.length ? names.join(', ') : l.unit?.unitLabel ? `Unit ${l.unit.unitLabel}` : 'the lease';
  };
  const leaseName = new Map(leases.map(l => [l.id, who(l)]));

  const [documents, taxes, taxDocs, statements, notices, rentNotices, expenses, improvements, requests, policies, compliance, managerStatements] = await Promise.all([
    // Uploaded or scanned for the property — and those attached to its leases or legal matters before they carried the property.
    db.document.findMany({
      where: { userId, OR: [{ propertyId }, ...(leaseIds.length ? [{ linkedType: 'Lease', linkedId: { in: leaseIds } }] : []),
        ...(matters.length ? [{ linkedType: 'LegalMatter', linkedId: { in: matters.map(m => m.id) } }] : [])] },
      select: { id: true, title: true, category: true, createdAt: true, pageCount: true, linkedType: true, linkedId: true, notes: true, s3Key: true },
    }),
    db.taxAssessment.findMany({ where: { propertyId, documentS3Key: { not: null } },
      select: { id: true, documentS3Key:true, taxYear: true, annualTaxAmount: true, installment1Due: true, lookedUpAt: true, sourceNote: true } }),
    db.taxDocument.findMany({ where: { userId, propertyId }, select: { id: true, taxYear: true, formType: true, issuerName: true, documents: true, createdAt: true } }),
    accountIds.length ? db.statement.findMany({
      where: { utilityAccountId: { in: accountIds }, pdfS3Key: { not: null } },
      select: { id: true, utilityAccountId: true, statementDate: true, dueDate: true, billingPeriodEnd: true, amountDue: true, pdfS3Key: true },
      orderBy: { statementDate: 'asc' },
    }) : [],
    accountIds.length ? db.serviceNotice.findMany({
      where: { userId, utilityAccountId: { in: accountIds }, pdfS3Key: { not: null } },
      select: { id: true, utilityAccountId: true, pdfS3Key:true, kind: true, noticeDate: true, cutoffDate: true, amountDemanded: true },
    }) : [],
    leaseIds.length ? db.rentNotice.findMany({ where: { leaseId: { in: leaseIds } }, select: { id: true, leaseId: true, noticeDate: true, totalDue: true } }) : [],
    db.expense.findMany({ where: { userId, propertyId, isPersonal: false, documentUrl: { not: null } },
      select: { id: true, vendor: true, description: true, amount: true, date: true, documentUrl: true } }),
    db.improvement.findMany({ where: { propertyId, documentUrl: { not: null } },
      select: { id: true, description: true, cost: true, completionDate: true, startDate: true, documentUrl: true } }),
    db.maintenanceRequest.findMany({ where: { propertyId }, select: { id: true, title: true, photoKeys: true, createdAt: true } }),
    db.insurancePolicy.findMany({ where: { propertyId, isPersonal: false, documentUrl: { not: null } },
      select: { id: true, carrier: true, policyNumber: true, effectiveDate: true, documentUrl: true } }),
    db.complianceItem.findMany({ where: { userId, propertyId }, select: { id: true, title: true, documents: true, issuedDate: true, createdAt: true } }),
    db.reconciliationStatement.findMany({ where: { userId, documentS3Key: { not: null } },
      select: { id: true, documentS3Key:true, statementDate: true, lineItems: true, profile: { select: { name: true, propertyId: true } } } }),
  ]);

  const loanIds = new Set(loans.map(l => l.id));
  for (const s of managerStatements) {
    const lines = (Array.isArray(s.lineItems) ? s.lineItems : []) as { propertyId?: string | null; targetId?: string | null; type?: string }[];
    const ours = s.profile?.propertyId === propertyId || lines.some(l => l.propertyId === propertyId
      || (l.type === 'RENT' && !!l.targetId && leaseIds.includes(l.targetId)) || (l.type === 'LOAN_PAYMENT' && !!l.targetId && loanIds.has(l.targetId)));
    if (!ours) continue;
    if(s.documentS3Key)stored?.add(s.documentS3Key);
    if(stored)continue;
    out.push({
      ref: fileRef('manager-statement', s.id), kind: 'manager-statement', category: 'OTHER', title: `Manager's statement · ${monthName(s.statementDate)}`,
      detail: s.profile?.name ?? null, date: dayOf(s.statementDate), group: s.profile?.name ? `${s.profile.name} statements` : null, tab: null, uploaded: false,
    });
  }
  if(stored){
    for(const d of documents)stored.add(d.s3Key);
    for(const d of [...taxes])if(d.documentS3Key)stored.add(d.documentS3Key);
    for(const d of [...notices,...statements])if(d.pdfS3Key)stored.add(d.pdfS3Key);
    for(const d of [...leases,...policies,...expenses,...improvements,...matters])if(d.documentUrl)stored.add(d.documentUrl);
    for(const items of [...taxDocs.map(t=>t.documents),...compliance.map(t=>t.documents),...requests.map(t=>t.photoKeys)]){
      if(Array.isArray(items))for(const obj of items){
        const key=typeof obj==='string'?obj:(obj as {key?:string}|null)?.key;
        if(key)stored.add(key);
      }
    }
    // Archive comparison needs only storage keys, never UI rows or bill history.
    return out;
  }
  // One file once: a policy's document uploaded here stands for the policy, and the installments a policy
  // document filed (each carrying its PDF) are that one document.
  const keys = new Set<string>(documents.map(d => d.s3Key));
  const policyByDoc = new Map(policies.filter(p => p.documentUrl && keys.has(p.documentUrl)).map(p => [p.documentUrl!, p]));
  for (const p of policies) if (p.documentUrl) keys.add(p.documentUrl);
  for (const d of documents) {
    const lease = d.linkedType === 'Lease' && d.linkedId ? leaseName.get(d.linkedId) : null;
    const policy = policyByDoc.get(d.s3Key);
    const matter = d.linkedType === 'LegalMatter' ? matters.find(m => m.id === d.linkedId)?.title : null;
    out.push({
      ref: fileRef('document', d.id), kind: 'document', category: documentCategory(d.category), title: d.title,
      detail: join(lease && `Lease: ${lease}`, matter && `Legal: ${matter}`, d.linkedType === 'TimelineEntry' && 'On the timeline', d.linkedType === 'PropertyTask' && 'Kept with a to-do', policy && `${policy.carrier} policy${policy.policyNumber ? ` ${policy.policyNumber}` : ''}`, d.pageCount > 1 && `${d.pageCount} pages`, d.notes),
      date: dayOf(d.createdAt), group: null, tab: d.linkedType === 'Lease' ? 'Tenants' : d.linkedType === 'LegalMatter' ? 'Legal' : d.linkedType === 'TimelineEntry' ? 'Timeline' : d.linkedType === 'PropertyTask' ? 'To do' : d.linkedType === 'InsurancePolicy' ? 'Bills' : null,
      uploaded: !d.linkedType || d.linkedType === 'InsurancePolicy',
      readable: !d.linkedType && !/(^|\n)Read:/.test(d.notes ?? ''),
    });
  }
  for (const t of taxes) {
    out.push({
      ref: fileRef('tax-bill', t.id), kind: 'tax-bill', category: 'TAX', title: `Property tax bill ${t.taxYear}`,
      detail: join(money(t.annualTaxAmount), t.sourceNote && `from ${t.sourceNote.replace(/\.$/, '')}`),
      date: dayOf(t.installment1Due ?? t.lookedUpAt), group: 'Property tax bills', tab: 'Tax', uploaded: false,
    });
  }
  for (const t of taxDocs) {
    ((Array.isArray(t.documents) ? t.documents : []) as { key?: string; name?: string }[]).forEach((f, n) => {
      if (!f?.key) return;
      out.push({
        ref: fileRef('tax-document', t.id, n), kind: 'tax-document', category: 'TAX', title: `${t.formType} ${t.taxYear}${t.issuerName ? ` · ${t.issuerName}` : ''}`,
        detail: f.name ?? null, date: dayOf(t.createdAt), group: 'Tax forms', tab: null, uploaded: false,
      });
    });
  }
  // Each bill's month: the month billed, two in one month told apart (services/billMonths.ts).
  const { of: monthOf } = await billMonthsFor([...new Set(statements.map(s => s.utilityAccountId))]);
  for (const s of statements) {
    if (s.pdfS3Key && keys.has(s.pdfS3Key)) continue;
    if (s.pdfS3Key) keys.add(s.pdfS3Key);
    const name = accountName.get(s.utilityAccountId) ?? 'Bill';
    out.push({
      ref: fileRef('statement', s.id), kind: 'statement', category: accountCat.get(s.utilityAccountId) ?? 'UTILITY',
      title: `${company.get(s.utilityAccountId) ?? 'Bill'} bill · ${monthOf.get(s.id)?.month ? billMonthName(monthOf.get(s.id)!.month, monthOf.get(s.id)!.nth) : billMonth(s)}`, detail: join(money(s.amountDue), s.dueDate && `due ${dayName(s.dueDate)}`),
      date: dayOf(s.statementDate), group: name, tab: 'Bills', uploaded: false,
    });
  }
  for (const n of notices) {
    const name = n.utilityAccountId ? accountName.get(n.utilityAccountId) ?? null : null;
    const what = n.kind === 'DISCONNECTION' ? 'Shut-off notice' : n.kind === 'CANCELLATION' ? 'Cancellation notice' : 'Past-due notice';
    out.push({
      ref: fileRef('service-notice', n.id), kind: 'service-notice', category: (n.utilityAccountId && accountCat.get(n.utilityAccountId)) || 'UTILITY',
      title: `${what}${n.utilityAccountId && company.get(n.utilityAccountId) ? ` · ${company.get(n.utilityAccountId)}` : ''}`, detail: join(money(n.amountDemanded), n.cutoffDate && `cut-off ${dayName(n.cutoffDate)}`),
      date: dayOf(n.noticeDate), group: name, tab: 'Bills', uploaded: false,
    });
  }
  for (const l of leases) {
    if (!l.documentUrl) continue;
    out.push({
      ref: fileRef('lease', l.id), kind: 'lease', category: 'LEASE', title: `Lease agreement · ${who(l)}`,
      detail: l.startDate ? `from ${dayName(l.startDate)}` : null, date: dayOf(l.startDate ?? l.createdAt), group: null, tab: 'Tenants', uploaded: false,
    });
  }
  for (const r of rentNotices) {
    out.push({
      ref: fileRef('rent-notice', r.id), kind: 'rent-notice', category: 'LEGAL', title: `3-day notice · ${leaseName.get(r.leaseId) ?? 'tenant'}`,
      detail: money(r.totalDue), date: dayOf(r.noticeDate), group: null, tab: 'Tenants', uploaded: false,
    });
  }
  for (const e of expenses) {
    out.push({
      ref: fileRef('expense', e.id), kind: 'expense', category: 'EXPENSE_RECEIPT', title: e.vendor || e.description || 'Expense',
      detail: join(money(e.amount), e.vendor && e.description), date: dayOf(e.date), group: null, tab: 'Expenses', uploaded: false,
    });
  }
  for (const i of improvements) {
    out.push({
      ref: fileRef('repair', i.id), kind: 'repair', category: 'MAINTENANCE', title: i.description,
      detail: money(i.cost), date: dayOf(i.completionDate ?? i.startDate), group: null, tab: 'Repairs', uploaded: false,
    });
  }
  for (const r of requests) {
    const keys = (Array.isArray(r.photoKeys) ? r.photoKeys : []) as unknown[];
    keys.forEach((k, n) => {
      if (typeof k !== 'string' || !k) return;
      out.push({
        ref: fileRef('repair-photo', r.id, n), kind: 'repair-photo', category: 'MAINTENANCE', title: `${r.title}${keys.length > 1 ? ` · photo ${n + 1}` : ' · photo'}`,
        detail: 'Repair request', date: dayOf(r.createdAt), group: null, tab: 'Repairs', uploaded: false,
      });
    });
  }
  for (const p of policies) {
    if (policyByDoc.has(p.documentUrl!)) continue;
    out.push({
      ref: fileRef('policy', p.id), kind: 'policy', category: 'INSURANCE', title: `${p.carrier} policy${p.policyNumber ? ` ${p.policyNumber}` : ''}`,
      detail: p.effectiveDate ? `from ${dayName(p.effectiveDate)}` : null, date: dayOf(p.effectiveDate), group: null, tab: 'Insurance', uploaded: false,
    });
  }
  for (const c of compliance) {
    ((Array.isArray(c.documents) ? c.documents : []) as { key?: string; name?: string }[]).forEach((f, n) => {
      if (!f?.key) return;
      out.push({
        ref: fileRef('compliance', c.id, n), kind: 'compliance', category: 'LEGAL', title: c.title,
        detail: f.name ?? null, date: dayOf(c.issuedDate ?? c.createdAt), group: null, tab: 'Legal', uploaded: false,
      });
    });
  }
  for (const m of matters) {
    if (!m.documentUrl) continue;
    out.push({
      ref: fileRef('legal', m.id), kind: 'legal', category: 'LEGAL', title: m.title, detail: 'Legal matter',
      date: dayOf(m.filedDate ?? m.createdAt), group: null, tab: 'Legal', uploaded: false,
    });
  }
  return sortFiles(out);
}

/** How many files are in each drawer. */
export function countByCategory(files: PropertyFile[]): Partial<Record<FileCategory, number>> {
  const out: Partial<Record<FileCategory, number>> = {};
  for (const f of files) out[f.category] = (out[f.category] ?? 0) + 1;
  return out;
}

export type OpenedFile = { url: string } | { notice: string } | null;

/**
 * A signed link to one of the property's files, or for a 3-day notice the
 * notice to draw (it is made when opened). The file is looked up again from
 * its ref, so only a file of this owner's property opens; a typed link is
 * handed back as it is.
 */
export async function openPropertyFile(userId: string, propertyId: string, ref: string): Promise<OpenedFile> {
  const r = parseRef(ref);
  if (!r) return null;
  const { kind, id, n } = r;
  const owned = await db.property.findFirst({ where: { id: propertyId, userId }, select: { id: true } });
  if (!owned) return null;
  // Uploads sent as a whole data URL (lease and uploaded documents) are put right first, as their own routes do.
  const sign = async (key: string | null | undefined, repair = false): Promise<OpenedFile> => {
    if (!key) return null;
    if (isLink(key)) return { url: key };
    if (repair) await repairStoredFile(key).catch(() => false);
    return { url: await getSignedDocumentUrl(key) };
  };
  const nth = (list: unknown, i: number | null) => {
    const arr = Array.isArray(list) ? list : [];
    const f = arr[i ?? 0] as { key?: string } | string | undefined;
    return typeof f === 'string' ? f : f?.key ?? null;
  };
  switch (kind) {
    case 'document': {
      const leaseIds = (await db.lease.findMany({ where: { unit: { propertyId } }, select: { id: true } })).map(l => l.id);
      const d = await db.document.findFirst({ where: { id, userId, OR: [{ propertyId }, { linkedType: 'Lease', linkedId: { in: leaseIds } },
        { linkedType: 'LegalMatter', linkedId: { in: (await db.legalMatter.findMany({ where: { userId, propertyId }, select: { id: true } })).map(m => m.id) } }] }, select: { s3Key: true } });
      return sign(d?.s3Key, !/^arc[a-f0-9]{64}$/.test(id));
    }
    case 'tax-bill':
      return sign((await db.taxAssessment.findFirst({ where: { id, propertyId }, select: { documentS3Key: true } }))?.documentS3Key);
    case 'tax-document':
      return sign(nth((await db.taxDocument.findFirst({ where: { id, userId, propertyId }, select: { documents: true } }))?.documents, n));
    case 'statement':
      return sign((await db.statement.findFirst({ where: { id, utilityAccount: { propertyId, isPersonal: false } }, select: { pdfS3Key: true } }))?.pdfS3Key);
    case 'service-notice': {
      const accountIds = (await db.utilityAccount.findMany({ where: { propertyId, isPersonal: false }, select: { id: true } })).map(a => a.id);
      return sign((await db.serviceNotice.findFirst({ where: { id, userId, utilityAccountId: { in: accountIds } }, select: { pdfS3Key: true } }))?.pdfS3Key);
    }
    case 'lease':
      return sign((await db.lease.findFirst({ where: { id, unit: { propertyId } }, select: { documentUrl: true } }))?.documentUrl, true);
    case 'rent-notice':
      return (await db.rentNotice.findFirst({ where: { id, lease: { unit: { propertyId } } }, select: { id: true } })) ? { notice: id } : null;
    case 'expense':
      return sign((await db.expense.findFirst({ where: { id, userId, propertyId }, select: { documentUrl: true } }))?.documentUrl);
    case 'repair':
      return sign((await db.improvement.findFirst({ where: { id, propertyId }, select: { documentUrl: true } }))?.documentUrl);
    case 'repair-photo':
      return sign(nth((await db.maintenanceRequest.findFirst({ where: { id, propertyId }, select: { photoKeys: true } }))?.photoKeys, n));
    case 'policy':
      return sign((await db.insurancePolicy.findFirst({ where: { id, propertyId }, select: { documentUrl: true } }))?.documentUrl);
    case 'compliance':
      return sign(nth((await db.complianceItem.findFirst({ where: { id, userId, propertyId }, select: { documents: true } }))?.documents, n));
    case 'legal':
      return sign((await db.legalMatter.findFirst({ where: { id, userId, propertyId }, select: { documentUrl: true } }))?.documentUrl);
    case 'manager-statement':
      return sign((await db.reconciliationStatement.findFirst({ where: { id, userId }, select: { documentS3Key: true } }))?.documentS3Key);
  }
  return null;
}
