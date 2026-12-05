/**
 * What a run in Sollux's own browser costs (services/costs.ts): its minutes on the worker, and — when the
 * portal proxy is on (PORTAL_PROXY_URL), which is billed by the gigabyte — the data it moved. Attached
 * where a cloud browser is opened (scrapers/browser.ts launchPortalContext, the legacy scrapers), recorded
 * when it closes, under the account the run is for. A run in the owner's own Chrome (the connector) costs
 * Sollux nothing and is not metered.
 */
import type { BrowserContext } from 'playwright';
import { currentUserId } from '../ai/meter';
import { recordCost } from './costs';

export function meterBrowser(ctx: BrowserContext, feature: string, proxied: boolean): void {
  const userId = currentUserId();
  const started = Date.now();
  let bytes = 0;
  if (proxied) {
    ctx.on('requestfinished', req => {
      req.sizes().then(s => { bytes += s.requestHeadersSize + s.requestBodySize + s.responseHeadersSize + s.responseBodySize; }).catch(() => {});
    });
  }
  let done = false;
  ctx.on('close', () => {
    if (done) return;
    done = true;
    const minutes = (Date.now() - started) / 60_000;
    void recordCost('BROWSER_MINUTE', Math.round(minutes * 100) / 100, feature, userId);
    if (proxied && bytes > 0) void recordCost('PROXY_GB', bytes / 1e9, feature, userId);
  });
}
