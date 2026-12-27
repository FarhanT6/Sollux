import UrgentNotices from '../components/UrgentNotices';
import ExternalLink from '../components/ui/ExternalLink';
import CodeFromSelect from '../components/utility/CodeFromSelect';
import InsurerRecordsDialog from '../components/InsurerRecordsDialog';
import ProviderActivityDialog from '../components/utility/ProviderActivityDialog';
import AutopayDialog from '../components/utility/AutopayDialog';
import { FEE_LINE, FEE_KIND_IDS, FEE_KIND_LABELS, billOwnFees, paymentFees, feeKindPhrase, feesPaidParts, type FeeKind } from '../lib/feeKinds';
import { useCallback, useEffect, useState, useMemo, useRef } from 'react';
import PortalCodeBanner from '../components/utility/PortalCodeBanner';
import PaymentBreakdownLine from '../components/utility/PaymentBreakdownLine';
import { runningBalanceOwed, owedByBillWithMarks, openBalanceOf, addedFeeOf, addedFeeLabel, printedTotalOf, leftToMarkPaid, isStatementPaid, computeResolvedByFutureCheckpoint, computePaidMap, isEffectivelyPaid, isPriorStatementPaid, statementStatus, coveredByCredit, liveCarriedOf, newestIssued, isUpcoming, arrearsPaidSince, unlinkedPaidSince, paidSinceSplit, deferredOf, olderOpenBills, linkedTo } from '../lib/paidState';
import { bankAccountLabel } from '../lib/bankAccountLabel';
import { useParams, Link, useNavigate } from 'react-router-dom';
import {
  getUtility, syncUtility, cancelFetch, deleteUtility, updateUtility, getStatementDownloadUrl,
  getPaymentPlan, createPaymentPlan, updatePaymentPlan, deletePaymentPlan, planStillOn,
  upsertUtilityLoan, deleteUtilityLoan, patchStatement, createStatement, deleteStatement, markStatementUnpaid,
  revealUtilityAccountNumber, createPayment, createSplitPayment, updatePayment, deletePayment,
  getBankAccounts, getCostSettings, updateCostSettings, getLoans, getLoanPayments,
  getInsurancePolicies, updateInsurancePolicy, recheckAccount, openPropertyFile, type AccountRecheckResult,
} from '../api/client';
import api from '../api/client';
import { CADENCE_LABELS } from '../lib/cadence';
import { CATEGORY_LABELS, CATEGORY_COLORS, LOAN_TYPE_LABELS,
  UTILITY_PAYMENT_METHODS, PAYMENT_STATUS_LABELS, isCreditPayment } from '../types';
import type { BankAccount } from '../types';
import { Pill, Skeleton, EmptyState, LoadFailed } from '../components/ui';
import MoreMenu from '../components/ui/MoreMenu';
import { format, isAfter } from 'date-fns';
import { monthKey, fmtDate, yearOf, todayISO, billMonthLabel } from '../lib/date';
import { downPaymentDue, downPaymentToLog, cancelledDeferred, planInstallments, planProgress } from '../lib/planDownPayment';
import { projectLoanBalance } from '../lib/loanMath';
import LoanComponentsPanel from '../components/LoanComponentsPanel';
import BillPicker, { emptyBillPick, splitAllocations, type BillPickerValue } from '../components/payments/BillPicker';
import PaymentSourcePicker, { emptyNewCard, resolvePaymentSource, type NewCardForm } from '../components/payments/PaymentSourcePicker';
import { operatingCost } from '../lib/operatingCost';
import ChargeAnalyticsPanel from '../components/utility/ChargeAnalyticsPanel';
import { usePhone, CategoryGlyph } from '../ios';
import { describeApiError } from '../lib/apiError';
import { openUrl } from '../lib/native';
import PortalLogin from '../components/utility/PortalLogin';
import { toast } from '../lib/toast';
import UtilityAccountScreen from './phone/UtilityAccountScreen';
import { EditUtilityModal } from './PropertyDetailPage';
import { openFetched } from '../lib/native';
import { scrollIntoRoot } from '../lib/scrollIntoRoot';
import { useDataRefresh } from '../lib/dataChanged';
import { useSyncRun, syncRunLine } from '../lib/useSyncRun';
import FinancedOnBill from '../components/utility/FinancedOnBill';
import PaidBackLine from '../components/utility/PaidBackLine';
import PromisedCredits from '../components/utility/PromisedCredits';
import type { PromisedCreditT, AutopaySkip } from '../api/client';
import { autopaySkipWords, autopayCanForce } from '../lib/autopayWords';
import TodoList from '../components/todos/TodoList';
import Overlay from '../components/ui/Overlay';

// The name a bill goes by everywhere on this page: the period it covers, not
// the month it was issued in. Insurance and haulers bill in advance, so two
// consecutive bills can be issued in the same month — labelled by issue
// month, the September policy month and the August one both read "Aug 2026"
// and the payment form offered two identical choices. A bill covering more
// than one month is named by its span.
/**
 * A bill is named for the month it was billed — the August bill is the one dated in August, whatever month's service
 * it covers (two billed in one month told apart, lib/billMonths.ts). The service period is printed beneath the name.
 */
function periodLabel(s: any): string {
  return billMonthLabel(s);
}
function fmtMoney(v?: number | string | null) {
  if (v == null) return '—';
  const n = Number(v);
  return isNaN(n) ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
}

type Tab = 'statements' | 'payments' | 'fees' | 'charges';

// ── Payment Plan Modal ────────────────────────────────────────────────────────
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

function PaymentPlanModal({
  accountId, existing, onClose, onSave,
}: { accountId: string; existing: any | null; onClose: () => void; onSave: (p: any) => void }) {
  const [total, setTotal] = useState(existing ? String(existing.totalAmount) : '');
  const [monthly, setMonthly] = useState(existing ? String(existing.monthlyAmount) : '');
  const [fee, setFee] = useState(existing?.installmentFee != null ? String(existing.installmentFee) : '');
  const [down, setDown] = useState(existing?.downPayment != null ? String(existing.downPayment) : '');
  const [startDate, setStartDate] = useState(
    existing ? existing.startDate.slice(0, 10) : todayISO()
  );
  const [desc, setDesc] = useState(existing?.description || '');
  // When the down payment is due, and whether it is paid: an arrangement made before its down payment is paid
  // (SDG&E: "$120.00 Down Payment · Due: Jan 9") keeps it on the plan until a payment pays it.
  const [downDue, setDownDue] = useState<string>(existing?.downPaymentDue ? String(existing.downPaymentDue).slice(0, 10) : '');
  // Unticked until it is paid: a due date given to a plan entered before is given because it is not paid yet.
  const [downPaid, setDownPaid] = useState<boolean>(!!existing?.downPaymentPaidAt);
  // Installments already made before the plan was entered here.
  const [made, setMade] = useState(() => {
    if (!existing) return '';
    const m = Number(existing.monthlyAmount);
    const downOff = existing.downPaymentDue && !existing.downPaymentPaidAt ? 0 : Number(existing.downPayment ?? 0);
    const paid = Number(existing.totalAmount) - downOff - Number(existing.remainingBalance);
    return m > 0 && paid > 0 ? String(Math.round(paid / m)) : '';
  });
  // Where the leftover goes when the amount is not a whole number of installments (most providers put it on the last).
  const [remainderOn, setRemainderOn] = useState<string>(existing?.remainderOn ?? 'LAST');
  const [saving, setSaving] = useState(false);

  const totalNum = parseFloat(total) || 0;
  const monthlyNum = parseFloat(monthly) || 0;
  const feeNum = parseFloat(fee) || 0;
  const downNum = parseFloat(down) || 0;
  const madeNum = parseInt(made, 10) || 0;
  const financed = Math.max(0, totalNum - downNum);
  const months = monthlyNum > 0 ? Math.round((financed / monthlyNum) * 100) / 100 : null;
  // A down payment due on a date and not ticked paid is still owed on the plan.
  const downOwed = downNum > 0 && !!downDue && !downPaid;
  const schedule = planInstallments({ totalAmount: totalNum, downPayment: downNum, monthlyAmount: monthlyNum, remainderOn });
  const whole = monthlyNum > 0 ? Math.floor((financed + 0.005) / monthlyNum) : 0;
  const leftover = monthlyNum > 0 ? Math.round((financed - whole * monthlyNum) * 100) / 100 : 0;
  const remaining = Math.max(0, financed - schedule.slice(0, madeNum).reduce((t, a) => t + a, 0) + (downOwed ? downNum : 0));

  async function handleSave() {
    if (!total || !monthly) return;
    setSaving(true);
    try {
      const plan = await createPaymentPlan(accountId, {
        totalAmount: totalNum,
        monthlyAmount: monthlyNum,
        installmentFee: feeNum > 0 ? feeNum : null,
        downPayment: downNum > 0 ? downNum : null,
        downPaymentDue: downNum > 0 && downDue ? downDue : null,
        downPaymentPaid: downNum > 0 && downDue ? downPaid : undefined,
        startDate,
        description: desc || undefined,
        installmentsMade: madeNum > 0 ? madeNum : undefined,
        remainderOn: leftover > 0.005 ? remainderOn : null,
      });
      onSave(plan);
      onClose();
    } catch { setSaving(false); }
  }

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
      <div className="rounded-2xl p-6 w-96 space-y-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.1)' }}>
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-white">Payment Plan</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-white text-lg">×</button>
        </div>
        <p className="text-xs text-gray-400">Track a payment arrangement where a fixed monthly installment reduces a total arrears balance.</p>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-400 block mb-1">Total arrears / plan amount ($)</label>
              <input type="number" value={total} onChange={e => setTotal(e.target.value)}
                className="w-full rounded-lg px-3 py-2 text-sm text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500" placeholder="e.g. 2000" />
            </div>
            <div>
              <label className="text-xs text-gray-400 block mb-1">Down payment ($)</label>
              <input type="number" value={down} onChange={e => setDown(e.target.value)}
                className="w-full rounded-lg px-3 py-2 text-sm text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500" placeholder="0" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-400 block mb-1">Monthly installment ($)</label>
              <input type="number" value={monthly} onChange={e => setMonthly(e.target.value)}
                className="w-full rounded-lg px-3 py-2 text-sm text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500" placeholder="e.g. 627.33" />
            </div>
            <div>
              <label className="text-xs text-gray-400 block mb-1">Fee per installment ($)</label>
              <input type="number" value={fee} onChange={e => setFee(e.target.value)}
                className="w-full rounded-lg px-3 py-2 text-sm text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500" placeholder="e.g. 30" />
            </div>
          </div>
          <p className="text-xs text-gray-500">
            Only the installment comes off the balance; the fee is paid on top each month.
            {months != null && monthlyNum > 0 && financed > 0 && (
              <> {downNum > 0 ? `${fmtMoney(totalNum)} − ${fmtMoney(downNum)} down = ${fmtMoney(financed)}; ` : ''}{fmtMoney(financed)} ÷ {fmtMoney(monthlyNum)} = {Number.isInteger(months) ? months : months.toFixed(2)} months
                {feeNum > 0 ? ` · ${fmtMoney(monthlyNum + feeNum)} paid each month` : ''}.</>
            )}
          </p>
          {/* Not a whole number of installments: where the provider puts what is left over. */}
          {leftover > 0.005 && whole > 0 && (
            <div className="rounded-lg p-2.5 space-y-1.5" style={{ background: 'rgba(245,166,35,0.06)', border: '1px solid rgba(245,166,35,0.18)' }}>
              <label className="text-xs text-gray-300 block">The {fmtMoney(leftover)} left over goes on</label>
              <div className="flex flex-wrap items-center gap-2">
                <select value={/^\d+$/.test(remainderOn) ? 'N' : remainderOn} onChange={e => setRemainderOn(e.target.value === 'N' ? String(Math.min(whole, 2)) : e.target.value)}
                  className="rounded-lg px-2 py-1.5 text-xs text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500">
                  <option value="LAST">the last installment</option>
                  <option value="FIRST">the first installment</option>
                  <option value="N">installment number…</option>
                  <option value="OWN">an installment of its own</option>
                </select>
                {/^\d+$/.test(remainderOn) && (
                  <input type="number" min={1} max={whole} value={remainderOn} onChange={e => setRemainderOn(String(Math.min(whole, Math.max(1, parseInt(e.target.value, 10) || 1))))}
                    className="w-16 rounded-lg px-2 py-1.5 text-xs text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500" />
                )}
              </div>
              <p className="text-[11px] text-gray-400">
                {schedule.length} installments: {remainderOn === 'OWN'
                  ? `${whole} × ${fmtMoney(monthlyNum)} and ${fmtMoney(leftover)}`
                  : `${schedule.length - 1} × ${fmtMoney(monthlyNum)} and ${fmtMoney(monthlyNum + leftover)} as the ${ordinal(schedule.findIndex(a => Math.abs(a - monthlyNum) > 0.005) + 1)}`}.
              </p>
            </div>
          )}
          {downNum > 0 && (
            <div className="grid grid-cols-2 gap-3 items-end">
              <div>
                <label className="text-xs text-gray-400 block mb-1">Down payment due</label>
                <input type="date" value={downDue} onChange={e => setDownDue(e.target.value)}
                  className="w-full rounded-lg px-3 py-2 text-sm text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500" />
              </div>
              <label className="flex items-center gap-2 text-xs text-gray-300 pb-2.5">
                <input type="checkbox" checked={downPaid || !downDue} disabled={!downDue} onChange={e => setDownPaid(e.target.checked)} className="accent-amber-500" />
                Already paid
              </label>
              <p className="col-span-2 text-xs text-gray-500 -mt-1">
                {downOwed
                  ? `Not paid yet: the ${fmtMoney(downNum)} stays on the plan and is what it asks for${downDue ? ` by ${fmtDate(downDue, 'MMM d')}` : ''}. Log it as a payment when you pay it and it comes off the plan.`
                  : downDue ? 'Paid: off the plan from the start.' : 'No due date: taken as paid when the plan was made. Give its due date if you have not paid it yet.'}
              </p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-400 block mb-1">Plan start</label>
              <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)}
                className="w-full rounded-lg px-3 py-2 text-sm text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500" />
              <p className="text-[11px] text-gray-600 mt-1">The day the arrangement was set up</p>
            </div>
            <div>
              <label className="text-xs text-gray-400 block mb-1">Installments already made</label>
              <input type="number" min={0} value={made} onChange={e => setMade(e.target.value)}
                className="w-full rounded-lg px-3 py-2 text-sm text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500" placeholder="0" />
            </div>
          </div>
          {(madeNum > 0 && monthlyNum > 0) || downOwed ? (
            <p className="text-xs text-gray-500">Left on the plan{madeNum > 0 ? ` after ${madeNum} installment${madeNum === 1 ? '' : 's'}` : ''}: <span className="text-white">{fmtMoney(remaining)}</span>{downOwed ? ` (${fmtMoney(downNum)} down payment included)` : ''}</p>
          ) : null}
          <div>
            <label className="text-xs text-gray-400 block mb-1">Description (optional)</label>
            <input type="text" value={desc} onChange={e => setDesc(e.target.value)}
              className="w-full rounded-lg px-3 py-2 text-sm text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500" placeholder="e.g. COVID arrears payment plan" />
          </div>
        </div>
        <div className="flex gap-2 pt-1">
          <button onClick={onClose} className="flex-1 py-2 rounded-lg text-sm text-gray-400 hover:text-white" style={{ background: 'rgba(255,255,255,0.06)' }}>Cancel</button>
          <button onClick={handleSave} disabled={saving || !total || !monthly}
            className="flex-1 py-2 rounded-lg text-sm font-medium text-black bg-amber-500 disabled:opacity-50">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

// ── Loan Card ────────────────────────────────────────────────────────────────

function LoanModal({ accountId, existing, arrears, onClose, onSave }: {
  accountId: string; existing: any | null; arrears?: number | null; onClose: () => void; onSave: (l: any) => void;
}) {
  const [lender,          setLender]          = useState(existing?.lender || '');
  const [loanType,        setLoanType]        = useState(existing?.loanType || 'OTHER');
  const [interestRate,    setInterestRate]    = useState(existing?.interestRate != null ? String(existing.interestRate) : '');
  const [originalAmount,  setOriginalAmount]  = useState(existing?.originalAmount != null ? String(existing.originalAmount) : '');
  const [downPayment,     setDownPayment]     = useState(existing?.downPayment != null ? String(existing.downPayment) : '');
  const [monthlyPayment,  setMonthlyPayment]  = useState(existing?.monthlyPayment != null ? String(existing.monthlyPayment) : '');
  const [currentBalance,  setCurrentBalance]  = useState(existing?.currentBalance != null ? String(existing.currentBalance) : '');
  const [originationDate, setOriginationDate] = useState(existing?.originationDate ? existing.originationDate.slice(0, 10) : '');
  const [maturityDate,    setMaturityDate]    = useState(existing?.maturityDate    ? existing.maturityDate.slice(0, 10)    : '');
  const [accountLast4,    setAccountLast4]    = useState(existing?.accountLast4 || '');
  const [notes,           setNotes]           = useState(existing?.notes || '');
  const [saving,          setSaving]          = useState(false);

  function autoCalcBalance() {
    const balance = projectLoanBalance({ originalAmount, downPayment, interestRate, monthlyPayment, originationDate, arrears });
    if (balance != null) setCurrentBalance(String(balance));
  }

  async function handleSave() {
    if (!lender) return;
    setSaving(true);
    try {
      const result = await upsertUtilityLoan(accountId, {
        lender, loanType,
        interestRate:    interestRate    ? parseFloat(interestRate)    : null,
        originalAmount:  originalAmount  ? parseFloat(originalAmount)  : null,
        downPayment:     downPayment     ? parseFloat(downPayment)     : null,
        monthlyPayment:  monthlyPayment  ? parseFloat(monthlyPayment)  : null,
        currentBalance:  currentBalance  ? parseFloat(currentBalance)  : null,
        originationDate: originationDate || null,
        maturityDate:    maturityDate    || null,
        accountLast4:    accountLast4    || null,
        notes:           notes           || null,
      });
      onSave(result);
      onClose();
    } catch { setSaving(false); }
  }

  const inputCls = 'w-full rounded-lg px-3 py-2 text-sm text-white bg-black/30 border border-white/10 focus:outline-none focus:border-amber-500';
  const labelCls = 'text-xs text-gray-400 block mb-1';

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 overflow-y-auto py-8">
      <div className="rounded-2xl p-6 w-full max-w-md space-y-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.1)' }}>
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-white">Loan Details</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-white text-lg">×</button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2">
            <label className={labelCls}>Lender / servicer *</label>
            <input value={lender} onChange={e => setLender(e.target.value)} className={inputCls} placeholder="e.g. Westlake Portfolio Mgmt" />
          </div>
          <div>
            <label className={labelCls}>Loan type</label>
            <select value={loanType} onChange={e => setLoanType(e.target.value)} className={inputCls}>
              {Object.entries(LOAN_TYPE_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          <div>
            <label className={labelCls}>Account last 4</label>
            <input value={accountLast4} onChange={e => setAccountLast4(e.target.value.slice(-4))} className={inputCls} placeholder="9823" maxLength={4} />
          </div>
          <div>
            <label className={labelCls}>Interest rate (%)</label>
            <input type="number" step="0.001" value={interestRate} onChange={e => setInterestRate(e.target.value)} className={inputCls} placeholder="e.g. 6.5" />
          </div>
          <div>
            <label className={labelCls}>Monthly payment ($)</label>
            <input type="number" step="0.01" value={monthlyPayment} onChange={e => setMonthlyPayment(e.target.value)} className={inputCls} placeholder="e.g. 722.49" />
          </div>
          <div>
            <label className={labelCls}>Original loan amount ($)</label>
            <input type="number" step="0.01" value={originalAmount} onChange={e => setOriginalAmount(e.target.value)} className={inputCls} placeholder="e.g. 50000" />
          </div>
          <div>
            <label className={labelCls}>Down payment ($)</label>
            <input type="number" step="0.01" value={downPayment} onChange={e => setDownPayment(e.target.value)} className={inputCls} placeholder="0" />
            {parseFloat(originalAmount) > 0 && parseFloat(downPayment) > 0 && (
              <p className="text-xs text-gray-600 mt-1">Financed: {fmtMoney(parseFloat(originalAmount) - parseFloat(downPayment))}</p>
            )}
          </div>
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className={labelCls} style={{ marginBottom: 0 }}>Current balance ($)</label>
              <button type="button" onClick={autoCalcBalance} className="text-xs text-amber-400 hover:text-amber-300 transition-colors">⟳ Auto-calc</button>
            </div>
            <input type="number" step="0.01" value={currentBalance} onChange={e => setCurrentBalance(e.target.value)} className={inputCls} placeholder="e.g. 42000" />
          </div>
          <div>
            <label className={labelCls}>Origination date</label>
            <input type="date" value={originationDate} onChange={e => setOriginationDate(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Maturity date</label>
            <input type="date" value={maturityDate} onChange={e => setMaturityDate(e.target.value)} className={inputCls} />
          </div>
          <div className="col-span-2">
            <label className={labelCls}>Notes (optional)</label>
            <input value={notes} onChange={e => setNotes(e.target.value)} className={inputCls} placeholder="Solar loan, car financing, etc." />
          </div>
        </div>
        <div className="flex gap-2 pt-1">
          <button onClick={onClose} className="flex-1 py-2 rounded-lg text-sm text-gray-400 hover:text-white" style={{ background: 'rgba(255,255,255,0.06)' }}>Cancel</button>
          <button onClick={handleSave} disabled={saving || !lender}
            className="flex-1 py-2 rounded-lg text-sm font-medium text-black bg-amber-500 disabled:opacity-50">
            {saving ? 'Saving...' : 'Save'}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

function LoanCard({ loan, accountId, arrears, onUpdate, onDelete, insurance }: {
  loan: any; accountId: string; arrears?: number | null; onUpdate: (l: any) => void; onDelete: () => void;
  /** On an insurance account it is the premium finance agreement that pays the policy: how the premium is paid, not a loan of the owner's. */
  insurance?: boolean;
}) {
  const [showEdit, setShowEdit] = useState(false);
  const [removing, setRemoving] = useState(false);

  const monthlyPayment  = loan.monthlyPayment  != null ? Number(loan.monthlyPayment)  : null;
  const originalAmount  = loan.originalAmount  != null ? Number(loan.originalAmount)  : null;
  const downPayment     = loan.downPayment     != null ? Number(loan.downPayment)     : null;
  const currentBalance  = loan.currentBalance  != null ? Number(loan.currentBalance)  : null;
  const interestRate    = loan.interestRate    != null ? Number(loan.interestRate)    : null;
  const originationDate = loan.originationDate ? new Date(loan.originationDate) : null;
  const maturityDate    = loan.maturityDate    ? new Date(loan.maturityDate)    : null;

  // Estimate terms remaining from current balance and monthly payment
  let termsRemaining: number | null = null;
  if (currentBalance != null && monthlyPayment != null && monthlyPayment > 0 && interestRate != null && interestRate > 0) {
    const r = interestRate / 100 / 12;
    termsRemaining = Math.ceil(Math.log(monthlyPayment / (monthlyPayment - r * currentBalance)) / Math.log(1 + r));
  } else if (currentBalance != null && monthlyPayment != null && monthlyPayment > 0) {
    termsRemaining = Math.ceil(currentBalance / monthlyPayment);
  }

  const paidOff = originalAmount != null && currentBalance != null ? originalAmount - currentBalance : null;
  const pct     = originalAmount != null && paidOff != null && originalAmount > 0
    ? Math.min(100, (paidOff / originalAmount) * 100) : null;

  // A premium finance agreement's own terms, from its notes ("finance charge $97.80 over the term").
  const financeCharge = insurance ? Number(String(loan.notes ?? '').match(/finance charge \$([\d,]+(?:\.\d{2})?)/i)?.[1]?.replace(/,/g, '') ?? NaN) : NaN;

  async function handleRemove() {
    if (!confirm(insurance ? 'Unlink this premium financing from the account?' : 'Unlink this loan from the account?')) return;
    setRemoving(true);
    try { await deleteUtilityLoan(accountId); onDelete(); } finally { setRemoving(false); }
  }

  return (
    <>
      {showEdit && <LoanModal accountId={accountId} existing={loan} arrears={arrears} onClose={() => setShowEdit(false)} onSave={onUpdate} />}
      <div className="rounded-xl px-5 py-4 mb-4" style={{ background: '#1e1e1e', border: '1px solid rgba(99,102,241,0.3)' }}>
        <div className="flex items-start justify-between mb-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-white">{loan.lender}</span>
              <span className="text-xs px-1.5 py-0.5 rounded" style={{ background: 'rgba(99,102,241,0.15)', color: '#a5b4fc' }}>
                {insurance ? 'Premium financing' : LOAN_TYPE_LABELS[loan.loanType] || loan.loanType}
              </span>
            </div>
            {loan.accountLast4 && <p className="text-xs text-gray-500 mt-0.5">{insurance ? 'Agreement ' : ''}····{loan.accountLast4}</p>}
            {insurance && <p className="text-xs text-gray-500 mt-0.5">Pays the policy's premium in monthly installments — the installments are this account's bills, counted as insurance.</p>}
          </div>
          <div className="flex gap-2">
            {loan.id && (
              <Link to={`/loans/${loan.id}`} className="text-xs text-indigo-400 hover:text-indigo-300 px-2 py-1 rounded transition-colors" style={{ background: 'rgba(99,102,241,0.08)' }}>
                {insurance ? 'Payments →' : 'Full details →'}
              </Link>
            )}
            <button onClick={() => setShowEdit(true)} className="text-xs text-gray-500 hover:text-white px-2 py-1 rounded" style={{ background: 'rgba(255,255,255,0.06)' }}>Edit</button>
            <button onClick={handleRemove} disabled={removing} className="text-xs text-red-400 hover:text-red-300 px-2 py-1 rounded" style={{ background: 'rgba(255,0,0,0.08)' }}>{insurance ? 'Unlink' : 'Remove'}</button>
          </div>
        </div>

        {/* Payoff progress bar */}
        {pct != null && (
          <div className="mb-3">
            <div className="flex justify-between text-xs text-gray-400 mb-1">
              <span>Paid off: {fmtMoney(paidOff)}</span>
              <span>Remaining: <span className="text-indigo-300 font-medium">{fmtMoney(currentBalance)}</span></span>
            </div>
            <div className="h-2 rounded-full overflow-hidden" style={{ background: 'rgba(255,255,255,0.08)' }}>
              <div className="h-full rounded-full transition-all duration-500" style={{ width: `${pct}%`, background: 'linear-gradient(90deg,#6366f1,#a5b4fc)' }} />
            </div>
            <div className="flex justify-between text-xs text-gray-600 mt-1">
              <span>{pct.toFixed(1)}% paid off</span>
              {originalAmount != null && <span>of {fmtMoney(originalAmount)}{insurance ? ' in premiums' : ''}</span>}
            </div>
          </div>
        )}

        {/* Key stats */}
        <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs">
          {interestRate    != null && <div><span className="text-gray-500">{insurance ? 'APR' : 'Interest rate'}: </span><span className="text-white font-medium">{interestRate.toFixed(insurance ? 2 : 3)}%</span></div>}
          {Number.isFinite(financeCharge) && <div><span className="text-gray-500">Finance charge: </span><span className="text-white font-medium">{fmtMoney(financeCharge)}</span><span className="text-gray-600"> over the agreement</span></div>}
          {monthlyPayment  != null && <div><span className="text-gray-500">Monthly payment: </span><span className="text-white font-medium">{fmtMoney(monthlyPayment)}</span></div>}
          {downPayment     != null && downPayment > 0 && <div><span className="text-gray-500">Down payment: </span><span className="text-white font-medium">{fmtMoney(downPayment)}</span>{originalAmount != null && <span className="text-gray-600"> · {fmtMoney(originalAmount - downPayment)} financed</span>}</div>}
          {termsRemaining  != null && <div><span className="text-gray-500">{insurance ? 'Payments left' : 'Terms remaining'}: </span><span className="text-white font-medium">~{termsRemaining}{insurance ? '' : ' mo'}</span></div>}
          {maturityDate    != null && <div><span className="text-gray-500">{insurance ? 'Last payment' : 'Maturity'}: </span><span className="text-white font-medium">{format(maturityDate, 'MMM yyyy')}</span></div>}
          {originationDate != null && <div><span className="text-gray-500">{insurance ? 'Agreement made' : 'Originated'}: </span><span className="text-gray-300">{format(originationDate, 'MMM d, yyyy')}</span></div>}
        </div>
        {loan.notes && !insurance && <p className="text-xs text-gray-500 mt-2 italic">{loan.notes}</p>}
        {loan.id && !insurance && <LoanComponentsPanel loan={loan} onChange={onUpdate} compact />}
      </div>
    </>
  );
}

// ── Escrow ───────────────────────────────────────────────────────────────────
// Home insurance or property tax the lender pays out of the mortgage escrow.
// Setting it marks every bill on the account paid (present and future) and
// takes the account out of what is owed and what the property costs, since
// the mortgage payment already carries the money.
function EscrowControl({ account, onChange, onReload }: {
  account: any; onChange: (patch: Record<string, unknown>) => void; onReload: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [loans, setLoans] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open || loans.length) return;
    getLoans({ propertyId: account.propertyId, isActive: true }).then(ls => setLoans(ls.filter(l => !l.isPersonal && l.id !== account.loan?.id))).catch(() => {});
  }, [open, loans.length, account.propertyId, account.loan?.id]);

  async function apply(escrowLoanId: string | null) {
    setSaving(true);
    try {
      await updateUtility(account.id, { escrowLoanId } as any);
      const lender = loans.find(l => l.id === escrowLoanId) ?? null;
      onChange({ escrowLoanId, escrowLoan: lender ? { id: lender.id, lender: lender.lender, escrowAmount: lender.escrowAmount } : null });
      setOpen(false);
      await onReload();
    } catch { alert('Could not update the escrow setting.'); }
    finally { setSaving(false); }
  }

  const on = !!account.escrowLoanId;
  return (
    <span className="relative">
      <button onClick={() => setOpen(v => !v)} disabled={saving}
        title={on ? `Paid by ${account.escrowLoan?.lender ?? 'the lender'} out of the mortgage escrow. Click to change.` : 'Paid by the lender out of the mortgage escrow?'}
        className={`text-xs px-1.5 py-0.5 rounded-full border transition-colors ${on ? 'text-emerald-400 border-emerald-500/40 bg-emerald-500/10' : 'text-gray-600 border-white/10 hover:text-gray-400'}`}>
        {on ? `Escrow · ${account.escrowLoan?.lender ?? 'lender'}` : 'Paid via escrow?'}
      </button>
      {open && (
        <div className="absolute left-0 top-7 z-20 w-72 rounded-xl p-3 shadow-xl space-y-2" style={{ background: '#252525', border: '1px solid rgba(255,255,255,0.1)' }}>
          <p className="text-xs text-gray-400">Which mortgage pays this from escrow?</p>
          {loans.length === 0 ? (
            <p className="text-xs text-amber-400">No loan on this property yet — add the mortgage under Portfolio → Loans first.</p>
          ) : loans.map(l => (
            <button key={l.id} onClick={() => apply(l.id)} disabled={saving}
              className={`w-full text-left text-xs px-2 py-1.5 rounded-lg transition-colors ${account.escrowLoanId === l.id ? 'bg-emerald-500/10 text-emerald-300' : 'text-gray-300 hover:bg-white/5'}`}>
              {l.lender}{l.accountLast4 ? ` ····${l.accountLast4}` : ''}{l.escrowAmount ? <span className="text-gray-500"> · escrow {fmtMoney(Number(l.escrowAmount))}/mo</span> : null}
            </button>
          ))}
          <p className="text-xs text-gray-600">Bills here will read as paid and be left out of what is owed and what the property costs — the mortgage payment already carries them.</p>
          <div className="flex justify-between pt-1">
            {on ? <button onClick={() => apply(null)} disabled={saving} className="text-xs text-red-400 hover:text-red-300">Not paid via escrow</button> : <span />}
            <button onClick={() => setOpen(false)} className="text-xs text-gray-500 hover:text-gray-300">Close</button>
          </div>
        </div>
      )}
    </span>
  );
}

// ── Escrow funding ───────────────────────────────────────────────────────────
// The lender pays the carrier the whole premium at renewal; the owner funds
// it a payment at a time inside the mortgage. This is the premium being paid
// down that way: how much each mortgage payment carries toward it, how many
// have gone in since the term began, and what is still to be funded.
function EscrowFunding({ account, policy, onAccountChange }: {
  account: any; policy: any; onAccountChange: (patch: Record<string, unknown>) => void;
}) {
  const [loanPayments, setLoanPayments] = useState<any[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!account.escrowLoanId) return;
    getLoanPayments(account.escrowLoanId).then(setLoanPayments).catch(() => setLoanPayments([]));
  }, [account.escrowLoanId]);

  const premium = policy.termPremium != null ? Number(policy.termPremium) : (policy.premiumAmount != null ? Number(policy.premiumAmount) : null);
  const start = policy.effectiveDate ? new Date(policy.effectiveDate) : null;
  const end = policy.expirationDate ? new Date(policy.expirationDate) : null;
  const termMonths = start && end ? Math.max(1, Math.round((end.getTime() - start.getTime()) / (30.44 * 86400000))) : 12;
  const suggested = premium != null ? Number((premium / termMonths).toFixed(2)) : null;
  const perPayment = account.escrowMonthlyAmount != null ? Number(account.escrowMonthlyAmount) : suggested;

  // Mortgage payments that have gone in since the term began. Escrow for a
  // term is collected in the year leading up to it, so the count also
  // accepts the twelve months before the term when none fall inside it.
  const paid = (loanPayments ?? []).filter(p => p.status !== 'UNPAID' && p.status !== 'PAST_DUE');
  const since = start ? new Date(start.getFullYear(), start.getMonth() - termMonths, start.getDate()) : null;
  const inTerm = start ? paid.filter(p => new Date(p.date) >= start) : [];
  const counted = inTerm.length > 0 ? inTerm : (since ? paid.filter(p => new Date(p.date) >= since) : paid);
  const logged = counted.length;
  // With no mortgage payments logged, fall back to the months elapsed.
  const elapsed = start ? Math.max(0, Math.min(termMonths, Math.floor((Date.now() - start.getTime()) / (30.44 * 86400000)) + 1)) : 0;
  const usingElapsed = loanPayments != null && logged === 0;
  const n = Math.min(termMonths, usingElapsed ? elapsed : logged);
  const funded = perPayment != null ? Math.min(premium ?? Infinity, Number((n * perPayment).toFixed(2))) : null;
  const remaining = premium != null && funded != null ? Math.max(0, Number((premium - funded).toFixed(2))) : null;
  const pct = premium && funded != null ? Math.min(100, (funded / premium) * 100) : 0;

  async function save() {
    const v = draft.trim() === '' ? null : parseFloat(draft);
    if (v != null && !(v >= 0)) return;
    setSaving(true);
    try {
      await updateUtility(account.id, { escrowMonthlyAmount: v } as any);
      onAccountChange({ escrowMonthlyAmount: v });
      setEditing(false);
    } catch { alert('Could not save the escrow amount.'); }
    finally { setSaving(false); }
  }

  return (
    <div className="mt-3 pt-3" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
      <div className="flex items-center justify-between mb-1">
        <p className="text-xs text-gray-400">
          Funded through escrow · {account.escrowLoan?.lender ?? 'the lender'} pays the carrier; each mortgage payment carries
          {' '}
          {editing ? (
            <span className="inline-flex items-center gap-1">
              $<input type="number" step="0.01" value={draft} onChange={e => setDraft(e.target.value)} className="input-dark text-xs w-24 py-0.5" placeholder={suggested != null ? suggested.toFixed(2) : '0.00'} />
              <button onClick={save} disabled={saving} className="text-amber-400 hover:text-amber-300">Save</button>
              <button onClick={() => setEditing(false)} className="text-gray-500 hover:text-gray-300">Cancel</button>
            </span>
          ) : (
            <button onClick={() => { setDraft(perPayment != null ? String(perPayment) : ''); setEditing(true); }}
              className="text-white hover:text-amber-300" title="Set how much of each mortgage payment goes toward this policy (from the lender's escrow analysis)">
              {perPayment != null ? fmtMoney(perPayment) : 'an amount not yet set'}
              {account.escrowMonthlyAmount == null && suggested != null ? <span className="text-gray-500"> (premium ÷ {termMonths}, click to set)</span> : null}
            </button>
          )}
          {' '}toward it.
        </p>
      </div>
      {premium != null && funded != null ? (
        <>
          <div className="flex justify-between text-xs text-gray-400 mb-1">
            <span>Funded: <span className="text-white">{fmtMoney(funded)}</span> · {n} of {termMonths} payments{usingElapsed ? ' (by months elapsed — no mortgage payments logged)' : ''}</span>
            <span>Remaining: <span className="text-amber-300 font-medium">{fmtMoney(remaining ?? 0)}</span> of {fmtMoney(premium)}</span>
          </div>
          <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'rgba(255,255,255,0.08)' }}>
            <div className="h-full rounded-full" style={{ width: `${pct}%`, background: 'linear-gradient(90deg,#10b981,#6ee7b7)' }} />
          </div>
        </>
      ) : (
        <p className="text-xs text-gray-600">Add the term premium to the policy to see it being funded.</p>
      )}
    </div>
  );
}

// ── Payment Plan Card ─────────────────────────────────────────────────────────
/** The signs that the provider cancelled the arrangement (backend lib/planCheck.ts, `planCheck` on the account). */
type PlanCheckView = { sure: boolean; likely: boolean; signs: string[]; on: string; dismissed: boolean };

function PaymentPlanCard({
  plan, accountId, onUpdate, onDelete, provider, onLogDown,
}: { plan: any; accountId: string; onUpdate: (p: any) => void; onDelete: () => void; provider?: string;
  /** Opens Log payment filled in with the down payment (amount, date). */
  onLogDown?: (amount: number, date: string) => void }) {
  // Ended before it was paid off: who ended it, when, and why.
  const [applying, setApplying] = useState(false);
  const [showEdit, setShowEdit] = useState(false);
  const [ending, setEnding] = useState<{ by: 'OWNER' | 'PROVIDER'; on: string; reason: string } | null>(null);
  const isCancelled = plan.status === 'CANCELLED';
  async function saveCancel() {
    if (!ending) return;
    setApplying(true);
    try { onUpdate(await updatePaymentPlan(accountId, { cancel: { by: ending.by, on: ending.on, reason: ending.reason || null } })); setEnding(null); }
    finally { setApplying(false); }
  }
  async function reinstate() {
    setApplying(true);
    try { onUpdate(await updatePaymentPlan(accountId, { reinstate: true })); } finally { setApplying(false); }
  }

  const total = Number(plan.totalAmount);
  const remaining = Number(plan.remainingBalance);
  const monthly = Number(plan.monthlyAmount);
  const down = Number(plan.downPayment ?? 0);
  // The down payment still to pay (its due date given and not paid), else none.
  const downLeft = downPaymentDue(plan);
  const downLate = !!downLeft && downLeft.due < todayISO();
  const paid = total - remaining;
  const pct = total > 0 ? Math.min(100, (paid / total) * 100) : 0;
  // Installments left: what remains less a down payment still due (paid on its own, not in installments).
  // From the plan's own schedule: the leftover on the last installment makes 12, not 13 (lib/planDownPayment.ts planProgress).
  const progress = planProgress(plan);
  const monthsLeft = monthly > 0 ? progress.left : null;
  const schedule = planInstallments(plan);
  const odd = schedule.findIndex(a => Math.abs(a - monthly) > 0.005);
  const isCompleted = !isCancelled && (plan.status === 'COMPLETED' || remaining <= 0);

  async function handleApplyPayment() {
    setApplying(true);
    try {
      // The down payment still due is logged as a payment (it shows in Payments), not marked on the plan alone.
      const dl = downPaymentDue(plan);
      if (dl && onLogDown) { onLogDown(dl.amount, todayISO()); return; }
      const updated = await updatePaymentPlan(accountId, dl ? { downPaymentPaid: true } : { applyPayment: monthly });
      onUpdate(updated);
    } finally { setApplying(false); }
  }

  async function handleDelete() {
    if (!confirm('Remove this payment plan?')) return;
    await deletePaymentPlan(accountId);
    onDelete();
  }

  return (
    <>
      {showEdit && (
        <PaymentPlanModal accountId={accountId} existing={plan}
          onClose={() => setShowEdit(false)} onSave={onUpdate} />
      )}
      <div className="rounded-xl px-5 py-4 mb-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }}>
        <div className="flex items-start justify-between mb-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-white">Payment plan</span>
              {isCancelled
                ? <Pill color="red">Cancelled</Pill>
                : isCompleted
                ? <Pill color="green">Completed</Pill>
                : <Pill color="amber">Active</Pill>}
            </div>
            {plan.description && <p className="text-xs text-gray-500 mt-0.5">{plan.description}</p>}
          </div>
          <div className="flex gap-2">
            {isCancelled
              ? <button onClick={() => void reinstate()} disabled={applying} className="text-xs text-gray-400 hover:text-white px-2 py-1 rounded" style={{ background: 'rgba(255,255,255,0.06)' }} title="The arrangement is back in force">Reinstate</button>
              : <button onClick={() => setShowEdit(true)} className="text-xs text-gray-500 hover:text-white px-2 py-1 rounded" style={{ background: 'rgba(255,255,255,0.06)' }}>Edit</button>}
            {!isCancelled && !isCompleted && (
              <button onClick={() => setEnding(e => (e ? null : { by: 'PROVIDER', on: todayISO(), reason: '' }))} className="text-xs text-gray-400 hover:text-white px-2 py-1 rounded" style={{ background: 'rgba(255,255,255,0.06)' }}
                title="You stopped it, or the provider cancelled it (missed installments): what it deferred is due again, and the plan is kept as history">Cancelled…</button>
            )}
            <button onClick={handleDelete} className="text-xs text-red-400 hover:text-red-300 px-2 py-1 rounded" style={{ background: 'rgba(255,0,0,0.08)' }} title="Delete it as if it never existed (Cancelled… keeps it as history)">Remove</button>
          </div>
        </div>

        {/* Ended before it was paid off: when, by whom, and that what it deferred is owed again. */}
        {isCancelled && (
          <p className="text-xs text-red-300 mb-3">
            {plan.cancelledBy === 'OWNER' ? 'You stopped it' : `${provider || 'The provider'} cancelled it`}{plan.cancelledAt ? ` ${fmtDate(plan.cancelledAt, 'MMM d, yyyy')}` : ''}{plan.cancelReason ? ` — ${String(plan.cancelReason).replace(/[.\s]+$/, '')}` : ''}.
            {' '}The {fmtMoney(remaining)} it still deferred is due again with the bills, as past due.
          </p>
        )}
        {ending && (
          <div className="rounded-lg p-3 mb-3 space-y-2 text-xs" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
            <p className="text-gray-300">How did it end?</p>
            <div className="flex flex-wrap gap-3">
              <label className="flex items-center gap-1.5 text-gray-300"><input type="radio" className="accent-amber-500" checked={ending.by === 'PROVIDER'} onChange={() => setEnding({ ...ending, by: 'PROVIDER' })} />{provider || 'The provider'} cancelled it (missed installments)</label>
              <label className="flex items-center gap-1.5 text-gray-300"><input type="radio" className="accent-amber-500" checked={ending.by === 'OWNER'} onChange={() => setEnding({ ...ending, by: 'OWNER' })} />I stopped it</label>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input type="date" value={ending.on} onChange={e => setEnding({ ...ending, on: e.target.value })} className="rounded-lg px-2 py-1.5 text-xs text-white bg-black/30 border border-white/10" />
              <input value={ending.reason} onChange={e => setEnding({ ...ending, reason: e.target.value })} placeholder={ending.by === 'PROVIDER' ? 'e.g. missed the Oct and Nov installments' : 'Why (optional)'}
                className="flex-1 min-w-[12rem] rounded-lg px-2 py-1.5 text-xs text-white bg-black/30 border border-white/10" />
            </div>
            <p className="text-gray-500">The {fmtMoney(remaining)} it still deferred becomes due again with the bills (shown as past due), and the plan stays here as history.</p>
            <div className="flex gap-2">
              <button onClick={() => void saveCancel()} disabled={applying || !ending.on} className="px-3 py-1.5 rounded-lg font-medium text-black bg-amber-500 disabled:opacity-50">{applying ? 'Saving…' : 'Mark cancelled'}</button>
              <button onClick={() => setEnding(null)} className="px-3 py-1.5 rounded-lg text-gray-400 hover:text-white" style={{ background: 'rgba(255,255,255,0.06)' }}>Cancel</button>
            </div>
          </div>
        )}
        {/* The bills carried its installment, and the newest one carries none: the provider may have cancelled it. */}

        {/* Progress bar */}
        <div className="mb-3">
          <div className="flex justify-between text-xs text-gray-400 mb-1">
            <span>Paid: {fmtMoney(paid)}{down > 0 && !downLeft ? <span className="text-gray-600"> (incl. {fmtMoney(down)} down)</span> : null}</span>
            <span>Remaining: <span className={remaining > 0 ? 'text-amber-400 font-medium' : 'text-emerald-400'}>{fmtMoney(remaining)}</span></span>
          </div>
          <div className="h-2 rounded-full overflow-hidden" style={{ background: 'rgba(255,255,255,0.08)' }}>
            <div className="h-full rounded-full transition-all duration-500"
              style={{ width: `${pct}%`, background: isCompleted ? '#34d399' : '#F5A623' }} />
          </div>
          <div className="flex justify-between text-xs text-gray-600 mt-1">
            <span>{pct.toFixed(0)}% paid off</span>
            <span>of {fmtMoney(total)}</span>
          </div>
        </div>

        {/* The down payment: due by its date (what the arrangement asks for first), or when it was paid. */}
        {down > 0 && plan.downPaymentDue && !isCancelled && (
          <p className={`text-xs mb-2 ${downLeft ? (downLate ? 'text-red-400' : 'text-amber-400') : 'text-emerald-400'}`}>
            {downLeft
              ? <>{fmtMoney(down)} down payment {downLate ? 'was due' : 'due'} {fmtDate(downLeft.due, 'MMM d, yyyy')}{downLate ? ' — not logged as paid' : ''} · installments start after it. Log it as a payment when you pay it.</>
              : <>{fmtMoney(down)} down payment paid{plan.downPaymentPaidAt ? ` ${fmtDate(plan.downPaymentPaidAt, 'MMM d, yyyy')}` : ''}
                  {/* Marked paid on the plan only: not a payment Sollux knows of, so not in Payments or the balance. */}
                  {!plan.downPaymentPaymentId && onLogDown && (
                    <span className="text-amber-400"> · marked paid here, not in Payments — <button onClick={() => onLogDown(down, String(plan.downPaymentPaidAt ?? '').slice(0, 10) || todayISO())} className="underline hover:text-amber-300">log it as a payment</button></span>
                  )}</>}
          </p>
        )}

        {/* Stats row */}
        <div className="flex items-center gap-4 text-xs">
          <div>
            <span className="text-gray-500">Monthly installment: </span>
            <span className="text-white font-medium">{fmtMoney(monthly)}</span>
            {Number(plan.installmentFee ?? 0) > 0 && (
              <span className="text-gray-500"> + {fmtMoney(Number(plan.installmentFee))} fee = <span className="text-gray-300">{fmtMoney(monthly + Number(plan.installmentFee))}/mo</span></span>
            )}
          </div>
          {monthsLeft != null && !isCompleted && !isCancelled && (
            <div>
              <span className="text-gray-500">Installments left: </span>
              <span className="text-white font-medium">{monthsLeft} of {progress.count}</span>
              {odd >= 0 && <span className="text-gray-500"> · the {ordinal(odd + 1)} is {fmtMoney(schedule[odd]!)}</span>}
            </div>
          )}
          {plan.startDate && (
            <div>
              <span className="text-gray-500">Started: </span>
              <span className="text-gray-300">{fmtDate(plan.startDate, 'MMM d, yyyy')}</span>
            </div>
          )}
        </div>

        {/* Apply installment button */}
        {!isCompleted && !isCancelled && (
          <div className="mt-3 pt-3 border-t border-white/5 flex items-center justify-between">
            <p className="text-xs text-gray-500">
              {downLeft ? `Paid the ${fmtMoney(downLeft.amount)} down payment? Log it as a payment` : `Mark this month's installment (${fmtMoney(monthly)}) as paid`}
              <span className="block text-gray-600">A logged payment larger than the bill's charge applies to the plan on its own; use this only for a payment not logged here.</span>
            </p>
            <button onClick={handleApplyPayment} disabled={applying}
              className="text-xs px-3 py-1.5 rounded-lg font-medium text-black bg-amber-500 hover:bg-amber-400 disabled:opacity-50 transition-colors">
              {applying ? 'Applying…' : downLeft ? 'Log the down payment' : '✓ Apply Payment'}
            </button>
          </div>
        )}
      </div>
    </>
  );
}

/** A fee row on the payment form: what kind, and how much (as typed). */
interface FeeRow { kind: FeeKind; amount: string }

// How an account's bills come in (backend lib/fetchLadder.ts, lib/fetchOutcome.ts).
const RUNG_LABEL: Record<string, string> = { COMPUTER: 'your computer', CLOUD: 'Sollux’s browser', EMAIL: 'bill email', UPLOAD: 'your uploads' };
const STEP_LABEL: Record<string, string> = { works: 'works', failing: 'failing', 'not-set-up': 'not set up', 'not-tried': 'not tried' };
const FETCH_CODE_LABEL = { GOT: 'got the bill', NOTHING_DUE: 'nothing new yet', SIGN_IN: 'couldn’t sign in', BLOCKED: 'blocked by the site', NOT_FOUND: 'couldn’t find the statements', PAGE_ONLY: 'only got the bill’s page', MISREAD: 'bill misread', MISSING: 'bill due but not found', ERROR: 'something went wrong', CANCELLED: 'cancelled' } as const;

const SYNC_TONE = { busy: 'text-amber-300', good: 'text-emerald-400', bad: 'text-red-400', muted: 'text-gray-400' } as const;

export default function UtilityDetailPage() {
  const { propertyId, accountId } = useParams<{ propertyId: string; accountId: string }>();
  const navigate = useNavigate();
  const phone = usePhone();
  const [account, setAccount] = useState<any>(null);
  const [editingAccount, setEditingAccount] = useState(false);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [tab, setTab] = useState<Tab>('statements');
  // A payment schedule filed ahead (financed premiums, FAIR Plan): only the
  // next installment is listed until the owner opens the rest.
  const [showSchedule, setShowSchedule] = useState(false);
  const [search, setSearch] = useState('');
  const [yearFilter, setYearFilter] = useState<string>('all');
  const [plan, setPlan]           = useState<any>(null);
  const [showPlanModal, setShowPlanModal] = useState(false);
  const [loan, setLoan]           = useState<any>(null);
  const [showLoanModal, setShowLoanModal] = useState(false);
  const [markingPaid, setMarkingPaid] = useState<string | null>(null);
  const [editingStatement, setEditingStatement] = useState<any | null>(null);
  // Multi-select delete. Cleaning up after a bad import means removing many
  // rows, and doing that through the edit modal one confirm at a time does not
  // scale past two or three.
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [revealedAccountNumber, setRevealedAccountNumber] = useState<string | null>(null);
  const [revealingAccountNumber, setRevealingAccountNumber] = useState(false);
  const [togglingActive, setTogglingActive] = useState(false);
  const [portalLogin, setPortalLogin] = useState(false);
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  const [showPayForm, setShowPayForm] = useState(false);
  const [editPaymentId, setEditPaymentId] = useState<string | null>(null);
  const [savingPayment, setSavingPayment] = useState(false);
  const [payForm, setPayForm] = useState({
    amount: '', feeAmount: '', paymentDate: todayISO(),
    paymentMethod: 'ACH', status: 'PAID', statementId: '',
    confirmationNumber: '', bankAccountId: '', notes: '',
  });
  // Fees the provider charged because of this payment (late, contamination,
  // an extra pickup, …), each added to the bill it pays.
  const [feeRows, setFeeRows] = useState<FeeRow[]>([]);
  // Which bill(s) the payment goes toward, and a card typed in on the spot.
  const [bill, setBill] = useState<BillPickerValue>(emptyBillPick);
  const [newCard, setNewCard] = useState<NewCardForm>(emptyNewCard);

  const [loadError, setLoadError] = useState<unknown>(null);
  const loadAccount = useCallback(() => {
    if (!accountId) return;
    setLoadError(null); setLoading(true);
    Promise.all([
      getUtility(accountId).then(a => { setAccount(a); setLoan((a as any).loan ?? null); }),
      getPaymentPlan(accountId).then(setPlan).catch(() => {}),
      getBankAccounts().then(bs => setBankAccounts(bs.filter(b => b.isActive))).catch(() => {}),
    ]).catch(setLoadError).finally(() => setLoading(false));
  }, [accountId]);
  useEffect(() => { loadAccount(); }, [loadAccount]);
  // Changed elsewhere (another tab, the plan card, a payment applied from Incoming): reloaded in place.
  useDataRefresh(() => reloadAccount().catch(() => {}));
  // Sync follows its run to the end (lib/useSyncRun.ts): a code the site asks for shows as it is asked,
  // and what the run filed is loaded when it ends.
  const sync = useSyncRun(accountId, {
    onStatus: s => setAccount((prev: any) => prev ? { ...prev, mfaPrompt: s.mfaPrompt, mfaRequestedAt: s.mfaRequestedAt, lastSyncStatus: s.lastSyncStatus, lastSyncError: s.lastSyncError, lastSyncedAt: s.lastSyncedAt } : prev),
    onEnded: r => {
      void reloadAccount().catch(() => {});
      const line = syncRunLine(r);
      if (line) toast(line.text, r.state === 'failed' ? 'error' : undefined);
    },
    onMessage: m => { toast(m); void reloadAccount().catch(() => {}); },
  });
  const syncing = sync.active;
  // Financed on this bill: always on a phone account; elsewhere once something is, or the owner adds one.
  const [showFinanced, setShowFinanced] = useState(false);
  const syncLine = sync.active || sync.followed ? syncRunLine(sync.run) : null;

  function resetPayForm() {
    setFeeRows([]);
    setPayForm({
      amount: '', feeAmount: '', paymentDate: todayISO(),
      paymentMethod: 'ACH', status: 'PAID', statementId: '',
      confirmationNumber: '', bankAccountId: '', notes: '',
    });
    setBill(emptyBillPick);
    setNewCard(emptyNewCard);
  }

  // The arrangement's down payment, logged as a payment like any other (it shows in Payments, the bank and pay
  // planner know it, deleting it makes it due again): the Log payment form opened with it filled in.
  function logDownPayment(amount: number, date: string) {
    setTab('payments'); setEditPaymentId(null); resetPayForm();
    setPayForm(f => ({ ...f, amount: amount.toFixed(2), paymentDate: date, notes: 'Down payment on the payment arrangement' }));
    // "Payment arrangement — down payment" in the bill list: due and unpaid, it comes off the plan; marked paid by hand
    // already, Sollux links it to that mark (not taken off the plan twice).
    setBill({ statementId: '', split: false, alloc: {}, towardPlan: !!downPaymentToLog(plan) });
    setShowPayForm(true);
    setTimeout(() => scrollIntoRoot(document.getElementById('pay-form'), 'center'), 150);
  }

  function openPaymentEdit(p: any) {
    setFeeRows(paymentFees(p).map(f => ({ kind: f.kind, amount: f.amount.toFixed(2) })));
    setPayForm({
      amount: String(p.amount ?? ''),
      feeAmount: p.feeAmount != null ? String(p.feeAmount) : '',
      paymentDate: (p.paymentDate ?? '').slice(0, 10),
      paymentMethod: p.paymentMethod || 'ACH',
      status: p.status || 'PAID',
      statementId: p.statementId ?? '',
      confirmationNumber: p.confirmationNumber ?? '',
      bankAccountId: p.bankAccountId ?? '',
      notes: p.notes ?? '',
    });
    setBill({ statementId: p.statementId ?? '', split: false, alloc: {}, towardPlan: !!p.towardPlan });
    setEditPaymentId(p.id);
    setShowPayForm(false);
  }

  // Recording a payment can change a statement's paid state server-side, so
  // reload the whole account rather than splicing the payment in locally.
  async function reloadAccount() {
    if (!accountId) return;
    const [fresh, freshPlan] = await Promise.all([getUtility(accountId), getPaymentPlan(accountId)]);
    setAccount(fresh);
    setLoan((fresh as any).loan ?? null);
    // A payment beyond the bill's charge comes off the plan server-side.
    setPlan(freshPlan);
  }

  async function savePayment() {
    const amount = parseFloat(payForm.amount);
    if (!payForm.amount || Number.isNaN(amount) || amount <= 0) {
      alert('Enter an amount greater than zero.');
      return;
    }
    const fees = feeRows.filter(r => r.amount.trim() !== '').map(r => ({ kind: r.kind, amount: parseFloat(r.amount) }));
    if (fees.some(f => Number.isNaN(f.amount) || f.amount < 0)) { alert('Enter each fee as an amount, or remove it.'); return; }
    const split = bill.split && !editPaymentId ? splitAllocations(bill, amount) : null;
    if (split && 'error' in split) { alert(split.error); return; }
    setSavingPayment(true);
    try {
      const bankAccountId = await resolvePaymentSource(payForm.bankAccountId, newCard, b => setBankAccounts(prev => [...prev, b]));
      const body = {
        utilityAccountId: accountId,
        amount,
        feeAmount: payForm.feeAmount ? parseFloat(payForm.feeAmount) : null,
        // Fees beyond the bill's own (those are already on it, and in the amount).
        fees: fees.filter(f => f.amount > 0),
        paymentDate: payForm.paymentDate,
        paymentMethod: payForm.paymentMethod || null,
        status: payForm.status,
        statementId: bill.statementId || null,
        towardPlan: !!bill.towardPlan,
        confirmationNumber: payForm.confirmationNumber || null,
        bankAccountId,
        notes: payForm.notes || null,
      };
      if (editPaymentId) await updatePayment(editPaymentId, body);
      else if (split && 'allocations' in split) await createSplitPayment({ ...body, statementId: undefined, allocations: split.allocations });
      else await createPayment(body);
      setEditPaymentId(null);
      setShowPayForm(false);
      resetPayForm();
      await reloadAccount();
    } catch (err: any) {
      alert(err?.response?.data?.error ?? err?.message ?? 'Could not save that payment.');
    } finally { setSavingPayment(false); }
  }

  async function removePayment(p: any) {
    const linked = p.statementId ? '\n\nThe statement it was paid against will show unpaid again.' : '';
    if (!confirm(`Delete the ${fmtMoney(p.amount)} payment from ${fmtDate(p.paymentDate)}?${linked}\n\nThis cannot be undone.`)) return;
    setSavingPayment(true);
    try {
      await deletePayment(p.id);
      await reloadAccount();
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not delete that payment.');
    } finally { setSavingPayment(false); }
  }

  async function handleMarkPaid(s: any) {
    // Marking a bill paid records a real payment for what is still open on it —
    // the bill's own charge plus what it carried in, less what has been paid
    // since toward the bills it carried in (leftToMarkPaid) — dated today and
    // linked to the bill. A payment, rather than a flag on one statement,
    // because that is what settles the older open cycles too: the paid check
    // sums payments made since each bill's date, so one lump payment clears
    // every cycle the arrears reached back to. Setting amountPaid on the
    // newest bill alone left those older cycles Overdue until the next bill.
    const marker = `[marked-paid:${s.id}]`;
    const marked = payments.find((p: any) => typeof p.notes === 'string' && p.notes.includes(marker));
    setMarkingPaid(s.id);
    try {
      // Marking paid lifts any "keep this open" pin the owner set earlier.
      if (s.paidOverride) await patchStatement(s.id, { paidOverride: null });
      if (marked) {
        await deletePayment(marked.id);
      } else {
        const open = openBalanceOf(s);
        let amount = open == null ? Number(s.amountDue ?? 0) : leftToMarkPaid(s, payments, statements);
        // Already covered (the bills it carried in were paid since): nothing to record, only the mark.
        if (open != null && open > 0.005 && amount <= 0.005) {
          await patchStatement(s.id, { paidOverride: 'PAID' });
          await reloadAccount();
          return;
        }
        if (amount <= 0) {
          // No amount on file: ask, and put it on the bill so it stops being unknown.
          const typed = prompt('This bill has no amount on file. How much did you pay?');
          const n = typed ? parseFloat(typed.replace(/[^0-9.]/g, '')) : NaN;
          if (!(n > 0)) return;
          amount = n;
          await patchStatement(s.id, { amountDue: n });
        }
        await createPayment({
          utilityAccountId: accountId,
          amount,
          paymentDate: todayISO(),
          paymentMethod: null,
          status: 'PAID',
          statementId: s.id,
          confirmationNumber: null,
          bankAccountId: null,
          notes: `Marked paid from the statements list. ${marker}`,
        });
      }
      await reloadAccount();
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not record that payment.');
    } finally { setMarkingPaid(null); }
  }

  // The reverse: the bill is not paid, whatever a later statement, a
  // bill-reported figure or an earlier "Mark paid" said. Payments logged
  // by hand against it stay; removing those is a separate decision, and
  // the row says so.
  // Take the owner's Paid/Unpaid mark off: the payments logged decide again.
  async function clearMark(s: any) {
    setMarkingPaid(s.id);
    try { await patchStatement(s.id, { paidOverride: null }); await reloadAccount(); }
    catch (e) { toast(describeApiError(e, 'Could not take the mark off.')); }
    finally { setMarkingPaid(null); }
  }

  async function handleMarkUnpaid(s: any) {
    const marker = `[marked-paid:${s.id}]`;
    const linked = payments.filter((p: any) => p.statementId === s.id && !(typeof p.notes === 'string' && p.notes.includes(marker)));
    const note = linked.length > 0
      ? `\n\n${linked.length} payment${linked.length === 1 ? '' : 's'} logged against this bill will stay on the Payments tab; delete ${linked.length === 1 ? 'it' : 'them'} there if ${linked.length === 1 ? 'it was' : 'they were'} a mistake.`
      : '';
    if (!window.confirm(`Mark the ${periodLabel(s)} bill as unpaid?${note}`)) return;
    setMarkingPaid(s.id);
    try {
      await markStatementUnpaid(s.id);
      await reloadAccount();
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not mark that bill unpaid.');
    } finally { setMarkingPaid(null); }
  }

  async function toggleAccountNumber() {
    if (!accountId) return;
    if (revealedAccountNumber != null) { setRevealedAccountNumber(null); return; }
    setRevealingAccountNumber(true);
    try {
      const { accountNumber } = await revealUtilityAccountNumber(accountId);
      setRevealedAccountNumber(accountNumber ?? '');
    } finally {
      setRevealingAccountNumber(false);
    }
  }

  async function handleSync() {
    try { await sync.start(); }
    catch (e) { toast(describeApiError(e, 'Could not start the fetch.'), 'error'); }
  }

  async function toggleActive() {
    if (!accountId) return;
    setTogglingActive(true);
    try {
      const updated = await updateUtility(accountId, { isActive: account.isActive === false });
      setAccount((prev: any) => prev ? { ...prev, isActive: updated.isActive, syncEnabled: updated.syncEnabled } : prev);
    } finally {
      setTogglingActive(false);
    }
  }

  // Fetching was left off on an active account (it goes off with deactivating): turned back on here.
  async function turnFetchingOn() {
    if (!accountId) return;
    setTogglingActive(true);
    try {
      const updated = await updateUtility(accountId, { syncEnabled: true });
      setAccount((prev: any) => prev ? { ...prev, syncEnabled: updated.syncEnabled, lastSyncStatus: null, lastSyncError: null, fetchLadder: null } : prev);
    } finally {
      setTogglingActive(false);
    }
  }

  async function handleBulkDelete() {
    if (selectedIds.size === 0) return;
    if (!confirm(
      `Delete ${selectedIds.size} statement${selectedIds.size === 1 ? '' : 's'}?\n\n` +
      'Their stored PDFs go with them. This cannot be undone.'
    )) return;
    setBulkDeleting(true);
    // One at a time rather than Promise.all: each delete is a separate
    // permission on the server, and a burst of parallel deletes against a
    // pooled connection is how imports have timed out before. The failures,
    // if any, are named rather than summed.
    const failed: string[] = [];
    for (const id of selectedIds) {
      try { await deleteStatement(id); } catch { failed.push(id); }
    }
    setBulkDeleting(false);
    setSelecting(false);
    setSelectedIds(new Set());
    if (failed.length) alert(`${failed.length} statement(s) could not be deleted — they are still listed.`);
    if (accountId) getUtility(accountId).then(a => { setAccount(a); setLoan((a as any).loan ?? null); });
  }

  async function handleDelete() {
    if (!accountId) return;
    const confirmed = window.confirm(
      `Delete "${account?.providerName}"?\n\nThis will permanently remove the account, all statements, payments, and PDFs. This cannot be undone.`
    );
    if (!confirmed) return;
    setDeleting(true);
    try {
      await deleteUtility(accountId);
      navigate(propertyId ? `/portfolio/${propertyId}?tab=Bills` : '/properties');
    } catch {
      setDeleting(false);
    }
  }

  // Ordered newest period first. Every judgement below — which bill is
  // latest, which bills a zero carry-in resolves, which bill's arrears reach
  // how far back — walks this list assuming newest-first, and the API
  // orders by statement date. A bill that printed no issue date gets its
  // import day as the date, which put a two-year-old FPUD/VID bill "newer"
  // than this month's and resolved the newest bill's balance off the back
  // of an old one. The period is the honest key and it is what rows are
  // labelled by.
  const statements: any[] = useMemo(() => {
    const key = (s: any) => new Date(s.billingPeriodEnd ?? s.statementDate).getTime();
    return [...(account?.statements || [])].sort((a, b) => key(b) - key(a));
  }, [account]);
  // The bill the payment is toward, and the fees it already charged.
  const payTarget = statements.find((s: any) => s.id === bill.statementId) as any;
  const ownFees = billOwnFees(payTarget);
  const payments: any[] = useMemo(() => account?.payments || [], [account]);
  // Changes whenever a payment is logged, edited or removed: the shut-off banner reloads with it.
  const paymentsKey = payments.map((p: any) => `${p.id}:${p.amount}:${p.status}`).join('|');
  // Computed from the FULL statement history (not the filtered/searched
  // view) so status stays correct regardless of year filter or search.
  const resolvedByFuture = useMemo(() => computeResolvedByFutureCheckpoint(statements), [statements]);
  const paidMap = useMemo(() => computePaidMap(statements, payments, resolvedByFuture), [statements, payments, resolvedByFuture]);
  // A running-balance account: what each bill still owes, from the provider's balance (newest bills first).
  const runningOwed = useMemo(() => runningBalanceOwed(statements, payments), [statements, payments]);
  // The account's balance from it, and the part on bills older than the newest (past due).
  // The owner's mark beats the arithmetic: a bill marked unpaid owes its charge (less what was
  // logged against it), one marked paid owes nothing.
  const owedByBill = useMemo(() => owedByBillWithMarks(statements, payments), [statements, payments]);
  const runningTotal = owedByBill ? Number([...owedByBill.values()].reduce((t, v) => t + v, 0).toFixed(2)) : null;
  const runningPastDue = owedByBill ? Number([...owedByBill.entries()].filter(([id]) => id !== newestIssued(statements)?.id).reduce((t, [, v]) => t + v, 0).toFixed(2)) : null;

  // A fresh Log payment starts on the newest bill that is still open, with
  // its amount filled in — that is what is being paid nine times in ten.
  useEffect(() => {
    if (!showPayForm || editPaymentId || bill.statementId || bill.split || payForm.amount) return;
    const open = statements.find((st: any) => !(paidMap.get(st.id) ?? false));
    if (!open) return;
    const owed = openBalanceOf(open);
    setBill({ statementId: open.id, split: false, alloc: {} });
    setPayForm(f => ({ ...f, amount: owed != null && owed > 0 ? owed.toFixed(2) : f.amount }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showPayForm, editPaymentId]);

  const stmtYears = useMemo(() => {
    const years = new Set(statements.map(s => String(yearOf(s.statementDate))));
    return Array.from(years).sort((a, b) => Number(b) - Number(a));
  }, [statements]);

  const pmtYears = useMemo(() => {
    const years = new Set(payments.map(p => new Date(p.paymentDate).getFullYear().toString()));
    return Array.from(years).sort((a, b) => Number(b) - Number(a));
  }, [payments]);

  const years = tab === 'statements' ? stmtYears : pmtYears;

  const filteredStatements = useMemo(() => statements.filter(s => {
    // Date-only values: read through the date helpers, or a Jan 1 bill filed under the year before.
    if (yearFilter !== 'all' && String(yearOf(s.statementDate)) !== yearFilter) return false;
    if (search) {
      const q = search.toLowerCase();
      if (!fmtDate(s.statementDate, 'MMMM yyyy').toLowerCase().includes(q) && !String(s.amountDue || '').includes(q)) return false;
    }
    return true;
  // Ordered by the period billed, the same key the rows are labelled by. The
  // API sorts by statement date, but a provider that prints no issue date
  // (Fallbrook PUD) gives every statement its import day as the date — thirty
  // rows tied on "Sep 4" shuffle arbitrarily, and August lands mid-list.
  }).sort((a, b) =>
    new Date(b.billingPeriodEnd ?? b.statementDate).getTime() -
    new Date(a.billingPeriodEnd ?? a.statementDate).getTime()
  ), [statements, yearFilter, search]);

  const filteredPayments = useMemo(() => payments.filter(p => {
    if (yearFilter !== 'all' && String(yearOf(p.paymentDate)) !== yearFilter) return false;
    if (search) {
      const q = search.toLowerCase();
      const dateStr = fmtDate(p.paymentDate, 'MMMM yyyy').toLowerCase();
      if (!dateStr.includes(q) && !(p.confirmationNumber || '').toLowerCase().includes(q) && !String(p.amount || '').includes(q)) return false;
    }
    return true;
  }), [payments, yearFilter, search]);

  // Fees/penalties aggregated across all statements — sourced from the
  // editable penaltiesFees column so it matches what Edit shows and writes.
  // The fee lines themselves, from the bill's itemised charges, matched by
  // FEE_LINE — the rule that set penaltiesFees.
  const feesData = useMemo(() => statements.map(s => {
    const penalties = s.penaltiesFees != null ? Number(s.penaltiesFees) : null;
    if (penalties == null || penalties === 0) return null;
    const breakdown = ((s.rawDataJson as any)?.chargeBreakdown ?? {}) as Record<string, number>;
    const lines = Object.entries(breakdown)
      .filter(([label, v]) => FEE_LINE.test(label) && Number(v) !== 0)
      .map(([label, v]) => ({ label, amount: Number(v) }));
    const linesTotal = lines.reduce((t, l) => t + l.amount, 0);
    // A fee figure the lines do not account for (entered by hand, or read
    // from a total rather than a line) is shown as its own remainder.
    const unexplained = Number((penalties - linesTotal).toFixed(2));
    return { id: s.id, date: s.statementDate, dueDate: s.dueDate, penaltyDate: s.penaltyDate, penalties, total: penalties, lines, unexplained };
  }).filter(Boolean), [statements]);

  const totalFees = feesData.reduce((s, r: any) => s + (r?.total || 0), 0);
  const totalPenalties = totalFees;

  // Whether penalties and arrears installments count as operating cost is an
  // account setting, since it changes reported figures everywhere.
  const [costOptions, setCostOptions] = useState<{ includePenalties: boolean; includePaymentPlan: boolean }>(
    { includePenalties: false, includePaymentPlan: false }
  );
  useEffect(() => {
    getCostSettings()
      .then(s => setCostOptions({
        includePenalties: !!s.includePenaltiesInOperating,
        includePaymentPlan: !!s.includePaymentPlanInOperating,
      }))
      .catch(() => {});
  }, []);

  const currentYear = new Date().getFullYear();
  const thisYear = statements.filter(s => yearOf(s.statementDate) === currentYear);
  // Two figures, because they answer different questions: what the property
  // cost to run, and what had to be paid. An arrears installment and a late
  // fee are cash out but not operating cost — see lib/operatingCost.ts.
  const ytdOperating = thisYear.reduce((sum, s) => sum + operatingCost(s, costOptions), 0);
  const ytdBilled = thisYear.reduce((sum, s) => sum + Number(s.amountDue ?? 0), 0);
  const ytdExcluded = ytdBilled - ytdOperating;
  const ytdTotal = ytdOperating;
  const latestAmt = statements[0]?.amountDue != null ? Number(statements[0].amountDue) : null;
  const prevAmt = statements[1]?.amountDue != null ? Number(statements[1].amountDue) : null;
  // Last bill vs the one before, by each bill's own charge as printed: a late fee charged after a bill
  // (addedFeeOf) is not what the service cost that period.
  const latestOwn = latestAmt != null ? latestAmt - addedFeeOf(statements[0], payments) : null;
  const prevOwn = prevAmt != null ? prevAmt - addedFeeOf(statements[1], payments) : null;
  const momPct = latestOwn != null && prevOwn != null && prevOwn !== 0
    ? ((latestOwn - prevOwn) / prevOwn) * 100 : null;
  // Credits from the provider settle bills but are not money paid out.
  const totalPaid = payments.filter(p => !isCreditPayment(p)).reduce((s, p) => s + Number(p.amount), 0);

  // Past due from latest statement — all from the dedicated, editable columns
  // so edits show up here immediately.
  // The newest bill that has fallen due; scheduled installments still in
  // the future sit above it in the list but are not the account's position.
  const latestStmt = newestIssued(statements);
  // If the prior (older) statement is paid, the balance carried into this one
  // is stale — suppress it. See isPriorStatementPaid.
  const priorToLatestPaid = latestStmt ? isPriorStatementPaid(latestStmt, statements, payments, resolvedByFuture, paidMap) : false;
  // A carried CREDIT is never stale — it is money the provider holds — so it
  // is kept even when the prior bill is paid; only carried arrears are.
  // Carried arrears are brought up to date with anything paid toward older
  // bills since the newest bill was printed; a credit is kept as printed.
  // Money paid since the newest bill that was filed against no bill pays
  // the running balance: its arrears first, then the bill's own charge.
  const unlinkedSince = latestStmt ? unlinkedPaidSince(latestStmt, payments, statements) : 0;
  const latestCarriedRaw = latestStmt?.pastDueCarried != null ? liveCarriedOf(latestStmt, payments, statements) : null;
  const latestCarried = latestCarriedRaw != null && latestCarriedRaw > 0 ? Math.max(0, Number((latestCarriedRaw - unlinkedSince).toFixed(2))) : latestCarriedRaw;
  const latestPastDue = latestCarried != null && (latestCarried < 0 || !priorToLatestPaid)
    ? latestCarried
    : null;
  // This bill's own charge when the older bills are settled: fees included —
  // a late fee is this bill's and still owed. Using the charge without its
  // fees showed a premium finance company's $315.00 installment (300.00 +
  // 15.00 late fee) as a $300.00 balance.
  const latestChargesExclFees = latestStmt?.amountDue != null ? Number((Number(latestStmt.amountDue) - deferredOf(latestStmt)).toFixed(2)) : null;
  const latestOwed = (() => {
    const raw = openBalanceOf(latestStmt);
    if (raw == null || latestStmt == null) return raw;
    return Number((raw - (Number(latestStmt.pastDueCarried ?? 0) - (latestCarried ?? 0))).toFixed(2));
  })();
  // Reconcile the displayed current balance against recent payments. If the user paid
  // a bill but the provider's API hasn't reflected it yet, we still want $0 here.
  const isLatestPaid = latestStmt ? isEffectivelyPaid(latestStmt, payments, resolvedByFuture, paidMap) : false;
  // On autopay (services/autopay.ts): which bills it pays, the day it takes each, and from where.
  const autopayDay = (due: string) => { const d = new Date(`${String(due).slice(0, 10)}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - Number(account?.autopayDaysBefore ?? 0)); return d.toISOString().slice(0, 10); };
  const onAutopay = (s: any) => !!account?.autopay && !!s?.dueDate && String(s.dueDate).slice(0, 10) >= String(account.autopaySince ?? '').slice(0, 10);
  const autopayFrom = account?.autopayBankAccount ? ` from ${account.autopayBankAccount.name}${account.autopayBankAccount.last4 ? ` ··${account.autopayBankAccount.last4}` : ''}` : '';
  // A bill on autopay whose day has passed and that Sollux did not record as paid, with why (backend lib/autopay.ts
  // autopayReview, sent with the account): the page said "Autopay takes it Dec 24" two days after, nothing recorded.
  const autopaySkips: AutopaySkip[] = (account as any)?.autopaySkipped ?? [];
  const autopayMissed = (s: any): AutopaySkip | null => (onAutopay(s) && autopayDay(s.dueDate) < todayISO() ? autopaySkips.find(k => k.statementId === s.id) ?? null : null);
  const latestTotalDue = isLatestPaid
    ? 0
    : (() => {
      const base = (priorToLatestPaid && latestChargesExclFees != null && !(latestCarried != null && latestCarried < 0))
        ? latestChargesExclFees
        : latestOwed;
      if (base == null) return base;
      // latestOwed already reflects the arrears reduction; what is left of
      // the unfiled money beyond the arrears comes off the charge.
      const beyondArrears = Math.max(0, Number((unlinkedSince - Math.max(0, latestCarriedRaw ?? 0)).toFixed(2)));
      // Money filed against the newest bill itself comes off it too (a part payment toward it).
      return Math.max(0, Number((base - beyondArrears - linkedTo(latestStmt, payments)).toFixed(2)));
    })();

  // Older bills still open that the newest bill does not carry (lib/paidState.ts olderOpenBills):
  // on a portal that lists bills one by one, an overdue bill is outside the newest one's total.
  const olderOpen = runningTotal != null ? 0 : olderOpenBills(statements, payments, paidMap).total;
  // Owed now, the same on the computer and the phone.
  // A cancelled arrangement whose installments were on the bills: what it still deferred is owed beside them until the
  // provider's next bill adds it to the past due (lib/planDownPayment.ts cancelledDeferred).
  const deferredBack = cancelledDeferred(plan, statements);
  // Credits the provider promised and has not billed yet (services/promisedCredits.ts): not owed, so not in Owed now.
  const credits: PromisedCreditT[] = ((account as any)?.promisedCredits ?? []).map((c: any) => ({ ...c, amount: Number(c.amount) }));
  const creditedNow = Number(credits.filter(c => c.status === 'PENDING').reduce((t, c) => t + c.amount, 0).toFixed(2));
  const owedBeforeCredits = Number(((runningTotal ?? ((isLatestPaid ? 0 : (latestTotalDue ?? latestAmt ?? 0)) + olderOpen)) + deferredBack).toFixed(2));
  const owedNow = creditedNow > 0 ? Math.max(0, Number((owedBeforeCredits - creditedNow).toFixed(2))) : owedBeforeCredits;

  // Every hook above the early returns: one below them crashed the page once the account loaded.
  const [recheck, setRecheck] = useState<{ running: boolean; result: AccountRecheckResult | null; error?: string } | null>(null);
  const [insurerRecords, setInsurerRecords] = useState(false);
  // Check against the provider's account activity (components/utility/ProviderActivityDialog.tsx).
  const [activityCheck, setActivityCheck] = useState(false);
  // Settling whether the provider cancelled the arrangement (the balance box's It was cancelled / It's still on).
  const [planBusy, setPlanBusy] = useState(false);
  const [autopayOpen, setAutopayOpen] = useState(false);
  // The Credits promised form (components/utility/PromisedCredits.tsx), opened from More too.
  const [creditsOpen, setCreditsOpen] = useState(false);
  if (loading) return <div className="p-6 space-y-4"><Skeleton className="h-24" /><Skeleton className="h-64" /></div>;
  if (!account) return <LoadFailed what="this account" error={loadError ?? { response: { status: 404 } }} onRetry={loadAccount} back={{ to: '/bills', label: 'Back to bills' }} />;

  const color = (CATEGORY_COLORS as Record<string, string>)[account.category] || '#888';
  const icon = <CategoryGlyph category={account.category} size={20} />;
  // Net metering on or off (from the More menu, or the line under the name).
  const toggleTrueUp = async () => {
                const next = !account.hasTrueUp;
                let trueUpDate: string | null | undefined = undefined;
                if (next) {
                  const typed = prompt('True-up (settlement) date, YYYY-MM-DD — leave blank if unknown:', (account.trueUpDate ?? '').slice(0, 10));
                  if (typed === null) return;
                  trueUpDate = typed.trim() || null;
                }
                try {
                  await updateUtility(accountId!, { hasTrueUp: next, ...(trueUpDate !== undefined ? { trueUpDate } : {}) } as any);
                  setAccount((prev: any) => prev ? { ...prev, hasTrueUp: next, ...(trueUpDate !== undefined ? { trueUpDate } : {}) } : prev);
                } catch { alert('Could not update the true-up setting.'); }
              };
  const property = account.property;
  const propertyLabel = property?.nickname || property?.address || 'Property';

  // The payment form's fields; the desktop shows them inline, the phone in a sheet.
  const paymentFields = (
    <>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
              <input type="number" value={payForm.amount} onChange={e => setPayForm(f => ({ ...f, amount: e.target.value }))}
                placeholder="Amount *" className="input-dark text-xs" />
              <input type="number" value={payForm.feeAmount} onChange={e => setPayForm(f => ({ ...f, feeAmount: e.target.value }))}
                placeholder="Transaction fee (optional)" title="A processing or convenience fee paid on top — not part of the bill" className="input-dark text-xs" />
              <input type="date" value={payForm.paymentDate} onChange={e => setPayForm(f => ({ ...f, paymentDate: e.target.value }))}
                className="input-dark text-xs" />
              <select value={payForm.paymentMethod} onChange={e => setPayForm(f => ({ ...f, paymentMethod: e.target.value }))}
                className="input-dark text-xs">
                {UTILITY_PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
              <select value={payForm.status} onChange={e => setPayForm(f => ({ ...f, status: e.target.value }))}
                className="input-dark text-xs">
                {['PAID', 'PENDING', 'PARTIAL', 'FAILED'].map(st => (
                  <option key={st} value={st}>{PAYMENT_STATUS_LABELS[st]}</option>
                ))}
              </select>

              {/* Linking to a statement is what marks that bill paid. Bills
                  already settled say so, so a payment for the newest bill is
                  not filed against the one before it by mistake. */}
              <BillPicker className="sm:col-span-2" statements={statements} payments={payments}
                amount={parseFloat(payForm.amount) || 0} value={bill} onChange={setBill}
                onLateFee={amt => setFeeRows(rows => [...rows.filter(r => !(r.kind === 'late' && !(parseFloat(r.amount) > 0))), { kind: 'late', amount: amt.toFixed(2) }])}
                plan={plan && plan.status === 'ACTIVE' && Number(plan.remainingBalance) > 0 ? { installment: planProgress(plan).next ?? Number(plan.monthlyAmount), fee: plan.installmentFee != null ? Number(plan.installmentFee) : null, agreement: String(plan.description ?? '').match(/Agreement (\d+)/)?.[1] ?? null, downPayment: downPaymentToLog(plan) } : null} />
              <PaymentSourcePicker accounts={bankAccounts} paymentMethod={payForm.paymentMethod}
                value={payForm.bankAccountId} onChange={id => setPayForm(f => ({ ...f, bankAccountId: id }))}
                card={newCard} onCardChange={setNewCard} />
              <input value={payForm.confirmationNumber} onChange={e => setPayForm(f => ({ ...f, confirmationNumber: e.target.value }))}
                placeholder="Confirmation #" className="input-dark text-xs" />
              <input value={payForm.notes} onChange={e => setPayForm(f => ({ ...f, notes: e.target.value }))}
                placeholder="Notes" className="input-dark text-xs sm:col-span-2 lg:col-span-3" />
            </div>
            {/* Fees, one row per kind. The bill's own (read from its charges)
                are shown as already on it; rows added here go on the bill. */}
            <div className="mt-3 space-y-1.5">
              {ownFees.map(f => (
                <div key={`own-${f.kind}`} className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="input-dark text-xs w-48 opacity-60">{FEE_KIND_LABELS[f.kind]}</span>
                  <span className="input-dark text-xs w-28 opacity-60 text-right">{f.amount.toFixed(2)}</span>
                  <span className="text-gray-500">on the {billMonthLabel(payTarget)} bill — already in it, not added again</span>
                </div>
              ))}
              {feeRows.map((r, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2 text-xs">
                  <select value={r.kind} onChange={e => setFeeRows(rows => rows.map((x, k) => k === i ? { ...x, kind: e.target.value as FeeKind } : x))}
                    className="input-dark text-xs w-48">
                    {FEE_KIND_IDS.map(k => <option key={k} value={k}>{FEE_KIND_LABELS[k]}</option>)}
                  </select>
                  <input type="number" step="0.01" value={r.amount} placeholder="0.00" autoFocus={!r.amount}
                    onChange={e => setFeeRows(rows => rows.map((x, k) => k === i ? { ...x, amount: e.target.value } : x))}
                    className="input-dark text-xs w-28" />
                  <button type="button" className="text-gray-600 hover:text-red-400" title="Remove this fee"
                    onClick={() => setFeeRows(rows => rows.filter((_, k) => k !== i))}>✕</button>
                </div>
              ))}
              <button type="button" className="text-xs text-amber-400 hover:text-amber-300"
                onClick={() => setFeeRows(rows => [...rows, { kind: rows.length || ownFees.length ? 'other' : 'late', amount: '' }])}>
                + {feeRows.length || ownFees.length ? 'Add another fee' : 'Add a fee'}
              </button>
            </div>
            {/* Paid after the bill's due date: say so, and offer the late fee
                this account charged last time. It goes on the bill and the
                amount paid grows by it. */}
            {(() => {
              const target = payTarget;
              const hasLate = ownFees.some(f => f.kind === 'late') || feeRows.some(r => r.kind === 'late');
              if (hasLate || !target?.dueDate || !payForm.paymentDate) return null;
              const due = String(target.dueDate).slice(0, 10);
              if (payForm.paymentDate <= due) return null;
              const daysLate = Math.round((Date.parse(payForm.paymentDate) - Date.parse(due)) / 86400000);
              const lastFee = payments.map((p: any) => paymentFees(p).find(f => f.kind === 'late')?.amount ?? 0).find(v => v > 0)
                ?? [...statements].sort((a: any, b: any) => String(b.statementDate).localeCompare(String(a.statementDate)))
                  .map((x: any) => billOwnFees(x).find(f => f.kind === 'late')?.amount ?? 0).find(v => v > 0);
              return (
                <div className="flex flex-wrap items-center gap-3 mt-2 text-xs">
                  <span className="text-amber-400">
                    Paid {daysLate} day{daysLate === 1 ? '' : 's'} after the {fmtDate(due, 'MMM d')} due date. Did the provider charge a late fee?
                  </span>
                  {lastFee != null && (
                    <button type="button" className="text-amber-300 underline hover:text-amber-200"
                      onClick={() => {
                        setFeeRows(rows => [...rows, { kind: 'late', amount: lastFee.toFixed(2) }]);
                        setPayForm(f => ({ ...f, amount: f.amount && !Number.isNaN(parseFloat(f.amount)) ? (parseFloat(f.amount) + lastFee).toFixed(2) : f.amount }));
                      }}>
                      Add {fmtMoney(lastFee)} late fee (last charged)
                    </button>
                  )}
                </div>
              );
            })()}
            {(() => {
              const added = feeRows.reduce((t, r) => t + (parseFloat(r.amount) > 0 ? parseFloat(r.amount) : 0), 0);
              return added > 0.005 ? (
                <p className="text-xs text-gray-500 mt-1">
                  {bill.statementId || bill.split
                    ? <>{fmtMoney(added)} in fees is added to the bill's penalties and balance. Include it in the amount if you paid it with this payment.</>
                    : <>{fmtMoney(added)} in fees is recorded on this payment on its own — not added to any bill, and not counted toward a bill's balance.</>}
                </p>
              ) : null;
            })()}
    </>
  );

  // Why the balance is what it is: paid, past due, on a plan, deferred to
  // the true-up, the penalty date. Shared by the desktop stats and the phone.
  // The provider may have cancelled the arrangement (backend services/planCheck.ts): the owner settles it here.
  const planCheck: PlanCheckView | null = (account as any)?.planCheck ?? null;
  async function markPlanCancelled() {
    if (!planCheck) return;
    setPlanBusy(true);
    try { setPlan(await updatePaymentPlan(accountId!, { cancel: { by: 'PROVIDER', on: planCheck.on, reason: planCheck.signs[0] ?? null } })); toast('Marked cancelled — what it deferred is past due again.'); await reloadAccount(); }
    catch { toast('Could not mark it cancelled.', 'error'); }
    finally { setPlanBusy(false); }
  }
  async function keepPlan() {
    setPlanBusy(true);
    try { await planStillOn(accountId!); toast('Kept as in force — Sollux asks again only if something new shows.'); await reloadAccount(); }
    catch { toast('Could not save that.', 'error'); }
    finally { setPlanBusy(false); }
  }
  async function reinstatePlan() {
    setPlanBusy(true);
    try { setPlan(await updatePaymentPlan(accountId!, { reinstate: true })); toast('Reinstated.'); await reloadAccount(); }
    catch { toast('Could not reinstate it.', 'error'); }
    finally { setPlanBusy(false); }
  }
  const balanceSub = latestStmt && coveredByCredit(latestStmt)
              ? (
                <span className="text-emerald-400">
                  No payment due · {fmtMoney(Number(latestStmt.amountDue ?? 0))} charge covered by credit
                  {latestOwed != null && latestOwed < -0.01 && <span className="block">{fmtMoney(-latestOwed)} credit remains on the account</span>}
                </span>
              )
              : isLatestPaid && !(runningTotal != null && runningTotal > 0.01) && olderOpen <= 0.01
              ? <span className="text-emerald-400">Paid</span>
              : (
                <span>
                  {(() => {
                    // A cancelled arrangement's balance no bill carries yet is past due with the rest (cancelledDeferred).
                    const carried = (runningPastDue ?? latestPastDue ?? 0) + olderOpen + deferredBack;
                    const active = plan && plan.status === 'ACTIVE' ? plan : null;
                    const installmentBilled = Number(latestStmt?.paymentPlanAmount ?? 0) > 0;
                    // Under an arrangement the deferred balance is owed, not
                    // overdue. When the bill charges the installment itself
                    // (SDG&E) the total already includes it; otherwise (an
                    // HOA ledger) the deferred part is inside "past due" and
                    // one installment joins this month's payment.
                    const onPlan = active ? (installmentBilled ? Number(active.remainingBalance) : Math.min(Math.max(carried, 0), Number(active.remainingBalance))) : 0;
                    const offPlan = active && !installmentBilled ? carried - onPlan : carried;
                    // A down payment still due is what the arrangement asks for first, not an installment.
                    const downLeft = active ? downPaymentDue(active) : null;
                    // Installments start with the first bill after the plan began (SDG&E's go on the bills that follow
                    // it): a plan made after the newest bill asks for none yet.
                    const installmentsStarted = !!active && !!latestStmt && String(latestStmt.statementDate ?? '').slice(0, 10) >= String(active.startDate ?? '').slice(0, 10);
                    // The next installment as the plan's schedule has it (the one carrying the leftover asks for all of it).
                    const nextInst = active ? (planProgress(active).next ?? Number(active.monthlyAmount ?? 0)) : 0;
                    const installment = !downLeft && installmentsStarted ? Math.min(nextInst, onPlan) + Number(active?.installmentFee ?? 0) : 0;
                    // What is owed outside the plan is Owed now (every payment counted, the true-up's deferral left
                    // out) less what the plan defers: the past due it does not take, and this bill's own part. It was
                    // the bill's whole charge (true-up deferral included) + a past due counting money already paid +
                    // an installment not yet billed — several hundred dollars "this month" for an account that owed about fifty.
                    const outside = Math.max(0, Number((owedNow - onPlan).toFixed(2)));
                    const pastDueOut = Math.max(0, Math.min(offPlan, outside));
                    const thisBill = Math.max(0, Number((outside - pastDueOut).toFixed(2)));
                    const deferred = Number(latestStmt?.trueUpDeferred ?? 0);
                    const toPay = Number((outside + (downLeft ? downLeft.amount : installment)).toFixed(2));
                    const billDue = latestStmt?.dueDate ? String(latestStmt.dueDate).slice(0, 10) : null;
                    const by = downLeft ? `by ${fmtDate(downLeft.due, 'MMM d')}`
                      : billDue && thisBill > 0.005 ? (billDue < todayISO() ? `now (this bill was due ${fmtDate(billDue, 'MMM d')})` : `by ${fmtDate(billDue, 'MMM d')}`) : 'now';
                    const parts = [
                      downLeft ? `${fmtMoney(downLeft.amount)} down payment` : null,
                      thisBill > 0.005 ? `${fmtMoney(thisBill)} this bill${deferred > 0.005 ? ` (the rest of its ${fmtMoney(latestAmt ?? 0)} is deferred to the true-up)` : ''}` : null,
                      pastDueOut > 0.005 ? `${fmtMoney(pastDueOut)} past due not on the plan` : null,
                      installment > 0.005 ? `${fmtMoney(installment)} installment` : null,
                    ].filter(Boolean);
                    return (
                      <>
                        {offPlan > 0.01 && <span className="text-red-400">{fmtMoney(offPlan)} past due{active && !installmentBilled ? ' (not on the plan)' : ''}</span>}
                        {carried < -0.01 && <span className="text-emerald-400">{fmtMoney(-carried)} credit applied</span>}
                        {active && onPlan > 0.01 && (
                          <span className="text-amber-400 block">
                            {fmtMoney(onPlan)} on payment plan · {fmtMoney(Number(active.monthlyAmount))}/mo{Number(active.installmentFee ?? 0) > 0 ? ` + ${fmtMoney(Number(active.installmentFee))} fee` : ''}
                            {installmentBilled ? ' included in this bill' : downLeft ? ` after the ${fmtMoney(downLeft.amount)} down payment due ${fmtDate(downLeft.due, 'MMM d')}` : installmentsStarted ? '' : ', starting on the next bill'}
                          </span>
                        )}
                        {active && !installmentBilled && onPlan > 0.01 && (
                          <span className="text-gray-300 block">
                            {toPay > 0.005 ? <>Pay {fmtMoney(toPay)} {by}{parts.length > 1 || deferred > 0.005 ? <span className="text-gray-500">: {parts.join(' + ')}</span> : null}</> : 'Nothing more to pay until the next bill'}
                          </span>
                        )}
                        {active && installmentBilled && latestTotalDue != null && (
                          <span className="text-gray-500 block">Account balance {fmtMoney(latestTotalDue + onPlan)} incl. plan</span>
                        )}
                        {/* The provider may have cancelled the arrangement: the signs, and the owner's word on it. */}
                        {active && planCheck && !planCheck.dismissed && (
                          <span className="block mt-2 rounded-lg px-2.5 py-2 text-amber-300" style={{ background: 'rgba(245,166,35,0.08)' }}>
                            <span className="block font-medium">{account?.providerName ?? 'The provider'} may have cancelled the payment arrangement</span>
                            <span className="block text-amber-200/80">{planCheck.signs.join(' ')} If it did, the {fmtMoney(Number(active.remainingBalance))} it deferred is past due again.</span>
                            <span className="flex flex-wrap gap-2 mt-1.5">
                              <button onClick={() => void markPlanCancelled()} disabled={planBusy} className="px-2.5 py-1 rounded-md font-medium text-black bg-amber-500 disabled:opacity-50">It was cancelled</button>
                              <button onClick={() => void keepPlan()} disabled={planBusy} className="px-2.5 py-1 rounded-md text-gray-300 hover:text-white disabled:opacity-50" style={{ background: 'rgba(255,255,255,0.06)' }}>It's still on</button>
                            </span>
                          </span>
                        )}
                        {/* Cancelled: nothing is deferred any more — all of it is owed now. */}
                        {plan?.status === 'CANCELLED' && (
                          <span className="block mt-1 text-red-300">
                            Payment arrangement {plan.cancelledBy === 'OWNER' ? 'stopped' : `cancelled by ${account?.providerName ?? 'the provider'}`}{plan.cancelledAt ? ` ${fmtDate(plan.cancelledAt, 'MMM d')}` : ''}
                            {Number(plan.remainingBalance) > 0.005 ? <> — the {fmtMoney(Number(plan.remainingBalance))} it deferred is {deferredBack > 0.005 ? 'owed now (in Owed now; the next bill adds it to the past due)' : 'past due again'}</> : null}.
                            {owedNow > 0.005 && <span className="block text-gray-300">Pay {fmtMoney(owedNow)} to bring the account current, or ask {account?.providerName ?? 'them'} for a new arrangement.</span>}
                            <button onClick={() => void reinstatePlan()} disabled={planBusy} className="text-gray-500 hover:text-gray-300 underline">Reinstated?</button>
                          </span>
                        )}
                        {/* Net metering: what this bill deferred, the deferred
                            balance, and when it settles. */}
                        {latestStmt?.trueUpDeferred != null && (
                          <span className="text-sky-400 block">
                            {fmtMoney(Number(latestStmt.trueUpDeferred))} of this bill's {fmtMoney(latestAmt ?? 0)} deferred to true-up
                            {latestStmt.trueUpBalance != null ? ` · ${fmtMoney(Number(latestStmt.trueUpBalance))} deferred in all` : ''}
                            {latestStmt.trueUpDate || account.trueUpDate ? ` · settles ${fmtDate(latestStmt.trueUpDate ?? account.trueUpDate, 'MMM d, yyyy')}` : ''}
                          </span>
                        )}
                      </>
                    );
                  })()}
                  {/* The bill's own penalty deadline — "Late penalty assessed
                      09/09/2026" — is the date that actually costs money, and
                      it always comes from the newest bill, so it rolls
                      forward on its own as each new bill imports. */}
                  {onAutopay(latestStmt) && !isLatestPaid && (autopayDay(latestStmt.dueDate) < todayISO() ? (() => {
                    const k = autopayMissed(latestStmt);
                    return (
                      <span className="block text-amber-300">
                        Autopay&rsquo;s day was {fmtDate(autopayDay(latestStmt.dueDate), 'MMM d')}, and it is not recorded as paid{k ? `: ${autopaySkipWords(k, account?.providerName ?? 'The provider')}` : '.'}{' '}
                        <button onClick={() => setAutopayOpen(true)} className="underline hover:text-amber-200">{k && autopayCanForce(k) ? 'Autopay paid it…' : 'Review autopay…'}</button>
                      </span>
                    );
                  })() : (
                    <span className="block text-emerald-400">Autopay takes it {fmtDate(autopayDay(latestStmt.dueDate), 'MMM d')}{autopayFrom}</span>
                  ))}
                  {latestStmt?.penaltyDate && !isLatestPaid && (() => {
                    // A shut-off notice's cut-off goes on the bill it is about (applyPastDueNotice): that
                    // date is when service stops, not a penalty ("Pay by Dec 2 to avoid a penalty" was a
                    // water shut-off).
                    const shutOff = ((latestStmt.rawDataJson as any)?.alerts ?? []).some((a: unknown) => typeof a === 'string' && /discontinu|shut.?off|disconnect/i.test(a));
                    const ahead = new Date(latestStmt.penaltyDate) >= new Date();
                    return (
                      <span className={`block ${shutOff ? 'text-red-400' : 'text-amber-400'}`}>
                        {shutOff
                          ? (ahead ? `Service shut off ${fmtDate(latestStmt.penaltyDate, 'MMM d')} unless paid` : `Shut-off date passed ${fmtDate(latestStmt.penaltyDate, 'MMM d')}`)
                          : ahead ? `Pay by ${fmtDate(latestStmt.penaltyDate, 'MMM d')} to avoid a penalty`
                            : `Penalty applied ${fmtDate(latestStmt.penaltyDate, 'MMM d')}`}
                      </span>
                    );
                  })()}
                </span>
              );
  // A credit the provider promised, taken off above until the bill shows it (components/utility/PromisedCredits.tsx).
  const pendingCredits = credits.filter(c => c.status === 'PENDING');
  const balanceLine = creditedNow > 0 ? (
    <>
      {balanceSub}
      <span className="block text-emerald-400 mt-1">
        Less {fmtMoney(creditedNow)} credit {account?.providerName ?? 'the provider'} promised ({pendingCredits.map(c => c.reason).join(', ')}) — left out until the bill shows it
        {owedBeforeCredits - creditedNow < -0.005 && <span className="block">{fmtMoney(creditedNow - owedBeforeCredits)} of it will be a credit on the account</span>}
      </span>
    </>
  ) : balanceSub;
  const creditsCard = (className: string) => (
    <PromisedCredits accountId={account!.id} providerName={account!.providerName} credits={credits}
      bills={(statements as any[]).filter(st => !st.isScheduled).map(st => ({ id: st.id, statementDate: st.statementDate, billMonth: st.billMonth, billNth: st.billNth }))}
      nextBillOn={(account as any)?.nextFetch?.on ?? null}
      cycleDays={(account as any)?.nextFetch?.cycleDays ?? null}
      open={creditsOpen} onOpenChange={setCreditsOpen}
      onChange={list => { setAccount((prev: any) => prev ? { ...prev, promisedCredits: list } : prev); }}
      className={className} />
  );

  async function setCadence(billingCadence: string) {
    try {
      await updateUtility(accountId!, { billingCadence } as any);
      setAccount((prev: any) => prev ? { ...prev, billingCadence } : prev);
    } catch { alert('Could not update the billing schedule.'); }
  }

  // The provider's website: saved, read from a bill, or from the directory.
  // Unknown, a search finds it; Save keeps the one the owner lands on.
  const website: { url: string; source: string } | null = account?.website ?? null;
  const siteLabel = website ? new URL(website.url).hostname.replace(/^www\./, '') : null;
  const websiteHref = website?.url ?? `https://www.google.com/search?q=${encodeURIComponent(`${account?.providerName ?? ''} pay bill online login`)}`;
  const openWebsite = () => void openUrl(websiteHref);
  // Saved PDFs read again with the current reader: a reading fix reaches
  // bills already on file. Runs in the background.
  // Check figures against the PDFs: free, now, with a report of each bill (its state is declared above the early returns).
  const runRecheck = async (includeOwnerEdited = false) => {
    setRecheck({ running: true, result: null });
    try { const result = await recheckAccount(account!.id, includeOwnerEdited); setRecheck({ running: false, result }); void reloadAccount(); }
    catch (e: any) { setRecheck({ running: false, result: null, error: e?.response?.data?.error ?? 'The check could not run.' }); }
  };
  const rereadStatements = async () => {
    try {
      const { data } = await api.post('/statements/reread', { utilityAccountId: account!.id });
      toast(data.count ? `Re-reading ${data.count} statement${data.count === 1 ? '' : 's'} — refresh in a few minutes.` : 'No saved statement PDFs to re-read.');
    } catch (e: any) {
      toast(e?.response?.data?.error ?? 'Could not start the re-read.', 'error');
    }
  };

  async function saveWebsite() {
    const typed = prompt(`Website for ${account?.providerName} (paste the page you sign in on):`, website?.url ?? 'https://');
    if (typed == null) return;
    const url = typed.trim();
    try {
      const u = new URL(/^https?:\/\//.test(url) ? url : `https://${url}`);
      await updateUtility(accountId!, { loginUrl: u.toString() } as any);
      await reloadAccount();
      toast('Website saved.');
    } catch { alert('That does not look like a web address.'); }
  }

  // A bill lookup page (InvoiceCloud's "Please Locate Your Account") finds the
  // bills by account number and the name on the bill, with no login.
  const lookupPage = !!account?.lookupPage;
  // What the lookup page asks for beside the account number: a customer ID
  // (Tyler Munis self service) or the name on the bill (InvoiceCloud).
  const byCustomer = account?.lookupKind === 'customer';
  // The FAIR Plan's payment page: the policy number and the mailing ZIP.
  const byZip = account?.lookupKind === 'zip';
  const lookupLabel = byZip ? 'Mailing ZIP code' : byCustomer ? 'Customer ID' : 'Name on the bill';
  const lookupValue: string = (byZip ? account?.lookupZip : byCustomer ? account?.lookupCustomerId : account?.lookupName) ?? '';
  async function saveLookupName(value: string) {
    try {
      await updateUtility(accountId!, byZip ? { lookupZip: value.trim() || null } : byCustomer ? { lookupCustomerId: value.trim() || null } : { lookupName: value.trim() || null });
      await reloadAccount();
      if (value.trim()) { toast('Saved — looking up the bills now.'); void handleSync(); }
      else toast(`${lookupLabel} removed.`);
    } catch { alert(`Could not save the ${lookupLabel.toLowerCase()}.`); }
  }
  function editLookupName() {
    const typed = prompt(`${lookupLabel} for ${account?.providerName} — exactly as the bill prints it:`, lookupValue);
    if (typed != null) void saveLookupName(typed);
  }

  async function openPdf(s: any) {
    try { await openFetched(async () => (await getStatementDownloadUrl(s.id)).url); }
    catch { alert('Could not open PDF.'); }
  }

  // The dialogs, shared by both layouts.
  const modals = (
    <>
      {activityCheck && <ProviderActivityDialog accountId={account.id} provider={account.providerName} owedNow={owedNow} onClose={() => { setActivityCheck(false); void reloadAccount(); }} />}
      {autopayOpen && (
        <AutopayDialog account={account} statements={statements}
          defaultSince={(statements.filter((x: any) => x.dueDate && !x.isDownPayment && !isEffectivelyPaid(x, payments, resolvedByFuture, paidMap)).slice(0, 12).pop()?.dueDate ?? null) as string | null}
          onClose={() => setAutopayOpen(false)}
          onSaved={(recorded, on) => {
            setAutopayOpen(false);
            const total = recorded.reduce((t, l) => t + l.amount, 0);
            toast(on ? (recorded.length ? `Autopay on — ${recorded.length} bill${recorded.length === 1 ? '' : 's'} recorded paid (${fmtMoney(total)}).` : 'Autopay on — each bill is recorded paid on its autopay day.') : 'Autopay off.');
            void reloadAccount();
          }} />
      )}
      {portalLogin && account && (
        <PortalLogin account={account} website={account.lookupUrl ?? account.website?.url ?? null}
          onClose={() => setPortalLogin(false)} onSaved={() => void reloadAccount()} />
      )}
      {showPlanModal && (
        <PaymentPlanModal accountId={accountId!} existing={plan}
          onClose={() => setShowPlanModal(false)}
          onSave={p => { setPlan(p); setShowPlanModal(false); }} />
      )}
      {showLoanModal && (
        <LoanModal accountId={accountId!} existing={loan} arrears={latestPastDue}
          onClose={() => setShowLoanModal(false)}
          onSave={l => { setLoan(l); setShowLoanModal(false); }} />
      )}
      {editingStatement !== null && accountId && (
        <StatementModal
          accountId={accountId}
          statement={editingStatement}
          onClose={() => setEditingStatement(null)}
          onSaved={() => { setEditingStatement(null); getUtility(accountId).then(a => { setAccount(a); setLoan((a as any).loan ?? null); }); }}
        />
      )}
    </>
  );

  if (phone) return (
    <UtilityAccountScreen
      account={account} propertyLabel={propertyLabel}
      statements={statements} payments={payments}
      latestId={latestStmt?.id ?? null}
      balance={owedNow}
      isLatestPaid={isLatestPaid && owedNow <= 0.01} balanceSub={balanceLine}
      momPct={momPct} ytdOperating={ytdTotal} totalPaid={totalPaid} totalFees={totalFees}
      feesData={feesData as any}
      statusOf={(s, idx) => statementStatus(s, payments, statements[idx - 1], s.id === latestStmt?.id, resolvedByFuture, paidMap)}
      isPaid={s => isEffectivelyPaid(s, payments, resolvedByFuture, paidMap)}
      totalDueOf={s => printedTotalOf(s, payments)} paymentsKey={paymentsKey} addedFeeOf={s => addedFeeOf(s, payments)} addedFeeLabel={s => addedFeeLabel(s, payments)}
      markingPaid={markingPaid} markPaid={s => void handleMarkPaid(s)} markUnpaid={s => void handleMarkUnpaid(s)}
      openPdf={s => void openPdf(s)} editStatement={setEditingStatement}
      reload={reloadAccount} sync={() => void handleSync()} syncing={syncing} syncLine={syncLine} cancelSync={() => void cancelFetch(account.id).then(() => { toast('Cancelled — the fetch stops within a few seconds.'); return sync.refresh(); }).catch(() => toast('Could not cancel it.', 'error'))}
      setCadence={c => void setCadence(c)} toggleActive={() => void toggleActive()} remove={() => void handleDelete()}
      revealNumber={() => void toggleAccountNumber()} revealedNumber={revealedAccountNumber}
      siteLabel={siteLabel} openWebsite={openWebsite} saveWebsite={() => void saveWebsite()}
      openPortalLogin={() => setPortalLogin(true)}
      openAutopay={() => setAutopayOpen(true)}
      openActivityCheck={() => setActivityCheck(true)}
      openCreditPromised={() => setCreditsOpen(true)}
      lookupPage={lookupPage} lookupLabel={lookupLabel} lookupValue={lookupValue} saveLookupName={saveLookupName}
      payment={{
        open: showPayForm || !!editPaymentId, editing: !!editPaymentId, saving: savingPayment, canSave: !!payForm.amount,
        fields: paymentFields,
        start: () => { setEditPaymentId(null); resetPayForm(); setShowPayForm(true); },
        edit: openPaymentEdit,
        close: () => { setEditPaymentId(null); setShowPayForm(false); },
        save: () => void savePayment(),
        remove: p => void removePayment(p),
      }}
      arrangements={(loan || plan || account.category === 'INSURANCE') ? (
        <div className="ios-embedded" style={{ marginBottom: 12 }}>
          {account.category === 'INSURANCE' && (
            <PolicyCard accountId={accountId!} propertyId={propertyId!} carrier={account.providerName} account={account} financed={loan?.loanType === 'INSTALLMENT_PLAN'}
              onAccountChange={patch => setAccount((prev: any) => prev ? { ...prev, ...patch } : prev)} />
          )}
          {loan && <LoanCard loan={loan} accountId={accountId!} arrears={latestPastDue} onUpdate={setLoan} onDelete={() => setLoan(null)} insurance={account.category === 'INSURANCE'} />}
          {plan && <PaymentPlanCard plan={plan} accountId={accountId!} onUpdate={setPlan} onDelete={() => setPlan(null)} provider={account?.providerName} onLogDown={logDownPayment} />}
        </div>
      ) : null}
      addPlan={() => setShowPlanModal(true)} addLoan={() => setShowLoanModal(true)} hasPlan={!!plan} hasLoan={!!loan}
      financed={<FinancedOnBill accountId={account.id} providerName={account.providerName} compact always={account.category === 'PHONE' || showFinanced} className="mb-3" />}
      addFinanced={() => setShowFinanced(true)}
      todos={<div className="mb-3"><PaidBackLine accountId={account.id} propertyId={propertyId!} category={account.category} className="mb-3 px-1" />{creditsCard('mb-3')}<TodoList accountId={account.id} propertyId={propertyId!} compact title="To do" collapseKey="sollux:account-todos-collapsed" /></div>}
      charges={<ChargeAnalyticsPanel accountId={account.id} />}
      modals={modals}
    />
  );

  return (
    <div>
      {modals}

      {/* Header */}
      <div className="px-8 pt-10 pb-6 flex items-end justify-between gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-1.5 text-xs text-gray-500 mb-1">
            <Link to="/bills" className="hover:text-gray-300 transition-colors">Bills & accounts</Link>
            <span>›</span>
            <Link to={`/portfolio/${propertyId}?tab=Bills`} className="hover:text-gray-300 transition-colors">{propertyLabel}</Link>
            <span>›</span>
            <span className="text-gray-300">{account.providerName}</span>
          </div>
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-xl flex items-center justify-center text-gray-300"
              style={{ background: 'rgba(255,255,255,0.06)' }}>
              {icon}
            </div>
            <h1 className="text-[28px] leading-9 font-semibold text-white tracking-tight">{account.providerName}</h1>
          </div>
          {/* The account's particulars on one quiet line under the name. */}
          <div className="flex items-center flex-wrap gap-x-3 gap-y-1 mt-2 text-[13px] text-gray-500">
            <span>{(CATEGORY_LABELS as Record<string, string>)[account.category]}</span>
            {/* Billing cadence, editable in place. It was only settable at
                creation, so an account filed as monthly stayed monthly even
                once its bills proved it bi-monthly — and every monthly
                figure derived from it was double. */}
            <select
              value={account.billingCadence ?? 'MONTHLY'}
              onChange={e => void setCadence(e.target.value)}
              title="How often this provider bills — drives the monthly-equivalent maths"
              className="text-[13px] bg-transparent text-gray-500 hover:text-gray-300 focus:outline-none cursor-pointer -ml-1"
              // As wide as the chosen frequency, not the longest one in the list.
              style={{ width: `${((CADENCE_LABELS as Record<string, string>)[account.billingCadence ?? 'MONTHLY'] ?? 'Monthly').length + 3}ch` }}
            >
              {Object.entries(CADENCE_LABELS).map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
            </select>
            {account.isActive === false && (
              <span className="text-xs px-1.5 py-0.5 rounded-full text-gray-400 border border-white/10 bg-white/5">Inactive</span>
            )}
            {/* Net metering: energy charges accrue monthly and settle once a
                year. Set on import from the bill's net-metering summary, or
                by hand here. Only offered where it can apply (electric, solar). */}
            {account.hasTrueUp && <button
              onClick={() => void toggleTrueUp()}
              title={account.hasTrueUp ? 'Net-metering account: charges settle at the annual true-up. Click to turn off.' : 'Mark this as a net-metering (solar) account with an annual true-up'}
              className="hover:text-gray-300 transition-colors"
            >
              {account.hasTrueUp ? `True-up${account.trueUpDate ? ` ${fmtDate(account.trueUpDate, 'MMM d, yyyy')}` : ''}` : 'Set true-up'}
            </button>}
            {/* Paid by the lender from the mortgage escrow: bills kept for the
                record, nothing owed here, left out of costs. The mortgage wins. */}
            {(account.category === 'INSURANCE' || account.category === 'TAXES' || account.escrowLoanId) && (
              <EscrowControl account={account} onChange={patch => setAccount((prev: any) => prev ? { ...prev, ...patch } : prev)} onReload={reloadAccount} />
            )}
            {account.accountNumber && (
              <span className="flex items-center gap-1">
                <span className="tabular-nums">
                  {revealedAccountNumber != null ? revealedAccountNumber : account.accountNumber}
                </span>
                <button
                  onClick={toggleAccountNumber}
                  disabled={revealingAccountNumber}
                  title={revealedAccountNumber != null ? 'Hide account number' : 'Show full account number'}
                  className="text-xs text-gray-500 hover:text-gray-300 transition-colors disabled:opacity-40"
                >
                  {revealingAccountNumber ? '…' : revealedAccountNumber != null ? 'Hide' : 'Show'}
                </button>
              </span>
            )}
            {account.autopay && (
              <button onClick={() => setAutopayOpen(true)} className="text-emerald-400 hover:text-emerald-300 transition-colors"
                title="Each bill is recorded paid on the day autopay takes it. Click to change.">
                Autopay{Number(account.autopayDaysBefore ?? 0) > 0 ? ` ${account.autopayDaysBefore}d before due` : ''}{autopayFrom}
              </button>
            )}
            <ExternalLink href={websiteHref} className="hover:text-gray-300 transition-colors" title={website ? website.url : 'Search for this provider\'s website'}>
              {siteLabel ? `${siteLabel} ↗` : 'Find website ↗'}
            </ExternalLink>
            {(account as any)?.nextFetch && (account as any)?.hasCredentials && (
              <span title={(account as any).nextFetch.learned
                ? `Its bills come about every ${(account as any).nextFetch.cycleDays} days (the longest usual gap between its statements), so Sollux fetches from then; if nothing is there yet it tries again after 1, 2, 4 and then 7 days.`
                : `Not enough bills yet to learn its cycle; using ${(account as any).nextFetch.cycleDays} days.`}>
                {(account as any).nextFetch.on <= todayISO() ? 'Auto-fetch: due now' : `Next auto-fetch ${fmtDate((account as any).nextFetch.on, 'MMM d')}`}
              </span>
            )}
            {/* How its bills come in, and what Sollux falls back on (backend services/fetchLadder.ts). */}
            {account.fetchLadder && (
              <span className={account.fetchLadder.healthy ? 'text-emerald-400' : 'text-amber-400'}
                title={`${account.fetchLadder.why}${account.lastOutcome ? ` Last fetch: ${FETCH_CODE_LABEL[account.lastOutcome.code as keyof typeof FETCH_CODE_LABEL] ?? account.lastOutcome.code}, ${fmtDate(account.lastOutcome.at, 'MMM d')}.` : ''}\n\n${(account.fetchLadder.steps as { rung: string; state: string }[]).map(st => `${RUNG_LABEL[st.rung] ?? st.rung}: ${STEP_LABEL[st.state] ?? st.state}`).join('\n')}`}>
                Bills via {RUNG_LABEL[account.fetchLadder.rung] ?? account.fetchLadder.rung}
              </span>
            )}
            {/* Who gives the website's sign-in code: learned, or set here (backend portalAgent learnCodeFrom). */}
            {(account as any).hasCredentials && (
              <CodeFromSelect accountId={account.id} codeFrom={(account as any).codeFrom} setBy={(account as any).codeFromSetBy}
                onChanged={() => { void getUtility(account.id).then(setAccount); }} />
            )}
          </div>
        </div>
        <div className="flex items-center gap-3">
          {lookupPage && !lookupValue && (
            <button onClick={editLookupName} className="btn text-xs" title={`The bill lookup page finds the bills by account number and ${byCustomer ? 'customer ID' : 'the name the bill is addressed to'}`}>Add {byCustomer ? 'customer ID' : 'name on the bill'}</button>
          )}
          <button onClick={handleSync} disabled={syncing || deleting} className="btn btn-primary">
            {syncing ? 'Syncing…' : 'Sync'}
          </button>
          {(syncing || account.lastSyncStatus === 'PENDING') && (
            <button onClick={() => void cancelFetch(account.id).then(() => { toast('Cancelled — the fetch stops within a few seconds.'); return sync.refresh(); }).catch(() => toast('Could not cancel it.', 'error'))} className="btn text-xs">Cancel</button>
          )}
          {recheck && <RecheckPanel state={recheck} onClose={() => setRecheck(null)} onUsePdf={() => void runRecheck(true)} />}
          {insurerRecords && <InsurerRecordsDialog accountId={account.id} insurer={account.providerName} onClose={() => setInsurerRecords(false)}
            onApplied={() => { setInsurerRecords(false); toast(`Lined up with ${account.providerName}'s records.`); void reloadAccount(); }} />}
          {/* Now-and-then actions, out of the way. */}
          <MoreMenu items={[
            { label: 'Edit account details', onClick: () => setEditingAccount(true), title: 'Name, type, account number, portal login, website, nickname and notes' },
            lookupPage
              ? { label: lookupValue ? lookupLabel : `Add ${lookupLabel.toLowerCase()}`, onClick: editLookupName, title: `The bill lookup page finds the bills by account number and this ${byCustomer ? 'customer ID' : 'name'}` }
              : { label: account.hasCredentials ? 'Portal login' : 'Add portal login', onClick: () => setPortalLogin(true), title: "Let Sollux fetch statements from the provider's website" },
            { label: `${website ? 'Edit' : 'Save'} website link`, onClick: () => void saveWebsite(), title: 'Set the website for this account' },
            { label: account.autopay ? 'Autopay…' : 'Turn on autopay…', onClick: () => setAutopayOpen(true), title: 'The provider takes each bill on its own: Sollux records it paid on that day' },
            { label: 'Check figures against the PDFs', onClick: () => void runRecheck(), title: 'Free: reads the saved PDFs again with the readers that check their own arithmetic, and shows what it changed' },
            { label: 'Credit promised…', onClick: () => setCreditsOpen(true), title: `A charge ${account.providerName} agreed to take off: left out of Owed now, then checked on the bill it should be on` },
            { label: `Check against ${account.providerName}'s account activity…`, onClick: () => setActivityCheck(true), title: "Upload the provider's account activity page: Sollux checks each payment went on the charge it was for, and words a message to send them if not" },
            ...(account.category === 'INSURANCE' ? [{ label: `Line up with ${account.providerName}'s records`, onClick: () => setInsurerRecords(true), title: "Upload the insurer's installments and payments pages; every bill and payment is set to match them, after you see the changes" }] : []),
            { label: 'Re-read statements (AI)', onClick: () => void rereadStatements(), title: "Read this account's saved statement PDFs again with the latest reader" },
            ...(account.category === 'ELECTRIC' || account.category === 'SOLAR' ? [{ label: account.hasTrueUp ? 'Turn off true-up' : 'Set true-up (net metering)', onClick: () => void toggleTrueUp() }] : []),
            ...(!loan ? [{ label: 'Add loan details', onClick: () => setShowLoanModal(true) }] : []),
            ...(!plan ? [{ label: 'Add payment plan', onClick: () => setShowPlanModal(true) }] : []),
            ...(account.category !== 'PHONE' ? [{ label: 'Something financed on this bill', onClick: () => setShowFinanced(true), title: 'Equipment you pay off with this bill: what is left and when it is paid off' }] : []),
            { label: togglingActive ? '…' : account.isActive === false ? 'Reactivate account' : 'Deactivate account', onClick: () => void toggleActive(), disabled: togglingActive, title: account.isActive === false ? 'Reactivate this account' : 'Mark inactive — keeps all history, pauses syncing' },
            { label: deleting ? 'Deleting…' : 'Delete account', onClick: () => void handleDelete(), danger: true, disabled: deleting || syncing },
          ]} />
        </div>
      </div>

      {editingAccount && (
        <EditUtilityModal account={account} onClose={() => setEditingAccount(false)}
          onSaved={() => { void getUtility(account.id).then(setAccount); }} />
      )}
      {account.mfaPrompt && (
        <PortalCodeBanner accountId={account.id} prompt={account.mfaPrompt} requestedAt={account.mfaRequestedAt} providerName={account.providerName} />
      )}
      {account.isActive !== false && account.syncEnabled === false && (
        <p className="mx-6 mt-3 text-xs text-amber-400 flex items-center gap-2 flex-wrap">
          Fetching is off for this account — Sollux does not fetch its bills.
          <button className="btn text-xs" disabled={togglingActive} onClick={turnFetchingOn}>Turn on</button>
        </p>
      )}
      {account.fetchLadder?.action && !syncing && account.syncEnabled !== false && (
        <p className="mx-6 mt-3 text-xs text-amber-400">{account.fetchLadder.action.text}</p>
      )}
      {syncLine && (
        <p className={`mx-6 mt-3 text-xs ${SYNC_TONE[syncLine.tone]}`}>{syncLine.text}</p>
      )}
      {account.lastSyncStatus === 'FAILED' && account.lastSyncError && !syncing && !syncLine && (
        <p className="mx-6 mt-3 text-xs text-red-400">Last sync failed: {account.lastSyncError}</p>
      )}

      {/* An open shut-off or cancellation notice on this account. */}
      <UrgentNotices utilityAccountId={account.id} className="mx-6 mt-3" refreshKey={paymentsKey} />

      {/* What's owed now first: the one figure the page is opened for, and paying it. The rest is one quiet column. */}
      <div className="px-8 pb-2">
        <div className="card p-5 flex flex-wrap items-center gap-x-8 gap-y-4">
          <div>
            <p className="text-[13px] text-gray-500 mb-1">Owed now</p>
            {/* A running-balance account: what the bills still owe, as the provider counts it. */}
            <p className="text-[32px] leading-none font-semibold tracking-tight tabular-nums text-white">{fmtMoney(owedNow)}</p>
            {balanceLine && <p className="text-xs text-gray-500 mt-2">{balanceLine}</p>}
          </div>
          <button onClick={() => { setTab('payments'); setEditPaymentId(null); resetPayForm(); setShowPayForm(true); }} className="btn btn-primary text-sm">Log payment</button>
          <dl className="ml-auto grid grid-cols-[auto_auto] gap-x-4 gap-y-1 text-xs">
            {ytdTotal ? <><dt className="text-gray-500">{currentYear} operating</dt><dd className="text-right tabular-nums text-gray-200">{fmtMoney(ytdTotal)}{ytdExcluded > 0 && <span className="text-gray-500" title="Penalties and arrears installments are not operating cost"> · {fmtMoney(ytdBilled)} billed</span>}</dd></> : null}
            {totalPaid ? <><dt className="text-gray-500">Paid in all</dt><dd className="text-right tabular-nums text-gray-200">{fmtMoney(totalPaid)} · {payments.length} payment{payments.length === 1 ? '' : 's'}</dd></> : null}
            {totalFees > 0 && <><dt className="text-gray-500">Fees & penalties</dt><dd className="text-right tabular-nums text-orange-400">{fmtMoney(totalFees)} · {feesData.length} bill{feesData.length === 1 ? '' : 's'}</dd></>}
            {momPct != null && <><dt className="text-gray-500">Last bill vs the one before</dt><dd className={`text-right tabular-nums ${momPct > 0 ? 'text-red-400' : 'text-emerald-400'}`}>{momPct > 0 ? '↑' : '↓'} {Math.abs(momPct).toFixed(1)}%</dd></>}
          </dl>
        </div>
      </div>

      {/* The payment arrangement and this account's to-dos, under the balance they are about (they were below every bill). */}
      <div className="px-8 pt-4 space-y-4">
        {plan && (
          <div>
            <p className="text-sm font-medium text-white mb-2">Payment arrangement</p>
            <PaymentPlanCard plan={plan} accountId={accountId!} onUpdate={setPlan} onDelete={() => setPlan(null)} provider={account?.providerName} onLogDown={logDownPayment} />
          </div>
        )}
        <PaidBackLine accountId={account.id} propertyId={propertyId!} category={account.category} />
        {/* Credits the provider promised, waiting for the bill that should show them. */}
        {creditsCard('')}
        {/* This account's to-dos (components/todos/TodoList.tsx): every property's are on Home → To do. */}
        <TodoList accountId={account.id} propertyId={propertyId!} compact title="To do for this account" collapseKey="sollux:account-todos-collapsed" />
      </div>

      <div className="px-8 pt-6">
        {/* Tabs + search */}
        <div className="flex items-end justify-between mb-5 border-b border-white/[0.07]">
          {/* Tabs as an underline, not filled gold buttons. */}
          <div className="flex gap-6">
            {([
              ['statements', `Statements`],
              ['payments',   `Payments`],
              ['fees',       `Fees`],
              ['charges',    'Charge breakdown'],
            ] as [Tab, string][]).map(([t, label]) => (
              <button key={t} onClick={() => { setTab(t); setYearFilter('all'); setSearch(''); }}
                className={`pb-3 -mb-px text-sm transition-colors border-b-2 ${
                  tab === t ? 'text-white font-medium border-white' : 'text-gray-500 hover:text-gray-300 border-transparent'
                }`}>
                {label}
              </button>
            ))}
          </div>
          {tab !== 'fees' && tab !== 'charges' && (
            <div className="flex items-center gap-2 pb-2">
              <input type="text"
                placeholder={tab === 'statements' ? 'Search by month, amount…' : 'Search by date, confirmation…'}
                value={search} onChange={e => setSearch(e.target.value)}
                className="text-[13px] px-3 py-1.5 rounded-lg text-gray-300 placeholder-gray-500 focus:outline-none"
                style={{ background: 'rgba(255,255,255,0.05)', width: 180 }}
              />
              <select value={yearFilter} onChange={e => setYearFilter(e.target.value)}
                className="text-[13px] px-1 py-1.5 bg-transparent text-gray-400 hover:text-gray-200 focus:outline-none cursor-pointer">
                <option value="all">All years</option>
                {years.map(y => <option key={y} value={y}>{y}</option>)}
              </select>
              {tab === 'statements' && !selecting && (
                <>
                  <button onClick={() => setSelecting(true)} className="row-action text-[13px]" title="Select statements to delete">Select</button>
                  <button onClick={() => setEditingStatement({})} className="btn text-[13px]">Add</button>
                </>
              )}
              {tab === 'statements' && selecting && (
                <>
                  <button
                    onClick={() => setSelectedIds(new Set(filteredStatements.map(st => st.id)))}
                    className="btn text-xs"
                  >
                    Select all ({filteredStatements.length})
                  </button>
                  <button
                    onClick={handleBulkDelete}
                    disabled={selectedIds.size === 0 || bulkDeleting}
                    className="text-xs px-3 py-1.5 rounded-lg text-red-400 hover:text-red-300 disabled:opacity-40"
                    style={{ background: 'rgba(255,0,0,0.08)', border: '1px solid rgba(255,0,0,0.2)' }}
                  >
                    {bulkDeleting ? 'Deleting…' : `Delete (${selectedIds.size})`}
                  </button>
                  <button
                    onClick={() => { setSelecting(false); setSelectedIds(new Set()); }}
                    className="btn text-xs"
                  >
                    Cancel
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* ── Statements ───────────────────────────────────── */}
        {tab === 'statements' && (
          filteredStatements.length === 0
            ? <EmptyState title="No statements" body={search || yearFilter !== 'all' ? 'No statements match your filter.' : 'Sync this account to pull statement history.'} />
            : (
              /* One list with hairlines between bills, not a stack of outlined boxes. */
              <div className="mb-8 rounded-2xl overflow-hidden" style={{ background: 'rgba(255,255,255,0.025)' }}>
                {/* Each bill as it printed: its own charge, what it carried in, and the total it asked. */}
                <div className="px-5 py-2 flex items-center gap-4 text-[11px] text-gray-500 border-b border-white/[0.06]">
                  {selecting && <span className="w-4 flex-shrink-0" />}
                  <span className="w-20 flex-shrink-0">Month</span>
                  <span className="flex-1" />
                  <span className="w-24 flex-shrink-0 text-right">Due</span>
                  <span className="w-24 flex-shrink-0 text-right" title="This period's own charges">Bill</span>
                  <span className="w-24 flex-shrink-0 text-right" title="Carried in from earlier bills: unpaid balance, or a credit">Carried</span>
                  <span className="w-28 flex-shrink-0 text-right" title="What the statement asked for">Total</span>
                  <span className="w-20 flex-shrink-0" />
                  <span className="w-52 flex-shrink-0" />
                </div>
                {(() => {
                  // Installments scheduled ahead: the next one is listed; the rest fold into one row.
                  const ahead = filteredStatements.filter(isUpcoming);
                  const later = ahead.slice(0, -1);
                  if (!later.length) return null;
                  const first = later[later.length - 1], last = later[0];
                  return (
                    <button type="button" onClick={() => setShowSchedule(v => !v)}
                      className="w-full text-left px-5 py-3 text-xs text-sky-400 hover:text-sky-300" style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                      {showSchedule ? '▾' : '▸'} {later.length} more scheduled installment{later.length === 1 ? '' : 's'} · {periodLabel(first)}{later.length > 1 ? ` – ${periodLabel(last)}` : ''}
                      {!showSchedule && <span className="text-gray-500"> · {fmtMoney(later.reduce((t, x) => t + Number(x.amountDue ?? 0), 0))} in all</span>}
                    </button>
                  );
                })()}
                {filteredStatements.map((s, idx) => {
                  // The schedule beyond the next installment is folded away until opened.
                  const ahead = filteredStatements.filter(isUpcoming);
                  const nextUp = ahead[ahead.length - 1];
                  if (!showSchedule && isUpcoming(s) && s.id !== nextUp?.id) return null;
                  // filteredStatements sorted DESC; [idx-1] is more recent; idx===0 is latest
                  const isLatest = latestStmt?.id === s.id && yearFilter === 'all' && !search;
                  const base = statementStatus(s, payments, filteredStatements[idx - 1], isLatest, resolvedByFuture, paidMap);
                  // The bill whose balance became the payment arrangement was
                  // not paid: it was rolled into the plan (SDG&E's Sep total
                  // is the agreement's original amount). Said so, not "Paid".
                  const intoPlan = !!plan && plan.status !== 'CANCELLED' && plan.startDate && Math.abs(Number(openBalanceOf(s) ?? 0) - Number(plan.totalAmount)) < 0.01
                    && Math.abs(new Date(plan.startDate).getTime() - new Date(s.statementDate).getTime()) < 45 * 864e5;
                  const { color: sc, label: sl } = intoPlan ? { color: 'blue' as any, label: 'In arrangement' } : base;
                  // Everything from the dedicated, editable columns — no
                  // rawDataJson fallback, so edits always show up.
                  // Every row reads exactly as its statement printed it: the
                  // charge, the balance carried in, and their total. Whether
                  // it has since been paid is the pill's job; the account's
                  // live position is the header's. Adjusting rows for later
                  // payments made history disagree with the statements.
                  const pastDue  = s.pastDueCarried != null ? Number(s.pastDueCarried) : null;
                  const totalDue = openBalanceOf(s);
                  const isPaid = isEffectivelyPaid(s, payments, resolvedByFuture, paidMap);
                  // What has been paid toward the older bills that make up
                  // this bill's arrears since it printed. The row keeps the
                  // statement's figures; this says how they stand today.
                  // Toward the older bills in its arrears, plus unfiled money
                  // on the account, which pays the running balance oldest first.
                  const split = paidSinceSplit(s, payments, statements);
                  // …and money filed against this bill itself (a part payment toward it).
                  const paidSince = Number((split.total + linkedTo(s, payments)).toFixed(2));
                  const arrearsPaid = pastDue != null && pastDue > 0 ? split.towardArrears : 0;
                  const liveCarried = pastDue != null && pastDue > 0 ? Number((pastDue - arrearsPaid).toFixed(2)) : liveCarriedOf(s, payments, statements);
                  // Running balance: the bill's share of what the account owes now; otherwise its total less what has been paid since.
                  const owedNow = owedByBill?.has(s.id)
                    ? owedByBill.get(s.id)!
                    : totalDue != null && paidSince > 0.005 ? Math.max(0, Number((totalDue - Math.min(totalDue, paidSince)).toFixed(2))) : null;
                  return (
                    <div key={s.id} className="group px-5 py-4 flex items-center gap-4 border-b border-white/[0.06] last:border-0"
                      style={{
                        background: selectedIds.has(s.id) ? 'rgba(255,60,60,0.06)' : undefined,
                      }}>
                      {selecting && (
                        <input
                          type="checkbox"
                          checked={selectedIds.has(s.id)}
                          onChange={() => setSelectedIds(prev => {
                            const next = new Set(prev);
                            next.has(s.id) ? next.delete(s.id) : next.add(s.id);
                            return next;
                          })}
                          className="w-4 h-4 flex-shrink-0 accent-red-500 cursor-pointer"
                        />
                      )}
                      {/* Month */}
                      <div className="w-20 flex-shrink-0">
                        {/* Labelled by the period billed, not the day the bill
                            was issued. An IID bill issued 1 June covers late
                            April to late May — calling that row "Jun 2026"
                            makes May look absent and double-counts June. */}
                        <p className="text-sm font-semibold text-white">
                          {periodLabel(s)}
                        </p>
                        {s.statementDate && (
                          <p className="text-xs text-gray-600">billed {fmtDate(s.statementDate, 'MMM d')}</p>
                        )}
                        {isLatest && <p className="text-xs text-gray-500 mt-0.5">Latest</p>}
                        {s.isScheduled && ((s as any).rawDataJson?.termPremium ? (
                          (s as any).rawDataJson.termPremium.of ? (
                            <p className="text-xs text-sky-400 mt-0.5" title={`Its share of the ${fmtMoney(Number((s as any).rawDataJson.termPremium.total ?? 0))} premium, paid for the whole term at once and counted in the months it covers.`}>Premium, month {(s as any).rawDataJson.termPremium.share} of {(s as any).rawDataJson.termPremium.of}</p>
                          ) : <p className="text-xs text-sky-400 mt-0.5" title="The policy's premium for its whole term, from the policy document; the carrier's bill replaces it when imported. Once paid it is spread over the months it covers.">Term premium</p>
                        ) : (
                          <p className="text-xs text-sky-400 mt-0.5" title="From the policy's payment schedule; the carrier's bill replaces it when imported.">
                            {isUpcoming(s) && s.id === filteredStatements.filter(isUpcoming).slice(-1)[0]?.id ? 'Next installment' : 'Scheduled'}
                          </p>
                        ))}
                      </div>

                      {/* Billing period + flags */}
                      <div className="flex-1 min-w-0">
                        <p className="text-xs text-gray-500">
                          {s.billingPeriodStart && s.billingPeriodEnd
                            ? `${fmtDate(s.billingPeriodStart, 'MMM d')} – ${fmtDate(s.billingPeriodEnd, 'MMM d, yyyy')}`
                            : 'Billing period —'}
                        </p>
                        {pastDue != null && pastDue > 0 && (
                          // On a running balance the past due is the provider's figure as printed; what is owed now is the row's Owed now.
                          arrearsPaid > 0.005 && !isPaid && !runningOwed ? (
                            <p className="text-xs mt-0.5 text-emerald-500">
                              ✓ Past due on statement {fmtMoney(pastDue)} · {liveCarried <= 0.01 ? 'paid since' : `${fmtMoney(arrearsPaid)} paid since, ${fmtMoney(liveCarried)} still owed`}
                            </p>
                          ) : (
                            <p className={`text-xs mt-0.5 ${isPaid ? 'text-gray-500' : 'text-red-400'}`}>Past due on statement: {fmtMoney(pastDue)}</p>
                          )
                        )}
                        {pastDue != null && pastDue < 0 && (
                          <p className="text-xs text-emerald-500 mt-0.5">✓ Credit applied: −{fmtMoney(-pastDue)}</p>
                        )}
                        {/* An arrangement's installment billed inside this bill
                            (SDG&E "Agreement amount"): part of the total, shown
                            on its own the way the bill prints it. */}
                        {Number(s.paymentPlanAmount ?? 0) > 0 && (
                          <p className={`text-xs mt-0.5 ${isPaid ? 'text-gray-500' : 'text-sky-400'}`}>Payment agreement: {fmtMoney(Number(s.paymentPlanAmount))}</p>
                        )}
                        {s.penaltyDate && !isPaid && (
                          <p className={`text-xs mt-0.5 ${new Date(s.penaltyDate) >= new Date() ? 'text-amber-400' : 'text-red-400'}`}>
                            {new Date(s.penaltyDate) >= new Date()
                              ? `⏰ Penalty after ${fmtDate(s.penaltyDate, 'MMM d, yyyy')}`
                              : `Penalty assessed ${fmtDate(s.penaltyDate, 'MMM d, yyyy')}`}
                          </p>
                        )}
                        {s.usageValue && (
                          <p className="text-xs text-gray-600 mt-0.5">{s.usageValue} {s.usageUnit}</p>
                        )}
                        {/* What made up the total. Extraction has always captured
                            this, but nothing displayed it, so a water bill that
                            splits water from sewer showed only the sum. */}
                        {(() => {
                          const breakdown = (s.rawDataJson as any)?.chargeBreakdown as Record<string, number> | undefined;
                          if (!breakdown || Object.keys(breakdown).length === 0) return null;
                          // A penalty the bill charged that is not among its itemised lines (printed
                          // with the past-due balance, or read from the total) is listed too, so the
                          // charge list and the Fees tab agree.
                          const penalty = Number(s.penaltiesFees ?? 0);
                          const unlisted = penalty > 0.005 && billOwnFees(s, true).length === 0 ? penalty : 0;
                          const count = Object.keys(breakdown).length + (unlisted ? 1 : 0);
                          return (
                            <details className="mt-1">
                              <summary className="text-xs text-gray-600 cursor-pointer hover:text-gray-400 select-none">
                                {count} charge{count === 1 ? '' : 's'}
                              </summary>
                              <div className="mt-1 space-y-0.5">
                                {unlisted > 0 && (
                                  <div className="flex justify-between gap-4 text-xs max-w-xs" title="On the bill as a penalty, but not in its itemised charges">
                                    <span className="text-red-400 truncate">Late payment penalty</span>
                                    <span className="text-red-400">{fmtMoney(unlisted)}</span>
                                  </div>
                                )}
                                {Object.entries(breakdown).map(([label, amount]) => (
                                  <div key={label} className="flex justify-between gap-4 text-xs max-w-xs">
                                    <span className="text-gray-500 truncate">{label}</span>
                                    {/* A credit is a negative line and reads as one. */}
                                    <span className={Number(amount) < 0 ? 'text-green-500' : 'text-gray-400'}>
                                      {fmtMoney(Number(amount))}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            </details>
                          );
                        })()}
                        {/* The owner kept their own amount over what an imported
                            statement read; say what it read. */}
                        {/* Figures from the provider's "your bill is ready" email:
                            the statement itself has not come in yet. */}
                        {(s.rawDataJson as any)?.emailNotice && !s.pdfS3Key && (
                          <p className="text-xs text-gray-500 mt-0.5">From the bill email · statement PDF not on file yet</p>
                        )}
                        <StatementSource s={s} />
                        {typeof (s.rawDataJson as any)?.statementSaid === 'number' && (
                          <p className="text-xs text-gray-500 mt-0.5">Statement read {fmtMoney((s.rawDataJson as any).statementSaid)} · you kept your amount</p>
                        )}
                        {/* The statement's own transaction table — payments,
                            fees and reversals since the last statement — as
                            printed. */}
                        {(() => {
                          const txns = (s.rawDataJson as any)?.transactions as { date: string; description: string; amount: number }[] | undefined;
                          if (!Array.isArray(txns) || txns.length === 0) return null;
                          return (
                            <details className="mt-1">
                              <summary className="text-xs text-gray-600 cursor-pointer hover:text-gray-400 select-none">
                                {txns.length} transaction{txns.length === 1 ? '' : 's'}
                              </summary>
                              <div className="mt-1 space-y-0.5">
                                {txns.map((t, i) => (
                                  <div key={i} className="flex justify-between gap-4 text-xs max-w-xs">
                                    <span className="text-gray-500 truncate">
                                      <span className="text-gray-600 mr-2">{fmtDate(t.date, 'MMM d')}</span>{t.description}
                                    </span>
                                    <span className={Number(t.amount) < 0 ? 'text-green-500' : 'text-gray-400'}>
                                      {Number(t.amount) < 0 ? '−' : ''}{fmtMoney(Math.abs(Number(t.amount)))}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            </details>
                          );
                        })()}
                      </div>

                      {/* Due date */}
                      <div className="text-right flex-shrink-0 w-24">
                        {coveredByCredit(s) ? (
                          // The credit carried in covers the charge; the printed
                          // due date is moot and reads as a demand.
                          <p className="text-xs text-emerald-500">No payment due</p>
                        ) : s.dueDate ? (
                          <>
                            <p className="text-xs text-gray-500">Due {fmtDate(s.dueDate, 'MMM d')}</p>
                            {onAutopay(s) && (() => {
                              const k = autopayMissed(s);
                              return k
                                ? <button onClick={() => setAutopayOpen(true)} title={autopaySkipWords(k, account?.providerName ?? 'The provider')} className="block ml-auto text-[11px] text-amber-300 hover:text-amber-200">Autopay {fmtDate(autopayDay(s.dueDate), 'MMM d')} · not recorded</button>
                                : <p className="text-[11px] text-emerald-500">Autopay {fmtDate(autopayDay(s.dueDate), 'MMM d')}</p>;
                            })()}
                          </>
                        ) : totalDue != null && totalDue <= 0.01 ? (
                          // A bill that asks for nothing prints no due date.
                          <p className="text-xs text-emerald-600">No payment due</p>
                        ) : null}
                      </div>

                      {/* Bill · Carried · Total: the statement's own figures, the total with how it stands now. */}
                      <div className="text-right flex-shrink-0 w-24 tabular-nums">
                        {(() => {
                          const amt = Number(s.amountDue ?? 0);
                          const plan = Number(s.paymentPlanAmount ?? 0);
                          const fee = addedFeeOf(s, payments);
                          const own = Number(((plan > 0 && amt > plan ? amt - plan : amt) - fee).toFixed(2));
                          return (
                            <>
                              <p className="text-sm text-gray-300">{s.amountDue != null ? fmtMoney(own) : '—'}</p>
                              {plan > 0 && amt > plan && <p className="text-xs text-gray-500" title="The arrangement installment billed inside this bill">+ {fmtMoney(plan)} plan</p>}
                              {fee > 0 && <p className="text-xs text-red-400" title="Not on this bill: charged after it went out while it was unpaid (it shows in the next bill's balance), or logged with a payment">+ {fmtMoney(fee)} {addedFeeLabel(s, payments)}</p>}
                            </>
                          );
                        })()}
                      </div>
                      <div className="text-right flex-shrink-0 w-24 tabular-nums">
                        {pastDue != null && Math.abs(pastDue) > 0.005
                          ? <p className={`text-sm ${pastDue < 0 ? 'text-emerald-400' : 'text-amber-300'}`} title={pastDue < 0 ? 'A credit carried in' : 'Unpaid balance carried in'}>{pastDue < 0 ? `−${fmtMoney(-pastDue)}` : fmtMoney(pastDue)}</p>
                          : <p className="text-sm text-gray-600">—</p>}
                      </div>
                      <div className="text-right flex-shrink-0 w-28">
                        {(() => {
                          // The statement's total, paid or not: the charge plus
                          // whatever it carried in (or less a credit).
                          const isFullyPaid = isPaid || (totalDue === 0 && Number(s.amountDue ?? 0) > 0);
                          const amt = Number(s.amountDue ?? 0);
                          // As the statement printed it: a late fee charged afterwards is shown under the bill.
                          const primary = printedTotalOf(s, payments) ?? amt;
                          const plan = Number(s.paymentPlanAmount ?? 0);
                          // A negative amount is a credit memo: money the
                          // provider owes, offsetting the next bill. Rendering
                          // it like a charge reads as a payment demand.
                          if (primary < 0) {
                            return (
                              <>
                                <p className="text-base font-semibold text-emerald-400">
                                  −${Math.abs(primary).toLocaleString('en-US', { minimumFractionDigits: 2 })}
                                </p>
                                <p className="text-xs text-emerald-600">credit — offsets next bill</p>
                              </>
                            );
                          }
                          return (
                            <>
                              <p className="text-base font-semibold text-white">{fmtMoney(primary)}</p>
                              {/* The statement's total stands above; what is
                                  left of it after payments toward its arrears. */}
                              {!isFullyPaid && owedNow != null && (
                                <p className="text-xs text-emerald-500">Owed now: {fmtMoney(Math.max(0, owedNow))}</p>
                              )}
                              {/* Net metering: the charge is this month's energy
                                  cost; most of it is deferred to the true-up and
                                  only the rest was billed now. */}
                              {s.trueUpDeferred != null && Number(s.trueUpDeferred) !== 0 && (
                                <p className="text-xs text-sky-400">
                                  {fmtMoney(Number(s.trueUpDeferred))} deferred to true-up
                                  {' · '}{(() => {
                                    const now = Number((amt - Number(s.trueUpDeferred)).toFixed(2));
                                    if (now < -0.005) return `net credit ${fmtMoney(-now)} this month`;
                                    if (plan > 0 && Math.abs(now - plan) < 0.01) return `${fmtMoney(now)} due now (the arrangement installment)`;
                                    return `billed now ${fmtMoney(now)}`;
                                  })()}
                                </p>
                              )}
                              {/* The charge stands as the bill's figure; the
                                  credit that covers it, and what is left of
                                  that credit afterwards, are the story. */}
                              {isFullyPaid && totalDue != null && totalDue < -0.01 && (
                                <p className="text-xs text-emerald-600">
                                  {coveredByCredit(s) ? 'covered by credit · ' : ''}{fmtMoney(-totalDue)} credit remains
                                </p>
                              )}
                              {coveredByCredit(s) && totalDue != null && totalDue >= -0.01 && (
                                <p className="text-xs text-emerald-600">covered by credit</p>
                              )}
                            </>
                          );
                        })()}
                      </div>

                      <div className="flex-shrink-0 w-20 text-right">
                        <Pill color={sc}>{sl}</Pill>
                      </div>

                      {/* Row actions appear when the row is pointed at (always on touch screens).
                          A fixed width, right-aligned: rows have different actions
                          (Mark paid · Edit vs Unpaid · PDF · Edit), and a group that
                          sized itself pushed the due date, amount and badge of
                          some rows out of line with the rest. */}
                      <div className="flex-shrink-0 w-52 flex items-center justify-end gap-1 row-actions">
                        {!isPaid && (
                          <button
                            onClick={() => handleMarkPaid(s)}
                            disabled={markingPaid === s.id}
                            title="Mark as paid"
                            className="row-action"
                          >
                            {markingPaid === s.id ? '…' : 'Mark paid'}
                          </button>
                        )}
                        {s.paidOverride && (
                          <button
                            onClick={() => void clearMark(s)}
                            disabled={markingPaid === s.id}
                            title={`You marked this bill ${s.paidOverride === 'UNPAID' ? 'unpaid' : 'paid'}. Take the mark off and let the payments logged decide.`}
                            className="row-action"
                          >
                            {markingPaid === s.id ? '…' : 'Auto'}
                          </button>
                        )}
                        {isPaid && (
                          <button
                            onClick={() => handleMarkUnpaid(s)}
                            disabled={markingPaid === s.id}
                            title="This bill is not paid — reopen it"
                            className="row-action"
                          >
                            {markingPaid === s.id ? '…' : 'Unpaid'}
                          </button>
                        )}
                        {s.pdfS3Key && (
                          <button
                            onClick={() => void openPdf(s)}
                            className="row-action"
                          >
                            PDF
                          </button>
                        )}
                        <button
                          onClick={() => setEditingStatement(s)}
                          title="Edit statement"
                          className="row-action"
                        >
                          Edit
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
        )}

        {/* ── Payments ─────────────────────────────────────── */}
        {tab === 'payments' && (
          <div className="mb-3 flex justify-end">
            <button onClick={() => { setEditPaymentId(null); resetPayForm(); setShowPayForm(v => !v); }}
              className="btn btn-primary text-xs">
              {showPayForm ? 'Cancel' : '+ Log payment'}
            </button>
          </div>
        )}

        {tab === 'payments' && (showPayForm || editPaymentId) && (
          <div id="pay-form" className="rounded-xl px-5 py-4 mb-3" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }}>
            <p className="text-xs font-medium text-gray-300 mb-2">
              {editPaymentId ? 'Edit payment' : 'Log a payment toward this account'}
            </p>
            {paymentFields}
            <div className="flex justify-end gap-3 mt-2">
              <button onClick={() => { setEditPaymentId(null); setShowPayForm(false); }}
                className="text-xs text-gray-500 hover:text-gray-300">Cancel</button>
              <button onClick={savePayment} disabled={savingPayment || !payForm.amount}
                className="btn btn-primary text-xs disabled:opacity-40">
                {savingPayment ? '…' : editPaymentId ? 'Save changes' : 'Log payment'}
              </button>
            </div>
          </div>
        )}

        {tab === 'payments' && (
          filteredPayments.length === 0
            ? <EmptyState title="No payments" body={search || yearFilter !== 'all' ? 'No payments match your filter.' : 'Nothing recorded yet — use "Log payment" above.'} />
            : (
              <div className="space-y-2 pb-8">
                {filteredPayments.map(p => (
                  <div key={p.id} className="rounded-xl px-5 py-4 flex items-center gap-4"
                    style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <div className="w-28 flex-shrink-0">
                      <p className="text-sm font-semibold text-white">{fmtDate(p.paymentDate, 'MMM d, yyyy')}</p>
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-gray-300">{p.paymentMethod || 'Payment'}</p>
                      {p.bankAccount && (
                        <p className="text-xs text-gray-500">from {bankAccountLabel(p.bankAccount as any)}</p>
                      )}
                      {p.statement && (
                        <p className="text-xs text-gray-500">
                          toward {billMonthLabel(p.statement)} bill
                          {(p as any).splitGroupId && (() => {
                            const parts = payments.filter((q: any) => q.splitGroupId === (p as any).splitGroupId);
                            const whole = parts.reduce((a: number, q: any) => a + Number(q.amount), 0);
                            const withPlan = parts.some((q: any) => !q.statementId);
                            return parts.length > 1 ? <span className="text-gray-600"> · part of a {fmtMoney(whole)} payment split across {withPlan ? `${parts.length - 1 === 1 ? 'this bill' : `${parts.length - 1} bills`} and the payment arrangement` : `${parts.length} bills`}</span> : null;
                          })()}
                        </p>
                      )}
                      {Number((p as any).planApplied ?? 0) > 0 && (
                        <p className="text-xs text-amber-400">{fmtMoney(Number((p as any).planApplied))} applied to the payment plan</p>
                      )}
                      {Number((p as any).loanApplied ?? 0) > 0 && (
                        <p className="text-xs text-indigo-300">{fmtMoney(Number((p as any).loanApplied))} taken off the loan balance</p>
                      )}
                      {p.confirmationNumber && (
                        <p className="font-mono text-xs text-gray-500 mt-0.5">Conf# {p.confirmationNumber}</p>
                      )}
                      {p.notes && <p className="text-xs text-gray-600 mt-0.5">{p.notes}</p>}
                      <PaymentBreakdownLine b={p.breakdown} statement={statements.find((s: any) => s.id === p.statementId)} payment={p} />
                    </div>
                    <div className="text-right flex-shrink-0 w-28">
                      <p className="text-base font-semibold text-white">{fmtMoney(p.amount)}</p>
                      {Number(p.feeAmount ?? 0) > 0 && <p className="text-xs text-gray-500">+ {fmtMoney(p.feeAmount)} fee · {fmtMoney(Number(p.amount) + Number(p.feeAmount))} out</p>}
                      {/* The fees this payment covered, by kind: logged with it, or on the bill it paid (imported fees). */}
                      {isCreditPayment(p) && <p className="text-xs text-emerald-400">credit — not paid out</p>}
                      {!isCreditPayment(p) && (() => {
                        // One total here; the Applied-to line itemises it by kind.
                        const logged = paymentFees(p);
                        const toFees = Number(p.breakdown?.toFees ?? 0);
                        const parts = logged.length
                          ? logged.map(f => ({ label: feeKindPhrase(f.kind), amount: f.amount }))
                          : toFees > 0 ? feesPaidParts(toFees, statements.find((s: any) => s.id === p.statementId)) : [];
                        if (!parts.length) return null;
                        const total = parts.reduce((t, f) => t + f.amount, 0);
                        // Short enough for this column: "late fee", else "fee(s)" — the kinds are on the Applied line.
                        const word = parts.length > 1 ? 'fees' : parts[0].label === 'late fee' ? 'late fee' : 'fee';
                        return <p className="text-xs text-red-400">incl. {fmtMoney(total)} {word}</p>;
                      })()}
                    </div>
                    <div className="flex-shrink-0 w-20 text-right">
                      <Pill color={p.status === 'PAID' ? 'green' : p.status === 'PENDING' ? 'amber' : 'red'}>{p.status}</Pill>
                    </div>
                    <div className="flex-shrink-0 flex gap-2 text-xs">
                      <button onClick={() => openPaymentEdit(p)} className="text-gray-500 hover:text-amber-400">Edit</button>
                      <button onClick={() => removePayment(p)} disabled={savingPayment}
                        className="text-gray-600 hover:text-red-400 disabled:opacity-40">✕</button>
                    </div>
                  </div>
                ))}
              </div>
            )
        )}

        {/* ── Charge breakdown ─────────────────────────────── */}
        {tab === 'charges' && <ChargeAnalyticsPanel accountId={account.id} />}

        {/* ── Fees & Penalties ─────────────────────────────── */}
        {tab === 'fees' && (
          feesData.length === 0
            ? <EmptyState title="No fees or penalties" body="No fees, penalties, or adjustments found across your statements." />
            : (
              <div className="space-y-4 pb-8">
                {/* Summary cards */}
                <div className="grid grid-cols-2 gap-3 mb-2">
                  {[
                    { label: 'Total penalties / fees', value: fmtMoney(totalPenalties), color: totalPenalties > 0 ? 'text-red-400' : 'text-gray-400' },
                    { label: 'Across', value: `${feesData.length} bills`, color: 'text-amber-400' },
                  ].map(({ label, value, color: c }) => (
                    <div key={label} className="rounded-xl px-4 py-3" style={{ background: '#161616', border: '1px solid rgba(255,255,255,0.06)' }}>
                      <p className="text-xs text-gray-500 mb-1">{label}</p>
                      <p className={`text-lg font-semibold ${c}`}>{value}</p>
                    </div>
                  ))}
                </div>

                {/* What counts as operating cost. Both are cash out; neither is
                    the cost of running the property, so both are excluded by
                    default and can be folded back in here. */}
                <div className="rounded-xl px-4 py-3 space-y-2"
                  style={{ background: '#161616', border: '1px solid rgba(255,255,255,0.06)' }}>
                  <p className="text-xs text-gray-400">Count towards operating cost</p>
                  {([
                    ['includePenalties', 'includePenaltiesInOperating', 'Penalties and late fees'],
                    ['includePaymentPlan', 'includePaymentPlanInOperating', 'Payment plan installments (arrears repayment)'],
                  ] as const).map(([key, apiKey, label]) => (
                    <label key={key} className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={costOptions[key]}
                        onChange={async e => {
                          const next = { ...costOptions, [key]: e.target.checked };
                          setCostOptions(next);
                          // Persisted per account: this changes reported
                          // figures, so it must not differ between browsers.
                          try { await updateCostSettings({ [apiKey]: e.target.checked }); }
                          catch { setCostOptions(costOptions); }
                        }}
                      />
                      {label}
                    </label>
                  ))}
                  <p className="text-xs text-gray-600">
                    Off by default — both are money paid, but neither is what the property
                    cost to run this month.
                  </p>
                </div>

                {/* Per-statement breakdown */}
                {(feesData as any[]).map((r: any) => (
                  <div key={r.id} className="rounded-xl px-5 py-4"
                    style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <div className="flex items-center justify-between mb-3">
                      <p className="text-sm font-semibold text-white">{fmtDate(r.date, 'MMMM yyyy')}</p>
                      <p className="text-sm font-semibold text-orange-400">{fmtMoney(r.total)}</p>
                    </div>
                    <div className="grid grid-cols-2 gap-x-8 gap-y-1.5">
                      {(r.lines as { label: string; amount: number }[]).map(l => (
                        <div key={l.label} className="flex items-center justify-between">
                          <span className="text-xs text-gray-400">{l.label}</span>
                          <span className="text-xs font-medium text-red-400">{fmtMoney(l.amount)}</span>
                        </div>
                      ))}
                      {Math.abs(r.unexplained) > 0.005 && (
                        <div className="flex items-center justify-between">
                          <span className="text-xs text-gray-500">{r.lines.length ? 'Other penalties / fees' : 'Penalties / fees'}{r.lines.length === 0 ? ' (the bill itemises no fee line)' : ''}</span>
                          <span className="text-xs font-medium text-red-400">{fmtMoney(Number(r.unexplained))}</span>
                        </div>
                      )}
                    </div>
                    {(r.dueDate || r.penaltyDate) && (
                      <p className="text-xs text-gray-600 mt-2">
                        {r.dueDate ? `Bill due ${fmtDate(r.dueDate, 'MMM d, yyyy')}` : ''}{r.penaltyDate ? `${r.dueDate ? ' · ' : ''}penalty after ${fmtDate(r.penaltyDate, 'MMM d, yyyy')}` : ''}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )
        )}

        {/* The loan or policy behind the bills, after them (added from More ⋯); a payment arrangement is under the balance. */}
        {(loan || account.category === 'INSURANCE') && (
          <div className="mt-6 mb-8">
            <p className="text-sm font-medium text-white mb-3">{account.category === 'INSURANCE' ? 'Policy' : 'Loan'}</p>
            {account.category === 'INSURANCE' && (
              <PolicyCard accountId={accountId!} propertyId={propertyId!} carrier={account.providerName} account={account} financed={loan?.loanType === 'INSTALLMENT_PLAN'}
                onAccountChange={patch => setAccount((prev: any) => prev ? { ...prev, ...patch } : prev)} />
            )}
            {loan && account.category === 'INSURANCE' && <p className="text-sm font-medium text-white mb-3 mt-2">How the premium is paid</p>}
            {loan && <LoanCard loan={loan} accountId={accountId!} arrears={latestPastDue} onUpdate={setLoan} onDelete={() => setLoan(null)} insurance={account.category === 'INSURANCE'} />}
          </div>
        )}
        <FinancedOnBill accountId={account.id} providerName={account.providerName} always={account.category === 'PHONE' || showFinanced} className="mt-6 mb-8" />
        <div className="mb-8" />
      </div>
    </div>
  );
}

// ─── Add / edit statement (manual entry) ─────────────────────────────────────

function StatementModal({ accountId, statement, onClose, onSaved }: {
  accountId: string; statement: any; onClose: () => void; onSaved: () => void;
}) {
  const isEdit = !!statement?.id;
  const [statementDate, setStatementDate] = useState(statement?.statementDate?.slice(0, 10) ?? todayISO());
  const [dueDate, setDueDate] = useState(statement?.dueDate?.slice(0, 10) ?? '');
  const [amountDue, setAmountDue] = useState(statement?.amountDue != null ? String(statement.amountDue) : '');
  const [amountPaid, setAmountPaid] = useState(statement?.amountPaid != null ? String(statement.amountPaid) : '');
  const [chargesExcludingFees, setChargesExcludingFees] = useState(statement?.chargesExcludingFees != null ? String(statement.chargesExcludingFees) : '');
  const [penaltiesFees, setPenaltiesFees] = useState(statement?.penaltiesFees != null ? String(statement.penaltiesFees) : '');
  const [pastDueCarried, setPastDueCarried] = useState(statement?.pastDueCarried != null ? String(statement.pastDueCarried) : '');
  const [notes, setNotes] = useState(statement?.notes ?? '');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

  const num = (v: string) => v.trim() === '' ? null : parseFloat(v);

  // A bad import leaves rows that have to come off — a duplicate, or one whose
  // figures were read wrong. The endpoint has always existed and the statement
  // history panel uses it; this page simply never offered it, so the only way
  // to remove a statement was to delete the whole account with every other
  // statement, payment and PDF on it.
  async function handleDelete() {
    if (!confirm(
      `Delete this statement?\n\n` +
      `${statementDate}${amountDue ? ` · $${amountDue}` : ''}\n\n` +
      'The stored PDF goes with it. This cannot be undone.'
    )) return;
    setDeleting(true);
    setError('');
    try {
      await deleteStatement(statement.id);
      onSaved();
    } catch (err: any) {
      setError(err?.response?.data?.error || 'Failed to delete statement');
      setDeleting(false);
    }
  }

  async function handleSave() {
    setSaving(true);
    setError('');
    try {
      if (isEdit) {
        await patchStatement(statement.id, {
          statementDate, dueDate: dueDate || null,
          amountDue: num(amountDue), amountPaid: num(amountPaid),
          chargesExcludingFees: num(chargesExcludingFees),
          penaltiesFees: num(penaltiesFees), pastDueCarried: num(pastDueCarried),
          notes: notes || null,
        });
      } else {
        await createStatement({
          utilityAccountId: accountId, statementDate, dueDate: dueDate || null,
          amountDue: num(amountDue), amountPaid: num(amountPaid),
          chargesExcludingFees: num(chargesExcludingFees),
          penaltiesFees: num(penaltiesFees), pastDueCarried: num(pastDueCarried),
          notes: notes || null,
        });
      }
      onSaved();
    } catch (err: any) {
      setError(err?.response?.data?.error || 'Failed to save statement');
    } finally {
      setSaving(false);
    }
  }

  const fieldCls = 'w-full rounded-lg px-3 py-2 text-sm text-white bg-white/5 border border-white/10 focus:border-amber-500/50 outline-none';

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div className="w-full max-w-sm rounded-2xl p-6 space-y-3" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">{isEdit ? 'Edit statement' : 'Add statement'}</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300 text-lg leading-none">×</button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-gray-400 block mb-1">Statement date</label>
            <input type="date" className={fieldCls} value={statementDate} onChange={e => setStatementDate(e.target.value)} />
          </div>
          <div>
            <label className="text-xs text-gray-400 block mb-1">Due date</label>
            <input type="date" className={fieldCls} value={dueDate} onChange={e => setDueDate(e.target.value)} />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-gray-400 block mb-1">Total due <span className="text-gray-500">(this period, w/ fees)</span></label>
            <input type="number" step="0.01" className={fieldCls} value={amountDue} onChange={e => setAmountDue(e.target.value)} placeholder="0.00" />
          </div>
          <div>
            <label className="text-xs text-gray-400 block mb-1">Paid</label>
            <input type="number" step="0.01" className={fieldCls} value={amountPaid} onChange={e => setAmountPaid(e.target.value)} placeholder="0.00" />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-gray-400 block mb-1">Due w/o penalties &amp; fees</label>
            <input type="number" step="0.01" className={fieldCls} value={chargesExcludingFees} onChange={e => setChargesExcludingFees(e.target.value)} placeholder="0.00" />
          </div>
          <div>
            <label className="text-xs text-gray-400 block mb-1">Penalties / fees</label>
            <input type="number" step="0.01" className={fieldCls} value={penaltiesFees} onChange={e => setPenaltiesFees(e.target.value)} placeholder="0.00" />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-gray-400 block mb-1">Past due <span className="text-gray-500">(prior periods)</span></label>
            <input type="number" step="0.01" className={fieldCls} value={pastDueCarried} onChange={e => setPastDueCarried(e.target.value)} placeholder="0.00" />
          </div>
          <div>
            <label className="text-xs text-gray-400 block mb-1">Total due w/ past due</label>
            <div className={`${fieldCls} flex items-center text-gray-300`}>
              {num(amountDue) != null || num(pastDueCarried) != null
                ? `$${((num(amountDue) ?? 0) + (num(pastDueCarried) ?? 0)).toFixed(2)}`
                : '—'}
            </div>
          </div>
        </div>
        <div>
          <label className="text-xs text-gray-400 block mb-1">Comments</label>
          <input className={fieldCls} value={notes} onChange={e => setNotes(e.target.value)} placeholder="e.g. Waste container swap, lock replacement" />
        </div>

        {error && <p className="text-xs text-red-400">{error}</p>}

        <div className="flex items-center gap-2 pt-1">
          {isEdit && (
            <button
              onClick={handleDelete}
              disabled={deleting || saving}
              className="text-xs px-2 py-1 rounded text-red-400 hover:text-red-300 disabled:opacity-50"
              style={{ background: 'rgba(255,0,0,0.08)' }}
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </button>
          )}
          <div className="flex-1" />
          <button onClick={onClose} className="btn text-xs">Cancel</button>
          <button onClick={handleSave} disabled={saving || deleting} className="btn btn-primary text-xs disabled:opacity-50">
            {saving ? 'Saving…' : isEdit ? 'Save' : 'Add statement'}
          </button>
        </div>
      </div>
    </Overlay>
  );
}


/**
 * Editing the policy a billing account pays for: what the statements could
 * not say or said wrong — the policy number, the term, the premium and the
 * installment, limits, deductible, the agent.
 */
function PolicyEditor({ policy, onClose, onSaved }: { policy: any; onClose: () => void; onSaved: () => void }) {
  const str = (v: any) => (v == null ? '' : String(v));
  const [f, setF] = useState({
    policyNumber: str(policy.policyNumber), effectiveDate: str(policy.effectiveDate).slice(0, 10), expirationDate: str(policy.expirationDate).slice(0, 10),
    termPremium: str(policy.termPremium), downPayment: str(policy.downPayment), downPaymentDate: str(policy.downPaymentDate).slice(0, 10),
    premiumAmount: str(policy.premiumAmount), premiumFrequency: policy.premiumFrequency ?? 'MONTHLY',
    deductible: str(policy.deductible), dwellingLimit: str(policy.dwellingLimit), liabilityLimit: str(policy.liabilityLimit),
    agentName: str(policy.agentName), agentPhone: str(policy.agentPhone), agentEmail: str(policy.agentEmail), notes: str(policy.notes),
  });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const num = (v: string) => (v.trim() === '' ? null : Number(v.replace(/[^0-9.]/g, '')));
  async function save() {
    const premium = num(f.premiumAmount);
    if (!(premium && premium > 0)) { setErr('Enter the installment (what one bill asks for).'); return; }
    setSaving(true); setErr('');
    try {
      await updateInsurancePolicy(policy.id, {
        policyNumber: f.policyNumber.trim() || null, effectiveDate: f.effectiveDate || null, expirationDate: f.expirationDate || null,
        termPremium: num(f.termPremium), downPayment: num(f.downPayment), downPaymentDate: f.downPaymentDate || null,
        premiumAmount: premium, premiumFrequency: f.premiumFrequency,
        deductible: num(f.deductible), dwellingLimit: num(f.dwellingLimit), liabilityLimit: num(f.liabilityLimit),
        agentName: f.agentName.trim() || null, agentPhone: f.agentPhone.trim() || null, agentEmail: f.agentEmail.trim() || null, notes: f.notes.trim() || null,
      } as any);
      onSaved();
    } catch (e) { setErr(describeApiError(e, 'Could not save the policy.')); }
    finally { setSaving(false); }
  }
  const field = (label: string, key: keyof typeof f, type = 'text', placeholder = '') => (
    <label className="block">
      <span className="block text-xs text-gray-500 mb-1">{label}</span>
      <input type={type} className="input-dark w-full text-sm" value={f[key]} placeholder={placeholder} onChange={e => setF({ ...f, [key]: e.target.value })} />
    </label>
  );
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {field('Policy number', 'policyNumber')}
        {field('Starts', 'effectiveDate', 'date')}
        {field('Ends', 'expirationDate', 'date')}
        {field('Term premium', 'termPremium', 'text', 'whole term')}
        {field('Down payment', 'downPayment', 'text', 'paid up front')}
        {field('Down payment paid', 'downPaymentDate', 'date')}
        {field('Installment', 'premiumAmount', 'text', 'one bill')}
        <label className="block">
          <span className="block text-xs text-gray-500 mb-1">Billed</span>
          <select className="input-dark w-full text-sm" value={f.premiumFrequency} onChange={e => setF({ ...f, premiumFrequency: e.target.value })}>
            <option value="MONTHLY">Monthly</option><option value="SEMI_ANNUAL">Every 6 months</option><option value="ANNUAL">Once a year</option>
          </select>
        </label>
        {field('Deductible', 'deductible')}
        {field('Dwelling limit', 'dwellingLimit')}
        {field('Liability limit', 'liabilityLimit')}
        {field('Agent', 'agentName')}
        {field('Agent phone', 'agentPhone', 'tel')}
        {field('Agent email', 'agentEmail', 'email')}
      </div>
      {field('Notes', 'notes')}
      {err && <p className="text-xs text-red-400">{err}</p>}
      <div className="flex justify-end gap-2">
        <button onClick={onClose} className="btn text-xs">Cancel</button>
        <button onClick={() => void save()} disabled={saving} className="btn btn-primary text-xs disabled:opacity-50">{saving ? 'Saving…' : 'Save policy'}</button>
      </div>
    </div>
  );
}

/**
 * The policy this billing account is paying for, as the statements state
 * it: number, coverage term, term premium, installment. A carrier's billing
 * account outlives any one policy, so the previous policy stays listed as
 * history once a renewal statement has replaced it.
 */
function PolicyCard({ accountId, propertyId, carrier, account, onAccountChange, financed }: {
  accountId: string; propertyId: string; carrier: string; account: any; onAccountChange: (patch: Record<string, unknown>) => void;
  /** A premium finance agreement pays it: its installments are the finance company's, not the term divided up. */
  financed?: boolean;
}) {
  const [policies, setPolicies] = useState<any[] | null>(null);
  const [editing, setEditing] = useState(false);
  const reloadPolicies = () => getInsurancePolicies({ propertyId }).then(setPolicies).catch(() => setPolicies([]));
  useEffect(() => { void reloadPolicies(); }, [propertyId, accountId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!policies) return null;
  const current = policies.find(p => p.utilityAccountId === accountId);
  // This account's earlier terms: read from its documents (accountRef), or kept under its company's name before that was recorded.
  const previous = policies
    .filter(p => p.id !== current?.id && !p.isActive && (p.utilityAccountId == null) && (p.accountRef === accountId || (!p.accountRef && p.carrier?.toLowerCase() === carrier.toLowerCase())))
    .sort((a, b) => String(b.expirationDate ?? '').localeCompare(String(a.expirationDate ?? '')));
  if (!current && previous.length === 0) return null;
  const money = (v: any) => v == null ? '—' : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  const daysLeft = current?.expirationDate ? Math.ceil((new Date(current.expirationDate).getTime() - Date.now()) / 86400000) : null;
  return (
    <div className="mx-6 mb-4 rounded-xl p-4" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
      <div className="flex items-center justify-between mb-2">
        <p className="text-sm font-semibold text-white">Policy</p>
        <div className="flex items-center gap-2">
          {current && !editing && <button onClick={() => setEditing(true)} className="text-xs text-gray-400 hover:text-white">Edit</button>}
          {current && <span className={`pill ${daysLeft != null && daysLeft < 45 ? 'pill-amber' : 'pill-green'}`}>{daysLeft != null && daysLeft < 0 ? 'Expired' : 'Active'}</span>}
        </div>
      </div>
      {current && editing ? (
        <PolicyEditor policy={current} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); void reloadPolicies(); }} />
      ) : current ? (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
          <div><p className="text-xs text-gray-500">Policy number</p><p className="text-gray-200">{current.policyNumber ?? '—'}</p></div>
          <div><p className="text-xs text-gray-500">Coverage</p><p className="text-gray-200">{current.effectiveDate ? fmtDate(current.effectiveDate, 'MMM d, yyyy') : '—'} – {current.expirationDate ? fmtDate(current.expirationDate, 'MMM d, yyyy') : '—'}{daysLeft != null && daysLeft >= 0 ? <span className="text-gray-500"> · {daysLeft}d left</span> : null}</p></div>
          <div><p className="text-xs text-gray-500">Term premium</p><p className="text-gray-200">{money(current.termPremium)}</p></div>
          <div><p className="text-xs text-gray-500">{financed ? 'Paid' : 'Installment'}</p><p className="text-gray-200">{financed ? 'Through premium financing (below)'
            : current.premiumFrequency === 'ANNUAL' && current.termPremium != null && Math.abs(Number(current.premiumAmount) - Number(current.termPremium)) < 0.02 ? 'Once for the term'
            : Number(current.premiumAmount) > 0 ? `${money(current.premiumAmount)} / ${String(current.premiumFrequency ?? '').toLowerCase().replace('_', '-') || 'term'}` : '—'}</p></div>
          {current.downPayment != null && <div><p className="text-xs text-gray-500">Down payment</p><p className="text-gray-200">{money(current.downPayment)}{current.downPaymentDate ? <span className="text-gray-500"> · paid {fmtDate(current.downPaymentDate, 'MMM d, yyyy')}</span> : null}</p></div>}
          {(() => {
            // The term premium is the down payment plus the installments: say how many, or that they do not add up.
            const term = Number(current.termPremium ?? 0), down = Number(current.downPayment ?? 0), inst = Number(current.premiumAmount ?? 0);
            if (financed || !term || !inst || current.downPayment == null) return null;
            const count = (term - down) / inst;
            const whole = Math.round(count);
            return Math.abs(count - whole) < 0.02 && whole > 0
              ? <p className="col-span-2 md:col-span-3 text-xs text-gray-500 self-end">{money(down)} down + {whole} installments of {money(inst)} = {money(term)}</p>
              : <p className="col-span-2 md:col-span-3 text-xs text-amber-400 self-end">Down payment and installments do not divide the term premium evenly — check the figures ({money(term - down)} left over ÷ {money(inst)} = {count.toFixed(2)} installments).</p>;
          })()}
          {current.notes && <p className="col-span-2 md:col-span-4 text-xs text-gray-500">{current.notes}</p>}
          <div className="col-span-2 md:col-span-4"><PolicyDetails policy={current} propertyId={propertyId} /></div>
        </div>
      ) : <p className="text-xs text-gray-500">No current policy linked to this account.</p>}
      {current && account?.escrowLoanId && (
        <EscrowFunding account={account} policy={current} onAccountChange={onAccountChange} />
      )}
      {previous.length > 0 && (
        <div className="mt-3 pt-2" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
          <p className="text-xs text-gray-500 mb-1">Previous</p>
          {previous.map(p => (
            <details key={p.id} className="text-xs text-gray-400">
              <summary className="cursor-pointer">
                {p.carrier && p.carrier.toLowerCase() !== carrier.toLowerCase() ? `${p.carrier} · ` : ''}{p.policyNumber ?? 'Policy'} · {p.effectiveDate ? fmtDate(p.effectiveDate, 'MMM d, yyyy') : '—'} – {p.expirationDate ? fmtDate(p.expirationDate, 'MMM d, yyyy') : '—'}{p.termPremium ? ` · ${money(p.termPremium)}` : ''}{p.notes ? <span className="text-gray-600"> · {p.notes}</span> : null}
              </summary>
              <div className="mt-2 mb-1"><PolicyDetails policy={p} propertyId={propertyId} /></div>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * What a policy's term costs part by part (the premium, each tax and fee, the agency's fee) and a month of it,
 * every limit its coverage section printed, the deductible, and its document — as read from the policy's papers.
 */
function PolicyDetails({ policy, propertyId }: { policy: any; propertyId: string }) {
  const [err, setErr] = useState('');
  const lines: { label: string; amount: number }[] = Array.isArray(policy.premiumLinesJson) ? policy.premiumLinesJson : [];
  const limits: { label: string; amount: number; note?: string | null }[] = Array.isArray(policy.coverageJson) ? policy.coverageJson : [];
  const term = policy.termPremium != null ? Number(policy.termPremium) : null;
  const months = policy.effectiveDate && policy.expirationDate
    ? Math.max(1, Math.round((new Date(policy.expirationDate).getTime() - new Date(policy.effectiveDate).getTime()) / (86400000 * 30.4375))) : 12;
  const big = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  if (!lines.length && !limits.length && !policy.documentUrl && policy.deductible == null) return null;
  async function openDoc() {
    setErr('');
    try { await openFetched(async () => { const r = await openPropertyFile(propertyId, `policy:${policy.id}`); if (!r.url) throw new Error('no link'); return r.url; }); }
    catch (e) { setErr(describeApiError(e, 'Could not open the policy document.')); }
  }
  return (
    <div className="grid md:grid-cols-2 gap-4 text-xs mt-1">
      {lines.length > 0 && (
        <div>
          <p className="text-gray-500 mb-1">What the term costs</p>
          {lines.map(l => (
            <div key={l.label} className="flex justify-between gap-3 py-0.5" style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
              <span className="text-gray-300">{l.label}</span><span className="text-gray-200 tabular-nums">{fmtMoney(l.amount)}</span>
            </div>
          ))}
          {term != null && (
            <>
              <div className="flex justify-between gap-3 py-0.5 font-semibold" style={{ borderTop: '1px solid rgba(255,255,255,0.12)' }}>
                <span className="text-white">{months === 12 ? 'A year' : `${months} months`}</span><span className="text-white tabular-nums">{fmtMoney(term)}</span>
              </div>
              <div className="flex justify-between gap-3 py-0.5 text-gray-400"><span>A month</span><span className="tabular-nums">{fmtMoney(Math.round((term / months) * 100) / 100)}</span></div>
            </>
          )}
        </div>
      )}
      {(limits.length > 0 || policy.deductible != null) && (
        <div>
          <p className="text-gray-500 mb-1">Coverage</p>
          {limits.map(l => (
            <div key={l.label} className="flex justify-between gap-3 py-0.5" style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
              <span className="text-gray-300">{l.label}{l.note ? <span className="text-gray-500"> · {l.note}</span> : null}</span><span className="text-gray-200 tabular-nums">{big(Number(l.amount))}</span>
            </div>
          ))}
          {policy.deductible != null && (
            <div className="flex justify-between gap-3 py-0.5" style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
              <span className="text-gray-300">Deductible</span><span className="text-gray-200 tabular-nums">{fmtMoney(Number(policy.deductible))}</span>
            </div>
          )}
        </div>
      )}
      {policy.documentUrl && (
        <div className="md:col-span-2">
          <button onClick={() => void openDoc()} className="text-amber-400 hover:text-amber-300">Policy document</button>
          <span className="text-gray-600"> · also on the property's Documents tab</span>
          {err && <span className="text-red-400"> · {err}</span>}
        </div>
      )}
    </div>
  );
}

/** What "Check figures against the PDFs" did to each bill, and what it left and why. */
function RecheckPanel({ state, onClose, onUsePdf }: { state: { running: boolean; result: AccountRecheckResult | null; error?: string }; onClose: () => void; onUsePdf: () => void }) {
  const r = state.result;
  const word = { fixed: 'Put right', same: 'Already right', 'not-read': "Not a layout the free readers know (an AI re-read can read it)", 'owner-edited': 'Left: you edited it by hand', email: 'From an email (no PDF)' } as const;
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="card p-5 w-full max-w-lg space-y-3 max-h-[85vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <p className="text-sm font-semibold text-white">Figures checked against the PDFs</p>
        {state.running && <p className="text-sm text-gray-400">Reading the saved PDFs…</p>}
        {state.error && <p className="text-sm text-red-400">{state.error}</p>}
        {r && (
          <>
            <ul className="text-sm text-gray-300 space-y-1">
              <li>{r.fixed ? `${r.fixed} bill${r.fixed === 1 ? '' : 's'} put right from their PDFs` : 'No bill needed changing from its PDF'}</li>
              {r.feesRemoved > 0.005 && <li>{fmtMoney(r.feesRemoved)} of late fees that were not fees taken off</li>}
              {r.feesRemoved < -0.005 && <li>{fmtMoney(-r.feesRemoved)} of late fees found between bills</li>}
              {r.emailSplit > 0 && <li>{r.emailSplit} bill{r.emailSplit === 1 ? '' : 's'} from emails split into what was carried and its own charge</li>}
              {r.loan && ('none' in r.loan
                ? <li className="text-gray-400">{r.loan.none}</li>
                : <li>Loan updated: {r.loan.balance != null ? `${fmtMoney(r.loan.balance)} balance` : 'balance unknown'}{r.loan.rate != null ? ` · ${r.loan.rate}%` : ''}{r.loan.payment != null ? ` · ${fmtMoney(r.loan.payment)} a month` : ''}{r.loan.dueDay ? ` · due on the ${r.loan.dueDay}${r.loan.dueDay % 10 === 1 && r.loan.dueDay !== 11 ? 'st' : r.loan.dueDay % 10 === 2 && r.loan.dueDay !== 12 ? 'nd' : r.loan.dueDay % 10 === 3 && r.loan.dueDay !== 13 ? 'rd' : 'th'}` : ''}</li>)}
            </ul>
            <div className="text-xs space-y-1 border-t pt-2" style={{ borderColor: 'rgba(255,255,255,0.08)' }}>
              {r.lines.map(l => (
                <div key={l.statementId} className="flex justify-between gap-3">
                  <span className="text-gray-400">{fmtDate(l.statementDate, 'MMM d, yyyy')}</span>
                  <span className={l.outcome === 'fixed' ? 'text-emerald-400' : l.outcome === 'owner-edited' ? 'text-amber-300' : 'text-gray-500'}>
                    {word[l.outcome]}{l.outcome === 'fixed' && l.before && l.after ? `: ${fmtMoney(l.before.charge)} → ${fmtMoney(l.after.charge)}${l.after.carried ? ` + ${fmtMoney(l.after.carried)} carried` : ''}` : ''}
                  </span>
                </div>
              ))}
            </div>
            {r.ownerEdited > 0 && (
              <div className="rounded-lg px-3 py-2 text-xs" style={{ background: 'rgba(251,191,36,0.08)' }}>
                <p className="text-amber-300">{r.ownerEdited} bill{r.ownerEdited === 1 ? ' was' : 's were'} edited by hand, so {r.ownerEdited === 1 ? 'it was' : 'they were'} left as you entered {r.ownerEdited === 1 ? 'it' : 'them'}.</p>
                <button onClick={onUsePdf} className="text-amber-400 hover:text-amber-300 underline mt-1">Use the PDFs' figures for {r.ownerEdited === 1 ? 'it' : 'them'} too</button>
              </div>
            )}
          </>
        )}
        <div className="flex justify-end"><button onClick={onClose} className="btn text-xs">Close</button></div>
      </div>
    </Overlay>
  );
}

/**
 * Where a statement's figures came from, and what Sollux did to them — so a bill that reads
 * differently from its neighbours says why (a web page saved before the PDF was out, an email's
 * total, figures you typed, a correction to make it add up).
 */
function StatementSource({ s }: { s: any }) {
  const raw = (s.rawDataJson ?? {}) as Record<string, any>;
  const tags: { text: string; tone: string; title?: string }[] = [];
  if (raw.lineUp) tags.push({ text: `Lined up with ${String(raw.lineUp.from ?? "the insurer's records")}`, tone: 'text-emerald-400', title: `Set from the insurer's installments and payments on ${String(raw.lineUp.at ?? '').slice(0, 10)}; re-reads leave these figures` });
  else if (raw.ownerEditedAt) tags.push({ text: 'Edited by you', tone: 'text-amber-300', title: 'You changed these figures by hand; re-reads and checks leave them' });
  if (raw.pageSaved) tags.push(raw.pdfToCome === false
    ? { text: "Saved from the provider's website", tone: 'text-gray-500', title: "The provider's bill page, saved as the statement: this website shows bills as pages and gives no PDF" }
    : { text: 'Saved web page · PDF to come', tone: 'text-sky-300', title: "The provider's bill page, saved before the PDF was out; Sollux fetches the PDF and it replaces this" });
  else if (raw.emailNotice) { if (s.pdfS3Key) tags.push({ text: 'From the bill email', tone: 'text-gray-400' }); }
  else if (s.pdfS3Key) {
    const from = raw.source === 'portal' ? "Statement PDF · fetched from the provider's website"
      : raw.source === 'email' ? 'Statement PDF · from your email'
      : raw.source === 'drive_import' ? 'Statement PDF · from Google Drive'
      : raw.source === 'pdf_import' ? 'Statement PDF · uploaded'
      : 'Statement PDF';
    tags.push({ text: from, tone: 'text-gray-500' });
  } else if (!raw.emailNotice) tags.push({ text: 'Entered by hand · no PDF', tone: 'text-gray-500' });
  if (raw.splitFromEmailTotal) tags.push({ text: "Split from the email's total", tone: 'text-gray-400', title: "The email gave only the total; what the bill before left unpaid was taken out of it" });
  if (raw.identityFixed) tags.push({ text: 'Corrected to add up to the printed total', tone: 'text-emerald-400', title: raw.identityFixed === 'charge' ? 'The charge was misread; set from the printed total less what was carried' : raw.identityFixed === 'carried' ? 'The carried balance was misread; set from the bill before less payments since' : 'A carried balance was counted on a bill that asks only for its own charge' });
  if (raw.recheckedFromText) tags.push({ text: `Checked against the PDF ${String(raw.recheckedFromText).slice(5).replace('-', '/')}`, tone: 'text-emerald-400' });
  if (raw.extractedBy === 'text' && !raw.recheckedFromText) tags.push({ text: 'Read without AI', tone: 'text-gray-500' });
  if (!tags.length) return null;
  return (
    <p className="text-[11px] mt-0.5 flex flex-wrap gap-x-2">
      {tags.map((t, i) => <span key={i} className={t.tone} title={t.title}>{t.text}</span>)}
    </p>
  );
}
