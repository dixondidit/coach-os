import { useEffect, useRef, useState } from 'react';
import { describeAsOf, relativeTime } from '../lib/todayDashboard';
import type { ProductionSyncStatus } from '../lib/productionSyncStatus';

const POLL_MS = 2000;

/**
 * Pull production D1 into coach.db from the Today page instead of over SSH.
 * The sync runs in the background on the server; this polls until it ends,
 * then reloads so every panel shows the fresh mirror. Beside the button it
 * says when the mirror was last replaced ("as of"), or that no successful
 * sync is on record.
 */
export default function ProductionSyncControl({ initial }: { initial: ProductionSyncStatus | null }) {
  const [status, setStatus] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const watching = useRef(false);
  const running = status?.state === 'running';

  async function watch() {
    if (watching.current) return;
    watching.current = true;
    try {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        const response = await fetch('/api/production-sync', { headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error(`Could not read sync status (${response.status})`);
        const next = (await response.json()).status as ProductionSyncStatus | null;
        setStatus(next);
        setNowMs(Date.now());
        if (next?.state === 'succeeded') { window.location.reload(); return; }
        if (next?.state !== 'running') return;
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not read sync status');
    } finally {
      watching.current = false;
    }
  }

  // A sync started elsewhere (the nightly cron, another tab) is followed too.
  useEffect(() => { if (initial?.state === 'running') void watch(); }, []);

  async function sync() {
    setError(null);
    try {
      const response = await fetch('/api/production-sync', { method: 'POST', headers: { Accept: 'application/json' } });
      const payload = await response.json() as { status: ProductionSyncStatus | null; error?: string };
      setStatus(payload.status);
      if (!response.ok && response.status !== 409) throw new Error(payload.error || `Sync did not start (${response.status})`);
      void watch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sync did not start');
    }
  }

  return (
    <section className="today-panel" aria-labelledby="today-sync-heading">
      <div className="today-panel-head">
        <h2 id="today-sync-heading">Production data</h2>
      </div>
      <div className="today-sync" data-state={status?.state ?? 'never'}>
        <p className="today-sync-line" role="status">{describe(status, nowMs)}</p>
        {/* What the page is showing: the mirror as the last successful sync left it, whatever the latest run did. */}
        <p className="today-sync-asof">Mirror {describeAsOf(status?.lastSucceededAt)}</p>
        {status?.state === 'failed' && status.error && <p className="today-sync-error">{status.error}</p>}
        {error && <p className="today-sync-error">{error}</p>}
        <button type="button" className="today-sync-button" disabled={running} onClick={() => void sync()}>
          {running ? 'Syncing…' : 'Sync from production'}
        </button>
      </div>
    </section>
  );
}

function describe(status: ProductionSyncStatus | null, nowMs: number) {
  if (!status) return 'No sync recorded yet.';
  const by = status.trigger === 'button' ? '' : ' (nightly or terminal)';
  if (status.state === 'running') return `Syncing${by}, started ${ago(status.startedAt, nowMs)}…`;
  const when = ago(status.finishedAt ?? status.startedAt, nowMs);
  if (status.state === 'failed') return `Last sync failed ${when}${by}. The previous data is unchanged.`;
  const counts = status.counts ? ` · ${status.counts.clients} clients, ${status.counts.exercises} exercises` : '';
  return `Synced ${when}${by}${counts}`;
}

function ago(iso: string, nowMs: number) {
  return relativeTime(Math.floor(Date.parse(iso) / 1000), nowMs);
}
