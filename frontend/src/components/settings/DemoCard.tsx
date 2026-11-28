/**
 * Settings → Account → Demo data (backend routes/demo.ts). On the demo portfolio — invented data the
 * team works on — it lists every scenario staged in it and where to see it, and starts the demo over.
 * On a login listed in DEMO_LOGINS that is still empty, it loads the demo. Hidden everywhere else.
 */
import { useEffect, useState } from 'react';
import api from '../../api/client';
import { useModules } from '../../lib/modules';
import { describeApiError } from '../../lib/apiError';

interface Scenario { id: string; title: string; shows: string; where: string }
interface DemoStatus { isDemo: boolean; allowed: boolean; canLoad: boolean; status: { state: 'running' | 'done' | 'failed'; startedAt: string; finishedAt?: string; error?: string; counts?: Record<string, number>; scenarios?: Scenario[] } | null }

export default function DemoCard() {
  const { isDemo, demoLogin } = useModules();
  const [d, setD] = useState<DemoStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const show = isDemo || demoLogin;

  useEffect(() => {
    if (!show) return;
    let alive = true;
    const load = () => api.get<DemoStatus>('/demo').then(r => { if (alive) setD(r.data); return r.data; }).catch(() => null);
    void load();
    const t = setInterval(() => { void load().then(x => { if (x?.status?.state !== 'running') clearInterval(t); }); }, 4000);
    return () => { alive = false; clearInterval(t); };
  }, [show]);

  if (!show || !d) return null;
  const running = d.status?.state === 'running';
  async function start() {
    setErr(null); setConfirm(false);
    try {
      await api.post('/demo/load');
      setD({ ...d!, status: { state: 'running', startedAt: new Date().toISOString() } });
      const t = setInterval(async () => {
        const r = await api.get<DemoStatus>('/demo').catch(() => null);
        if (!r) return;
        setD(r.data);
        if (r.data.status?.state !== 'running') { clearInterval(t); if (r.data.status?.state === 'done') window.location.reload(); }
      }, 4000);
    } catch (e) { setErr(describeApiError(e, 'Could not load the demo.')); }
  }
  const scenarios = d.status?.scenarios ?? [];

  return (
    <div className="card p-5 mb-4">
      <h2 className="text-sm font-semibold text-white">Demo data</h2>
      <p className="text-xs text-gray-500 mt-1 leading-relaxed">
        {d.isDemo
          ? 'This account is the demo portfolio: an invented operation for building and testing Sollux. Nobody’s real records are in it, Sollux never signs in to a provider’s or county’s website for it, and the nightly AI passes skip it.'
          : 'Fill this login with the demo portfolio — ten invented properties with two years of bills, rent, loans and money, and every situation Sollux handles staged on its page.'}
      </p>
      {running && <p className="text-xs text-amber-300 mt-3">Loading the demo… this takes a minute or two.</p>}
      {d.status?.state === 'failed' && <p className="text-xs text-red-400 mt-3">The last load stopped: {d.status.error}</p>}
      {err && <p className="text-xs text-red-400 mt-3">{err}</p>}
      {d.canLoad && !running && (
        confirm
          ? <div className="mt-3 flex items-center gap-2 text-xs">
              <span className="text-gray-300">{d.isDemo ? 'Everything in this account is replaced with a fresh demo.' : 'Load the demo into this account?'}</span>
              <button onClick={() => void start()} className="btn btn-primary text-xs">{d.isDemo ? 'Start over' : 'Load it'}</button>
              <button onClick={() => setConfirm(false)} className="btn text-xs">Cancel</button>
            </div>
          : <button onClick={() => setConfirm(true)} className="btn text-xs mt-3">{d.isDemo ? 'Start the demo over' : 'Load the demo portfolio'}</button>
      )}
      {scenarios.length > 0 && (
        <div className="mt-4">
          <p className="text-xs text-gray-400 mb-2">{scenarios.length} situations staged in the demo — where to see each:</p>
          <ul className="space-y-1">
            {scenarios.map(s => (
              <li key={s.id} className="rounded-lg" style={{ background: 'rgba(255,255,255,0.03)' }}>
                <button onClick={() => setOpen(open === s.id ? null : s.id)} className="w-full text-left px-3 py-2 text-xs text-gray-200 flex justify-between gap-3">
                  <span>{s.title}</span><span className="text-gray-500 shrink-0">{open === s.id ? '−' : '+'}</span>
                </button>
                {open === s.id && (
                  <div className="px-3 pb-3 text-xs leading-relaxed">
                    <p className="text-gray-400">{s.shows}</p>
                    <p className="text-amber-300/90 mt-1">{s.where}</p>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
