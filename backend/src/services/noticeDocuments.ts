/**
 * The 3-day notice as the owner's own form, in PDF and Word (lib/threeDayNotice.ts has its content).
 *
 * The form is the owner's Google Docs notice: Times New Roman, 11 pt for the top half and 10 pt from
 * "YOU ARE FURTHER NOTIFIED", single spacing, 0.7" margins left, right and top and 0.8" at the bottom,
 * tab stops every half inch, "Page 1 of 1" centered in 12 pt below. Only the fields change: the names,
 * the premises, one line per month owed, the total, the date, the signer, and who the rent is paid to.
 *
 * Word: the form itself (assets/three-day-notice, the owner's file with its fields made placeholders),
 * filled in — every paragraph, run and setting as it was. PDF: laid out here to the measurements of the
 * form's own PDF (each line 1.15× its font size, baselines, underline depth and weight, the half-inch
 * tabs), in the PDF's built-in Times, which has Times New Roman's widths, so lines break where the form's
 * do. The padding that keeps columns where the form has them (the underscores after the names, the spaces
 * around each amount) is worked out from the same widths for both.
 */
import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import { PDFDocument, PDFFont, PDFString, StandardFonts, rgb, type PDFPage } from 'pdf-lib';
import { amountText, longDate, noticeFileName, noticeTotal, totalText, type NoticeContent } from '../lib/threeDayNotice';

// ── Measurements from the form's PDF (points) ──────────────────────────────────────────────
const PAGE_W = 612, PAGE_H = 792;
const MARGIN_L = 50.4, MARGIN_R = 50.4, MARGIN_T = 50.4, MARGIN_B = 57.6;
const CONTENT_W = PAGE_W - MARGIN_L - MARGIN_R;
/** Times New Roman's line: (ascent + descent + gap) / em = 2355 / 2048. */
const LINE = 2355 / 2048;
const BASELINE = 0.937;
const UNDERLINE: Record<number, number> = { 11: 11.25, 10: 10.78, 12: 12.4 };
const UNDERLINE_W = 1;
const TAB = 36;
const LINK_BLUE = rgb(0x11 / 255, 0x55 / 255, 0xcc / 255);
const FOOTER_BASELINE = 739.6;
/** The names line runs to the same width as on the form, with underscores after the names. */
const TO_LINE_W = 455.32;
/** The amount on each line sits in underlined spaces 9 before, padded after to the form's width. */
const AMOUNT_LEAD = 9;
const AMOUNT_FIELD = '         1350.00           ';

interface Style { bold?: boolean; underline?: boolean; link?: string }
interface Run extends Style { text: string; tab?: boolean }
interface Para { size: number; center?: boolean; runs: Run[]; hang?: number }

interface Metrics { regular: PDFFont; bold: PDFFont }
let metricsOnce: Promise<Metrics> | null = null;
async function metrics(doc?: PDFDocument): Promise<Metrics> {
  if (doc) return { regular: await doc.embedFont(StandardFonts.TimesRoman), bold: await doc.embedFont(StandardFonts.TimesRomanBold) };
  return (metricsOnce ??= PDFDocument.create().then(d => metrics(d)));
}

/** Text the PDF's Times can print: quotes and dashes kept, anything it has no glyph for dropped. */
function printable(font: PDFFont, s: string): string {
  const swaps: Record<string, string> = { ' ': ' ', '​': '', ' ': ' ', ' ': ' ' };
  let out = '';
  for (const ch of s) {
    const c = swaps[ch] ?? ch;
    if (!c) continue;
    try { font.widthOfTextAtSize(c, 10); out += c; } catch { out += '?'; }
  }
  return out;
}
/**
 * Widths with kerning, as the form's PDF sets its text ("PAY" a little tighter than its letters alone).
 * pdf-lib measures with kerning but draws without it, so text is drawn in pieces split where a pair of
 * letters kerns (drawKerned), each piece where the measure puts it.
 */
const kernCache = new WeakMap<PDFFont, Map<string, number>>();
function kernOf(font: PDFFont, a: string, b: string): number {
  let cache = kernCache.get(font);
  if (!cache) { cache = new Map(); kernCache.set(font, cache); }
  const k = a + b;
  let v = cache.get(k);
  if (v == null) { v = font.widthOfTextAtSize(k, 1000) - font.widthOfTextAtSize(a, 1000) - font.widthOfTextAtSize(b, 1000); cache.set(k, v); }
  return v;
}
const measure = (font: PDFFont, text: string, size: number) => font.widthOfTextAtSize(text, size);
function drawKerned(page: PDFPage, text: string, o: { x: number; y: number; size: number; font: PDFFont; color: ReturnType<typeof rgb> }) {
  const chars = [...text];
  let start = 0, x = o.x;
  for (let i = 1; i <= chars.length; i++) {
    const kern = i < chars.length ? kernOf(o.font, chars[i - 1], chars[i]) : 0;
    if (i === chars.length || Math.abs(kern) > 1e-6) {
      const seg = chars.slice(start, i).join('');
      page.drawText(seg, { ...o, x });
      x += measure(o.font, seg, o.size) + kern * o.size / 1000;
      start = i;
    }
  }
}
const widthOf = (m: Metrics, text: string, size: number, bold?: boolean) => {
  const f = bold ? m.bold : m.regular;
  return measure(f, printable(f, text), size);
};

/** "TO___" + names + underscores to the form's width (at least three). */
function toLine(m: Metrics, names: string): string {
  let s = `TO___${names}___`;
  while (widthOf(m, `${s}_`, 11) <= TO_LINE_W) s += '_';
  return s;
}
/** The amount inside its underlined field: 9 spaces, the amount, spaces to the form's field width. */
function amountField(m: Metrics, amount: number): string {
  const target = widthOf(m, AMOUNT_FIELD, 11);
  let s = `${' '.repeat(AMOUNT_LEAD)}${amountText(amount)}  `;
  while (widthOf(m, `${s} `, 11) <= target + 0.01) s += ' ';
  return s;
}

/** The form, paragraph by paragraph, as the Google Docs file has it. */
function formParagraphs(m: Metrics, c: NoticeContent): Para[] {
  const P = c.payable;
  const blank = (size: number): Para => ({ size, runs: [] });
  const out: Para[] = [
    { size: 11, center: true, runs: [{ text: 'THREE-DAY NOTICE TO PAY RENT OR VACATE PREMISES', bold: true, underline: true }, { text: ' ', bold: true }] },
    blank(11),
    { size: 11, runs: [{ text: toLine(m, c.to) }] },
    { size: 11, runs: [{ text: 'AND ALL OTHER OCCUPANT(S) IN POSSESSION:' }] },
    blank(11),
    { size: 11, runs: [
      { text: 'YOU ARE HEREBY NOTIFIED', bold: true },
      { text: ' that pursuant to the agreement under which you hold the possession of the premises at ' },
      { text: c.premises, bold: true },
      { text: ', there is now due, unpaid, and delinquent rent of: ' },
    ] },
    blank(11),
    ...c.lines.map((l): Para => ({ size: 11, runs: [{ text: '$' }, { text: amountField(m, l.amount), underline: true }, { text: ' Due ' }, { text: longDate(l.dueDate), underline: true }] })),
    blank(11),
    { size: 11, runs: [{ text: 'TOTAL AMOUNT DUE:  ' }, { text: totalText(noticeTotal(c.lines)), bold: true, underline: true }] },
    blank(11),
    { size: 10, runs: [
      { text: 'YOU ARE FURTHER NOTIFIED THAT', bold: true },
      { text: ' within three (3) days, excluding Saturdays and Sundays and other judicial holidays, after service of this notice on you, you must pay the amount of rent stated in this notice in full or quit the premises and deliver up possession of the premises to the undersigned, who is authorized to receive possession of the premises, or the undersigned will institute legal proceedings for unlawful detainer against you to recover possession of the premises and to recover all rents and damages due.' },
    ] },
    blank(10),
    { size: 10, runs: [
      { text: 'YOU ARE FURTHER NOTIFIED', bold: true },
      { text: ' that by this notice the undersigned elects to and does declare a forfeiture of the lease or agreement if the rent stated in this notice is not paid in full within the three (3) days, excluding Saturdays and Sundays and other judicial holidays.' },
    ] },
    blank(10),
    { size: 10, runs: [{ text: 'Dated: ' }, { text: longDate(c.noticeDate), underline: true }, { text: `         _________________${c.signer}` }, { text: ' '.repeat(21), bold: true, underline: true }] },
    { size: 10, runs: [{ text: `${' '.repeat(52)}PERSON AUTHORIZED TO GIVE NOTICE` }] },
    blank(10),
    { size: 10, center: true, runs: [{ text: ' THE RENT IS PAYABLE TO:', bold: true }] },
    { size: 10, hang: 252, runs: [{ text: 'Make Payable To: ' }, { text: P.name, bold: true, underline: true }, { text: '', tab: true }, { text: 'Phone Number: ____________' }, { text: P.phone, bold: true, underline: true }, { text: '___________' }] },
    { size: 10, hang: 252, runs: [{ text: 'Address: ' }, { text: '______' }, { text: P.address, bold: true, underline: true }, { text: '__________' }] },
    blank(10),
    { size: 10, center: true, runs: [{ text: 'HOW TO DELIVER THE RENT:', bold: true }] },
    { size: 10, center: true, runs: [{ text: 'IN PERSON:', bold: true }] },
    { size: 10, runs: [{ text: 'Deliver Payment To (Name(s) of Person(s)): ' }, { text: P.name, bold: true, underline: true }, { text: '    ' }] },
    { size: 10, runs: [{ text: 'Phone Number: ' }, { text: P.phone, bold: true, underline: true }] },
    { size: 10, runs: [{ text: 'Personally Pay Here: ' }, { text: P.address, bold: true, underline: true }] },
    { size: 10, runs: [{ text: 'Personally Pay During Days and Hours: ' }, { text: P.hours, bold: true, underline: true }] },
    blank(10),
    ...(P.email ? [
      { size: 10, center: true, runs: [{ text: 'BY ELECTRONIC FUNDS TRANSFER:', bold: true }] },
      { size: 10, runs: [{ text: 'Pay by Electronic Funds Transfer Procedure:' }] },
      { size: 10, runs: [{ text: `Zelle to ${P.name} at ` }, { text: P.email, underline: true, link: `mailto:${P.email}` }, { text: ' ' }] },
      blank(10),
    ] as Para[] : []),
    { size: 10, center: true, runs: [{ text: 'BY MAIL:', bold: true }] },
    { size: 10, runs: [{ text: 'Mail Check/Money Order To This Address: ' }, { text: P.address, bold: true, underline: true }] },
    { size: 10, runs: [{ text: 'It shall be conclusively presumed that upon the mailing of any rent or notice to the owner by the tenant to the name and address provided, the notice or rent is deemed received by the owner on the date posted, if the tenant can show proof of mailing to the name and address provided by the owner.', bold: true }] },
  ];
  return out;
}

// ── Layout: words across runs, breaking only at spaces; a space at a line's end hangs ─────────
interface Piece extends Style { text: string; w: number }
interface Token { kind: 'word' | 'space' | 'tab'; pieces: Piece[]; w: number }
interface Line { tokens: { token: Token; x: number }[]; width: number }

function tokenize(m: Metrics, p: Para): Token[] {
  const tokens: Token[] = [];
  for (const run of p.runs) {
    if (run.tab) { tokens.push({ kind: 'tab', pieces: [], w: 0 }); continue; }
    const font = run.bold ? m.bold : m.regular;
    for (const part of printable(font, run.text).match(/ +|[^ ]+/g) ?? []) {
      const kind = part.startsWith(' ') ? 'space' : 'word';
      const piece: Piece = { text: part, bold: run.bold, underline: run.underline, link: run.link, w: measure(font, part, p.size) };
      const last = tokens[tokens.length - 1];
      // A word that runs on across runs ("County" bold, "," plain) stays one word.
      if (last && last.kind === kind && kind === 'word') { last.pieces.push(piece); last.w += piece.w; }
      else tokens.push({ kind, pieces: [piece], w: piece.w });
    }
  }
  return tokens;
}

function layout(m: Metrics, p: Para): Line[] {
  const lines: Line[] = [{ tokens: [], width: 0 }];
  let x = 0;
  const hasWord = (l: Line) => l.tokens.some(t => t.token.kind === 'word');
  for (const t of tokenize(m, p)) {
    let line = lines[lines.length - 1];
    if (t.kind === 'tab') { x = (Math.floor(x / TAB + 1e-6) + 1) * TAB; continue; }
    if (t.kind === 'word' && hasWord(line) && x + t.w > CONTENT_W + 0.01) {
      line = { tokens: [], width: 0 }; lines.push(line);
      x = p.hang ?? 0;
    }
    line.tokens.push({ token: t, x });
    x += t.w;
    if (t.kind === 'word') line.width = x;
  }
  return lines;
}

/** The notice as a PDF in the form's layout. */
export async function noticePdf(c: NoticeContent): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const m = await metrics(doc);
  doc.setTitle(noticeFileName(c));
  doc.setCreator('Sollux');
  doc.setProducer('Sollux');
  const pages: PDFPage[] = [];
  let page = doc.addPage([PAGE_W, PAGE_H]);
  pages.push(page);
  let top = MARGIN_T;
  for (const p of formParagraphs(m, c)) {
    const step = p.size * LINE;
    for (const line of layout(m, p)) {
      if (top + step > PAGE_H - MARGIN_B + 0.01) { page = doc.addPage([PAGE_W, PAGE_H]); pages.push(page); top = MARGIN_T; }
      const shift = p.center ? (CONTENT_W - line.width) / 2 : 0;
      const baseline = PAGE_H - (top + p.size * BASELINE);
      const underlineY = PAGE_H - (top + (UNDERLINE[p.size] ?? p.size * 1.03));
      for (const { token, x } of line.tokens) {
        let px = MARGIN_L + shift + x;
        for (const piece of token.pieces) {
          const color = piece.link ? LINK_BLUE : rgb(0, 0, 0);
          // Spaces are drawn too, so the text copies and searches as it reads.
          drawKerned(page, piece.text, { x: px, y: baseline, size: p.size, font: piece.bold ? m.bold : m.regular, color });
          if (piece.underline) page.drawLine({ start: { x: px, y: underlineY }, end: { x: px + piece.w, y: underlineY }, thickness: UNDERLINE_W, color });
          if (piece.link) {
            const annot = doc.context.obj({
              Type: 'Annot', Subtype: 'Link', Rect: [px, baseline - 2.5, px + piece.w, baseline + p.size], Border: [0, 0, 0],
              A: { Type: 'Action', S: 'URI', URI: PDFString.of(piece.link) },
            });
            page.node.addAnnot(doc.context.register(annot));
          }
          px += piece.w;
        }
      }
      top += step;
    }
  }
  // "Page 1 of 1", 12 pt, the numbers bold, centered below the text.
  pages.forEach((pg, i) => {
    const parts: [string, PDFFont][] = [['Page ', m.regular], [String(i + 1), m.bold], [' of ', m.regular], [String(pages.length), m.bold]];
    const w = parts.reduce((s, [t, f]) => s + measure(f, t, 12), 0);
    let x = (PAGE_W - w) / 2;
    for (const [t, f] of parts) { drawKerned(pg, t, { x, y: PAGE_H - FOOTER_BASELINE, size: 12, font: f, color: rgb(0, 0, 0) }); x += measure(f, t, 12); }
  });
  return doc.save();
}

// ── Word: the form itself with its fields filled in ─────────────────────────────────────────
const ASSETS = path.resolve(__dirname, '../../assets/three-day-notice');
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The notice as a Word file: the owner's form, every paragraph and setting as it was, fields filled in. */
export async function noticeDocx(c: NoticeContent): Promise<Buffer> {
  const m = await metrics();
  const read = (f: string) => fs.readFileSync(path.join(ASSETS, f), 'utf8');
  const lineTpl = read('line-item.xml');
  let doc = read('document.xml');
  doc = doc.replace('{{LINES}}', c.lines.map(l => lineTpl.replace('{{AMOUNT}}', xml(amountField(m, l.amount))).replace('{{DUE}}', xml(longDate(l.dueDate)))).join(''));
  doc = c.payable.email ? doc.replace('{{EFT}}', '').replace('{{/EFT}}', '') : doc.replace(/\{\{EFT\}\}[\s\S]*?\{\{\/EFT\}\}/, '');
  const fields: Record<string, string> = {
    TO_LINE: toLine(m, c.to), PREMISES: c.premises, TOTAL: totalText(noticeTotal(c.lines)), DATED: longDate(c.noticeDate),
    SIGNER_LINE: `         _________________${c.signer}`, PAY_NAME: c.payable.name, PAY_PHONE: c.payable.phone, PAY_ADDRESS: c.payable.address,
    PAY_HOURS: c.payable.hours, ZELLE_LEAD: `Zelle to ${c.payable.name} at `, PAY_EMAIL: c.payable.email,
  };
  doc = doc.replace(/\{\{([A-Z_]+)\}\}/g, (all, k: string) => (k in fields ? xml(fields[k]) : all));
  const rels = read('document.xml.rels').replace('{{PAY_EMAIL_URI}}', xml(encodeURI(c.payable.email || '')));

  const zip = new JSZip();
  const partsDir = path.join(ASSETS, 'parts');
  const walk = (dir: string, rel = ''): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else zip.file(r, fs.readFileSync(path.join(dir, e.name)));
    }
  };
  walk(partsDir);
  zip.file('word/document.xml', doc);
  zip.file('word/_rels/document.xml.rels', rels);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
