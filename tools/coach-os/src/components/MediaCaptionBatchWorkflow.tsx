import { useEffect, useReducer, type ReactNode } from 'react';
import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import { clearMediaCommandKey, clearMediaCommandKeyIfMatches, retainMediaCommandKey } from '../lib/mediaCommandState';
import type { ReconciledMediaCommand } from '../lib/mediaCommandState';
import {
  createCaptionBatchWorkflowState,
  reduceCaptionBatchWorkflow,
  type CaptionBatchOutcome,
} from '../lib/mediaCaptionBatchState';
import CoachDialog from './CoachDialog';

const LANGUAGE = 'en';

type CaptionTrack = MediaCatalogueItem['captionTracks'][number];
export function useMediaCaptionBatchWorkflow({
  assets,
  online,
  resetKey,
  onCaptionTrack,
}: {
  assets: MediaCatalogueItem[];
  online: boolean;
  resetKey: number;
  onCaptionTrack: (stableId: string, track: CaptionTrack) => void;
}) {
  const [state, dispatch] = useReducer(reduceCaptionBatchWorkflow, undefined, createCaptionBatchWorkflowState);
  const selectedAssets = assets.filter((asset) => isEligible(asset) && state.reviewedStableIds.has(asset.stableId));

  useEffect(() => {
    dispatch({ type: 'reset-review' });
  }, [resetKey]);

  useEffect(() => {
    dispatch({ type: 'prune-review', eligibleStableIds: new Set(assets.filter(isEligible).map((asset) => asset.stableId)) });
  }, [assets]);

  async function submit() {
    if (!selectedAssets.length || !online || state.confirmation !== 'confirmed') return;
    dispatch({ type: 'submission-started' });
    const items = selectedAssets.map((asset) => ({
      stableId: asset.stableId,
      commandKey: retainMediaCommandKey(batchStorageKey(asset.stableId), `${LANGUAGE}:confirmed`, 'batch-caption'),
    }));
    try {
      const response = await fetch('/api/media-caption-batches/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: LANGUAGE, confirmedCostAndAccuracy: true, items }),
      });
      const payload = await response.json() as {
        error?: string;
        outcomes?: Array<{
          stableId: string;
          status: CaptionBatchOutcome['status'];
          track?: CaptionTrack;
          error?: string;
        }>;
      };
      if (!response.ok || !payload.outcomes) throw new Error(payload.error || 'Caption batch generation failed');
      const nextOutcomes: CaptionBatchOutcome[] = payload.outcomes.map((outcome) => ({
        stableId: outcome.stableId,
        title: selectedAssets.find((asset) => asset.stableId === outcome.stableId)?.title || outcome.stableId,
        status: outcome.status,
        error: outcome.error,
      }));
      for (const outcome of payload.outcomes) {
        if (outcome.status !== 'indeterminate') clearMediaCommandKey(batchStorageKey(outcome.stableId));
        if (outcome.status === 'succeeded' && outcome.track) onCaptionTrack(outcome.stableId, outcome.track);
      }
      dispatch({ type: 'submission-completed', outcomes: nextOutcomes });
    } catch (cause) {
      dispatch({ type: 'submission-failed', error: cause instanceof Error ? cause.message : 'Caption batch generation failed' });
    }
  }

  function reconcileCommands(stableId: string, reconciledCommands: ReconciledMediaCommand[]) {
    for (const reconciliation of reconciledCommands) {
      if (clearMediaCommandKeyIfMatches(batchStorageKey(stableId), reconciliation.commandKey)) {
        dispatch({ type: 'command-reconciled', stableId, reconciliation });
      }
    }
  }

  function reviewControl(asset: MediaCatalogueItem): ReactNode {
    if (!isEligible(asset)) return null;
    const name = asset.title || asset.filename || asset.providerAssetId;
    return <label className="flex items-center gap-2 rounded border border-coach-border bg-coach-accent-soft px-3 py-2 text-sm font-semibold text-coach-accent">
      <input
        type="checkbox"
        aria-label={`Review ${name} for caption generation`}
        checked={state.reviewedStableIds.has(asset.stableId)}
        onChange={(event) => dispatch({ type: 'toggle-review', stableId: asset.stableId, reviewed: event.target.checked })}
      />
      Review for caption generation
    </label>;
  }

  const trigger = <button
    type="button"
    disabled={!online || selectedAssets.length === 0}
    onClick={() => dispatch({ type: 'open-confirmation' })}
    className="rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400"
  >Generate captions for reviewed batch ({selectedAssets.length})</button>;

  const overlays = <>
    {state.confirmation !== 'closed' && <CoachDialog onClose={() => dispatch({ type: 'close-confirmation' })} aria-label="Confirm Caption Track batch generation" className="max-w-lg rounded-xl backdrop:bg-slate-950/50">
      <div className="overflow-y-auto p-6">
        <h2 className="text-xl font-bold">Generate English Caption Tracks</h2>
        <p className="mt-2 text-sm text-slate-700">{selectedAssets.length} ready Stream assets have been reviewed and selected. Each asset will record an independent outcome.</p>
        <label className="mt-4 flex gap-2 text-sm"><input type="checkbox" checked={state.confirmation === 'confirmed'} onChange={(event) => dispatch({ type: 'set-confirmed', confirmed: event.target.checked })} />I understand generation may incur costs and generated captions require accuracy review</label>
        {state.error && <p role="alert" className="mt-3 text-sm text-red-700">{state.error}</p>}
        <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => dispatch({ type: 'close-confirmation' })} className="rounded border border-coach-border px-4 py-2">Cancel</button><button type="button" disabled={!online || state.confirmation !== 'confirmed' || state.busy} onClick={() => void submit()} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Generate English captions for batch</button></div>
      </div>
    </CoachDialog>}
    {state.outcomes && <section role="status" aria-label="Caption batch outcomes" className={`fixed bottom-4 right-4 z-40 max-w-lg rounded px-4 py-3 text-sm text-white shadow ${state.outcomes.some((outcome) => outcome.status !== 'succeeded') ? 'bg-amber-800' : 'bg-emerald-800'}`}>
      <p className="font-semibold">{state.outcomes.filter((outcome) => outcome.status === 'succeeded').length} caption request{state.outcomes.filter((outcome) => outcome.status === 'succeeded').length === 1 ? '' : 's'} succeeded{state.outcomes.some((outcome) => outcome.status === 'failed') ? ` · ${state.outcomes.filter((outcome) => outcome.status === 'failed').length} failed and remain selected for retry` : ''}{state.outcomes.some((outcome) => outcome.status === 'indeterminate') ? ` · ${state.outcomes.filter((outcome) => outcome.status === 'indeterminate').length} indeterminate. Refresh Caption Tracks before retrying` : ''}</p>
      <ul className="mt-2 space-y-1">{state.outcomes.map((outcome) => <li key={outcome.stableId}>{outcome.title} · {outcome.status}{outcome.error ? `: ${outcome.error}` : ''}</li>)}</ul>
    </section>}
  </>;

  return { trigger, reviewControl, overlays, reconcileCommands };
}

function batchStorageKey(stableId: string) {
  return `coach-os-caption-batch:${stableId}:${LANGUAGE}`;
}

function isEligible(asset: MediaCatalogueItem) {
  return asset.provider === 'cloudflare-stream'
    && asset.mediaType === 'video'
    && asset.managementStatus === 'managed'
    && asset.lifecycleStatus === 'active'
    && asset.processingState === 'ready'
    && !asset.captionTracks.some((track) => track.language === LANGUAGE && track.status !== 'error');
}
