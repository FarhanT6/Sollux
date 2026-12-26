import { Component, type ErrorInfo, type ReactNode } from 'react';
import { report } from '../../lib/telemetry';

/**
 * A page that throws while drawing shows what broke, with Reload and Back, instead of the whole app going blank (with
 * no boundary React unmounts everything: the P&L page went to an empty screen with no word of why). The error is
 * reported like any other crash (lib/telemetry.ts), so the auditor sees it. Keyed by the route outside, so moving to
 * another page clears it.
 */
export default class PageErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) { return { error }; }

  componentDidCatch(error: Error, info: ErrorInfo) {
    report(`Page crashed: ${error.message}`, `${error.stack ?? ''}\n${info.componentStack ?? ''}`);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    // A file of the app that no longer exists on the server: the app was updated while this tab was open.
    const stale = /dynamically imported module|Importing a module script failed|ChunkLoadError|Loading chunk/i.test(error.message);
    return (
      <div className="p-6 max-w-xl">
        <p className="text-base font-semibold text-white">{stale ? 'Sollux was updated while this tab was open' : 'This page hit an error'}</p>
        <p className="text-sm text-gray-400 mt-2">
          {stale ? 'Reload to get the new version.' : 'Nothing was lost — reload to try again. If it keeps happening, send a screenshot of this message.'}
        </p>
        {!stale && <pre className="text-xs text-red-300 mt-3 whitespace-pre-wrap rounded-lg p-3" style={{ background: 'rgba(248,113,113,0.08)' }}>{error.message}</pre>}
        <div className="flex gap-2 mt-4">
          <button onClick={() => window.location.reload()} className="btn btn-primary text-sm">Reload</button>
          <button onClick={() => { this.setState({ error: null }); window.history.back(); }} className="btn text-sm">Back</button>
        </div>
      </div>
    );
  }
}
