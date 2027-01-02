import { Capacitor } from '@capacitor/core';

/**
 * The little that differs when the web app runs inside the iOS shell.
 *
 * Everything else — routes, API, auth — is identical, so this file is the
 * whole native surface: knowing we are on a phone, dressing the status bar
 * and splash screen, wiring the hardware back button, and a tap of haptics
 * where the web would have nothing. Each plugin is loaded lazily so the web
 * bundle never pays for code it cannot run.
 */

export const isNative = Capacitor.isNativePlatform();
export const platform = Capacitor.getPlatform(); // 'ios' | 'android' | 'web'

export async function initNative(): Promise<void> {
  if (!isNative) return;
  installNativeShims();
  await setStatusBarTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
  try {
    const { App } = await import('@capacitor/app');
    // Android hardware back: walk history, and leave the app only from the
    // root. iOS has no such button; the listener is harmless there.
    App.addListener('backButton', ({ canGoBack }) => {
      if (canGoBack) window.history.back();
      else App.exitApp();
    });
  } catch { /* ignore */ }
}

/** Status bar text that contrasts with the page: light text on the dark
 *  theme, dark text on the light one. */
export async function setStatusBarTheme(theme: 'dark' | 'light'): Promise<void> {
  if (!isNative) return;
  try {
    const { StatusBar, Style } = await import('@capacitor/status-bar');
    await StatusBar.setStyle({ style: theme === 'light' ? Style.Light : Style.Dark });
    if (platform === 'android') await StatusBar.setBackgroundColor({ color: theme === 'light' ? '#efe9e4' : '#1e1e1e' });
  } catch { /* plugin missing on this platform */ }
}

/** Hide the launch screen once React has painted something worth seeing. */
export async function hideSplash(): Promise<void> {
  if (!isNative) return;
  try {
    const { SplashScreen } = await import('@capacitor/splash-screen');
    await SplashScreen.hide({ fadeOutDuration: 200 });
  } catch { /* ignore */ }
}

export async function tap(): Promise<void> {
  if (!isNative) return;
  try {
    const { Haptics, ImpactStyle } = await import('@capacitor/haptics');
    await Haptics.impact({ style: ImpactStyle.Light });
  } catch { /* ignore */ }
}

// ── What a web page does differently inside the iOS web view ────────────────
// WKWebView has no new windows, no print dialog and no downloads, and Google
// refuses to sign in inside an embedded web view. Links, PDFs and exports go
// to the in-app Safari sheet or the share sheet instead (which offers Print,
// Save to Files, Mail, AirDrop), and Google sign-ins to the Safari sheet.

/**
 * Open a link that has to be fetched first (a signed PDF link). Safari on the iPhone opens a new tab only
 * from the tap itself, not after waiting for the server, so "View statement PDF" did nothing on the phone.
 * The tab is opened blank at the tap and pointed at the link when it arrives; when the tab was refused,
 * this page goes to the link instead. Throws (after closing the blank tab) when the link cannot be had.
 */
export async function openFetched(get: () => Promise<string>): Promise<void> {
  const w = isNative ? null : window.open('', '_blank');
  let url: string;
  try { url = await get(); } catch (e) { try { w?.close(); } catch { /* already gone */ } throw e; }
  if (isNative) { await openUrl(url); return; }
  if (w && !w.closed) {
    try { w.opener = null; } catch { /* cross-origin already */ }
    w.location.href = url;
  } else {
    window.location.href = url;
  }
}

/**
 * Print a PDF: the browser's print window, over the page it was asked from. The Print buttons opened a blank tab and
 * pointed it at the PDF, so no print window ever came up, and a pop-up or ad blocker closed the tab before the PDF
 * was in it. The PDF is loaded in a frame out of sight and printed from there. An iPhone or iPad gets the share
 * sheet, which has Print in it; an Android phone opens the PDF, whose menu prints; a browser with no PDF viewer of its
 * own, or one that won't print a frame, gets the file to open instead.
 */
let printing: { frame: HTMLIFrameElement; url: string } | null = null;
export async function printPdf(get: () => Promise<Blob>, filename = 'Sollux.pdf'): Promise<void> {
  if (isNative) { await shareFile(await get(), filename); return; }
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  if (apple && typeof navigator.canShare === 'function' && navigator.canShare({ files: [new File([], filename, { type: 'application/pdf' })] })) {
    const blob = await get();
    try { await navigator.share({ files: [new File([blob], filename, { type: 'application/pdf' })] }); }
    // Closed without choosing is an answer; refused (the file took too long after the tap) opens the PDF.
    catch (e) { if ((e as Error).name !== 'AbortError') await openFetched(async () => URL.createObjectURL(blob)); }
    return;
  }
  if (apple || /Android/i.test(navigator.userAgent)) { await openFetched(async () => URL.createObjectURL(await get())); return; }
  const blob = await get();
  if (navigator.pdfViewerEnabled === false) { await shareFile(blob, filename); return; }
  // The last one stays until the next: its print window may still be open.
  if (printing) { printing.frame.remove(); URL.revokeObjectURL(printing.url); }
  const url = URL.createObjectURL(blob), frame = document.createElement('iframe');
  printing = { frame, url };
  frame.title = 'Printing';
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
  await new Promise<void>((resolve, reject) => {
    frame.onload = () => resolve();
    frame.onerror = () => reject(new Error('The PDF did not load.'));
    frame.src = url;
    document.body.append(frame);
  });
  try { frame.contentWindow!.focus(); frame.contentWindow!.print(); }
  catch { await shareFile(blob, filename); }
}

/** Open a link: a page of the app in the app, anything else in the Safari sheet (native) or a new tab (web). */
export async function openUrl(url: string): Promise<void> {
  if (!url) return;
  if (!isNative) { window.open(url, '_blank', 'noopener,noreferrer'); return; }
  // A full link to a Sollux page is a page of the app too.
  if (url.startsWith(window.location.origin + '/')) url = url.slice(window.location.origin.length);
  if (url.startsWith('/') && !url.startsWith('//')) {
    window.history.pushState({}, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
    return;
  }
  if (url.startsWith('blob:') || url.startsWith('data:')) {
    const blob = await (await fetch(url)).blob();
    await shareFile(blob, blob.type === 'application/pdf' ? 'Sollux.pdf' : 'Sollux-file');
    return;
  }
  const { Browser } = await import('@capacitor/browser');
  await Browser.open({ url, presentationStyle: 'popover' });
}

const blobToBase64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
  r.onerror = reject;
  r.readAsDataURL(blob);
});

/** Save a file: a download on the web; on the phone, the share sheet (Save to Files, Print, Mail…). */
export async function shareFile(blob: Blob, filename: string): Promise<void> {
  if (!isNative) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return;
  }
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const { Share } = await import('@capacitor/share');
  const safe = filename.replace(/[^\w.\- ]+/g, '_');
  const written = await Filesystem.writeFile({ path: safe, data: await blobToBase64(blob), directory: Directory.Cache });
  await Share.share({ title: safe, files: [written.uri] }).catch(() => { /* dismissed */ });
}

/**
 * Sign in with Google (Gmail, Drive): the browser on the web; on the phone
 * the Safari sheet, since Google blocks embedded web views. The connection
 * is saved server-side; `onClosed` runs when the sheet is dismissed so the
 * page can reload what is connected.
 */
export async function openOAuth(url: string, onClosed?: () => void): Promise<void> {
  if (!isNative) { window.location.href = url; return; }
  const { Browser } = await import('@capacitor/browser');
  const handle = await Browser.addListener('browserFinished', () => { handle.remove(); onClosed?.(); });
  await Browser.open({ url, presentationStyle: 'popover' });
}

/** Print: the print dialog on the web; on the phone, the page as a PDF in the share sheet (which has Print). */
export async function printDocument(root?: HTMLElement | null): Promise<void> {
  if (!isNative) { window.print(); return; }
  const el = root ?? (document.querySelector('[data-print-root]') as HTMLElement | null) ?? (document.querySelector('main') as HTMLElement | null) ?? document.body;
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import('html2canvas'), import('jspdf')]);
  const canvas = await html2canvas(el, { scale: 2, backgroundColor: '#ffffff', useCORS: true });
  const pdf = new jsPDF({ unit: 'pt', format: 'letter' });
  const pageW = pdf.internal.pageSize.getWidth(), pageH = pdf.internal.pageSize.getHeight();
  const imgH = (canvas.height * pageW) / canvas.width;
  let y = 0;
  while (y < imgH) {
    if (y > 0) pdf.addPage();
    pdf.addImage(canvas, 'PNG', 0, -y, pageW, imgH);
    y += pageH;
  }
  await shareFile(pdf.output('blob'), `${(document.title || 'Sollux').replace(/[^\w -]+/g, '')}.pdf`);
}

/**
 * On the phone, make the web page's window.open and window.print do the
 * native thing, so every existing "open PDF", "view document" and "print"
 * button works without each one knowing where it runs. A window opened blank
 * and pointed at a URL afterwards (the web's popup-blocker workaround) is
 * followed to that URL.
 */
export function installNativeShims(): void {
  if (!isNative) return;
  window.open = ((url?: string | URL) => {
    const u = url ? String(url) : '';
    if (u) { void openUrl(u); return null; }
    const go = (v: string) => { void openUrl(v); };
    const location = { assign: go, replace: go, get href() { return ''; }, set href(v: string) { go(v); } };
    return { location, close() {}, focus() {}, document: { write() {}, close() {} } } as unknown as Window;
  }) as typeof window.open;
  window.print = () => { void printDocument(); };
}
