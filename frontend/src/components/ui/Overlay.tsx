import { forwardRef, type HTMLAttributes } from 'react';
import { createPortal } from 'react-dom';

/**
 * A dialog's backdrop, drawn at the end of <body> rather than where the dialog is used. Inside the page it sat in the
 * shell's scrolling <main>, and on an iPhone that made it part of the page's layer: under the top bar and the tab bar,
 * its Save button hidden behind the tabs, with nothing to scroll (Chrome draws it over them, so it passed there). The
 * phone's own sheets (ios/Sheet.tsx) were already drawn here. Clicks still reach the dialog's React parents as before;
 * a full-screen lock that must stay where it is (NativeLock) keeps its own div.
 */
const Overlay = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(function Overlay(props, ref) {
  if (typeof document === 'undefined') return null;
  return createPortal(<div ref={ref} {...props} />, document.body);
});

export default Overlay;
