import { useCallback, useEffect, useState } from 'react';
import { getPropertyFacts, getPropertyReport, startPropertyReport, updateProperty, type PropertyFacts, type PropertyReportRun, type PropertyResearch, type MoneyRange, type PropertyOpportunity, type CompsCheck, type ValueSpan } from '../../api/client';
import { toast } from '../../lib/toast';
import { describeApiError } from '../../lib/apiError';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';

const whole = (n: number | null | undefined) => (n == null ? '—' : fmtMoney(Math.round(n)).replace(/\.00$/, ''));
const range = (r: MoneyRange | null | undefined) => (!r ? '—' : r.low === r.high ? whole(r.low) : `${whole(r.low)}–${whole(r.high)}`);
const pct = (n: number | null | undefined) => (n == null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(1)}%`);
const tone = (n: number | null | undefined) => (n == null ? 'text-gray-500' : n > 0.05 ? 'text-red-400' : n < -0.05 ? 'text-emerald-400' : 'text-gray-400');
const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
const CATEGORY: Record<string, string> = { rent: 'Rent', units: 'More units', use: 'Use', zoning: 'Zoning', expansion: 'Expansion', tax: 'Tax', insurance: 'Insurance', financing: 'Financing', operations: 'Operations', exit: 'Sell / exchange', other: 'Other' };

function Card({ title, sub, children }: { title: string; sub?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl p-5" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
      <h3 className="text-sm font-semibold text-white">{title}</h3>
      {sub && <p className="text-xs text-gray-500 mt-0.5">{sub}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div>
      <p className="text-[11px] text-gray-500">{label}</p>
      <p className="text-base font-semibold text-white tabular-nums">{value}</p>
      {hint && <p className="text-[11px] text-gray-600">{hint}</p>}
    </div>
  );
}

function Sources({ urls }: { urls: string[] }) {
  if (!urls.length) return null;
  return (
    <p className="text-[11px] text-gray-500 mt-1.5">Sources: {urls.map((u, i) => (
      <span key={u}>{i > 0 && ' · '}<a href={u} target="_blank" rel="noreferrer" className="text-amber-400/80 hover:text-amber-300">{host(u)}</a></span>
    ))}</p>
  );
}

function OpportunityCard({ o, rank }: { o: PropertyOpportunity; rank: number }) {
  const [open, setOpen] = useState(rank <= 2);
  return (
    <div className="rounded-lg p-4" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
      <button onClick={() => setOpen(v => !v)} className="w-full text-left">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="text-sm font-semibold text-white">{rank}. {o.title}</p>
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-white/5 text-gray-400">{CATEGORY[o.category] ?? o.category} · {o.confidence} confidence</span>
        </div>
        <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-3">
          <Stat label="Adds a year" value={range(o.annualGain)} />
          <Stat label="Adds to value" value={range(o.valueGain)} />
          <Stat label="Costs" value={range(o.cost)} />
          <Stat label="Takes" value={o.timeline || '—'} />
        </div>
      </button>
      {open && (
        <div className="mt-3 space-y-2 text-xs text-gray-300">
          <p className="whitespace-pre-line">{o.why}</p>
          {o.steps.length > 0 && <ol className="list-decimal ml-4 space-y-0.5 text-gray-400">{o.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>}
          {o.risks && <p className="text-amber-400/90">Watch for: {o.risks}</p>}
          <Sources urls={o.sources} />
        </div>
      )}
    </div>
  );
}

const span = (v: ValueSpan | null | undefined) => (!v ? '—' : `${whole(v.low)}–${whole(v.high)}`);
const mid = (r: MoneyRange | null | undefined) => (r ? Math.round((r.low + r.high) / 2 / 1000) * 1000 : null);

/**
 * What the property is worth: the research's comparable sales and rentals, its valuation by sales and by
 * income, and the same worked out in code from those comparables (backend lib/compsValue.ts) — with Save to
 * make it the property's value on file (equity, cap rate, the tax appeal check all read it).
 */
function Value({ propertyId, r, check, f, onSaved }: { propertyId: string; r: PropertyResearch; check: CompsCheck | null; f: PropertyFacts | null; onSaved: () => void }) {
  const [saving, setSaving] = useState(false);
  const v = r.valuation;
  const sales = r.comps?.sales ?? [];
  const rentals = r.comps?.rentals ?? [];
  if (!v && !sales.length) return null;
  const s = r.subject;
  const value = mid(v?.conclusion ?? null);
  const onFile = f?.property.estimatedValue ?? null;
  async function save() {
    if (value == null) return;
    setSaving(true);
    try {
      await updateProperty(propertyId, { estimatedValue: value, valuationDate: todayISO(), valuationNotes: `From ${sales.length} comparable sale${sales.length === 1 ? '' : 's'} and its income (Strategy report): ${range(v?.conclusion)}` } as any);
      toast(`Saved ${whole(value)} as the property’s value.`);
      onSaved();
    } catch (e) { toast(describeApiError(e, 'Could not save the value.'), 'error'); }
    finally { setSaving(false); }
  }
  const facts: string[] = [];
  if (s?.beds != null) facts.push(`${s.beds} bed`);
  if (s?.baths != null) facts.push(`${s.baths} bath`);
  if (s?.buildingSqft) facts.push(`${s.buildingSqft.toLocaleString()} sq ft`);
  if (s?.lotSqft) facts.push(`${s.lotSqft.toLocaleString()} sq ft lot`);
  if (s?.units) facts.push(`${s.units} unit${s.units === 1 ? '' : 's'}`);
  if (s?.yearBuilt) facts.push(`built ${s.yearBuilt}`);
  if (s?.lastSale) facts.push(`last sold ${s.lastSale.date ? fmtDate(s.lastSale.date, 'MMM yyyy') : ''} for ${whole(s.lastSale.price)}`.replace('sold  for', 'sold for'));
  return (
    <Card title="What it’s worth — from comparable sales and its income" sub="Recent sales and rentals nearby, the research’s valuation, and the same worked out by Sollux from those sales.">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <Stat label="Concluded value" value={range(v?.conclusion)} hint={onFile != null ? `${whole(onFile)} on file` : 'none on file'} />
        <Stat label="By comparable sales" value={range(v?.bySales)} hint={check?.bySqft ? `Sollux: ${span(check.bySqft)}` : undefined} />
        <Stat label="By income" value={range(v?.byIncome)} hint={v?.marketCapRatePct ? `at ${v.marketCapRatePct.low}–${v.marketCapRatePct.high}% cap rates` : undefined} />
        <Stat label="At market rents" value={span(check?.atMarketRents)} hint={v?.marketRentRoll ? `${whole(v.marketRentRoll)}/mo at market vs ${whole(f?.rentRollMonthly)} now` : undefined} />
      </div>
      {value != null && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button onClick={() => void save()} disabled={saving} className="btn text-xs disabled:opacity-40">{saving ? 'Saving…' : `Save ${whole(value)} as this property’s value`}</button>
          <span className="text-[11px] text-gray-500">Equity, the cap rate and the tax-appeal check read the value on file.</span>
        </div>
      )}
      {facts.length > 0 && <p className="text-xs text-gray-400 mt-3">This property: {facts.join(' · ')}</p>}
      {s && <Sources urls={s.sources} />}
      {v?.reasoning && <p className="text-xs text-gray-300 mt-3 whitespace-pre-line">{v.reasoning}</p>}
      {check && (check.perSqft || check.perUnit || check.byIncome) && (
        <div className="mt-3 text-xs text-gray-400 space-y-0.5">
          <p className="text-gray-300">Sollux’s math from these comparables:</p>
          {check.perSqft && <p>Price per sq ft {whole(check.perSqft.low)}–{whole(check.perSqft.high)} (middle of {check.perSqft.n} sale{check.perSqft.n === 1 ? '' : 's'}, median {whole(check.perSqft.mid)}){check.bySqft ? ` → ${span(check.bySqft)} for this building` : ''}</p>}
          {check.perUnit && <p>Price per unit {whole(check.perUnit.low)}–{whole(check.perUnit.high)} ({check.perUnit.n} sale{check.perUnit.n === 1 ? '' : 's'}){check.byUnit ? ` → ${span(check.byUnit)} for its units` : ''}</p>}
          {check.byIncome && <p>Its last twelve months’ NOI at those cap rates → {span(check.byIncome)}</p>}
          {check.notes.map((n, i) => <p key={i} className="text-amber-400/90">{n}</p>)}
        </div>
      )}
      {sales.length > 0 && (
        <div className="overflow-x-auto mt-4">
          <p className="text-xs text-gray-300 mb-1">Comparable sales</p>
          <table className="w-full text-xs tabular-nums">
            <thead><tr className="text-gray-500 text-left"><th className="py-1 pr-3 font-normal">Address</th><th className="py-1 pr-3 font-normal">Sold</th><th className="py-1 pr-3 font-normal text-right">Price</th><th className="py-1 pr-3 font-normal text-right">Size</th><th className="py-1 pr-3 font-normal text-right">$/sq ft</th><th className="py-1 pr-3 font-normal">Beds / baths / units</th><th className="py-1 pr-3 font-normal text-right">Away</th><th className="py-1 font-normal">How it compares</th></tr></thead>
            <tbody>{sales.map((c, i) => (
              <tr key={i} className="border-t border-white/5 text-gray-300 align-top">
                <td className="py-1.5 pr-3">{c.source ? <a href={c.source} target="_blank" rel="noreferrer" className="text-amber-400/80 hover:text-amber-300">{c.address}</a> : c.address}</td>
                <td className="py-1.5 pr-3 whitespace-nowrap">{c.soldOn ? fmtDate(c.soldOn, 'MMM yyyy') : '—'}</td>
                <td className="py-1.5 pr-3 text-right text-white">{whole(c.price)}</td>
                <td className="py-1.5 pr-3 text-right">{c.sqft ? `${c.sqft.toLocaleString()}` : '—'}</td>
                <td className="py-1.5 pr-3 text-right">{c.sqft ? whole(c.price / c.sqft) : '—'}</td>
                <td className="py-1.5 pr-3">{[c.beds != null ? `${c.beds} bd` : null, c.baths != null ? `${c.baths} ba` : null, c.units ? `${c.units} units` : null].filter(Boolean).join(' · ') || '—'}</td>
                <td className="py-1.5 pr-3 text-right">{c.distanceMiles != null ? `${c.distanceMiles} mi` : '—'}</td>
                <td className="py-1.5 text-gray-400">{c.similarity || '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {rentals.length > 0 && (
        <div className="overflow-x-auto mt-4">
          <p className="text-xs text-gray-300 mb-1">Comparable rentals</p>
          <table className="w-full text-xs tabular-nums">
            <thead><tr className="text-gray-500 text-left"><th className="py-1 pr-3 font-normal">Unit type</th><th className="py-1 pr-3 font-normal">Where</th><th className="py-1 pr-3 font-normal text-right">Rent</th><th className="py-1 pr-3 font-normal text-right">Size</th><th className="py-1 font-normal">Listed</th></tr></thead>
            <tbody>{rentals.map((c, i) => (
              <tr key={i} className="border-t border-white/5 text-gray-300">
                <td className="py-1.5 pr-3">{c.unitType}</td>
                <td className="py-1.5 pr-3">{c.source ? <a href={c.source} target="_blank" rel="noreferrer" className="text-amber-400/80 hover:text-amber-300">{c.address || host(c.source)}</a> : c.address || '—'}</td>
                <td className="py-1.5 pr-3 text-right text-white">{whole(c.rent)}/mo</td>
                <td className="py-1.5 pr-3 text-right">{c.sqft ? `${c.sqft.toLocaleString()} sq ft` : '—'}</td>
                <td className="py-1.5">{c.listedOn ? fmtDate(c.listedOn, 'MMM yyyy') : '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function Numbers({ f }: { f: PropertyFacts }) {
  const t = f.lastTwelveMonths;
  return (
    <Card title="The numbers" sub={`From your records — the last twelve months (${fmtDate(t.from, 'MMM yyyy')} – ${fmtDate(t.to, 'MMM yyyy')}).`}>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <Stat label="Rent roll" value={`${whole(f.rentRollMonthly)}/mo`} hint={`${f.occupancy.leased} of ${f.occupancy.units} unit${f.occupancy.units === 1 ? '' : 's'} leased`} />
        <Stat label="Net operating income" value={whole(t.noi)} hint={`rent ${whole(t.rentScheduled)} less costs, insurance, tax`} />
        <Stat label="Debt service" value={whole(t.debtService)} hint={f.value.dscr != null ? `DSCR ${f.value.dscr.toFixed(2)}` : undefined} />
        <Stat label="Cash flow" value={whole(t.cashFlow)} />
        <Stat label="Value (on file)" value={whole(f.value.estimated)} hint={f.property.valuedOn ? `as of ${fmtDate(f.property.valuedOn, 'MMM yyyy')}` : undefined} />
        <Stat label="Debt" value={whole(f.value.debt)} hint={f.value.loanToValuePct != null ? `${f.value.loanToValuePct.toFixed(0)}% of value` : undefined} />
        <Stat label="Equity" value={whole(f.value.equity)} />
        <Stat label="Cap rate" value={f.value.capRatePct != null ? `${f.value.capRatePct.toFixed(2)}%` : '—'} hint="NOI ÷ value" />
      </div>
      {f.loans.length > 0 && (
        <div className="mt-4 text-xs text-gray-400 space-y-0.5">
          {f.loans.map((l, i) => <p key={i}>{l.lender} · {l.type.toLowerCase().replace(/_/g, ' ')} · {whole(l.balance)} at {l.ratePct != null ? `${l.ratePct}%` : '—'} · {whole(l.payment)}/mo{l.matures ? ` · matures ${fmtDate(l.matures, 'MMM yyyy')}` : ''}</p>)}
        </div>
      )}
    </Card>
  );
}

function Taxes({ f, r }: { f: PropertyFacts; r: PropertyResearch | null }) {
  const t = f.taxes;
  return (
    <Card title="Property tax — history and what comes next" sub={t.yearsOnFile ? `${t.yearsOnFile} tax year${t.yearsOnFile === 1 ? '' : 's'} on file, ${t.firstYear} to ${t.lastYear}${t.avgTaxChangePct != null ? ` · the tax has changed ${pct(t.avgTaxChangePct)} a year on average` : ''}.` : 'No tax years on file yet: run Look up on the Tax tab, or add a tax bill.'}>
      {t.yearsOnFile > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums">
            <thead><tr className="text-gray-500 text-left"><th className="py-1 pr-3 font-normal">Tax year</th><th className="py-1 pr-3 font-normal text-right">Assessed</th><th className="py-1 pr-3 font-normal text-right">Change</th><th className="py-1 pr-3 font-normal text-right">Tax</th><th className="py-1 pr-3 font-normal text-right">Change</th><th className="py-1 pr-3 font-normal text-right">Rate</th><th className="py-1 pr-3 font-normal text-right">Special assessments</th><th className="py-1 font-normal">Status</th></tr></thead>
            <tbody>
              {t.years.map(y => (
                <tr key={y.taxYear} className="border-t border-white/5 text-gray-300">
                  <td className="py-1.5 pr-3">{y.taxYear}</td>
                  <td className="py-1.5 pr-3 text-right">{whole(y.assessedValue)}</td>
                  <td className={`py-1.5 pr-3 text-right ${tone(y.assessedChangePct)}`}>{pct(y.assessedChangePct)}</td>
                  <td className="py-1.5 pr-3 text-right text-white">{whole(y.annualTax)}</td>
                  <td className={`py-1.5 pr-3 text-right ${tone(y.taxChangePct)}`}>{pct(y.taxChangePct)}</td>
                  <td className="py-1.5 pr-3 text-right">{y.ratePct != null ? `${y.ratePct.toFixed(3)}%` : '—'}</td>
                  <td className="py-1.5 pr-3 text-right">{y.specials ? whole(y.specials) : '—'}</td>
                  <td className="py-1.5">{(y.balanceOwed ?? 0) > 0.5 ? <span className="text-red-400">{whole(y.balanceOwed)} owed</span> : (y.status ?? '').toLowerCase().replace(/_/g, ' ') || '—'}</td>
                </tr>
              ))}
              {t.projection.map(y => (
                <tr key={y.taxYear} className="border-t border-white/5 text-gray-500 italic">
                  <td className="py-1.5 pr-3">{y.taxYear} (expected)</td>
                  <td className="py-1.5 pr-3 text-right">{whole(y.assessedValue)}</td>
                  <td className="py-1.5 pr-3 text-right">{pct(t.growthPct)}</td>
                  <td className="py-1.5 pr-3 text-right">{whole(y.annualTax)}</td>
                  <td colSpan={4} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-3 space-y-1.5 text-xs text-gray-400">
        <p>{t.cap.rule} Expected growth used: {t.growthPct}% a year — {t.growthWhy}</p>
        {t.gaps.length > 0 && <p className="text-amber-400/90">Missing tax years: {t.gaps.join(', ')} — Look up on the Tax tab reads every year the county shows.</p>}
        {t.unpaid.length > 0 && <p className="text-red-400">Owed: {t.unpaid.map(u => `${u.taxYear} ${whole(u.balance)}`).join(' · ')}</p>}
        {t.ifSold && <p>A sale would reassess it at about {whole(t.ifSold.assessedValue)}: the buyer’s tax would be about {whole(t.ifSold.annualTax)} a year, {whole(t.ifSold.moreAYear)} more than now. New construction (an ADU, an addition) is assessed on top of today’s value for the new part only.</p>}
        {t.appeal && <p className="text-emerald-400">Assessed above its value ({whole(t.appeal.assessedValue)} against {whole(t.appeal.estimatedValue)}): about {whole(t.appeal.savingAYear)} a year less. {t.appeal.how}</p>}
        {r?.taxes.reading && <p className="text-gray-300 whitespace-pre-line pt-1">{r.taxes.reading}</p>}
        {r && r.taxes.actions.length > 0 && <ul className="list-disc ml-4 text-gray-300">{r.taxes.actions.map((a, i) => <li key={i}>{a}</li>)}</ul>}
      </div>
    </Card>
  );
}

function Insurance({ f, r }: { f: PropertyFacts; r: PropertyResearch | null }) {
  const n = f.insurance;
  return (
    <Card title="Insurance — history and the next renewal" sub={n.years.length ? `Paid each year, from the insurance bills (or the policy’s premium where there are no bills)${n.avgChangePct != null ? ` · up ${pct(n.avgChangePct)} a year on average` : ''}.` : 'No insurance on file yet: add the policy’s declarations page or its bills.'}>
      {n.years.length > 0 && (
        <table className="w-full text-xs tabular-nums">
          <thead><tr className="text-gray-500 text-left"><th className="py-1 pr-3 font-normal">Year</th><th className="py-1 pr-3 font-normal text-right">Paid</th><th className="py-1 pr-3 font-normal text-right">Change</th><th className="py-1 font-normal">From</th></tr></thead>
          <tbody>
            {n.years.map(y => (
              <tr key={y.year} className="border-t border-white/5 text-gray-300">
                <td className="py-1.5 pr-3">{y.year}{y.year === new Date().getFullYear() ? ' (so far)' : ''}</td>
                <td className="py-1.5 pr-3 text-right text-white">{whole(y.paid)}</td>
                <td className={`py-1.5 pr-3 text-right ${tone(y.changePct)}`}>{pct(y.changePct)}</td>
                <td className="py-1.5 text-gray-500">{y.carriers.join(', ')} · {y.source === 'bills' ? 'bills' : 'policy premium'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="mt-3 space-y-1.5 text-xs text-gray-400">
        {n.current && <p>Now: {n.current.carrier}{n.current.annualPremium != null ? ` · ${whole(n.current.annualPremium)} a year` : ''}{n.current.dwellingLimit != null ? ` · dwelling ${whole(n.current.dwellingLimit)}` : ''}{n.current.deductible != null ? ` · deductible ${whole(n.current.deductible)}` : ''}{n.current.perThousand != null ? ` · ${fmtMoney(n.current.perThousand)} per $1,000 of cover` : ''}{n.current.renews ? ` · renews ${fmtDate(n.current.renews, 'MMM d, yyyy')}` : ''}</p>}
        {n.renewal && <p>{n.renewal.expected != null ? <>Next renewal{n.renewal.on ? ` (${fmtDate(n.renewal.on, 'MMM d, yyyy')})` : ''}: about <span className="text-white">{whole(n.renewal.expected)}</span> ({whole(n.renewal.low)}–{whole(n.renewal.high)}). </> : null}{n.renewal.why}</p>}
        {n.underinsured && <p className="text-amber-400/90">The dwelling cover ({whole(n.underinsured.dwellingLimit)}) is well under the building’s value on file ({whole(n.underinsured.buildingValue)}, value less land) — ask the agent for a replacement-cost estimate; rebuilding cost, not market value, is what the cover should match.</p>}
        {r?.insurance.reading && <p className="text-gray-300 whitespace-pre-line pt-1">{r.insurance.reading}</p>}
        {r && r.insurance.actions.length > 0 && <ul className="list-disc ml-4 text-gray-300">{r.insurance.actions.map((a, i) => <li key={i}>{a}</li>)}</ul>}
      </div>
    </Card>
  );
}

/**
 * The property looked at as a whole (backend services/propertyReport.ts): the exact numbers, taxes and
 * insurance from the owner's records at once, and on request a researched report of what would make it
 * earn more — zoning, uses, rents, expansion, financing — each move priced, with its sources.
 */
export default function PropertyStrategy({ propertyId }: { propertyId: string }) {
  const [facts, setFacts] = useState<PropertyFacts | null>(null);
  const [run, setRun] = useState<{ latest: PropertyReportRun | null; lastDone: PropertyReportRun | null } | null>(null);
  const [err, setErr] = useState('');
  const [starting, setStarting] = useState(false);

  const load = useCallback(() => {
    getPropertyReport(propertyId).then(setRun).catch(e => setErr(describeApiError(e, 'Could not load the report.')));
  }, [propertyId]);
  useEffect(() => {
    getPropertyFacts(propertyId).then(setFacts).catch(e => setErr(describeApiError(e, 'Could not load the property’s numbers.')));
    load();
  }, [propertyId, load]);
  const running = run?.latest?.status === 'RUNNING';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [running, load]);

  async function start() {
    setStarting(true); setErr('');
    try { await startPropertyReport(propertyId); load(); }
    catch (e) { setErr(describeApiError(e, 'Could not start the research.')); }
    finally { setStarting(false); }
  }

  const shown = run?.latest?.status === 'DONE' ? run.latest : run?.lastDone ?? (run?.latest?.report?.research ? run.latest : null);
  const research = shown?.report?.research ?? null;
  const check = shown?.report?.check ?? null;
  const f = facts ?? run?.latest?.report?.facts ?? null;
  const best = research?.opportunities ?? [];
  const topYear = best.reduce((t, o) => t + (o.annualGain ? (o.annualGain.low + o.annualGain.high) / 2 : 0), 0);
  const topValue = best.reduce((t, o) => t + (o.valueGain ? (o.valueGain.low + o.valueGain.high) / 2 : 0), 0);

  return (
    <div className="space-y-4">
      <section className="rounded-xl p-5" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-2xl">
            <h3 className="text-sm font-semibold text-white">What would make this property earn more</h3>
            <p className="text-xs text-gray-500 mt-0.5">Sollux reads everything on file for it, then researches the parcel — its zoning and what the zone allows, added units, uses, recent sales and rentals nearby to value it, permits, financing — and prices each move. Takes about 5–10 minutes and a few dollars of AI (shown in Settings → AI usage). Tenants’ names are never sent.</p>
          </div>
          <button onClick={() => void start()} disabled={starting || running} className="btn btn-primary text-xs disabled:opacity-40">
            {running ? 'Researching…' : starting ? 'Starting…' : research ? 'Research again' : 'Research this property'}
          </button>
        </div>
        {running && <p className="text-xs text-amber-400 mt-3">{run?.latest?.progress ?? 'Working'} · {fmtMoney(run?.latest?.costUsd ?? 0)} so far</p>}
        {run?.latest?.status === 'FAILED' && <p className="text-xs text-red-400 mt-3">The last research stopped: {run.latest.error}</p>}
        {err && <p className="text-xs text-red-400 mt-3">{err}</p>}
        {research && shown && (
          <div className="mt-4 space-y-3">
            <p className="text-sm text-gray-200 whitespace-pre-line">{research.summary}</p>
            {best.length > 0 && (
              <div className="flex flex-wrap gap-6">
                <Stat label="The moves below could add a year" value={whole(topYear)} hint="midpoints, added up — not all can be done at once" />
                <Stat label="…and to the value" value={whole(topValue)} />
              </div>
            )}
            <p className="text-[11px] text-gray-600">Researched {fmtDate(shown.finishedAt ?? shown.startedAt, 'MMM d, yyyy')} · {fmtMoney(shown.costUsd)} of AI. Estimates from the sources shown — check zoning and permits with the city before acting.</p>
          </div>
        )}
      </section>

      {research && <Value propertyId={propertyId} r={research} check={check} f={f} onSaved={() => { getPropertyFacts(propertyId).then(setFacts).catch(() => {}); }} />}

      {best.length > 0 && (
        <Card title="Opportunities, most valuable first" sub="Each with what it adds a year, what it adds to the value, what it costs, and how sure the research is.">
          <div className="space-y-3">{best.map((o, i) => <OpportunityCard key={i} o={o} rank={i + 1} />)}</div>
        </Card>
      )}

      {f && <Numbers f={f} />}

      {research && (research.site.zoning || research.site.notes) && (
        <Card title="The site" sub="The parcel, its zoning and what is built on it.">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <Stat label="Zoning" value={research.site.zoning ?? '—'} />
            <Stat label="Land use" value={research.site.landUse ?? '—'} />
            <Stat label="Building" value={research.site.buildingSqft ? `${research.site.buildingSqft.toLocaleString()} sq ft` : '—'} />
            <Stat label="Built" value={research.site.yearBuilt ? String(research.site.yearBuilt) : '—'} />
          </div>
          {research.site.zoningMeans && <p className="text-xs text-gray-300 mt-3 whitespace-pre-line">{research.site.zoningMeans}</p>}
          {research.site.notes && <p className="text-xs text-gray-400 mt-2 whitespace-pre-line">{research.site.notes}</p>}
          <Sources urls={research.site.sources} />
        </Card>
      )}

      {research && (research.market.rents.length > 0 || research.market.value) && (
        <Card title="The market" sub="What the units rent for against the market nearby, and what the property is likely worth.">
          {research.market.rents.length > 0 && (
            <table className="w-full text-xs tabular-nums">
              <thead><tr className="text-gray-500 text-left"><th className="py-1 pr-3 font-normal">Unit</th><th className="py-1 pr-3 font-normal text-right">Rent now</th><th className="py-1 pr-3 font-normal text-right">Market</th><th className="py-1 font-normal">Source</th></tr></thead>
              <tbody>{research.market.rents.map((m, i) => (
                <tr key={i} className="border-t border-white/5 text-gray-300">
                  <td className="py-1.5 pr-3">{m.unit}</td><td className="py-1.5 pr-3 text-right">{whole(m.current)}</td><td className="py-1.5 pr-3 text-right text-white">{range(m.market)}</td>
                  <td className="py-1.5">{m.source ? <a href={m.source} target="_blank" rel="noreferrer" className="text-amber-400/80 hover:text-amber-300">{host(m.source)}</a> : '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {research.market.value && !research.valuation && <p className="text-xs text-gray-300 mt-3">Likely value now: <span className="text-white">{range(research.market.value)}</span>{research.market.valueSource && <> · <a href={research.market.valueSource} target="_blank" rel="noreferrer" className="text-amber-400/80 hover:text-amber-300">{host(research.market.valueSource)}</a></>}</p>}
          {research.market.notes && <p className="text-xs text-gray-400 mt-2 whitespace-pre-line">{research.market.notes}</p>}
        </Card>
      )}

      {f && <Taxes f={f} r={research} />}
      {f && <Insurance f={f} r={research} />}

      {research && research.risks.length > 0 && (
        <Card title="Risks">
          <div className="space-y-2.5">{research.risks.map((r, i) => (
            <div key={i} className="text-xs">
              <p className="text-gray-200 font-medium">{r.title}{r.costIfIgnored != null ? <span className="text-red-400 font-normal"> · {whole(r.costIfIgnored)} if ignored</span> : null}</p>
              <p className="text-gray-400 whitespace-pre-line">{r.detail}</p>
              <Sources urls={r.sources} />
            </div>
          ))}</div>
        </Card>
      )}

      {research && research.dataGaps.length > 0 && (
        <Card title="To sharpen this" sub="What you could add to Sollux for a closer answer next time.">
          <ul className="list-disc ml-4 text-xs text-gray-400 space-y-0.5">{research.dataGaps.map((g, i) => <li key={i}>{g}</li>)}</ul>
        </Card>
      )}
    </div>
  );
}
