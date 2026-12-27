import type { TaxAssessment } from '../../types';
import type { TaxPaymentRow } from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate } from '../../lib/date';
import { yearShown } from '../../lib/taxBoard';

/**
 * One tax year at a glance, read-only, above its edit fields (Taxes → a year): where its figures came from — the
 * county's site and which page of it, a bill on file, or typed in — and the bill's breakdown: each installment with
 * its due date, delinquency date and when it was paid, penalties and balance, the values on the roll and every
 * special assessment. A year read from the county with no bill PDF says so, rather than leave the owner to wonder.
 */
const n = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const day = (v?: string | null) => (v ? fmtDate(String(v).slice(0, 10)) : null);

export default function TaxYearBreakdown({ t, onOpenBill, payments = [], onAddPenalty, busy }: { t: TaxAssessment; onOpenBill: () => void; payments?: TaxPaymentRow[];
  /** Save the state's late penalty on an installment paid after its date. */
  onAddPenalty?: (n: 1 | 2, amount: number) => void; busy?: boolean }) {
  const inst = ([1, 2] as const).map(k => {
    // A payment logged for it says what was paid and its confirmation.
    const logged = payments.filter(p => p.kind === 'INSTALLMENT' && p.taxAssessmentId === t.id && p.installment === k);
    return {
      k,
      amount: n(k === 1 ? t.installment1Amount : t.installment2Amount),
      due: day(k === 1 ? t.installment1Due : t.installment2Due),
      late: day(k === 1 ? t.installment1Delinquent : t.installment2Delinquent),
      paid: day(k === 1 ? t.installment1Paid : t.installment2Paid),
      penalty: n(k === 1 ? t.installment1Penalty : t.installment2Penalty) || null,
      // Paid after its date with no penalty on file, and no payment logged to say what was paid.
      byRule: logged.length ? null : (r => (r && r.penalty == null ? r.byRule : null))(t.computed?.installments.find(i => i.n === k)?.paidLate),
      logged: logged.map(p => [fmtMoney(p.amount + (p.fee ?? 0)), p.confirmation ? `confirmation ${p.confirmation}` : null].filter(Boolean).join(' · ')).join('; '),
    };
  }).filter(i => i.amount != null || i.due || i.paid);
  const specials = t.specialAssessments ?? [];
  const specialsTotal = specials.reduce((s, a) => s + (n(a.amount) ?? 0), 0);
  const values: [string, string][] = ([
    ['Land', n(t.landValue)], ['Improvements', n(t.improvementValue)],
    ['Exemptions', n(t.exemptionsValue) != null ? -Math.abs(n(t.exemptionsValue)!) : null],
    ['Net taxable value', n(t.assessedValue)], ['Market value', n(t.marketValue)],
  ] as [string, number | null][]).filter(([, v]) => v != null).map(([k, v]) => [k, fmtMoney(v)]);
  if (t.exemptionsNote) values.push(['Which exemptions', t.exemptionsNote]);
  if (t.baseYear) values.push(['Base year', t.baseYear]);
  if (n(t.taxRate) != null) values.push(['Tax rate', `${n(t.taxRate)}%`]);
  const owed: [string, string][] = ([['Penalties owed', n(t.penaltiesOwed)], ['Balance owed', n(t.balanceOwed)]] as [string, number | null][])
    .filter(([, v]) => v != null && v > 0).map(([k, v]) => [k, fmtMoney(v)]);

  const from = t.lookedUpAt
    ? `Read from the county’s tax site on ${fmtDate(String(t.lookedUpAt).slice(0, 10))}${t.sourceNote ? ` — ${t.sourceNote}` : ''}.`
    : t.hasDocument ? 'From the bill on file.' : 'Entered by hand.';
  return (
    <div className="rounded-lg p-3 space-y-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
      <div>
        <p className="text-xs text-gray-500 mb-1">Where this came from</p>
        <p className="text-sm text-gray-200">{from}</p>
        <div className="flex flex-wrap gap-3 mt-1 text-xs">
          {t.sourceUrl && <a href={t.sourceUrl} target="_blank" rel="noreferrer" className="text-amber-400 hover:text-amber-300">Open the county’s page</a>}
          {t.hasDocument
            ? <button type="button" onClick={onOpenBill} className="text-amber-400 hover:text-amber-300">View the bill (PDF)</button>
            : <span className="text-gray-500">No bill PDF on file for this year{t.lookedUpAt ? ' — the county’s site did not give one in the last lookup; add it below if you have it' : ''}.</span>}
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <p className="text-xs text-gray-500 mb-1">The bill</p>
          <table className="w-full text-xs" style={{ fontVariantNumeric: 'tabular-nums' }}>
            <tbody>
              {inst.map(i => (
                <tr key={i.k} className="border-b border-white/5 align-top">
                  <td className="py-1 text-gray-400 pr-2">{i.k === 1 ? '1st installment' : '2nd installment'}</td>
                  <td className="py-1 text-gray-300">
                    {[i.due ? `due ${i.due}` : null, i.late ? `late after ${i.late}` : null].filter(Boolean).join(' · ') || '—'}
                    <span className={`block ${i.paid ? 'text-emerald-400' : 'text-gray-500'}`}>{i.paid ? `Paid ${i.paid}${i.logged ? ` — ${i.logged}` : ''}` : 'Not paid'}</span>
                    {i.byRule ? (
                      <span className="block text-amber-300">Paid after its date, with no late penalty on file.
                        {onAddPenalty && <button type="button" disabled={busy} onClick={() => onAddPenalty(i.k, i.byRule!)} className="ml-1 underline text-amber-400 hover:text-amber-300 disabled:opacity-50">Add {fmtMoney(i.byRule)}, the state’s penalty</button>}
                      </span>
                    ) : null}
                  </td>
                  <td className="py-1 text-right text-gray-200">{i.amount != null ? fmtMoney(i.amount) : '—'}{i.penalty ? <span className="block text-red-300">+ {fmtMoney(i.penalty)} late</span> : null}</td>
                </tr>
              ))}
              {specials.length > 0 && (
                <tr className="border-b border-white/5"><td className="py-1 text-gray-400" colSpan={2}>Special assessments &amp; direct charges (in the total)</td><td className="py-1 text-right text-gray-200">{fmtMoney(specialsTotal)}</td></tr>
              )}
              {owed.map(([k, v]) => <tr key={k} className="border-b border-white/5"><td className="py-1 text-red-300" colSpan={2}>{k}</td><td className="py-1 text-right text-red-300">{v}</td></tr>)}
              <tr><td className="py-1 text-white font-medium" colSpan={2}>Total for {yearShown(t.taxYear)}</td><td className="py-1 text-right text-white font-medium">{fmtMoney(t.annualTaxAmount)}</td></tr>
            </tbody>
          </table>
          {t.billNumber && <p className="text-[11px] text-gray-500 mt-1">Bill {t.billNumber}</p>}
        </div>
        <div>
          {values.length > 0 && (
            <>
              <p className="text-xs text-gray-500 mb-1">Values on the roll</p>
              <table className="w-full text-xs" style={{ fontVariantNumeric: 'tabular-nums' }}>
                <tbody>{values.map(([k, v]) => <tr key={k} className="border-b border-white/5"><td className="py-1 text-gray-400">{k}</td><td className="py-1 text-right text-gray-200">{v}</td></tr>)}</tbody>
              </table>
            </>
          )}
          {specials.length > 0 && (
            <>
              <p className="text-xs text-gray-500 mt-3 mb-1">Special assessments &amp; direct charges</p>
              <table className="w-full text-xs" style={{ fontVariantNumeric: 'tabular-nums' }}>
                <tbody>{specials.map((a, i) => <tr key={i} className="border-b border-white/5"><td className="py-1 text-gray-400">{a.name}{a.cfd ? ' · Mello-Roos' : ''}</td><td className="py-1 text-right text-gray-200">{fmtMoney(a.amount)}</td></tr>)}</tbody>
              </table>
            </>
          )}
          {!values.length && !specials.length && <p className="text-xs text-gray-500">No values or special assessments on file for this year.</p>}
        </div>
      </div>
    </div>
  );
}
