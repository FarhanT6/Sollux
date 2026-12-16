// ─── Shared UI building blocks ────────────────────────────

import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { describeApiError } from '../../lib/apiError';

// ── PageHeader ───────────────────────────────────────────
interface PageHeaderProps {
  title: string;
  subtitle?: string;
  action?: ReactNode;
  breadcrumb?: { label: string; href?: string }[];
}

export function PageHeader({ title, subtitle, action, breadcrumb }: PageHeaderProps) {
  return (
    <div className="px-4 md:px-8 pt-4 md:pt-10 pb-3 md:pb-6 flex flex-wrap items-end justify-between gap-3">
      <div>
        {breadcrumb && (
          // On a phone the navigation bar's Back replaces the trail.
          <nav className="hidden md:flex items-center gap-1.5 text-xs text-gray-500 mb-1">
            {breadcrumb.map((b, i) => (
              <span key={i} className="flex items-center gap-1.5">
                {i > 0 && <span>›</span>}
                {b.href
                  ? <a href={b.href} className="text-gray-400 hover:text-gray-200">{b.label}</a>
                  : <span className={i === breadcrumb.length - 1 ? 'text-gray-200 font-medium' : ''}>{b.label}</span>
                }
              </span>
            ))}
          </nav>
        )}
        <h1 className="text-xl md:text-[28px] md:leading-9 font-semibold text-white tracking-tight">{title}</h1>
        {subtitle && <p className="text-sm text-gray-500 mt-1">{subtitle}</p>}
      </div>
      {action && <div className="max-w-full">{action}</div>}
    </div>
  );
}

// ── StatCard ─────────────────────────────────────────────
interface StatCardProps {
  label: string;
  value: string | number;
  sub?: string;
  subColor?: 'red' | 'green' | 'neutral';
}

export function StatCard({ label, value, sub, subColor = 'neutral' }: StatCardProps) {
  const subClass = subColor === 'red' ? 'text-red-400' : subColor === 'green' ? 'text-emerald-400' : 'text-gray-500';
  return (
    <div className="stat-card">
      <p className="text-[13px] text-gray-500 mb-2">{label}</p>
      <p className="text-[26px] font-semibold text-white leading-none tracking-tight tabular-nums">{value}</p>
      {sub && <p className={`text-xs mt-2 ${subClass}`}>{sub}</p>}
    </div>
  );
}

// ── Badge / Pill ─────────────────────────────────────────
interface PillProps {
  children: ReactNode;
  color?: 'green' | 'amber' | 'red' | 'blue' | 'gray' | 'purple';
}

export function Pill({ children, color = 'gray' }: PillProps) {
  return <span className={`pill pill-${color}`}>{children}</span>;
}

// ── StatusDot ────────────────────────────────────────────
export function StatusDot({ status }: { status: 'success' | 'warning' | 'error' | 'pending' }) {
  const colors = {
    success: 'bg-emerald-500',
    warning: 'bg-amber-400',
    error: 'bg-red-500',
    pending: 'bg-gray-600',
  };
  return <span className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${colors[status]}`} />;
}

// ── InsightCard ──────────────────────────────────────────
import type { AIInsight } from '../../types';
import { SEVERITY_PILL } from '../../types';
import Overlay from './Overlay';

interface InsightCardProps {
  insight: AIInsight;
  onRead?: (id: string) => void;
  onDismiss?: (id: string) => void;
}

export function InsightCard({ insight, onRead, onDismiss }: InsightCardProps) {
  const borderColor = insight.severity === 'ALERT'
    ? 'border-l-red-500'
    : insight.severity === 'WARNING'
    ? 'border-l-amber-400'
    : 'border-l-blue-500';

  const bgOverlay = insight.isRead ? '' : 'bg-white/[0.02]';

  return (
    <div className={`card border-l-4 ${borderColor} ${bgOverlay} p-4 mb-3`}>
      <div className="flex items-start justify-between gap-3 mb-2">
        <p className="text-sm font-medium text-white">{insight.title}</p>
        <div className="flex items-center gap-2 flex-shrink-0">
          <Pill color={
            insight.severity === 'ALERT' ? 'red' :
            insight.severity === 'WARNING' ? 'amber' : 'blue'
          }>
            {insight.severity === 'ALERT' ? 'Alert' : insight.severity === 'WARNING' ? 'Warning' : 'Info'}
          </Pill>
          {onDismiss && (
            <button
              onClick={() => onDismiss(insight.id)}
              className="text-xs text-gray-600 hover:text-gray-400"
            >✕</button>
          )}
        </div>
      </div>
      <p className="text-xs text-gray-400 leading-relaxed mb-2 whitespace-pre-line">{insight.body}</p>
      {insight.recommendation && (
        <div className="rounded-lg px-3 py-2" style={{ background: 'rgba(255,255,255,0.05)' }}>
          <p className="text-xs font-medium text-gold-500 uppercase tracking-wide mb-0.5">Recommendation</p>
          <p className="text-xs text-gray-300">{insight.recommendation}</p>
          {insight.potentialSavings && (
            <p className="text-sm font-semibold text-emerald-400 mt-1">
              ~${Number(insight.potentialSavings).toFixed(0)}/yr potential savings
            </p>
          )}
        </div>
      )}
      <div className="flex items-center justify-between mt-2">
        <p className="text-xs text-gray-500">
          {insight.property?.address || insight.property?.nickname}
          {insight.utilityAccount ? ` · ${insight.utilityAccount.providerName}` : ''}
        </p>
        {!insight.isRead && onRead && (
          <button onClick={() => onRead(insight.id)} className="text-xs text-gold-500 hover:underline">
            Mark read
          </button>
        )}
      </div>
    </div>
  );
}

// ── Empty state ──────────────────────────────────────────
/** An empty list said in words: a title and a line of help — no picture (the emoji these carried read as a toy). */
export function EmptyState({ title, body }: { icon?: string; title: string; body: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-16 text-center">
      <p className="text-sm font-medium text-gray-300 mb-1">{title}</p>
      <p className="text-xs text-gray-500 max-w-xs">{body}</p>
    </div>
  );
}

// ── Could not load ───────────────────────────────────────
/** Whether a failed request means the thing is gone (a 404 from Sollux, not a route a deploying server lacks). */
export function isGone(err: unknown): boolean {
  const r = (err as any)?.response;
  return r?.status === 404 && !(typeof r.data === 'string' && /Cannot (GET|POST|PUT|PATCH|DELETE)/i.test(r.data));
}

/**
 * A page, or a part of one, that could not load — said the same way everywhere: what, why, and
 * Try again. A page used to sit on "Loading…" for ever, or show "Nothing here yet", when its
 * request failed. Something deleted (a 404) says so and offers a way back instead of a retry.
 */
export function LoadFailed({ what, error, reason, onRetry, back, compact }: {
  /** What did not load, as it reads after "Couldn't load": "this account", "your payments". */
  what: string; error: unknown; reason?: string; onRetry?: () => void; back?: { to: string; label: string }; compact?: boolean;
}) {
  const gone = isGone(error);
  const offline = !(error as any)?.response && /network|timeout|fetch/i.test(String((error as any)?.message ?? ''));
  const why = reason ? reason : gone ? 'It may have been deleted, or merged into another.'
    : offline ? "Sollux's server didn't answer. Check your connection — or the server may be waking up; try again in a moment."
    : describeApiError(error, 'Something went wrong on the server.');
  const title = gone ? `${what.charAt(0).toUpperCase()}${what.slice(1)} isn't on your account any more.` : `Couldn't load ${what}.`;
  return (
    <div className={compact ? 'py-3' : 'p-6'} role="alert">
      <p className={`${compact ? 'text-xs' : 'text-sm'} text-gray-300`}>{title}</p>
      <p className="text-xs text-gray-500 mt-1 max-w-lg">{why}</p>
      <div className="flex gap-4 mt-3 text-xs">
        {onRetry && !gone && <button onClick={onRetry} className="text-amber-400 hover:text-amber-300">Try again</button>}
        {back && <Link to={back.to} className="text-gray-400 hover:text-white">{back.label}</Link>}
      </div>
    </div>
  );
}

// ── Loading skeleton ─────────────────────────────────────
export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded ${className}`} style={{ background: 'rgba(255,255,255,0.06)' }} />;
}

// ── Modal wrapper ────────────────────────────────────────
interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

export function Modal({ title, onClose, children, footer }: ModalProps) {
  return (
    // Padded rather than flush to the viewport edges, so a tall modal always
    // shows it has more above and below.
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)', paddingTop: 'calc(16px + var(--safe-top))', paddingBottom: 'calc(16px + var(--safe-bottom))' }}>
      {/* A form taller than the window used to be clipped with nothing to
          scroll — the only way to reach the bottom was to zoom the browser
          out. Cap the height and scroll the body, keeping the title and the
          buttons in view: the save button is the one control a long form must
          never hide. */}
      <div
        className="rounded-xl shadow-2xl w-full max-w-lg flex flex-col max-h-full"
        style={{ background: '#2a2a2a', border: '1px solid rgba(255,255,255,0.1)' }}
      >
        <div className="flex items-center justify-between px-5 py-4 flex-shrink-0" style={{ borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
          <h2 className="text-sm font-semibold text-white">{title}</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300 text-lg leading-none">✕</button>
        </div>
        <div className="px-5 py-4 overflow-y-auto flex-1 min-h-0" style={{ WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain' }}>{children}</div>
        {footer && (
          <div className="px-5 py-3 flex items-center justify-end gap-2 flex-shrink-0" style={{ borderTop: '1px solid rgba(255,255,255,0.08)' }}>
            {footer}
          </div>
        )}
      </div>
    </Overlay>
  );
}

// ── Form field ───────────────────────────────────────────
interface FieldProps {
  label: string;
  htmlFor?: string;
  required?: boolean;
  children: ReactNode;
  hint?: string;
}

export function Field({ label, htmlFor, required, children, hint }: FieldProps) {
  return (
    <div className="mb-4">
      <label htmlFor={htmlFor} className="block text-xs font-medium text-gray-300 mb-1">
        {label}{required && <span className="text-red-400 ml-0.5">*</span>}
      </label>
      {children}
      {hint && <p className="text-xs text-gray-500 mt-1">{hint}</p>}
    </div>
  );
}

export function Input({ className = '', ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={`w-full rounded-lg px-3 py-2 text-sm text-gray-100
                  placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-gold-500
                  focus:border-transparent ${className}`}
      style={{ background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.1)' }}
      {...props}
    />
  );
}

export function Select({ className = '', ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={`w-full rounded-lg px-3 py-2 text-sm text-gray-100
                  focus:outline-none focus:ring-2 focus:ring-gold-500 ${className}`}
      style={{ background: '#2a2a2a', border: '1px solid rgba(255,255,255,0.1)' }}
      {...props}
    />
  );
}
