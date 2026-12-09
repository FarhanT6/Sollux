import { useSearchParams } from 'react-router-dom';
import IncomeTaxTab from '../components/taxes/IncomeTaxTab';
import ScheduleETab from '../components/taxes/ScheduleETab';
import ContractorsTab from '../components/taxes/ContractorsTab';
import PropertyTaxTab from '../components/taxes/PropertyTaxes';
import { PageHeader } from '../components/ui';
import { usePhone, Screen, Segmented } from '../ios';

/** Taxes: property tax (components/taxes/PropertyTaxes.tsx, also the property page's Tax tab), income tax, 1099s, Schedule E. */

const TABS = [
  { key: 'property', label: 'Property tax' },
  { key: 'income', label: 'Income tax — federal & state' },
  { key: 'w9', label: 'W-9s & 1099s' },
  { key: 'schedule-e', label: 'Schedule E' },
] as const;
type TabKey = typeof TABS[number]['key'];

export default function TaxesPage() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as TabKey) || 'property';
  const phone = usePhone();
  if (phone) return (
    <Screen title="Taxes" back>
      <Segmented<TabKey> label="Section" value={tab} onChange={t => setParams({ tab: t }, { replace: true })}
        options={[{ value: 'property', label: 'Property' }, { value: 'income', label: 'Income' }, { value: 'w9', label: '1099s' }, { value: 'schedule-e', label: 'Sched. E' }]} />
      {tab === 'property' ? <PropertyTaxTab />
        : <div className="ios-embedded">{tab === 'income' ? <IncomeTaxTab /> : tab === 'w9' ? <ContractorsTab /> : <ScheduleETab />}</div>}
    </Screen>
  );
  return (
    <div>
      <PageHeader title="Taxes" subtitle="Property tax, federal and state income tax, and the W-9s and 1099s behind them" />
      <div className="px-6 pt-4 flex gap-1 flex-wrap">
        {TABS.map(t => (
          <button key={t.key} onClick={() => setParams({ tab: t.key }, { replace: true })}
            className={`text-xs px-3 py-1.5 rounded-lg font-medium ${tab === t.key ? 'bg-gold-500 text-white' : 'text-gray-400 hover:text-gray-200'}`}
            style={tab === t.key ? undefined : { background: 'rgba(255,255,255,0.05)' }}>{t.label}</button>
        ))}
      </div>
      {tab === 'property' && <PropertyTaxTab />}
      {tab === 'income' && <div className="px-6 py-5"><IncomeTaxTab /></div>}
      {tab === 'w9' && <div className="px-6 py-5"><ContractorsTab /></div>}
      {tab === 'schedule-e' && <div className="px-6 py-5"><ScheduleETab /></div>}
    </div>
  );
}

