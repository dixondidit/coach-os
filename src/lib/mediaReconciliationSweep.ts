/**
 * Drives a Media Reconciliation sweep across the whole managed catalogue.
 *
 * One request to `/api/admin/media/reconciliations` covers a bounded page of
 * managed assets (`MEDIA_RECONCILIATION_ASSET_LIMIT`) and answers with
 * `nextAssetId`. Resuming is the caller's job, and for months no caller did:
 * the nightly job checked the first 60 assets and logged success while the
 * rest went unchecked (#353). Both callers — the nightly script and the Coach
 * OS "Reconcile now" control — use this loop so neither can stop at one page.
 *
 * Browser-safe: no Node or D1 imports, the caller supplies `post`.
 */

export type MediaReconciliationSweepTrigger = 'manual' | 'daily';

export interface MediaReconciliationPageCommand {
  commandKey: string;
  trigger: MediaReconciliationSweepTrigger;
  afterAssetId: number | null;
}

/** The fields of a run record the sweep reads. */
export interface MediaReconciliationPageRun {
  status: 'running' | 'succeeded' | 'partial' | 'failed';
  inspectedAssets: number;
  repairedAssets: number;
  manualReviewAssets: number;
  mediaErrorAssets: number;
  failedItems: number;
  nextAssetId: number | null;
  complete: boolean;
}

export interface MediaReconciliationSweep {
  /**
   * `succeeded`: every page ran clean and the last one reached the end.
   * `partial`: the sweep reached the end, but some items failed on the way.
   * `stopped`: the sweep did not reach the end; part of the catalogue is unchecked.
   */
  outcome: 'succeeded' | 'partial' | 'stopped';
  pages: number;
  inspectedAssets: number;
  repairedAssets: number;
  manualReviewAssets: number;
  mediaErrorAssets: number;
  failedItems: number;
  /** Why a stopped sweep stopped. */
  error: string | null;
}

/** Far above any real catalogue (60,000 assets); only a runaway loop reaches it. */
const MAX_PAGES = 1000;

export async function sweepMediaReconciliation(options: {
  /**
   * Unique to this sweep. Each page appends its own cursor, so a fresh prefix
   * always runs, while a retried page inside one sweep would replay its record.
   */
  commandKeyPrefix: string;
  trigger: MediaReconciliationSweepTrigger;
  post: (command: MediaReconciliationPageCommand) => Promise<Response>;
  onPage?: (run: MediaReconciliationPageRun, sweep: MediaReconciliationSweep) => void;
  maxPages?: number;
}): Promise<MediaReconciliationSweep> {
  const sweep: MediaReconciliationSweep = {
    outcome: 'succeeded',
    pages: 0,
    inspectedAssets: 0,
    repairedAssets: 0,
    manualReviewAssets: 0,
    mediaErrorAssets: 0,
    failedItems: 0,
    error: null,
  };
  const stop = (error: string) => ({ ...sweep, outcome: 'stopped' as const, error });
  const maxPages = options.maxPages ?? MAX_PAGES;
  let afterAssetId: number | null = null;

  while (sweep.pages < maxPages) {
    const where = afterAssetId === null ? 'from the start' : `after asset ${afterAssetId}`;
    let run: MediaReconciliationPageRun;
    try {
      const response = await options.post({
        commandKey: `${options.commandKeyPrefix}:after-${afterAssetId ?? 'start'}`,
        trigger: options.trigger,
        afterAssetId,
      });
      const payload = await response.json().catch(() => null) as { error?: string; run?: MediaReconciliationPageRun } | null;
      if (!response.ok || !payload?.run) {
        return stop(`Page ${where} failed: ${payload?.error || `HTTP ${response.status}`}`);
      }
      run = payload.run;
    } catch (cause) {
      return stop(`Page ${where} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }

    // A failed page never recorded a cursor, so its `complete` is meaningless;
    // a running one is another sweep's unfinished page. Neither says what's next.
    if (run.status !== 'succeeded' && run.status !== 'partial') {
      return stop(`Page ${where} ${run.status === 'running' ? 'is still running' : 'failed'}`);
    }
    sweep.pages += 1;
    sweep.inspectedAssets += run.inspectedAssets;
    sweep.repairedAssets += run.repairedAssets;
    sweep.manualReviewAssets += run.manualReviewAssets;
    sweep.mediaErrorAssets += run.mediaErrorAssets;
    sweep.failedItems += run.failedItems;
    // A page with failed items still covered the rest of its page, and the
    // assets after it still need checking, so the sweep carries on.
    if (run.status === 'partial') sweep.outcome = 'partial';
    options.onPage?.(run, { ...sweep });

    if (run.complete) return { ...sweep };
    if (run.nextAssetId === null || (afterAssetId !== null && run.nextAssetId <= afterAssetId)) {
      return stop(`Page ${where} did not advance the cursor`);
    }
    afterAssetId = run.nextAssetId;
  }
  return stop(`Stopped after ${maxPages} pages without reaching the end of the catalogue`);
}

/** One line for a log or a status message. */
export function describeMediaReconciliationSweep(sweep: MediaReconciliationSweep) {
  const covered = `${sweep.inspectedAssets} asset${sweep.inspectedAssets === 1 ? '' : 's'} in ${sweep.pages} page${sweep.pages === 1 ? '' : 's'}`;
  if (sweep.outcome === 'succeeded') return `Media Reconciliation succeeded · ${covered}`;
  if (sweep.outcome === 'partial') {
    return `Media Reconciliation completed with ${sweep.failedItems} partial failure${sweep.failedItems === 1 ? '' : 's'} · ${covered}`;
  }
  return `Media Reconciliation stopped before the end of the catalogue · ${covered} checked · ${sweep.error}`;
}
