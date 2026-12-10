import { scrollRootOf } from '../ios/chrome';

/**
 * Bring an element into view by scrolling only the page's own scroll area (`main[data-scroll-root]`).
 * `scrollIntoView` scrolls every ancestor that can be scrolled, the app's screen-high shell and the
 * document included; on an iPhone that moved the whole app up, the navigation bar under the status bar
 * and the tab bar floating with a gap below it, and nothing scrolled it back. `block` 'start' honours the
 * element's scroll-margin-top (room for a sticky header).
 */
export function scrollIntoRoot(el: Element | null | undefined, block: 'start' | 'center' = 'start'): void {
  if (!el) return;
  const root = scrollRootOf(el);
  const isDoc = root === document.scrollingElement;
  const rootTop = isDoc ? 0 : root.getBoundingClientRect().top;
  const rootHeight = isDoc ? window.innerHeight : root.clientHeight;
  const r = el.getBoundingClientRect();
  const margin = parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
  const delta = block === 'center' ? r.top - rootTop - Math.max(0, (rootHeight - r.height) / 2) : r.top - rootTop - margin;
  const top = Math.max(0, Math.round(root.scrollTop + delta));
  if (isDoc) window.scrollTo({ top, behavior: 'smooth' });
  else root.scrollTo({ top, behavior: 'smooth' });
}
