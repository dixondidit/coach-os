import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import { transcriptFromVtt, type FieldInference } from '../../../../src/lib/mediaMetadataInference';
import { MEDIA_RECORDED_WITH, MEDIA_ROLES, type AgentNotesOrigin, type MediaRecordedWith, type MediaRole } from '../../../../src/lib/mediaModel';
import CoachDialog from './CoachDialog';
import CoachMediaPreview from './CoachMediaPreview';
import { isAssociationReadyMedia } from './MediaAssetPicker';
import { saveMediaInformation } from '../lib/mediaInformationEdit';
import { stageExerciseMediaAssociation } from '../lib/stageExerciseMediaAssociation';
import {
  attachedExercisesFor,
  chosenExercise,
  createWalkthroughState,
  currentItem,
  effectiveFields,
  hasReadyEnglishCaptions,
  inferItem,
  isWalkthroughEligible,
  itemFlags,
  markReviewedInformation,
  pageSelection,
  reduceWalkthrough,
  reviewList,
  walkthroughInformation,
  type LibraryExerciseIndex,
  type WalkthroughItem,
  type WalkthroughState,
} from '../lib/mediaWalkthroughState';

/**
 * Dictated-metadata walkthrough (issue #213, prototype). The coach selects
 * Managed Media Assets in the catalogue, steps through them saying or typing a
 * sentence each, and applies the shared inference (`src/lib/mediaMetadataInference`)
 * through the same audited edit command as Manage information. Exercise links
 * are never written here: a confident match can be staged into the Library
 * Change Set (ADR 0012) by an explicit click.
 */

const mediaRoleLabels: Record<MediaRole, string> = {
  demonstration: 'Demonstration',
  instruction: 'Instruction',
  'session-recap': 'Session recap',
  reference: 'Reference',
};

const recordedWithLabels: Record<MediaRecordedWith, string> = {
  coach: 'Coach',
  'client-session': 'Client session',
  stock: 'Stock',
  'ai-generated': 'AI-generated',
};

const linkStatusStyles: Record<string, string> = {
  linked: 'bg-emerald-100 text-emerald-900',
  matched: 'bg-coach-accent-soft text-coach-accent',
  ambiguous: 'bg-amber-100 text-amber-900',
  unmatched: 'bg-red-100 text-red-900',
  'not-attempted': 'bg-coach-surface text-coach-muted',
};

export function useMediaWalkthrough({
  assets,
  online,
  onAssetChange,
  onOpenInformation,
}: {
  assets: MediaCatalogueItem[];
  online: boolean;
  onAssetChange: (asset: MediaCatalogueItem) => void;
  onOpenInformation: (asset: MediaCatalogueItem) => void;
}) {
  const [state, dispatch] = useReducer(reduceWalkthrough, undefined, createWalkthroughState);
  const [busy, setBusy] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const pageControlRef = useRef<HTMLButtonElement | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const item = currentItem(state);
  const currentStableId = item?.asset.stableId ?? null;
  const speech = useSpeechDictation((stableId, text) => dispatch({ type: 'append-dictation', stableId, text }));

  // Catalogue reloads replace its assets; newer snapshots flow in, selection stays.
  useEffect(() => {
    dispatch({ type: 'sync-assets', assets });
  }, [assets]);

  // One Library read per walkthrough, for matching dictation to an Exercise.
  useEffect(() => {
    if (state.phase !== 'stepping' || state.libraryState !== 'idle') return;
    dispatch({ type: 'library-loading' });
    void fetch('/api/library-exercise-index')
      .then(async (response) => {
        const payload = await response.json().catch(() => ({})) as Partial<LibraryExerciseIndex> & { error?: string };
        if (!response.ok || !Array.isArray(payload.exercises)) throw new Error(payload.error || 'Could not load the Exercise Library for matching');
        dispatch({ type: 'library-loaded', index: { version: payload.version ?? null, exercises: payload.exercises } });
      })
      .catch((cause) => dispatch({ type: 'library-failed', error: errorMessage(cause, 'Could not load the Exercise Library for matching') }));
  }, [state.phase, state.libraryState]);

  // The caption transcript feeds the notes draft whenever an English track is ready.
  const captionReady = item ? hasReadyEnglishCaptions(item.asset) : false;
  useEffect(() => {
    if (!item || item.transcriptState !== 'none' || !captionReady) return;
    const stableId = item.asset.stableId;
    dispatch({ type: 'set-transcript', stableId, state: 'loading' });
    void fetch(`/api/media-assets/${encodeURIComponent(stableId)}/captions/en/vtt`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`Caption track request failed (HTTP ${response.status})`);
        dispatch({ type: 'set-transcript', stableId, state: 'ready', transcript: transcriptFromVtt(await response.text()) });
      })
      .catch(() => dispatch({ type: 'set-transcript', stableId, state: 'error' }));
  }, [currentStableId, item?.transcriptState, captionReady]);

  // Live inference: immediate on arrival, debounced while the coach talks or types.
  useEffect(() => {
    if (!item) return;
    const stableId = item.asset.stableId;
    const timer = window.setTimeout(() => {
      const inference = inferItem(stateRef.current, stableId);
      if (inference) dispatch({ type: 'set-inference', stableId, inference });
    }, item.inference ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [currentStableId, item?.asset, item?.dictation, item?.transcript, state.libraryState, state.libraryVersion]);

  // Dictation belongs to one clip; moving on stops the microphone.
  useEffect(() => {
    speech.stop();
  }, [currentStableId, state.phase]);

  async function apply() {
    if (!item || busy || !online) return;
    const stableId = item.asset.stableId;
    if (!effectiveFields(item).title.trim()) {
      dispatch({ type: 'failed', stableId, error: 'A title is required before applying.' });
      return;
    }
    setBusy('apply');
    try {
      let asset = item.asset;
      let saved: MediaCatalogueItem | null = null;
      // One retry on a version conflict, echoing the asset as it now is.
      for (let attempt = 0; attempt < 2 && !saved; attempt += 1) {
        const result = await saveMediaInformation(asset, walkthroughInformation(item, asset));
        if (result.status === 'saved') saved = result.asset;
        else {
          asset = result.currentAsset;
          onAssetChange(asset);
        }
      }
      if (!saved) throw new Error('This Media Asset changed twice while applying. Check it and apply again.');
      dispatch({ type: 'applied', asset: saved });
      onAssetChange(saved);
      dispatch({ type: 'next' });
    } catch (cause) {
      dispatch({ type: 'failed', stableId, error: errorMessage(cause, 'Could not apply this Media Asset information') });
    } finally {
      setBusy(null);
    }
  }

  async function stageAssociation() {
    if (!item || busy || !online) return;
    const choice = chosenExercise(item);
    if (!choice) return;
    const stableId = item.asset.stableId;
    setBusy('stage');
    try {
      const result = await stageExerciseMediaAssociation({ exerciseStableId: choice.stableId, asset: item.asset });
      dispatch({
        type: 'link-staged',
        stableId,
        message: result.status === 'already-attached'
          ? `Already in ${result.exerciseName}'s working media; nothing new staged.`
          : `Staged for ${result.exerciseName} in the Library Change Set. Publish the Library to make it current.`,
      });
    } catch (cause) {
      dispatch({ type: 'link-failed', stableId, error: errorMessage(cause, 'Exercise Media could not be staged') });
    } finally {
      setBusy(null);
    }
  }

  async function markReviewed(stableId: string) {
    const target = state.items[stableId];
    if (!target?.asset.agentNotes || busy || !online) return;
    setBusy(`review:${stableId}`);
    setReviewError(null);
    try {
      const result = await saveMediaInformation(target.asset, markReviewedInformation(target.asset));
      if (result.status === 'conflict') {
        // The notes may have changed; never mark text reviewed that the coach has not seen.
        onAssetChange(result.currentAsset);
        setReviewError(`${assetName(target.asset)} changed since the walkthrough read it. Check its notes and mark them again.`);
        return;
      }
      dispatch({ type: 'mark-reviewed', asset: result.asset });
      onAssetChange(result.asset);
    } catch (cause) {
      setReviewError(errorMessage(cause, 'Could not mark these notes reviewed'));
    } finally {
      setBusy(null);
    }
  }

  function reviewControl(asset: MediaCatalogueItem): ReactNode {
    if (!isWalkthroughEligible(asset)) return null;
    return <label className="flex items-center gap-2 rounded border border-coach-border bg-coach-accent-soft px-3 py-2 text-sm font-semibold text-coach-accent">
      <input
        type="checkbox"
        aria-label={`Select ${assetName(asset)} for the walkthrough`}
        checked={state.order.includes(asset.stableId)}
        disabled={state.phase === 'stepping' || state.phase === 'review'}
        onChange={(event) => dispatch({ type: 'toggle-select', asset, selected: event.target.checked })}
      />
      Walkthrough
    </label>;
  }

  const trigger = <button
    type="button"
    disabled={!online || state.phase !== 'selecting'}
    onClick={() => dispatch({ type: 'start' })}
    className="rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400"
  >Walk through ({state.order.length})</button>;

  // Ticks or clears every eligible clip on the current catalogue page, so a view
  // like "Metadata review" becomes a batch in one click. Disabled where the
  // trigger is: offline, or once the walkthrough has started.
  const page = pageSelection(state.order, assets);
  const pageSelected = page.eligible.length > 0 && !page.unselected.length;
  const pageControl = <button
    ref={pageControlRef}
    type="button"
    disabled={state.phase === 'stepping' || state.phase === 'review' || !page.eligible.length}
    onClick={() => dispatch({ type: 'select-many', assets: page.eligible, selected: !pageSelected })}
    className="rounded-lg border border-coach-accent px-4 py-2 font-semibold text-coach-accent transition-colors hover:bg-coach-accent-soft disabled:border-slate-300 disabled:text-slate-400"
  >{pageSelected ? 'Clear page' : `Select page (${page.unselected.length})`}</button>;

  const overlays = <>
    {state.phase === 'stepping' && item && <StepDialog
      state={state}
      item={item}
      online={online}
      busy={busy}
      speech={speech}
      dispatch={dispatch}
      onApply={() => void apply()}
      onStage={() => void stageAssociation()}
    />}
    {state.phase === 'review' && <ReviewDialog
      state={state}
      online={online}
      busy={busy}
      error={reviewError}
      returnFocusTo={pageControlRef.current}
      onMarkReviewed={(stableId) => void markReviewed(stableId)}
      onOpenInformation={onOpenInformation}
      onBack={() => dispatch({ type: 'previous' })}
      onDone={() => {
        setReviewError(null);
        dispatch({ type: 'reset' });
      }}
    />}
  </>;

  return { trigger, pageControl, reviewControl, overlays };
}

type Dispatch = (action: Parameters<typeof reduceWalkthrough>[1]) => void;

function StepDialog({ state, item, online, busy, speech, dispatch, onApply, onStage }: {
  state: WalkthroughState;
  item: WalkthroughItem;
  online: boolean;
  busy: string | null;
  speech: SpeechDictation;
  dispatch: Dispatch;
  onApply: () => void;
  onStage: () => void;
}) {
  const { asset, inference } = item;
  const stableId = asset.stableId;
  const name = assetName(asset);
  const fields = effectiveFields(item);
  const attached = attachedExercisesFor(asset, state.library);
  const flags = itemFlags(item).filter((flag) => flag !== 'Not applied');
  const edited = (field: keyof WalkthroughItem['edits']) => Object.prototype.hasOwnProperty.call(item.edits, field);

  return <CoachDialog onClose={() => dispatch({ type: 'finish' })} aria-label="Media walkthrough" className="max-h-[94vh] max-w-6xl rounded-2xl backdrop:bg-slate-950/70">
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3">
        <h2 className="font-bold text-slate-900">Asset {state.index + 1} of {state.order.length} · {name}</h2>
        <div className="flex items-center gap-2 text-sm">
          {item.status !== 'pending' && <span className="rounded-full bg-slate-100 px-3 py-1 font-semibold text-slate-700">{statusLabel(item.status)}</span>}
          <button type="button" onClick={() => dispatch({ type: 'finish' })} className="rounded border border-slate-300 px-3 py-1 font-semibold">End walkthrough</button>
        </div>
      </header>

      <div className="grid flex-1 gap-5 overflow-y-auto p-5 lg:grid-cols-2">
        <div className="space-y-4">
          <div className={`flex items-center justify-center overflow-hidden rounded-xl bg-black ${asset.mediaType === 'video' ? 'aspect-video' : 'aspect-[4/3]'}`}>
            <CoachMediaPreview key={stableId} exerciseName={name} media={[{
              mediaAssetStableId: stableId,
              mediaType: asset.mediaType,
              isPrimary: true,
              displayOrder: 0,
              thumbnail: null,
            }]} />
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg bg-slate-50 p-3 text-sm">
            <dt className="font-semibold text-slate-600">Type</dt><dd className="text-slate-800">{asset.mediaType}{asset.provider === 'cloudflare-stream' && asset.containsSpokenInstruction ? ' · spoken instruction' : ''}</dd>
            <dt className="font-semibold text-slate-600">Duration</dt><dd className="text-slate-800">{formatDuration(asset.durationSeconds)}</dd>
            <dt className="font-semibold text-slate-600">Filename</dt><dd className="break-all text-slate-800">{asset.filename || '—'}</dd>
            <dt className="font-semibold text-slate-600">Attached Exercises</dt><dd className="text-slate-800">{attached.length ? attached.map((exercise) => `${exercise.canonicalName}${exercise.isActive ? '' : ' (archived)'}${exercise.isPrimary ? ' · Primary Demo' : ''}`).join(', ') : 'None'}</dd>
          </dl>
        </div>

        <div className="space-y-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="media-walkthrough-dictation" className="text-sm font-semibold text-slate-800">Dictation</label>
              {speech.supported && <button
                type="button"
                onClick={() => speech.listening ? speech.stop() : speech.start(stableId)}
                className={`rounded px-3 py-1 text-sm font-semibold transition-colors ${speech.listening ? 'bg-red-700 text-white' : 'border border-coach-accent text-coach-accent hover:bg-coach-accent-soft'}`}
              >{speech.listening ? 'Stop' : 'Dictate'}</button>}
            </div>
            <textarea
              id="media-walkthrough-dictation"
              rows={3}
              value={item.dictation}
              onChange={(event) => dispatch({ type: 'set-dictation', stableId, dictation: event.target.value })}
              placeholder="What the clip shows, who it was filmed with, demo loop or talk-through."
              className="mt-1 block w-full rounded border border-slate-300 px-3 py-2 text-sm"
            />
            {speech.listening && <p className="mt-1 text-xs text-slate-600" aria-live="polite">Listening{speech.interim ? `: ${speech.interim}` : '…'}</p>}
            {!speech.supported && <p className="mt-1 text-xs text-slate-500">Voice dictation needs Chrome or Safari over HTTPS; typing works everywhere.</p>}
            {speech.error && <p role="alert" className="mt-1 text-xs text-red-700">{speech.error}</p>}
            <p className="mt-1 text-xs text-slate-600">{transcriptLabel(item, hasReadyEnglishCaptions(asset))}</p>
            {item.transcriptState === 'ready' && item.transcript && <details className="mt-1 text-xs text-slate-600"><summary className="cursor-pointer">Show transcript</summary><p className="mt-1 whitespace-pre-wrap">{item.transcript}</p></details>}
          </div>

          <section aria-label="Agent inferences" className="space-y-3 rounded-lg border border-slate-200 p-4">
            <h3 className="font-bold text-slate-900">Agent inferences</h3>
            <div>
              <label className="text-sm font-medium text-slate-800">Title
                <input value={fields.title} maxLength={200} onChange={(event) => dispatch({ type: 'edit-field', stableId, field: 'title', value: event.target.value })} className="mt-1 block w-full rounded border border-slate-300 px-3 py-2" />
              </label>
              <FieldHint field={inference?.title} edited={edited('title')} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="text-sm font-medium text-slate-800">Media role
                  <select value={fields.mediaRole ?? ''} onChange={(event) => dispatch({ type: 'edit-field', stableId, field: 'mediaRole', value: (event.target.value || null) as MediaRole | null })} className="mt-1 block w-full rounded border border-slate-300 px-3 py-2">
                    <option value="">Not set</option>
                    {MEDIA_ROLES.map((role) => <option key={role} value={role}>{mediaRoleLabels[role]}</option>)}
                  </select>
                </label>
                <FieldHint field={inference?.mediaRole} edited={edited('mediaRole')} />
              </div>
              <div>
                <label className="text-sm font-medium text-slate-800">Recorded with
                  <select value={fields.recordedWith ?? ''} onChange={(event) => dispatch({ type: 'edit-field', stableId, field: 'recordedWith', value: (event.target.value || null) as MediaRecordedWith | null })} className="mt-1 block w-full rounded border border-slate-300 px-3 py-2">
                    <option value="">Not set</option>
                    {MEDIA_RECORDED_WITH.map((source) => <option key={source} value={source}>{recordedWithLabels[source]}</option>)}
                  </select>
                </label>
                <FieldHint field={inference?.recordedWith} edited={edited('recordedWith')} />
              </div>
            </div>
            <div>
              <label className="text-sm font-medium text-slate-800">Agent notes (Markdown)
                <textarea value={fields.agentNotes ?? (edited('agentNotes') ? item.edits.agentNotes ?? '' : '')} rows={7} maxLength={20000} onChange={(event) => dispatch({ type: 'edit-field', stableId, field: 'agentNotes', value: event.target.value })} className="mt-1 block w-full rounded border border-slate-300 px-3 py-2 font-mono text-xs" />
              </label>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                <OriginBadge origin={fields.agentNotes ? fields.agentNotesOrigin : null} />
                {edited('agentNotes') && <button type="button" onClick={() => dispatch({ type: 'reset-field', stableId, field: 'agentNotes' })} className="rounded border border-slate-300 px-2 py-0.5 font-semibold">Use the draft again</button>}
              </div>
              <FieldHint field={inference?.agentNotes} edited={edited('agentNotes')} />
            </div>
            <ExerciseLinkPanel state={state} item={item} online={online} busy={busy} dispatch={dispatch} onStage={onStage} />
            {flags.length > 0 && <div>
              <h4 className="text-sm font-semibold text-slate-800">Review flags</h4>
              <ul className="mt-1 flex flex-wrap gap-1 text-xs">{flags.map((flag) => <li key={flag} className="rounded-full bg-amber-50 px-2 py-0.5 text-amber-900">{flag}</li>)}</ul>
            </div>}
          </section>
          {item.error && <p role="alert" className="text-sm text-red-700">{item.error}</p>}
        </div>
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 px-5 py-3">
        <button type="button" disabled={state.index === 0 || busy !== null} onClick={() => dispatch({ type: 'previous' })} className="rounded border px-4 py-2 disabled:opacity-40">Previous</button>
        <div className="flex gap-2">
          <button type="button" disabled={busy !== null} onClick={() => { dispatch({ type: 'skipped', stableId }); dispatch({ type: 'next' }); }} className="rounded border px-4 py-2 disabled:opacity-40">Skip</button>
          <button type="button" disabled={!online || busy !== null || !inference} onClick={onApply} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">{busy === 'apply' ? 'Applying…' : 'Apply & next'}</button>
        </div>
      </footer>
    </section>
  </CoachDialog>;
}

function ExerciseLinkPanel({ state, item, online, busy, dispatch, onStage }: {
  state: WalkthroughState;
  item: WalkthroughItem;
  online: boolean;
  busy: string | null;
  dispatch: Dispatch;
  onStage: () => void;
}) {
  const link = item.inference?.exercise;
  const stableId = item.asset.stableId;
  const choice = chosenExercise(item);
  const ready = isAssociationReadyMedia(item.asset);
  const libraryNote = state.libraryState === 'loading'
    ? 'Loading the Exercise Library…'
    : state.libraryState === 'error'
      ? `Exercise matching unavailable: ${state.libraryError}`
      : state.libraryState === 'ready' && state.libraryVersion === null
        ? 'No Library Baseline has been pulled, so dictation cannot be matched to an Exercise.'
        : null;

  return <section aria-label="Exercise link" className="rounded-lg bg-slate-50 p-3">
    <div className="flex flex-wrap items-center gap-2">
      <h4 className="text-sm font-semibold text-slate-800">Exercise link</h4>
      {link && <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${linkStatusStyles[link.status]}`}>{link.status}</span>}
    </div>
    {libraryNote && <p className="mt-1 text-xs text-slate-600">{libraryNote}</p>}
    {link && <p className="mt-1 text-xs text-slate-700">{link.reason}</p>}
    {link && link.candidates.length > 0 && <ul className="mt-2 space-y-1 text-sm">
      {link.candidates.map((candidate) => <li key={candidate.stableId} className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-slate-900">{candidate.canonicalName}</span>
        <span className="font-mono text-xs text-slate-500">{candidate.score.toFixed(2)}</span>
        {choice?.stableId === candidate.stableId && <span className="rounded bg-coach-accent-soft px-1.5 text-xs font-semibold text-coach-accent">chosen</span>}
        {link.status !== 'linked' && item.linkStatus !== 'staged' && choice?.stableId !== candidate.stableId && <button
          type="button"
          aria-label={`Use ${candidate.canonicalName} as the Exercise link`}
          onClick={() => dispatch({ type: 'choose-exercise', stableId, exerciseStableId: candidate.stableId })}
          className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs font-semibold"
        >Use this</button>}
      </li>)}
    </ul>}
    {item.linkStatus === 'staged' && <p role="status" className="mt-2 text-sm font-semibold text-emerald-800">{item.linkMessage}</p>}
    {item.linkStatus !== 'staged' && choice && <div className="mt-2 flex flex-wrap items-center gap-2">
      <button type="button" disabled={!online || busy !== null || !ready} onClick={onStage} className="rounded bg-coach-accent px-3 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">{busy === 'stage' ? 'Staging…' : 'Stage association'}</button>
      <span className="text-xs text-slate-600">with {choice.canonicalName}{choice.explicit ? ' (your pick)' : ''}; nothing is linked until you stage it and publish the Library.</span>
      {!ready && <span className="basis-full text-xs text-amber-800">This asset is not Association-Ready (managed, active, ready and private), so it cannot be staged.</span>}
    </div>}
    {item.linkStatus !== 'staged' && !choice && link && (link.status === 'ambiguous' || link.status === 'unmatched') && <p className="mt-2 text-xs text-slate-600">Not linked. Pick a candidate with Use this, or link it from the Library.</p>}
    {item.linkStatus === 'failed' && <p role="alert" className="mt-2 text-xs text-red-700">{item.linkMessage}</p>}
  </section>;
}

function ReviewDialog({ state, online, busy, error, returnFocusTo, onMarkReviewed, onOpenInformation, onBack, onDone }: {
  state: WalkthroughState;
  online: boolean;
  busy: string | null;
  error: string | null;
  returnFocusTo?: HTMLElement | null;
  onMarkReviewed: (stableId: string) => void;
  onOpenInformation: (asset: MediaCatalogueItem) => void;
  onBack: () => void;
  onDone: () => void;
}) {
  const groups = reviewList(state);
  const items = state.order.map((stableId) => state.items[stableId]).filter((item): item is WalkthroughItem => Boolean(item));
  const count = (status: WalkthroughItem['status']) => items.filter((item) => item.status === status).length;
  const staged = items.filter((item) => item.linkStatus === 'staged').length;

  return <CoachDialog returnFocusTo={returnFocusTo} onClose={onDone} aria-label="Media walkthrough" className="max-h-[94vh] max-w-3xl rounded-2xl backdrop:bg-slate-950/70">
    <section className="overflow-y-auto p-6">
      <h2 className="text-xl font-bold text-slate-900">Walkthrough review</h2>
      <p className="mt-1 text-sm text-slate-600">{count('applied')} applied · {count('skipped')} skipped · {count('failed')} failed · {count('pending')} not applied · {staged} association{staged === 1 ? '' : 's'} staged</p>
      <div role="region" aria-label="Walkthrough review list" className="mt-4 space-y-4">
        {groups.length ? groups.map((group) => <section key={group.flag} aria-label={`${group.flag} review group`}>
          <h3 className="text-sm font-bold text-slate-800">{group.flag} ({group.stableIds.length})</h3>
          <ul className="mt-2 space-y-2">{group.stableIds.map((stableId) => {
            const item = state.items[stableId]!;
            const name = assetName(item.asset);
            const notesGenerated = Boolean(item.asset.agentNotes) && item.asset.agentNotesOrigin === 'generated';
            return <li key={stableId} className="rounded border border-slate-200 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-semibold text-slate-900">{name}</p>
                <OriginBadge origin={item.asset.agentNotes ? item.asset.agentNotesOrigin : null} />
              </div>
              <p className="mt-1 text-xs text-slate-600">{statusLabel(item.status)}</p>
              <ul className="mt-1 flex flex-wrap gap-1 text-xs">{itemFlags(item).map((flag) => <li key={flag} className="rounded-full bg-amber-50 px-2 py-0.5 text-amber-900">{flag}</li>)}</ul>
              {item.error && <p className="mt-1 text-xs text-red-700">{item.error}</p>}
              {item.linkMessage && <p className={`mt-1 text-xs ${item.linkStatus === 'failed' ? 'text-red-700' : 'text-emerald-800'}`}>{item.linkMessage}</p>}
              <div className="mt-2 flex flex-wrap gap-2">
                {notesGenerated && <button type="button" aria-label={`Mark notes reviewed for ${name}`} disabled={!online || busy !== null} onClick={() => onMarkReviewed(stableId)} className="rounded border border-coach-accent bg-coach-card px-2 py-1 font-semibold text-coach-accent transition-colors hover:bg-coach-accent-soft disabled:opacity-40">{busy === `review:${stableId}` ? 'Marking…' : 'Mark reviewed'}</button>}
                <button type="button" aria-label={`Open Manage information for ${name}`} disabled={!online} onClick={() => onOpenInformation(item.asset)} className="rounded border border-slate-300 px-2 py-1 font-semibold disabled:opacity-40">Open Manage information</button>
              </div>
            </li>;
          })}</ul>
        </section>) : <p className="text-sm text-slate-600">Nothing in this batch needs review.</p>}
      </div>
      {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
      <div className="mt-5 flex justify-between gap-2">
        <button type="button" onClick={onBack} className="rounded border px-4 py-2">Back to last asset</button>
        <button type="button" onClick={onDone} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover">Done</button>
      </div>
    </section>
  </CoachDialog>;
}

function FieldHint<T>({ field, edited }: { field: FieldInference<T> | undefined; edited: boolean }) {
  if (edited) return <p className="mt-0.5 text-xs text-slate-500">Edited by you.</p>;
  if (!field) return <p className="mt-0.5 text-xs text-slate-500">Inferring…</p>;
  return <p className="mt-0.5 text-xs text-slate-500">{field.confidence} confidence · {field.reason}{field.changed ? ' Changes the current value.' : ''}</p>;
}

function OriginBadge({ origin }: { origin: AgentNotesOrigin | null }) {
  if (!origin) return <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600">no notes</span>;
  return <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${origin === 'reviewed' ? 'bg-emerald-100 text-emerald-900' : 'bg-amber-100 text-amber-900'}`}>{origin}</span>;
}

function transcriptLabel(item: WalkthroughItem, captionReady: boolean) {
  if (item.transcriptState === 'loading') return 'Loading the English caption transcript…';
  if (item.transcriptState === 'error') return 'Could not load the caption transcript; the draft uses dictation only.';
  if (item.transcriptState === 'ready') return `Caption transcript loaded (${item.transcript ? item.transcript.split(' ').length : 0} words).`;
  return captionReady ? 'Caption transcript pending.' : 'No ready English caption track; the draft uses dictation only.';
}

function statusLabel(status: WalkthroughItem['status']) {
  return { pending: 'Not applied', applied: 'Applied', skipped: 'Skipped', failed: 'Apply failed' }[status];
}

function assetName(asset: MediaCatalogueItem) {
  return asset.title || asset.filename || asset.providerAssetId;
}

function formatDuration(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function errorMessage(cause: unknown, fallback: string) {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

// ---------------------------------------------------------------------------
// Browser speech recognition (Chrome, Safari). Typing is always the fallback.

type SpeechRecognitionResultLike = { isFinal: boolean; 0?: { transcript: string } };
type SpeechRecognitionEventLike = { resultIndex: number; results: ArrayLike<SpeechRecognitionResultLike> };
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

function speechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const scope = window as unknown as { SpeechRecognition?: SpeechRecognitionConstructor; webkitSpeechRecognition?: SpeechRecognitionConstructor };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

type SpeechDictation = ReturnType<typeof useSpeechDictation>;

function useSpeechDictation(onFinal: (stableId: string, text: string) => void) {
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const onFinalRef = useRef(onFinal);
  onFinalRef.current = onFinal;

  // Detected after hydration so server and client render the same markup.
  useEffect(() => {
    setSupported(Boolean(speechRecognitionConstructor()));
    return () => recognitionRef.current?.abort();
  }, []);

  function start(stableId: string, lang = 'en-AU') {
    const Recognition = speechRecognitionConstructor();
    if (!Recognition) return;
    recognitionRef.current?.abort();
    const recognition = new Recognition();
    recognition.lang = lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    let retryInUsEnglish = false;
    recognition.onresult = (event) => {
      let heard = '';
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        const text = result?.[0]?.transcript ?? '';
        if (result?.isFinal) onFinalRef.current(stableId, text);
        else heard += text;
      }
      setInterim(heard);
    };
    recognition.onerror = (event) => {
      if (event.error === 'language-not-supported' && lang !== 'en-US') {
        retryInUsEnglish = true;
        return;
      }
      if (event.error === 'aborted') return;
      setError(speechErrorMessage(event.error));
    };
    recognition.onend = () => {
      if (recognitionRef.current !== recognition) return;
      recognitionRef.current = null;
      setInterim('');
      if (retryInUsEnglish) {
        start(stableId, 'en-US');
        return;
      }
      setListening(false);
    };
    recognitionRef.current = recognition;
    setError(null);
    setListening(true);
    try {
      recognition.start();
    } catch (cause) {
      recognitionRef.current = null;
      setListening(false);
      setError(errorMessage(cause, 'Dictation could not start.'));
    }
  }

  function stop() {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    recognitionRef.current = null;
    recognition.stop();
    setInterim('');
    setListening(false);
  }

  return { supported, listening, interim, error, start, stop };
}

function speechErrorMessage(code: string) {
  if (code === 'not-allowed' || code === 'service-not-allowed') return 'Microphone access was refused. Allow it for this site, or type instead.';
  if (code === 'no-speech') return 'No speech was heard. Try again, or type instead.';
  if (code === 'network') return 'Speech recognition needs a network connection. Type instead.';
  if (code === 'audio-capture') return 'No microphone was found. Type instead.';
  return `Dictation stopped (${code}). Type instead.`;
}
