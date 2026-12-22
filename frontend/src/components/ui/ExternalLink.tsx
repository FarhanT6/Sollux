import type { AnchorHTMLAttributes } from 'react';
import { isNative, openUrl } from '../../lib/native';

/**
 * A link to another site (a provider's website, a pay-online page). On the web it is a real link that opens in a new
 * tab: a popup blocker never stops it, and ⌘/Ctrl-click, middle-click and right-click → Copy link work. These were
 * buttons calling window.open, which a popup-blocking extension can swallow so the click did nothing. In the iOS app
 * it opens in the in-app browser (lib/native.ts openUrl), as before.
 */
export default function ExternalLink({ href, onClick, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a
      href={href} target="_blank" rel="noopener noreferrer" {...rest}
      onClick={e => {
        onClick?.(e);
        if (isNative && !e.defaultPrevented) { e.preventDefault(); void openUrl(href); }
      }}
    >
      {children}
    </a>
  );
}
