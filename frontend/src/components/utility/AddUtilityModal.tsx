import { useState, useEffect } from 'react';
import { createUtility, getUtilities, getUnits, upsertUtilityLoan, getLoans } from '../../api/client';
import { Modal, Field, Input, Select } from '../ui';
import type { UtilityCategory, Unit, Loan } from '../../types';
import { CATEGORY_LABELS, LOAN_TYPE_LABELS, INSURANCE_TYPE_LABELS } from '../../types';
import { describeApiError, normalizeUrlInput } from '../../lib/apiError';
import { CADENCE_LABELS, describeCadenceAmount, type Cadence } from '../../lib/cadence';

const PROVIDER_SLUGS: Record<string, string> = {
  'SDGE': 'sdge',
  'SoCal Gas': 'socal-gas',
  'IID': 'iid',
  'WM': 'wm',
  'Republic Services': 'republic-services',
  'Cox': 'cox',
  'FPL': 'fpl',
  'Spectrum': 'spectrum',
  'T-Mobile': 'tmobile',
  'AT&T': 'att',
  'Brevard County Water': 'brevard-water',
  'Vista Irrigation District': 'vid',
  'City of Oceanside': 'city-oceanside',
  'City of Imperial': 'city-imperial',
  'City of El Centro': 'city-el-centro',
  'City of Brawley': 'city-brawley',
  'Service Finance (Solar)': 'service-finance',
  'Bamboo Insurance': 'bamboo-insurance',
  'Safeco Insurance': 'safeco',
};

// Which category each preset provider belongs under, so the picker only
// shows providers relevant to the category you've selected instead of
// dumping every electric/insurance/loan servicer into one flat wall of tiles.
const PROVIDER_CATEGORIES: Record<string, UtilityCategory> = {
  'SDGE': 'ELECTRIC', 'IID': 'ELECTRIC', 'FPL': 'ELECTRIC',
  'SoCal Gas': 'GAS',
  'Brevard County Water': 'WATER', 'Vista Irrigation District': 'WATER',
  'City of Oceanside': 'WATER', 'City of Imperial': 'WATER',
  'City of El Centro': 'WATER', 'City of Brawley': 'WATER',
  'WM': 'TRASH', 'Republic Services': 'TRASH',
  'Cox': 'INTERNET', 'Spectrum': 'INTERNET',
  'T-Mobile': 'PHONE', 'AT&T': 'PHONE',
  'Service Finance (Solar)': 'SOLAR',
  'Bamboo Insurance': 'INSURANCE', 'Safeco Insurance': 'INSURANCE',
};


interface Props {
  propertyId: string;
  onClose: () => void;
  onSuccess: () => void;
}

type LoanDetailsForm = {
  interestRate: string; monthlyPayment: string; originalAmount: string; downPayment: string;
  currentBalance: string; originationDate: string; maturityDate: string;
};

// The same terms the account's "Loan Details" editor takes, so a loan can
// be entered in full the moment the account is created.
function LoanDetailFields({ details, onChange }: { details: LoanDetailsForm; onChange: (key: keyof LoanDetailsForm, value: string) => void }) {
  const original = parseFloat(details.originalAmount);
  const down = parseFloat(details.downPayment);
  return (
    <div className="mt-3">
      <p className="text-xs text-gray-400 mb-2">Loan details <span className="text-gray-600">(optional — can be filled in later)</span></p>
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="text-xs text-gray-500 block mb-1">Interest rate (%)</label>
          <Input type="number" step="0.001" value={details.interestRate} onChange={e => onChange('interestRate', e.target.value)} placeholder="e.g. 6.5" />
        </div>
        <div>
          <label className="text-xs text-gray-500 block mb-1">Monthly payment ($)</label>
          <Input type="number" step="0.01" value={details.monthlyPayment} onChange={e => onChange('monthlyPayment', e.target.value)} placeholder="0.00" />
        </div>
        <div>
          <label className="text-xs text-gray-500 block mb-1">Original loan amount ($)</label>
          <Input type="number" step="0.01" value={details.originalAmount} onChange={e => onChange('originalAmount', e.target.value)} placeholder="0.00" />
        </div>
        <div>
          <label className="text-xs text-gray-500 block mb-1">Down payment ($)</label>
          <Input type="number" step="0.01" value={details.downPayment} onChange={e => onChange('downPayment', e.target.value)} placeholder="0" />
          {original > 0 && down > 0 && (
            <p className="text-xs text-gray-600 mt-1">Financed: ${(original - down).toLocaleString('en-US', { minimumFractionDigits: 2 })}</p>
          )}
        </div>
        <div>
          <label className="text-xs text-gray-500 block mb-1">Current balance ($)</label>
          <Input type="number" step="0.01" value={details.currentBalance} onChange={e => onChange('currentBalance', e.target.value)} placeholder="0.00" />
        </div>
        <div>
          <label className="text-xs text-gray-500 block mb-1">Origination date</label>
          <Input type="date" value={details.originationDate} onChange={e => onChange('originationDate', e.target.value)} />
        </div>
        <div>
          <label className="text-xs text-gray-500 block mb-1">Maturity date</label>
          <Input type="date" value={details.maturityDate} onChange={e => onChange('maturityDate', e.target.value)} />
        </div>
      </div>
    </div>
  );
}

export default function AddUtilityModal({ propertyId, onClose, onSuccess }: Props) {
  const [step, setStep] = useState<'provider' | 'credentials'>('provider');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    providerName: '',
    providerSlug: '',
    category: 'ELECTRIC' as UtilityCategory,
    accountNumber: '',
    username: '',
    password: '',
    loginUrl: '',
    notes: '',
    useGmail: false,
    // What a bill lookup page asks for beside the account number (no login needed).
    lookupCustomerId: '',
    lookupName: '',
  });
  const [selectedTile, setSelectedTile] = useState('');
  const [otherName, setOtherName] = useState('');
  const [customProviders, setCustomProviders] = useState<Record<string, { slug: string; category: string }>>({});
  const [isLoan, setIsLoan] = useState(false);
  const [loanType, setLoanType] = useState('OTHER');
  // The loan's terms, taken here rather than on a second screen after the
  // account exists. Anything left blank can be filled in from the account.
  const [loanDetails, setLoanDetails] = useState({
    interestRate: '', monthlyPayment: '', originalAmount: '', downPayment: '',
    currentBalance: '', originationDate: '', maturityDate: '',
  });
  const setLoanDetail = (key: keyof typeof loanDetails, value: string) => setLoanDetails(prev => ({ ...prev, [key]: value }));
  const loanDetailPayload = () => {
    const num = (s: string) => (s.trim() === '' ? null : parseFloat(s));
    return {
      lender: form.providerName, loanType,
      accountLast4: form.accountNumber ? form.accountNumber.replace(/\D/g, '').slice(-4) || null : null,
      interestRate: num(loanDetails.interestRate), monthlyPayment: num(loanDetails.monthlyPayment),
      originalAmount: num(loanDetails.originalAmount), downPayment: num(loanDetails.downPayment),
      currentBalance: num(loanDetails.currentBalance),
      originationDate: loanDetails.originationDate || null, maturityDate: loanDetails.maturityDate || null,
    };
  };
  const hasLoanDetails = () => Object.values(loanDetails).some(v => v.trim() !== '');
  const [insuranceType, setInsuranceType] = useState('PROPERTY');
  // Paid by the lender from the mortgage escrow (home insurance, property
  // tax): which loan. The bills are kept for the record but nothing is owed
  // on them here — the mortgage payment carries it, so it counts once.
  const [propertyLoans, setPropertyLoans] = useState<Loan[]>([]);
  const [escrowLoanId, setEscrowLoanId] = useState('');
  useEffect(() => {
    getLoans({ propertyId, isActive: true }).then(ls => setPropertyLoans(ls.filter(l => !l.isPersonal))).catch(() => {});
  }, [propertyId]);
  const escrowEligible = form.category === 'INSURANCE' || form.category === 'TAXES';
  // How this account bills. Defaults differ by category because the common
  // case does: a utility bills monthly, a policy usually once a term.
  const [billingCadence, setBillingCadence] = useState('MONTHLY');
  const [termMonths, setTermMonths] = useState('12');
  const [expectedAmount, setExpectedAmount] = useState('');
  // Which unit this meter serves. A multi-unit property can carry several
  // meters for one utility, and "IID ****1111" vs "IID ****2222" says nothing
  // about which is which.
  const [units, setUnits] = useState<Unit[]>([]);
  const [servesUnitId, setServesUnitId] = useState('');
  const [serviceLabel, setServiceLabel] = useState('');

  // Providers added via "Other" on any property don't live in the static
  // PROVIDER_SLUGS list, so without this they'd vanish from the picker the
  // next time you go to add a utility — pull in every distinct provider
  // name/slug/category the user has already used and merge them in as extra
  // tiles, grouped under whichever category they were actually added under.
  useEffect(() => {
    getUtilities().then(accounts => {
      const extra: Record<string, { slug: string; category: string }> = {};
      for (const a of accounts) {
        if (!PROVIDER_SLUGS[a.providerName] && !extra[a.providerName]) {
          extra[a.providerName] = { slug: a.providerSlug, category: a.category };
        }
      }
      setCustomProviders(extra);
    }).catch(() => {});
  }, []);

  // The unit picker is only worth showing on a property that has units.
  useEffect(() => {
    getUnits({ propertyId }).then(setUnits).catch(() => {});
  }, [propertyId]);

  const allProviders: Record<string, string> = {
    ...Object.fromEntries(Object.entries(customProviders).map(([name, p]) => [name, p.slug])),
    ...PROVIDER_SLUGS,
  };
  // Only show providers that belong to the currently-selected category, so
  // picking "Electric" doesn't surface loan servicers, insurance carriers,
  // and other unrelated custom providers in the same wall of tiles.
  const providersForCategory = Object.keys(allProviders).filter(name => {
    if (customProviders[name]) return customProviders[name].category === form.category;
    return PROVIDER_CATEGORIES[name] === form.category;
  });

  const monthlyPreview = describeCadenceAmount(
    billingCadence as Cadence,
    parseFloat(expectedAmount) || 0,
    parseInt(termMonths, 10) || null,
  );

  function set(key: string, value: string | boolean) {
    setForm(prev => ({ ...prev, [key]: value }));
  }

  function selectCategory(category: string) {
    // Clear the provider selection too — a tile picked under the old
    // category rarely still makes sense once the category changes.
    setSelectedTile('');
    setOtherName('');
    // An insurance account that bills monthly is the exception, not the rule,
    // so start it on a term. Switching back to a utility restores monthly.
    setBillingCadence(category === 'INSURANCE' ? 'TERM' : 'MONTHLY');
    setForm(prev => ({ ...prev, category: category as UtilityCategory, providerName: '', providerSlug: '' }));
  }

  function selectProvider(name: string) {
    setSelectedTile(name);
    if (name === 'Other') {
      set('providerName', otherName);
      set('providerSlug', 'gmail-fallback');
    } else {
      set('providerName', name);
      set('providerSlug', allProviders[name] || 'gmail-fallback');
    }
  }

  // A search across every provider, whatever the category: picking one sets its category.
  const [providerQuery, setProviderQuery] = useState('');
  const categoryOf = (name: string): UtilityCategory | undefined =>
    (customProviders[name]?.category as UtilityCategory | undefined) ?? PROVIDER_CATEGORIES[name];
  const queryWords = providerQuery.toLowerCase().split(/\s+/).filter(Boolean);
  const providerMatches = queryWords.length
    ? Object.keys(allProviders).filter(name => {
        const hay = `${name} ${CATEGORY_LABELS[categoryOf(name) as UtilityCategory] ?? ''}`.toLowerCase();
        return queryWords.every(w => hay.includes(w));
      }).sort((a, b) => Number(!a.toLowerCase().startsWith(queryWords[0])) - Number(!b.toLowerCase().startsWith(queryWords[0])) || a.localeCompare(b))
    : [];
  function pickFound(name: string) {
    const cat = categoryOf(name);
    if (cat && cat !== form.category) selectCategory(cat);
    selectProvider(name);
    setProviderQuery('');
  }
  function addTyped() {
    const name = providerQuery.trim();
    if (!name) return;
    setSelectedTile('Other');
    handleOtherNameChange(name);
    setProviderQuery('');
  }

  function handleOtherNameChange(value: string) {
    setOtherName(value);
    set('providerName', value);
    set('providerSlug', 'gmail-fallback');
  }

  async function handleSubmit() {
    if (!form.providerName) { setError('Please select a provider'); return; }
    if (!form.useGmail && !form.accountNumber.trim()) { setError('Account number is required'); return; }
    setLoading(true);
    setError('');
    try {
      const account = await createUtility({
        propertyId,
        providerName: form.providerName,
        providerSlug: form.useGmail ? 'gmail-fallback' : form.providerSlug,
        category: form.category,
        accountNumber: form.accountNumber || undefined,
        username: form.useGmail ? undefined : form.username,
        password: form.useGmail ? undefined : form.password,
        loginUrl: normalizeUrlInput(form.loginUrl),
        lookupCustomerId: form.lookupCustomerId.trim() || undefined,
        lookupName: form.lookupName.trim() || undefined,
        notes: form.notes || undefined,
        unitId: servesUnitId || undefined,
        serviceLabel: serviceLabel || undefined,
        billingCadence: billingCadence as any,
        termMonths: billingCadence === 'TERM' && termMonths ? parseInt(termMonths, 10) : undefined,
        expectedAmount: expectedAmount ? parseFloat(expectedAmount) : undefined,
        insuranceType: form.category === 'INSURANCE' ? insuranceType : undefined,
        escrowLoanId: escrowEligible && escrowLoanId ? escrowLoanId : undefined,
        loanType: (form.category === 'LOAN' || form.category === 'CREDIT_CARD') ? loanType : undefined,
      });
      // LOAN/CREDIT_CARD categories auto-link on the backend; the checkbox
      // below only applies to other categories that also happen to be a loan (e.g. a
      // solar financing account still categorized as SOLAR).
      const linksLoan = form.category === 'LOAN' || form.category === 'CREDIT_CARD' || isLoan;
      if (linksLoan && (hasLoanDetails() || (isLoan && form.category !== 'LOAN' && form.category !== 'CREDIT_CARD'))) {
        // LOAN/CREDIT_CARD accounts get their loan created server-side; this
        // fills in its terms. Other categories create the link here.
        await upsertUtilityLoan(account.id, loanDetailPayload());
      }
      onSuccess();
      onClose();
    } catch (err: any) {
      setError(describeApiError(err, 'Failed to add utility account'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <Modal
      title="Add utility account"
      onClose={onClose}
      footer={
        <>
          <button className="btn text-xs" onClick={onClose}>Cancel</button>
          {step === 'provider'
            ? <button className="btn btn-primary text-xs" onClick={() => setStep('credentials')} disabled={!form.providerName}>
                Next →
              </button>
            : <button className="btn btn-primary text-xs" onClick={handleSubmit} disabled={loading}>
                {loading ? 'Connecting…' : 'Connect account'}
              </button>
          }
        </>
      }
    >
      {step === 'provider' ? (
        <div>
          <Field label="Search providers" htmlFor="provider-search">
            <Input id="provider-search" autoFocus value={providerQuery}
              onChange={e => setProviderQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); if (providerMatches[0]) pickFound(providerMatches[0]); else addTyped(); } }}
              placeholder="e.g. SDG&E, Mohela, Cox, State Farm" />
          </Field>
          {queryWords.length > 0 && (
            <div className="mb-4 -mt-2 space-y-1">
              {providerMatches.slice(0, 12).map(name => (
                <button key={name} onClick={() => pickFound(name)}
                  className="w-full flex items-center justify-between gap-3 text-left text-xs px-3 py-2 rounded-lg border bg-white/5 border-white/10 text-gray-200 hover:border-white/20">
                  <span>{name}</span>
                  <span className="text-gray-500">{CATEGORY_LABELS[categoryOf(name) as UtilityCategory] ?? ''}</span>
                </button>
              ))}
              <button onClick={addTyped}
                className="w-full text-left text-xs px-3 py-2 rounded-lg border border-dashed border-white/15 text-amber-400 hover:text-amber-300">
                {providerMatches.length ? `Not listed? Add “${providerQuery.trim()}” as ${CATEGORY_LABELS[form.category]}` : `Add “${providerQuery.trim()}” as ${CATEGORY_LABELS[form.category]} — pick the category below if it is something else`}
              </button>
            </div>
          )}

          <Field label="Category" htmlFor="category" required>
            <Select
              id="category"
              value={form.category}
              onChange={e => selectCategory(e.target.value)}
            >
              {(Object.keys(CATEGORY_LABELS) as UtilityCategory[]).map(c => (
                <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
              ))}
            </Select>
          </Field>

          <Field label="Provider" required hint={providersForCategory.length === 0 ? `No saved providers under ${CATEGORY_LABELS[form.category]} yet — pick "Other" below to add one.` : 'Any provider with a website login can sync: add the login on the account and Sollux fetches its statements.'}>
            {/* One scroll for the whole form (a box scrolling inside it caught the swipe on a phone). */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
              {providersForCategory.map(name => {
                return (
                  <button
                    key={name}
                    onClick={() => selectProvider(name)}
                    className={`text-xs px-2 py-2 rounded-lg border text-left transition-colors relative ${
                      selectedTile === name
                        ? 'bg-amber-500/10 border-amber-500/30 text-amber-400 font-medium'
                        : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                    }`}
                  >
                    {name}
                  </button>
                );
              })}
              <button
                onClick={() => selectProvider('Other')}
                className={`text-xs px-2 py-2 rounded-lg border text-left transition-colors ${
                  selectedTile === 'Other'
                    ? 'bg-amber-500/10 border-amber-500/30 text-amber-400 font-medium'
                    : 'bg-white/5 border-white/10 text-gray-300 hover:border-white/20'
                }`}
              >
                Other
              </button>
            </div>
          </Field>

          {selectedTile === 'Other' && (
            <Field label="Utility/service name" htmlFor="other-name" required>
              <Input
                id="other-name"
                autoFocus
                value={otherName}
                onChange={e => handleOtherNameChange(e.target.value)}
                placeholder="e.g. Keystone HOA"
              />
            </Field>
          )}

          {form.providerName && (
            <p className="text-xs text-gray-400 mt-1">
              Selected: <span className="font-medium text-gray-700">{form.providerName}</span>
            </p>
          )}
        </div>
      ) : (
        <div>
          <div className="mb-4 p-3 bg-amber-500/10 border border-amber-500/20 rounded-lg">
            <p className="text-xs font-medium text-amber-300">{form.providerName}</p>
            <p className="text-xs text-amber-400">Your credentials are encrypted with AES-256 before storage and never logged.</p>
          </div>

          <div className="mb-4 p-3 bg-white/5 rounded-lg">
            <label className="text-xs text-gray-400 block mb-1">
              Nickname <span className="text-gray-600">(optional)</span>
            </label>
            <Input value={serviceLabel} onChange={e => setServiceLabel(e.target.value)}
              placeholder="e.g. House, Unit 3, Laundry room, Irrigation" />
            <p className="text-xs text-gray-500 mt-1">
              Shown on the account card. Two meters for the same provider are otherwise
              told apart only by account number.
            </p>
            {units.length > 0 && (
              <div className="mt-3">
                <label className="text-xs text-gray-400 block mb-1">
                  Serves unit <span className="text-gray-600">(optional)</span>
                </label>
                <Select value={servesUnitId} onChange={e => setServesUnitId(e.target.value)}>
                  <option value="">Shared / whole property</option>
                  {units.map(u => (
                    <option key={u.id} value={u.id}>{u.unitLabel}</option>
                  ))}
                </Select>
                <p className="text-xs text-gray-500 mt-1">
                  Links this meter to a unit, so a unit's page can show what it costs to run.
                </p>
              </div>
            )}
          </div>

          <div className="mb-4 p-3 bg-white/5 rounded-lg">
            <label className="text-xs text-gray-400 block mb-1">How often does this bill?</label>
            <Select value={billingCadence} onChange={e => setBillingCadence(e.target.value)}>
              {Object.entries(CADENCE_LABELS).map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
            </Select>
            {billingCadence === 'TERM' && (
              <div className="mt-2">
                <label className="text-xs text-gray-400 block mb-1">Term length (months)</label>
                <Input type="number" min="1" value={termMonths}
                  onChange={e => setTermMonths(e.target.value)} placeholder="12" />
              </div>
            )}
            {billingCadence !== 'MONTHLY' && (
              <div className="mt-2">
                <label className="text-xs text-gray-400 block mb-1">
                  Expected amount per bill <span className="text-gray-600">(optional)</span>
                </label>
                <Input type="number" step="0.01" min="0" value={expectedAmount}
                  onChange={e => setExpectedAmount(e.target.value)} placeholder="e.g. 2040.00" />
                {monthlyPreview && (
                  <p className="text-xs text-gray-500 mt-1">{monthlyPreview}</p>
                )}
              </div>
            )}
            <p className="text-xs text-gray-500 mt-2">
              Used to spread the cost across months. A bill that doesn't arrive monthly
              would otherwise land in one month's total at full value.
            </p>
          </div>

          {form.category === 'INSURANCE' && (
            <div className="mb-4 p-3 bg-white/5 rounded-lg">
              <p className="text-xs text-gray-400 mb-2">
                This will also appear under <span className="text-gray-300 font-medium">Portfolio → Insurance</span> for this property — add the premium amount and dates there. Deactivating this account later marks that policy inactive too.
              </p>
              <label className="text-xs text-gray-400 block mb-1">Insurance type</label>
              <Select value={insuranceType} onChange={e => setInsuranceType(e.target.value)}>
                {Object.entries(INSURANCE_TYPE_LABELS).map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>
                ))}
              </Select>
            </div>
          )}

          {escrowEligible && (
            <div className="mb-4 p-3 bg-white/5 rounded-lg">
              <label className="flex items-start gap-2 cursor-pointer">
                <input type="checkbox" checked={!!escrowLoanId || escrowLoanId === 'pick'} className="mt-0.5"
                  onChange={e => setEscrowLoanId(e.target.checked ? (propertyLoans[0]?.id ?? 'pick') : '')} />
                <span className="text-xs text-gray-300">
                  <span className="font-medium">Paid by the lender from escrow</span> — the mortgage payment already includes this, so the bills here are kept for the record and read as paid. Nothing is owed on them and they are left out of the property's costs; the mortgage carries it.
                </span>
              </label>
              {escrowLoanId && (
                <div className="mt-2">
                  <label className="text-xs text-gray-400 block mb-1">Which mortgage pays it</label>
                  {propertyLoans.length === 0 ? (
                    <p className="text-xs text-amber-400">No loan on this property yet — add the mortgage under Portfolio → Loans first, then set this on the account.</p>
                  ) : (
                    <Select value={escrowLoanId === 'pick' ? '' : escrowLoanId} onChange={e => setEscrowLoanId(e.target.value || 'pick')}>
                      <option value="">Choose a loan…</option>
                      {propertyLoans.map(l => (
                        <option key={l.id} value={l.id}>{l.lender}{l.accountLast4 ? ` ····${l.accountLast4}` : ''}{l.escrowAmount ? ` · escrow $${Number(l.escrowAmount).toFixed(2)}/mo` : ''}</option>
                      ))}
                    </Select>
                  )}
                </div>
              )}
            </div>
          )}

          {(form.category === 'LOAN' || form.category === 'CREDIT_CARD') ? (
            <div className="mb-4 p-3 bg-white/5 rounded-lg">
              <p className="text-xs text-gray-400 mb-2">
                This will also appear under <span className="text-gray-300 font-medium">Portfolio → Loans</span> for this property — if a loan with this lender name already exists there unlinked, it'll link to it instead of creating a duplicate. Add the balance/rate/payment there.
              </p>
              <label className="text-xs text-gray-400 block mb-1">Loan type</label>
              <Select value={loanType} onChange={e => setLoanType(e.target.value)}>
                {Object.entries(LOAN_TYPE_LABELS).filter(([v]) => v !== 'MORTGAGE').map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>
                ))}
              </Select>
              <LoanDetailFields details={loanDetails} onChange={setLoanDetail} />
            </div>
          ) : (
            /* Loan link on a non-LOAN/CREDIT_CARD category — e.g. a solar financing account still categorized as SOLAR */
            <div className="mb-4 p-3 bg-white/5 rounded-lg">
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={isLoan}
                  onChange={e => setIsLoan(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-xs text-gray-300">
                  <span className="font-medium">This is also a loan</span> (auto, student, solar financing, etc.) — links it under <span className="text-gray-300 font-medium">Portfolio → Loans</span> too. Add the balance/rate/payment there.
                </span>
              </label>
              {isLoan && (
                <div className="mt-2">
                  <label className="text-xs text-gray-400 block mb-1">Loan type</label>
                  <Select value={loanType} onChange={e => setLoanType(e.target.value)}>
                    {Object.entries(LOAN_TYPE_LABELS).filter(([v]) => v !== 'MORTGAGE').map(([v, l]) => (
                      <option key={v} value={v}>{l}</option>
                    ))}
                  </Select>
                  <LoanDetailFields details={loanDetails} onChange={setLoanDetail} />
                </div>
              )}
            </div>
          )}

          {/* Gmail option */}
          <div className="mb-4 p-3 bg-white/5 rounded-lg flex items-start gap-2">
            <input
              type="checkbox"
              id="use-gmail"
              checked={form.useGmail}
              onChange={e => set('useGmail', e.target.checked)}
              className="mt-0.5"
            />
            <label htmlFor="use-gmail" className="text-xs text-gray-300 cursor-pointer">
              <span className="font-medium">Use Gmail instead</span> — Parse bills from your email automatically (no password needed)
            </label>
          </div>

          {!form.useGmail && (
            <>
              <Field label="Username / Email" htmlFor="username">
                <Input
                  id="username"
                  type="text"
                  autoComplete="off"
                  value={form.username}
                  onChange={e => set('username', e.target.value)}
                  placeholder="Your login email or username"
                />
              </Field>
              <Field label="Password" htmlFor="password">
                <Input
                  id="password"
                  type="password"
                  autoComplete="new-password"
                  value={form.password}
                  onChange={e => set('password', e.target.value)}
                  placeholder="Your account password"
                />
              </Field>
            </>
          )}

          <Field
            label={form.category === 'INSURANCE' ? 'Account number (policy number)' : 'Account number'}
            htmlFor="acct"
            required
            hint={
              form.category === 'INSURANCE'
                ? 'Your policy number — also saved as the policy number on the linked Portfolio → Insurance entry'
                : form.providerSlug === 'wm'
                ? 'Enter full WM account number, e.g. 8-92846-35002 — used to match this property when one login has multiple service addresses'
                : 'Found on your bill or provider portal — used to match this property when one login covers multiple accounts'
            }
          >
            <Input
              id="acct"
              value={form.accountNumber}
              onChange={e => set('accountNumber', e.target.value)}
              placeholder={form.category === 'INSURANCE' ? 'Policy number' : form.providerSlug === 'wm' ? 'e.g. 8-92846-35002' : 'Full account number from your bill'}
            />
          </Field>

          <Field label="Pay/login link (optional)" htmlFor="login-url" hint="Where you sign in — or, for a biller with no login (City of Oceanside), the page where you find a bill by account number">
            <Input
              id="login-url"
              value={form.loginUrl}
              onChange={e => set('loginUrl', e.target.value)}
              placeholder="https://provider.com/login"
            />
          </Field>

          {!form.useGmail && (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Customer number (optional)" htmlFor="lookup-customer" hint="If the bill prints one beside the account number">
                <Input id="lookup-customer" value={form.lookupCustomerId} onChange={e => set('lookupCustomerId', e.target.value)} placeholder="As the bill prints it" />
              </Field>
              <Field label="Name on the bill (optional)" htmlFor="lookup-name" hint="Some bill lookup pages ask for it">
                <Input id="lookup-name" value={form.lookupName} onChange={e => set('lookupName', e.target.value)} placeholder="As the bill prints it" />
              </Field>
            </div>
          )}

          <Field label="Notes (optional)" htmlFor="notes">
            <Input
              id="notes"
              value={form.notes}
              onChange={e => set('notes', e.target.value)}
              placeholder="e.g. 1017 Trash, Laundry Room meter"
            />
          </Field>

          {error && <p className="text-xs text-red-500 mt-2">{error}</p>}
        </div>
      )}
    </Modal>
  );
}
