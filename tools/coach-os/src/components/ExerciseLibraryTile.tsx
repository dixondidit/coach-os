import type { LibraryBrowseExercise } from '../lib/libraryBrowse';
import ExerciseLibraryThumbnail from './ExerciseLibraryThumbnail';
import { guideTitle } from '../lib/libraryGuideLinks';

type Props = {
  exercise: LibraryBrowseExercise;
  selected: boolean;
  bulkSelected: boolean;
  onOpen: () => void;
  onSelectedChange: (selected: boolean) => void;
  onPreview: (trigger: HTMLButtonElement) => void;
  onToggleLifecycle: () => void;
  lifecycleChange: 'archive' | 'restore' | null;
  lifecyclePending: boolean;
  lifecycleDisabled: boolean;
  lifecycleError?: string;
  layout: 'gallery' | 'list';
  needsRefilming: boolean;
};

export default function ExerciseLibraryTile({ exercise, selected, bulkSelected, onOpen, onSelectedChange, onPreview, onToggleLifecycle, lifecycleChange, lifecyclePending, lifecycleDisabled, lifecycleError, layout, needsRefilming }: Props) {
  const displayName = exercise.name.trim() || 'New Exercise';
  const modalities = exercise.modalityTerms.map((term) => term.name);
  const tags = exercise.tagTerms.map((term) => term.name);
  const classification = [...modalities, ...tags.map((tag) => `#${tag}`)].slice(0, 3);
  const extraCount = modalities.length + tags.length - classification.length;
  const guideTitles = exercise.guides.map(guideTitle);

  return (
    <article
      className={`library-tile library-tile--${layout}${selected ? ' is-selected' : ''}`}
      data-selected={selected || undefined}
      aria-label={displayName}
    >
      <ExerciseLibraryThumbnail exercise={exercise} onPreview={onPreview} />
      <div className="library-tile__content">
        <div className="library-tile__heading">
          {!exercise.isDraft && <label className="library-tile__bulk-select" onClick={(event) => event.stopPropagation()}>
            <input
              type="checkbox"
              checked={bulkSelected}
              aria-label={`Select ${displayName} for bulk actions`}
              onChange={(event) => onSelectedChange(event.target.checked)}
            />
            <span className="sr-only">Select for bulk actions</span>
          </label>}
          <button type="button" className="library-tile__open" onClick={onOpen}>
            <span className="library-tile__name">{displayName}</span>
          </button>
        </div>
        {layout === 'list' && <div className="flex flex-wrap gap-x-3 text-xs text-coach-muted">
          <span>{exercise.historicalPrescriptionCount} prescriptions</span>
          <span>{exercise.directAssignmentCount} direct</span>
          {exercise.anatomyDemo?.motionId ? <span>3D demo</span> : exercise.primaryDemo ?
            <span className="capitalize">{exercise.primaryDemo.mediaType}</span> : <span className="text-amber-600">Missing demo</span>}
        </div>}
        {classification.length > 0 && (
          <p className="library-tile__classification">
            {classification.join(' · ')}{extraCount > 0 ? ` · +${extraCount}` : ''}
          </p>
        )}
        {(exercise.isDraft || !exercise.isActive || needsRefilming || guideTitles.length > 0) && (
          <div className="library-tile__statuses">
            {exercise.isDraft && <span className="library-tile__status library-tile__status--draft">Draft</span>}
            {!exercise.isActive && <span className="library-tile__status library-tile__status--archived">Archived</span>}
            {needsRefilming && <span className="library-tile__status library-tile__status--draft">Needs refilming</span>}
            {guideTitles.length > 0 && <span className="library-tile__status library-tile__status--guide" data-guide-chip="">{guideTitles.length === 1 ? 'Guide' : 'Guides'}: {guideTitles.join(', ')}</span>}
          </div>
        )}
        {!exercise.isDraft && (
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
            <button
              type="button"
              disabled={lifecyclePending || lifecycleDisabled}
              className="font-bold text-amber-800 underline decoration-amber-300 underline-offset-2 disabled:cursor-wait disabled:opacity-50"
              aria-label={`${lifecycleChange ? 'Undo' : 'Stage'} ${lifecycleChange || (exercise.isActive ? 'archive' : 'restore')} for ${displayName}`}
              onClick={(event) => {
                event.stopPropagation();
                onToggleLifecycle();
              }}
            >
              {lifecyclePending ? 'Staging…' : lifecycleChange ? `Undo ${lifecycleChange}` : exercise.isActive ? 'Archive' : 'Restore'}
            </button>
            {lifecycleChange && <span className="font-semibold text-coach-accent">{lifecycleChange === 'archive' ? 'Archive' : 'Restore'} staged · pending publish</span>}
            {lifecycleError && <span role="alert" className="font-semibold text-red-700">{lifecycleError}</span>}
          </div>
        )}
      </div>
    </article>
  );
}
