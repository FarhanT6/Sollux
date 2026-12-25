/**
 * Insurance paid through a premium finance company is insurance, not a loan. Add made the account of a premium
 * finance agreement a LOAN account ("a premium finance agreement is a loan"), so the policy's installments were
 * filed as a loan's bills, counted as debt service instead of insurance, and the account had no policy. Such
 * accounts are insurance accounts whose premium financing is kept with them (`loans.utilityAccountId`, shown as
 * how the premium is paid); this puts the ones made before back, once.
 */
import { db } from '../config/db';
import { PREMIUM_FINANCE_COMPANIES, fillPolicyFromFinance } from './pdfImportService';

/** A LOAN account that is a premium finance agreement: the finance company's name, or the loan an agreement set up. */
export function isPremiumFinanceAccount(a: { providerName: string; loan: { loanType: string; notes: string | null } | null }): boolean {
  return PREMIUM_FINANCE_COMPANIES.test(a.providerName)
    || (a.loan?.loanType === 'INSTALLMENT_PLAN' && /^premium finance agreement/i.test(a.loan.notes ?? ''));
}

export async function premiumFinanceAsInsurance(): Promise<{ moved: number; policies: number }> {
  const accounts = await db.utilityAccount.findMany({
    where: { category: 'LOAN' },
    select: { id: true, propertyId: true, providerName: true, isActive: true, loan: { select: { loanType: true, notes: true } }, insurancePolicy: { select: { id: true } } },
  });
  let moved = 0, policies = 0;
  for (const a of accounts.filter(isPremiumFinanceAccount)) {
    await db.utilityAccount.update({ where: { id: a.id }, data: { category: 'INSURANCE' } });
    if (a.loan) await db.loan.updateMany({ where: { utilityAccountId: a.id, loanType: { not: 'INSTALLMENT_PLAN' } }, data: { loanType: 'INSTALLMENT_PLAN' } });
    if (!a.insurancePolicy) {
      await db.insurancePolicy.create({
        data: { propertyId: a.propertyId, utilityAccountId: a.id, carrier: a.providerName, premiumAmount: 0, premiumFrequency: 'MONTHLY', isActive: a.isActive, accountRef: a.id, notes: 'Paid through premium financing' },
      });
      policies++;
    }
    await fillPolicyFromFinance(a.id).catch(() => {});
    moved++;
  }
  return { moved, policies };
}
