import { useState } from 'react';
import type { MediaReconciliationSummary } from '../../../../src/lib/mediaReconciliation';
import { describeMediaReconciliationSweep, sweepMediaReconciliation } from '../../../../src/lib/mediaReconciliationSweep';

export default function MediaReconciliationControl({ summary, online, onChanged }: {
  summary: MediaReconciliationSummary;
  online: boolean;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);

  async function reconcile() {
    setBusy(true);
    setResult(null);
    setError(null);
    setProgress(null);
    try {
      // One request covers one page of the catalogue; the sweep resumes until
      // the end so the button checks every managed asset, not the first 60.
      const sweep = await sweepMediaReconciliation({
        commandKeyPrefix: `command:coach-os-media-reconciliation:${crypto.randomUUID()}`,
        trigger: 'manual',
        post: (command) => fetch('/api/media-reconciliations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(command),
        }),
        onPage: (_run, sweepSoFar) => setProgress(sweepSoFar.inspectedAssets),
      });
      const summary = describeMediaReconciliationSweep(sweep);
      if (sweep.outcome === 'stopped') setError(summary);
      else setResult(summary);
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Media Reconciliation failed');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  return <div className="rounded-lg border border-coach-border bg-coach-surface p-3 text-sm">
    <div className="flex flex-wrap items-center gap-2">
      <span className={`rounded-full px-2 py-1 text-xs font-semibold ${summary.stale ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-900'}`}>
        {summary.stale ? 'Reconciliation stale' : 'Reconciliation current'}
      </span>
      <span className="text-coach-ink">
        {summary.lastSuccessfulAt
          ? `Last successful reconciliation ${formatDate(summary.lastSuccessfulAt)}`
          : 'No successful reconciliation recorded'}
      </span>
      <ReconciliationFindings run={summary.latestRun} />
      {summary.latestRun?.status === 'partial' && <span className="font-semibold text-amber-800">Latest run partial · {summary.latestRun.failedItems} failed</span>}
      <button type="button" disabled={!online || busy} onClick={() => void reconcile()} className="ml-auto rounded bg-coach-accent px-3 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">
        {busy ? (progress === null ? 'Reconciling…' : `Reconciling… ${progress} checked`) : 'Reconcile now'}
      </button>
    </div>
    {result && <p className="mt-2 font-semibold text-emerald-800">{result}</p>}
    {error && <p className="mt-2 font-semibold text-red-700">{error}</p>}
  </div>;
}

/**
 * What the last run found, not merely that it ran.
 *
 * The badge beside this reported "Reconciliation current" for four days while
 * 235 assets inside that same run sat in `error`. Both were true; only one was
 * shown, and that is the whole reason the failure went unseen (#110). The run
 * already carries these counts — they were simply never rendered.
 *
 * Labelled as one run rather than the catalogue, because a sweep is bounded
 * (#104) and the latest run is its last page: after a healthy pass over 250
 * assets this reads 10, which unlabelled would understate coverage by 25x.
 * `complete: false` says the sweep stopped partway and more remains.
 */
function ReconciliationFindings({ run }: { run: MediaReconciliationSummary['latestRun'] }) {
  if (!run) return null;
  const needsReview = run.manualReviewAssets + run.mediaErrorAssets;
  return <span className={needsReview > 0 ? 'font-semibold text-amber-900' : 'text-slate-700'}>
    Latest run: {run.inspectedAssets} reconciled · {run.manualReviewAssets} need review · {run.mediaErrorAssets} error{run.mediaErrorAssets === 1 ? '' : 's'}
    {run.complete === false && ' · more of the catalogue remains'}
  </span>;
}

function formatDate(seconds: number) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(seconds * 1000));
}
