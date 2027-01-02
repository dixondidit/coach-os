import React from 'react';
import { Archive, RotateCcw, Trash2 } from 'lucide-react';
import type { GovernedTerm } from '../../../../src/lib/libraryVocabularyModel';
import type { ExerciseMediaSnapshot } from '../../../../src/lib/mediaModel';
import { ANATOMY_CAMERA_LABELS, type AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import ExerciseLibraryThumbnail from './ExerciseLibraryThumbnail';
import { guideLinkOptions, guideTitle } from '../lib/libraryGuideLinks';
export type { GovernedTerm } from '../../../../src/lib/libraryVocabularyModel';

export type EditableExerciseField = 'canonicalName' | 'primaryDemo';

export type LibraryCardExercise = {
  id: number;
  stableId: string;
  name: string;
  committedName: string;
  baselineName: string;
  tags: string | null;
  tagTerms: GovernedTerm[];
  baselineTagIds: string[];
  modality: string | null;
  modalityTerms: GovernedTerm[];
  baselineModalityIds: string[];
  /** Guide Links in display order: the staged value when one is staged (ADR 0041). */
  guides: string[];
  /** Guide Links in the Library Baseline, the `guides` change's baseline value. */
  baselineGuides: string[];
  default_demo_url: string | null;
  committedDemoUrl: string | null;
  baselineDemoUrl: string | null;
  primaryDemoMediaAssetStableId: string | null;
  committedMediaAssetStableId: string | null;
  baselineMediaAssetStableId: string | null;
  primaryDemoThumbnailTimeSeconds: number | null;
  committedThumbnailTimeSeconds: number | null;
  baselineThumbnailTimeSeconds: number | null;
  primaryDemoTitle: string | null;
  media: ExerciseMediaSnapshot[];
  baselineMedia: ExerciseMediaSnapshot[];
  anatomyDemo?: AnatomyDemoSpec | null;
  baselineAnatomyDemo?: AnatomyDemoSpec | null;
  isActive: boolean;
  baselineIsActive: boolean;
  historicalPrescriptionCount: number;
  directAssignmentCount: number;
  aliasCount: number;
  aliases: string[];
  malformedLegacyFields: Array<'tags' | 'modalities'>;
  baselineMalformedLegacyFields: Array<'tags' | 'modalities'>;
  isDraft?: boolean;
};

type Props = {
  exercise: LibraryCardExercise;
  saveState: 'idle' | 'saving' | 'saved' | 'discarded' | 'failed';
  stagedName: boolean;
  stagedDemo: boolean;
  stagedAnatomyDemo: boolean;
  stagedTags: boolean;
  stagedModalities: boolean;
  stagedGuides: boolean;
  onPreview: (trigger: HTMLButtonElement) => void;
  onFieldBlur: (field: EditableExerciseField, value: string) => void;
  onFieldKeyDown: (event: React.KeyboardEvent<HTMLInputElement>, field: EditableExerciseField) => void;
  onDiscardField: (field: EditableExerciseField) => void;
  onDiscardMedia: () => void;
  onStageMedia: (composition: ExerciseMediaSnapshot[]) => Promise<void>;
  onDiscardAnatomyDemo: () => void;
  onStageAnatomyDemo: (anatomyDemo: AnatomyDemoSpec | null) => Promise<void>;
  onDiscardDraft: () => void;
  onStageDraft: () => void;
  onPublish: () => void;
  publishDisabled: boolean;
  publishing: boolean;
  hasChanges: boolean;
  publishError: string;
  vocabulary: GovernedTerm[];
  onAddTerm: (type: GovernedTerm['type'], name: string) => void;
  onRemoveTerm: (type: GovernedTerm['type'], stableId: string) => void;
  onCreateTerm: (type: GovernedTerm['type'], name: string) => void;
  onDiscardClassification: (type: GovernedTerm['type']) => void;
  onToggleGuide: (slug: string, linked: boolean) => void;
  onDiscardGuides: () => void;
  issues: Array<{ id: string; label: string }>;
  libraryReady: boolean;
  selected: boolean;
  onSelectedChange: (selected: boolean) => void;
  onToggleLifecycle: () => void;
  onReviewDuplicates: () => void;
  needsRefilming: boolean;
  onNeedsRefilmingChange: (value: boolean) => void;
  workStateDisabled: boolean;
  workStateError?: string;
  onRetryWorkState: () => void;
  onReloadTools: () => void;
  onCancelToolRecovery: () => void;
  toolRecoveryMessage?: string | null;
  reloadingTools?: boolean;
};

type ExerciseMediaDrawerComponent = React.ComponentType<React.ComponentProps<typeof import('./ExerciseMediaDrawer').default>>;
type AnatomyDemoDrawerComponent = React.ComponentType<React.ComponentProps<typeof import('./AnatomyDemoDrawer').default>>;

export default function ExerciseLibraryCard({ exercise, saveState, stagedName, stagedDemo, stagedAnatomyDemo, stagedTags, stagedModalities, stagedGuides, onPreview, onFieldBlur, onFieldKeyDown, onDiscardField, onDiscardMedia, onStageMedia, onDiscardAnatomyDemo, onStageAnatomyDemo, onDiscardDraft, onStageDraft, onPublish, publishDisabled, publishing, hasChanges, publishError, vocabulary, onAddTerm, onRemoveTerm, onCreateTerm, onDiscardClassification, onToggleGuide, onDiscardGuides, issues, libraryReady, selected, onSelectedChange, onToggleLifecycle, onReviewDuplicates, needsRefilming, onNeedsRefilmingChange, workStateDisabled, workStateError, onRetryWorkState, onReloadTools, onCancelToolRecovery, toolRecoveryMessage, reloadingTools }: Props) {
  const [mediaDrawerOpen, setMediaDrawerOpen] = React.useState(false);
  const [MediaDrawerComponent, setMediaDrawerComponent] = React.useState<ExerciseMediaDrawerComponent | null>(null);
  const [mediaDrawerError, setMediaDrawerError] = React.useState<string | null>(null);
  const mediaTriggerRef = React.useRef<HTMLButtonElement>(null);
  const mediaDrawerImportRef = React.useRef<Promise<void> | null>(null);
  const mediaDrawerFallbackCloseRef = React.useRef<HTMLButtonElement>(null);
  const [anatomyDrawerOpen, setAnatomyDrawerOpen] = React.useState(false);
  const [AnatomyDrawerComponent, setAnatomyDrawerComponent] = React.useState<AnatomyDemoDrawerComponent | null>(null);
  const [anatomyDrawerError, setAnatomyDrawerError] = React.useState<string | null>(null);
  const anatomyTriggerRef = React.useRef<HTMLButtonElement>(null);
  const anatomyDrawerImportRef = React.useRef<Promise<void> | null>(null);
  const anatomyDrawerFallbackCloseRef = React.useRef<HTMLButtonElement>(null);
  const mountedRef = React.useRef(true);
  const cardName = exercise.isDraft ? `${exercise.committedName || 'New Exercise'} draft` : `Exercise card ${exercise.committedName}`;

  React.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  React.useEffect(() => {
    if (mediaDrawerOpen && !MediaDrawerComponent) requestAnimationFrame(() => mediaDrawerFallbackCloseRef.current?.focus());
  }, [MediaDrawerComponent, mediaDrawerOpen]);

  React.useEffect(() => {
    if (anatomyDrawerOpen && !AnatomyDrawerComponent) requestAnimationFrame(() => anatomyDrawerFallbackCloseRef.current?.focus());
  }, [AnatomyDrawerComponent, anatomyDrawerOpen]);

  const loadMediaDrawer = React.useCallback(() => {
    if (MediaDrawerComponent || mediaDrawerImportRef.current) return mediaDrawerImportRef.current;
    setMediaDrawerError(null);
    const request = import('./ExerciseMediaDrawer')
      .then((module) => { if (mountedRef.current) setMediaDrawerComponent(() => module.default); })
      .catch(() => { if (mountedRef.current) setMediaDrawerError('Could not load exercise media. Try again.'); })
      .finally(() => { mediaDrawerImportRef.current = null; });
    mediaDrawerImportRef.current = request;
    return request;
  }, [MediaDrawerComponent]);

  const loadAnatomyDrawer = React.useCallback(() => {
    if (AnatomyDrawerComponent || anatomyDrawerImportRef.current) return anatomyDrawerImportRef.current;
    setAnatomyDrawerError(null);
    const request = import('./AnatomyDemoDrawer')
      .then((module) => { if (mountedRef.current) setAnatomyDrawerComponent(() => module.default); })
      .catch(() => { if (mountedRef.current) setAnatomyDrawerError('Could not load 3D anatomy editor. Try again.'); })
      .finally(() => { anatomyDrawerImportRef.current = null; });
    anatomyDrawerImportRef.current = request;
    return request;
  }, [AnatomyDrawerComponent]);

  const closeMediaDrawer = () => {
    onCancelToolRecovery();
    setMediaDrawerOpen(false);
    requestAnimationFrame(() => mediaTriggerRef.current?.focus({ preventScroll: true }));
  };

  const openMediaDrawer = () => {
    setMediaDrawerOpen(true);
    void loadMediaDrawer();
  };

  const closeAnatomyDrawer = () => {
    onCancelToolRecovery();
    setAnatomyDrawerOpen(false);
    requestAnimationFrame(() => anatomyTriggerRef.current?.focus({ preventScroll: true }));
  };

  const openAnatomyDrawer = () => {
    setAnatomyDrawerOpen(true);
    void loadAnatomyDrawer();
  };

  return (
    <article aria-label={cardName} className={`overflow-hidden rounded-2xl border bg-white shadow-sm ${exercise.isDraft ? 'border-amber-300 ring-2 ring-amber-100' : 'border-gray-200'}`}>
      <ExerciseLibraryThumbnail exercise={exercise} onPreview={onPreview} className="relative aspect-[4/3] bg-slate-100" />
      <fieldset disabled={publishing} className="min-w-0 space-y-4 p-4">
        <div className="flex items-center gap-2">
          {!exercise.isDraft && <label className="flex items-center gap-1 text-xs font-bold text-gray-700"><input type="checkbox" aria-label={`Select ${exercise.committedName}`} checked={selected} onChange={(event) => onSelectedChange(event.target.checked)} /> Select</label>}
          {exercise.isDraft && <span className="rounded bg-amber-100 px-2 py-1 text-[10px] font-black uppercase tracking-wider text-amber-800">Local draft</span>}
          <span className={`rounded px-1.5 py-0.5 text-[9px] font-black uppercase tracking-widest ${exercise.isActive ? 'bg-green-100 text-green-800' : 'bg-gray-200 text-gray-600'}`}>{exercise.isActive ? 'Active' : 'Archived'}</span>
          <span aria-live="polite" className={`ml-auto text-xs font-bold ${saveState === 'failed' ? 'text-red-700' : 'text-coach-accent'}`}>
            {saveState === 'saving' ? 'Saving locally…' : saveState === 'saved' ? 'Saved locally' : saveState === 'discarded' ? 'Staged change discarded' : saveState === 'failed' ? 'Local save failed' : ''}
          </span>
        </div>
        <div><label className="flex items-center gap-2 text-xs font-bold text-gray-700"><input type="checkbox" checked={needsRefilming} disabled={workStateDisabled} onChange={(event) => onNeedsRefilmingChange(event.target.checked)} /> Needs refilming</label>{workStateError && <p role="alert" className="mt-1 text-xs font-bold text-red-700">{workStateError} <button type="button" className="underline" onClick={onRetryWorkState}>Retry</button></p>}</div>
        <InlineField label="Exercise name" id={`name-${exercise.stableId}`} value={exercise.name} draftFocusId={exercise.isDraft ? exercise.stableId : undefined} onBlur={(value) => onFieldBlur('canonicalName', value)} onKeyDown={(event) => onFieldKeyDown(event, 'canonicalName')} />
        {stagedName && <button type="button" onClick={() => onDiscardField('canonicalName')} className="text-xs font-semibold text-red-700 hover:underline">Discard staged Canonical Name change</button>}
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
          <p className="text-xs font-bold uppercase tracking-wide text-slate-500">Exercise Media</p>
          <p className="mt-1 truncate text-sm text-slate-700">{exercise.primaryDemoTitle || (exercise.default_demo_url || exercise.primaryDemoMediaAssetStableId ? 'Demonstration' : 'No demonstration yet')}</p>
          <p className="mt-1 text-xs text-slate-500">{exercise.media.length} media item{exercise.media.length === 1 ? '' : 's'}</p>
          <button ref={mediaTriggerRef} type="button" onClick={openMediaDrawer} className="mt-2 rounded border bg-white px-3 py-2 text-xs font-bold">{exercise.media.length ? 'Manage media' : 'Add media'}</button>
        </div>
        {stagedDemo && <button type="button" onClick={onDiscardMedia} className="text-xs font-semibold text-red-700 hover:underline">Discard staged Exercise Media change</button>}
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-bold uppercase tracking-wide text-slate-500">3D Anatomy Demo</p>
            {exercise.anatomyDemo?.motionId && (
              <span className="rounded bg-coach-accent-soft px-1.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wider text-coach-accent">3D</span>
            )}
          </div>
          <p className="mt-1 truncate text-sm text-slate-700">{exercise.anatomyDemo?.motionId || 'No 3D motion assigned'}</p>
          {exercise.anatomyDemo?.motionId && (
            <p className="mt-1 text-xs text-slate-500">
              {exercise.anatomyDemo.cameraPreset ? `${ANATOMY_CAMERA_LABELS[exercise.anatomyDemo.cameraPreset]} view` : 'Default framing'}
              {exercise.anatomyDemo.defaultPhase ? ` · ${/^\d+$/.test(exercise.anatomyDemo.defaultPhase) ? `Phase ${Number(exercise.anatomyDemo.defaultPhase) + 1}` : exercise.anatomyDemo.defaultPhase}` : ''}
              {exercise.anatomyDemo.poster?.mediaAssetStableId ? ' · Poster attached' : ''}
            </p>
          )}
          <button ref={anatomyTriggerRef} type="button" onClick={openAnatomyDrawer} className="mt-2 rounded border bg-white px-3 py-2 text-xs font-bold">
            {exercise.anatomyDemo?.motionId ? 'Configure 3D anatomy' : 'Add 3D anatomy'}
          </button>
        </div>
        {stagedAnatomyDemo && <button type="button" onClick={onDiscardAnatomyDemo} className="text-xs font-semibold text-red-700 hover:underline">Discard staged 3D Anatomy Demo change</button>}
        <TermSelector selectorId={exercise.stableId} type="tag" terms={exercise.tagTerms} vocabulary={vocabulary} onAdd={onAddTerm} onRemove={onRemoveTerm} onCreate={onCreateTerm} />
        {stagedTags && <button type="button" onClick={() => onDiscardClassification('tag')} className="text-xs font-semibold text-red-700 hover:underline">Discard staged Tags change</button>}
        <TermSelector selectorId={exercise.stableId} type="modality" terms={exercise.modalityTerms} vocabulary={vocabulary} onAdd={onAddTerm} onRemove={onRemoveTerm} onCreate={onCreateTerm} />
        {stagedModalities && <button type="button" onClick={() => onDiscardClassification('modality')} className="text-xs font-semibold text-red-700 hover:underline">Discard staged Modalities change</button>}
        <GuideLinkSelector exercise={exercise} onToggle={onToggleGuide} />
        {stagedGuides && <button type="button" onClick={onDiscardGuides} className="text-xs font-semibold text-red-700 hover:underline">Discard staged Guides change</button>}
        <details className="library-editor-metadata" open={exercise.isDraft && !libraryReady}>
          <summary>{exercise.isDraft ? 'Library checks' : 'Usage & library checks'}</summary>
        <div className="flex flex-wrap gap-1.5" aria-label="Library Issues">
          {issues.filter((issue) => !exercise.isDraft || !['unused-exercise', 'external-primary-demo'].includes(issue.id)).map((issue) => <span key={issue.id} className="rounded-full border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] font-bold text-amber-800">{issue.label}</span>)}
          {exercise.isDraft && !exercise.name.trim() && <span className="text-xs text-amber-800">Exercise name required</span>}
          {libraryReady && <span className="rounded-full border border-green-200 bg-green-50 px-2 py-1 text-[10px] font-bold text-green-800">Library-Ready</span>}
        </div>
        {!exercise.isDraft && issues.some((issue) => issue.id === 'possible-duplicate') && <button type="button" onClick={onReviewDuplicates} className="text-xs font-bold text-amber-800 underline">Review Possible Duplicates</button>}
        {!exercise.isDraft && <p className="text-xs text-gray-600">{formatCount(exercise.historicalPrescriptionCount, 'historical Prescription')} · {formatCount(exercise.directAssignmentCount, 'direct assignment')} · {formatCount(exercise.aliasCount, 'Alias', 'Aliases')}</p>}
        </details>
        {!exercise.isDraft && <button type="button" onClick={onToggleLifecycle} className="flex items-center gap-2 text-xs font-bold text-gray-700 hover:underline">{exercise.isActive ? <Archive size={14} /> : <RotateCcw size={14} />}{exercise.isActive ? 'Archive Exercise' : 'Restore Exercise'}</button>}
        {exercise.isDraft && <button type="button" onClick={onDiscardDraft} className="flex items-center gap-2 text-xs font-bold text-red-700 hover:underline"><Trash2 size={14} /> Discard draft</button>}
        <button type="button" disabled={publishDisabled} onClick={onPublish} className="w-full rounded bg-coach-accent px-4 py-3 text-sm font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-40">{publishing ? 'Publishing…' : exercise.isDraft ? 'Publish exercise' : 'Publish changes'}</button>
        {publishError && <p role="alert" className="text-xs font-semibold text-red-700">{publishError}</p>}
        {exercise.isDraft && <details><summary className="cursor-pointer text-xs font-bold text-gray-600">More publishing options</summary><button type="button" disabled={!libraryReady || saveState === 'saving' || saveState === 'failed'} onClick={onStageDraft} className="mt-2 rounded border px-3 py-2 text-xs font-bold disabled:opacity-40">Add to Review &amp; Publish</button></details>}
        {!exercise.isDraft && !hasChanges && <p className="text-xs text-gray-500">Make a change to publish this exercise.</p>}
      </fieldset>
      {mediaDrawerOpen && (MediaDrawerComponent ? <MediaDrawerComponent exerciseStableId={exercise.stableId} exerciseName={exercise.name} composition={exercise.media} onClose={closeMediaDrawer} onStage={onStageMedia} /> : <div tabIndex={-1} role="dialog" aria-modal="true" aria-label="Exercise media" onKeyDown={(event) => trapFallbackDialogFocus(event, closeMediaDrawer)} className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"><div className="w-full max-w-md rounded-xl bg-white p-6 shadow-2xl">{toolRecoveryMessage && <p role="status" className="mb-3 text-sm font-semibold">{toolRecoveryMessage}</p>}{mediaDrawerError ? <div role="alert"><p>{mediaDrawerError}</p><div className="mt-4 flex gap-3"><button ref={mediaDrawerFallbackCloseRef} type="button" aria-label="Close Exercise Media drawer" className="rounded border border-coach-border px-3 py-2 font-bold" onClick={closeMediaDrawer}>Cancel</button><button type="button" disabled={reloadingTools} className="rounded bg-coach-accent px-3 py-2 font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-50" onClick={onReloadTools}>Reload Library</button></div></div> : <div><p role="status">Loading exercise media…</p><button ref={mediaDrawerFallbackCloseRef} type="button" aria-label="Close Exercise Media drawer" className="mt-4 rounded border border-coach-border px-3 py-2 font-bold" onClick={closeMediaDrawer}>Cancel</button></div>}</div></div>)}
      {anatomyDrawerOpen && (AnatomyDrawerComponent ? <AnatomyDrawerComponent exerciseStableId={exercise.stableId} exerciseName={exercise.name} anatomyDemo={exercise.anatomyDemo ?? null} onClose={closeAnatomyDrawer} onStage={onStageAnatomyDemo} /> : <div tabIndex={-1} role="dialog" aria-modal="true" aria-label="3D Anatomy Demo" onKeyDown={(event) => trapFallbackDialogFocus(event, closeAnatomyDrawer)} className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"><div className="w-full max-w-md rounded-xl bg-white p-6 shadow-2xl">{toolRecoveryMessage && <p role="status" className="mb-3 text-sm font-semibold">{toolRecoveryMessage}</p>}{anatomyDrawerError ? <div role="alert"><p>{anatomyDrawerError}</p><div className="mt-4 flex gap-3"><button ref={anatomyDrawerFallbackCloseRef} type="button" aria-label="Close 3D Anatomy Demo drawer" className="rounded border border-coach-border px-3 py-2 font-bold" onClick={closeAnatomyDrawer}>Cancel</button><button type="button" disabled={reloadingTools} className="rounded bg-coach-accent px-3 py-2 font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-50" onClick={onReloadTools}>Reload Library</button></div></div> : <div><p role="status">Loading 3D anatomy editor…</p><button ref={anatomyDrawerFallbackCloseRef} type="button" aria-label="Close 3D Anatomy Demo drawer" className="mt-4 rounded border border-coach-border px-3 py-2 font-bold" onClick={closeAnatomyDrawer}>Cancel</button></div>}</div></div>)}
    </article>
  );
}

function formatCount(count: number, singular: string, plural = `${singular}s`) { return `${count} ${count === 1 ? singular : plural}`; }

function trapFallbackDialogFocus(event: React.KeyboardEvent<HTMLDivElement>, onClose: () => void) {
  if (event.key === 'Escape') {
    event.preventDefault();
    onClose();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'));
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) {
    event.preventDefault();
    event.currentTarget.focus();
  } else if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function TermSelector({ selectorId, type, terms, vocabulary, onAdd, onRemove, onCreate }: { selectorId: string; type: GovernedTerm['type']; terms: GovernedTerm[]; vocabulary: GovernedTerm[]; onAdd: Props['onAddTerm']; onRemove: Props['onRemoveTerm']; onCreate: Props['onCreateTerm'] }) {
  const [value, setValue] = React.useState('');
  const label = type === 'tag' ? 'Tag' : 'Modality';
  const available = vocabulary.filter((term) => term.type === type && (term.governanceStatus === 'canonical' || term.governanceStatus === 'provisional') && !terms.some((selected) => selected.stableId === term.stableId));
  const exact = available.find((term) => term.name.toLocaleLowerCase() === value.trim().toLocaleLowerCase());
  const known = vocabulary.some((term) => term.type === type && term.name.toLocaleLowerCase() === value.trim().toLocaleLowerCase());
  return <div className="space-y-2">
    <div className="flex flex-wrap gap-1.5">
      {terms.map((term) => <button key={term.stableId} type="button" onClick={() => onRemove(type, term.stableId)} aria-label={`Remove ${label} ${term.name}`} className={`rounded border px-2 py-1 text-xs font-bold transition-colors ${type === 'tag' ? 'border-coach-border bg-coach-accent-soft text-coach-accent hover:bg-coach-accent hover:text-white' : 'border-coach-border bg-coach-surface text-coach-ink'}`}>{type === 'tag' ? '#' : ''}{term.name} ×</button>)}
      {terms.length === 0 && <span className="text-xs font-semibold text-gray-500">No {label.toLocaleLowerCase()}</span>}
    </div>
    <div className="flex gap-2">
      <input aria-label={`Add ${label}`} list={`${type}-terms-${selectorId}`} value={value} onChange={(event) => setValue(event.target.value)} className="min-w-0 flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm" placeholder={`Add ${label}`} />
      <datalist id={`${type}-terms-${selectorId}`}>{available.map((term) => <option key={term.stableId} value={term.name} />)}</datalist>
      {exact ? <button type="button" onClick={() => { onAdd(type, exact.name); setValue(''); }} className="rounded-lg border px-3 text-xs font-bold">Add</button> : value.trim() && !known ? <button type="button" onClick={() => { onCreate(type, value.trim()); setValue(''); }} className="rounded-lg border border-amber-300 bg-amber-50 px-3 text-xs font-bold text-amber-800">Create {label}</button> : null}
    </div>
  </div>;
}

// Guide Links (ADR 0041): every client prescribed this Exercise sees these
// Guides, so a change is staged for Review & Publish like a Modality.
function GuideLinkSelector({ exercise, onToggle }: { exercise: LibraryCardExercise; onToggle: Props['onToggleGuide'] }) {
  const options = guideLinkOptions();
  const retired = exercise.guides.filter((slug) => !options.some((option) => option.slug === slug));
  return <fieldset aria-label="Guides" className="space-y-1.5">
    <legend className="mb-1 block text-[10px] font-black uppercase tracking-wider text-gray-500">Guides</legend>
    {exercise.isDraft
      ? <p className="text-xs text-gray-500">Publish this exercise before linking Guides.</p>
      : <div className="flex flex-wrap gap-x-4 gap-y-1">{options.map((option) => <label key={option.slug} className="flex items-center gap-1.5 text-xs font-semibold text-gray-700"><input type="checkbox" checked={exercise.guides.includes(option.slug)} onChange={(event) => onToggle(option.slug, event.target.checked)} />{option.title}</label>)}</div>}
    {retired.length > 0 && <p className="text-xs text-amber-800">No longer a Guide: {retired.map(guideTitle).join(', ')}. The next Guides change removes it.</p>}
  </fieldset>;
}

function InlineField({ label, id, value, placeholder, draftFocusId, onBlur, onKeyDown }: { label: string; id: string; value: string; placeholder?: string; draftFocusId?: string; onBlur: (value: string) => void; onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void }) {
  const [workingValue, setWorkingValue] = React.useState(value);
  const dirtyRef = React.useRef(false);
  React.useEffect(() => {
    if (!dirtyRef.current) setWorkingValue(value);
  }, [value]);
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      dirtyRef.current = false;
      setWorkingValue(value);
    }
    onKeyDown(event);
  };
  const handleBlur = () => {
    dirtyRef.current = false;
    onBlur(workingValue);
  };
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-[10px] font-black uppercase tracking-wider text-gray-500">{label}</label>
      <input id={id} data-draft-name={draftFocusId} aria-label={label} value={workingValue} onChange={(event) => { dirtyRef.current = true; setWorkingValue(event.target.value); }} onBlur={handleBlur} onKeyDown={handleKeyDown} className="w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink focus:border-coach-focus" placeholder={placeholder} />
    </div>
  );
}
