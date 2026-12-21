/**
 * A lease's rent ledger loaded from its records (lib/rentLedger.ts builds it), with the heading a ledger handed to a
 * tenant carries — who, where, the rent, the lease, the period — and its PDF: a table with the balance after each
 * line, page breaks with the header repeated, totals and the balance due at the end.
 */
import { PDFDocument, PDFFont, StandardFonts, rgb, type PDFPage } from 'pdf-lib';
import { db } from '../config/db';
import { buildRentLedger, type RentLedger } from '../lib/rentLedger';
import { homeToday } from '../lib/rentDueState';

export interface RentLedgerHeading {
  leaseId: string;
  tenants: string[];
  premises: string;
  property: string;
  unit: string | null;
  landlord: string | null;
  rent: number;
  rentDueDay: number;
  leaseStart: string | null;
  leaseEnd: string | null;
  leaseType: string;
  status: string;
  depositHeld: number;
  today: string;
}

export async function rentLedgerOf(leaseId: string, userId: string, range: { from?: string | null; to?: string | null } = {}): Promise<{ heading: RentLedgerHeading; ledger: RentLedger } | null> {
  const lease = await db.lease.findFirst({
    where: { id: leaseId, unit: { property: { userId } } },
    include: {
      unit: { include: { property: { select: { address: true, nickname: true, city: true, state: true, zip: true, units: { select: { id: true } } } } } },
      leaseTenants: { include: { tenant: { select: { fullName: true } } }, orderBy: { isPrimary: 'desc' } },
      rentPayments: true, rentCharges: true, rentChanges: true, rentNotices: true, deposits: true, bouncedPayments: true,
      backRentAdjustments: { orderBy: { createdAt: 'asc' } },
    },
  });
  if (!lease) return null;
  const me = await db.user.findUnique({ where: { id: userId }, select: { fullName: true, rentPayableToJson: true } });
  const today = homeToday();
  const ledger = buildRentLedger({
    lease, today, from: range.from ?? null, to: range.to ?? null,
    payments: lease.rentPayments.map(p => ({
      id: p.id, amount: Number(p.amount), appliedToArrears: Number(p.appliedToArrears), periodDate: p.periodDate, paidDate: p.paidDate,
      status: p.status, applyTo: p.applyTo, createdAt: p.createdAt, method: p.method, notes: p.notes, creditFor: p.creditFor, expectedDate: p.expectedDate,
    })),
    charges: lease.rentCharges.map(c => ({ id: c.id, amount: Number(c.amount), periodDate: c.periodDate, kind: c.kind, chargedOn: c.chargedOn, note: c.note })),
    changes: lease.rentChanges.map(c => ({ id: c.id, effectiveDate: c.effectiveDate, previousAmount: c.previousAmount == null ? null : Number(c.previousAmount), newAmount: Number(c.newAmount) })),
    adjustments: lease.backRentAdjustments.map(a => ({ id: a.id, amount: Number(a.amount), setTo: Number(a.setTo), onDate: a.onDate, afterCreatedAt: a.afterCreatedAt, note: a.note })),
    notices: lease.rentNotices.map(n => ({ id: n.id, noticeDate: n.noticeDate, totalDue: Number(n.totalDue) })),
    deposits: lease.deposits.map(d => ({ id: d.id, amount: Number(d.amount), paidDate: d.paidDate, method: d.method, notes: d.notes })),
    bounced: lease.bouncedPayments.map(b => ({ id: b.id, amount: Number(b.amount), paidDate: b.paidDate, returnedOn: b.returnedOn, method: b.method, reason: b.reason, periodDate: b.periodDate })),
  });
  const p = lease.unit.property;
  const several = p.units.length > 1;
  const cityLine = [p.city, [p.state, p.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const street = p.address.includes(',') || !cityLine ? p.address : `${p.address}, ${cityLine}`;
  const unit = several || !/^(main|house|unit 1|1|a|home)$/i.test(lease.unit.unitLabel) ? lease.unit.unitLabel : null;
  const payable = (me?.rentPayableToJson as { name?: string } | null)?.name ?? null;
  return {
    heading: {
      leaseId: lease.id,
      tenants: lease.leaseTenants.map(lt => lt.tenant.fullName).filter(Boolean),
      premises: unit ? `${street} · ${/^(unit|apt|suite|ste|#)/i.test(unit) ? unit : `Unit ${unit}`}` : street,
      property: p.nickname || p.address,
      unit,
      landlord: payable || me?.fullName || null,
      rent: Number(lease.rentAmount),
      rentDueDay: lease.rentDueDay ?? 1,
      leaseStart: lease.startDate ? lease.startDate.toISOString().slice(0, 10) : null,
      leaseEnd: lease.endDate ? lease.endDate.toISOString().slice(0, 10) : null,
      leaseType: lease.leaseType,
      status: lease.status,
      depositHeld: Math.round(lease.deposits.reduce((t, d) => t + Number(d.amount), 0) * 100) / 100,
      today,
    },
    ledger,
  };
}

// ─── PDF ─────────────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const mdy = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}/${iso.slice(2, 4)}`;
const longDate = (iso: string) => `${LONG[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}, ${iso.slice(0, 4)}`;
const shortDate = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}, ${iso.slice(0, 4)}`;
const money = (n: number) => `${n < -0.004 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ordinal = (d: number) => `${d}${d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th'}`;

/** Text Helvetica can print: dashes and quotes kept, a minus sign as a hyphen, anything else it has no glyph for dropped. */
export function printable(font: PDFFont, s: string): string {
  const swaps: Record<string, string> = { '−': '-', ' ': ' ', '​': '', ' ': ' ', ' ': ' ', '→': '->', '·': '·' };
  let out = '';
  for (const ch of s) {
    const c = swaps[ch] ?? ch;
    if (!c) continue;
    try { font.widthOfTextAtSize(c, 10); out += c; } catch { /* no glyph */ }
  }
  return out;
}

export function wrap(font: PDFFont, text: string, size: number, width: number): string[] {
  const words = printable(font, text).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
    if (line) lines.push(line);
    // A word wider than the column is cut.
    let rest = w;
    while (font.widthOfTextAtSize(rest, size) > width && rest.length > 1) {
      let n = rest.length - 1;
      while (n > 1 && font.widthOfTextAtSize(rest.slice(0, n), size) > width) n--;
      lines.push(rest.slice(0, n));
      rest = rest.slice(n);
    }
    line = rest;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

export async function rentLedgerPdf(heading: RentLedgerHeading, ledger: RentLedger, opts: { notes?: boolean } = {}): Promise<Uint8Array> {
  const showNotes = opts.notes !== false;
  const doc = await PDFDocument.create();
  doc.setTitle(`Rent ledger · ${heading.tenants.join(', ') || heading.premises}`);
  doc.setProducer('Sollux');
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const italic = await doc.embedFont(StandardFonts.HelveticaOblique);
  const ink = rgb(0.1, 0.1, 0.1), soft = rgb(0.38, 0.38, 0.38), rule = rgb(0.8, 0.8, 0.8), band = rgb(0.955, 0.955, 0.955), red = rgb(0.7, 0.12, 0.1);

  const W = 612, H = 792, M = 40, bottom = 48;
  const cols = showNotes
    ? [{ key: 'date', w: 50 }, { key: 'desc', w: 158 }, { key: 'charge', w: 62 }, { key: 'payment', w: 62 }, { key: 'balance', w: 66 }, { key: 'note', w: 134 }]
    : [{ key: 'date', w: 56 }, { key: 'desc', w: 260 }, { key: 'charge', w: 72 }, { key: 'payment', w: 72 }, { key: 'balance', w: 72 }];
  const xs: number[] = []; { let x = M; for (const c of cols) { xs.push(x); x += c.w; } }
  const colX = (k: string) => xs[cols.findIndex(c => c.key === k)];
  const colW = (k: string) => cols.find(c => c.key === k)!.w;
  const numeric = new Set(['charge', 'payment', 'balance']);
  const size = 8.5, lead = 11, pad = 4;

  const pages: PDFPage[] = [];
  let page!: PDFPage;
  let y = 0;
  const text = (s: string, x: number, yy: number, o: { font?: PDFFont; size?: number; color?: ReturnType<typeof rgb> } = {}) =>
    page.drawText(printable(o.font ?? regular, s), { x, y: yy, size: o.size ?? size, font: o.font ?? regular, color: o.color ?? ink });
  const right = (s: string, xRight: number, yy: number, o: { font?: PDFFont; size?: number; color?: ReturnType<typeof rgb> } = {}) => {
    const f = o.font ?? regular, sz = o.size ?? size;
    text(s, xRight - f.widthOfTextAtSize(printable(f, s), sz), yy, o);
  };
  const tableHead = () => {
    page.drawRectangle({ x: M, y: y - 16, width: W - 2 * M, height: 16, color: rgb(0.2, 0.2, 0.2) });
    const labels: Record<string, string> = { date: 'Date', desc: 'Description', charge: 'Charge', payment: 'Payment', balance: 'Balance', note: 'Comments' };
    for (const c of cols) {
      const x = colX(c.key);
      if (numeric.has(c.key)) right(labels[c.key], x + c.w - pad, y - 11.5, { font: bold, color: rgb(1, 1, 1) });
      else text(labels[c.key], x + (c.key === 'note' ? 2 * pad : pad), y - 11.5, { font: bold, color: rgb(1, 1, 1) });
    }
    y -= 16;
  };
  const newPage = (first: boolean) => {
    page = doc.addPage([W, H]);
    pages.push(page);
    y = H - M;
    if (!first) {
      text(`Rent ledger · ${heading.tenants.join(', ') || heading.premises} · continued`, M, y - 9, { font: bold, size: 9, color: soft });
      y -= 20;
      tableHead();
    }
  };

  // Heading.
  newPage(true);
  text('Rent ledger', M, y - 16, { font: bold, size: 18 });
  right(`${shortDate(ledger.from)} – ${shortDate(ledger.to)}`, W - M, y - 14, { font: bold, size: 10 });
  y -= 30;
  const facts: [string, string][] = [
    ['Tenant', heading.tenants.join(', ') || '—'],
    ['Premises', heading.premises],
    ...(heading.landlord ? [['Landlord', heading.landlord] as [string, string]] : []),
    ['Rent', `${money(heading.rent)} a month, due the ${ordinal(heading.rentDueDay)}`],
    ['Lease', heading.leaseType === 'FIXED_TERM' && heading.leaseStart && heading.leaseEnd
      ? `${longDate(heading.leaseStart)} to ${longDate(heading.leaseEnd)}`
      : heading.leaseStart ? `Month-to-month from ${longDate(heading.leaseStart)}` : 'Month-to-month'],
    ...(heading.depositHeld > 0.005 ? [['Security deposit held', money(heading.depositHeld)] as [string, string]] : []),
    ['Prepared', longDate(heading.today)],
  ];
  for (const [k, v] of facts) {
    text(k, M, y - 9, { color: soft, size: 9 });
    const lines = wrap(regular, v, 9, W - 2 * M - 110);
    lines.forEach((l, i) => text(l, M + 110, y - 9 - i * 12, { size: 9 }));
    y -= 12 * lines.length + 2;
  }
  y -= 8;

  // Summary.
  const boxes: [string, number, boolean?][] = [
    [`Balance forward ${mdy(ledger.from)}`, ledger.balanceForward],
    ['Charges', ledger.totals.charges],
    ['Payments and credits', ledger.totals.payments],
    [ledger.to === heading.today ? 'Balance due today' : `Balance ${mdy(ledger.to)}`, ledger.closing, true],
  ];
  const bw = (W - 2 * M - 3 * 8) / 4;
  boxes.forEach(([label, amount, strong], i) => {
    const x = M + i * (bw + 8);
    page.drawRectangle({ x, y: y - 40, width: bw, height: 40, borderColor: strong ? ink : rule, borderWidth: strong ? 1.2 : 0.8, color: strong ? band : undefined });
    text(label, x + 8, y - 13, { size: 8, color: soft });
    text(money(amount), x + 8, y - 31, { font: bold, size: 13, color: strong && amount > 0.005 ? red : ink });
  });
  y -= 56;
  tableHead();

  // Rows: the balance forward, each line, the totals.
  type Line = { date: string; desc: string; charge: number | null; payment: number | null; balance: number | null; note: string | null; muted?: boolean; strong?: boolean };
  const lines: Line[] = [
    { date: ledger.from, desc: 'Balance forward', charge: null, payment: null, balance: ledger.balanceForward, note: null, strong: true },
    ...ledger.rows.map(r => ({ date: r.date, desc: r.description, charge: r.charge, payment: r.payment, balance: r.balance, note: r.note, muted: r.balance == null })),
  ];
  let zebra = false;
  for (const l of lines) {
    const font = l.strong ? bold : l.muted ? italic : regular;
    const color = l.muted ? soft : ink;
    const descLines = wrap(font, l.desc, size, colW('desc') - 2 * pad);
    const noteLines = showNotes && l.note ? wrap(regular, l.note, size - 0.5, colW('note') - 3 * pad) : [];
    const h = Math.max(descLines.length, noteLines.length, 1) * lead + 6;
    if (y - h < bottom) newPage(false);
    if (zebra) page.drawRectangle({ x: M, y: y - h, width: W - 2 * M, height: h, color: band });
    zebra = !zebra;
    const top = y - 3 - size;
    text(mdy(l.date), colX('date') + pad, top, { color });
    descLines.forEach((s, i) => text(s, colX('desc') + pad, top - i * lead, { font, color }));
    if (l.charge != null) right(money(l.charge), colX('charge') + colW('charge') - pad, top, { color });
    if (l.payment != null) right(money(l.payment), colX('payment') + colW('payment') - pad, top, { color });
    if (l.balance != null) right(money(l.balance), colX('balance') + colW('balance') - pad, top, { font: l.strong ? bold : regular, color: l.balance < -0.004 ? rgb(0.1, 0.45, 0.2) : color });
    noteLines.forEach((s, i) => text(s, colX('note') + 2 * pad, top - i * lead, { size: size - 0.5, color: soft }));
    y -= h;
  }
  // Totals.
  if (y - 22 < bottom) newPage(false);
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1, color: ink });
  const ty = y - 3 - size - 2;
  text(ledger.to === heading.today ? 'Totals · balance due today' : `Totals · balance on ${shortDate(ledger.to)}`, colX('desc') + pad, ty, { font: bold });
  right(money(ledger.totals.charges), colX('charge') + colW('charge') - pad, ty, { font: bold });
  right(money(ledger.totals.payments), colX('payment') + colW('payment') - pad, ty, { font: bold });
  right(money(ledger.closing), colX('balance') + colW('balance') - pad, ty, { font: bold, color: ledger.closing > 0.005 ? red : ink });
  y -= 24;
  const anyCredit = lines.some(l => (l.balance ?? 0) < -0.004) || ledger.closing < -0.004;
  const foot = [
    'Lines in italics are listed for the record and do not change the balance.',
    ...(anyCredit ? ['A balance below zero is a credit to the tenant.'] : []),
  ];
  for (const f of foot) {
    if (y - 12 < bottom) newPage(false);
    text(f, M, y - 9, { size: 7.5, color: soft });
    y -= 11;
  }

  pages.forEach((pg, i) => {
    pg.drawText(printable(regular, `Page ${i + 1} of ${pages.length}`), { x: W - M - regular.widthOfTextAtSize(`Page ${i + 1} of ${pages.length}`, 7.5), y: 24, size: 7.5, font: regular, color: soft });
    pg.drawText(printable(regular, `${heading.tenants.join(', ') || heading.premises} · ${heading.premises}`).slice(0, 110), { x: M, y: 24, size: 7.5, font: regular, color: soft });
  });
  return doc.save();
}

/** "Rent ledger - Lastname - 1200 Elm Grove Ln - 2026-12-16". */
export function rentLedgerFileName(h: RentLedgerHeading, ext: 'pdf' | 'csv'): string {
  const last = (h.tenants[0] ?? '').trim().split(/\s+/).pop() || 'Tenant';
  const street = h.premises.split(',')[0].replace(/\s*·.*$/, '');
  return `Rent ledger - ${last} - ${street} - ${h.today}.${ext}`.replace(/[\\/:*?"<>|]+/g, '');
}
