import { useId, useMemo, useState } from 'react';
import type { CoachAttachableExercise, CoachAttachableSet, CoachAttachableWorkout } from '../../lib/clientCommunication';
import { formatVideoSetLabel, type VideoExerciseContext } from '../../lib/clientVideoViews';
import type { MarkSide } from '../../lib/completionMarks';
import { formatDateKey, shortIsoDate } from '../../utils/date';

export type LibraryExerciseOption = {
  stableId: string;
  canonicalName: string;
  isActive?: boolean;
  aliases?: string[];
};

export type VideoContextSaveInput =
  | { mode: 'clear' }
  | { mode: 'exercise'; exerciseName: string; exerciseStableId: string | null }
  | { mode: 'set'; workoutDate: string; occurrenceId: string; round: number | null; side: MarkSide | null };

type Props = {
  context: VideoExerciseContext | null | undefined;
  conversationWorkoutDate?: string | null;
  conversationOccurrenceId?: string | null;
  conversationExerciseName?: string | null;
  messageCreatedAt: number;
  workouts: CoachAttachableWorkout[];
  libraryExercises: LibraryExerciseOption[];
  onLoadLibrary?: () => void;
  disabled: boolean;
  onSave: (input: VideoContextSaveInput) => Promise<void>;
  onOpenWorkout?: (date: string) => void;
};

type Mode = 'set' | 'exercise';

const normalizeText = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');

function workoutSummary(workout: CoachAttachableWorkout): string {
  let logged = 0;
  let ticked = 0;
  for (const exercise of workout.exercises) {
    for (const set of exercise.sets) {
      if (set.done) logged += 1;
      else if (set.ticked) ticked += 1;
    }
  }
  if (logged > 0) return `${logged} ${logged === 1 ? 'set' : 'sets'} logged`;
  if (ticked > 0) return `${ticked} ticked`;
  return '';
}

function exerciseSummary(exercise: CoachAttachableExercise): string {
  const logged = exercise.sets.filter((set) => Boolean(set.done)).length;
  const ticked = exercise.sets.filter((set) => set.ticked || Boolean(set.done)).length;
  if (logged > 0) return `${logged}/${exercise.sets.length} logged`;
  if (ticked > 0) return `${ticked}/${exercise.sets.length} ticked`;
  return '';
}

function formatSetOption(set: CoachAttachableSet): string {
  const base = formatVideoSetLabel(set.round, set.side) || `Set ${set.round}`;
  if (set.done) return `${base} — ${set.done}`;
  if (set.ticked) return `${base} — ✓ ticked`;
  if (set.planned && set.planned !== '—') return `${base} (plan: ${set.planned})`;
  return base;
}

function setKey(round: number, side: MarkSide): string {
  return `${round}|${side}`;
}

function parseSetKey(value: string): { round: number; side: MarkSide } | null {
  if (!value) return null;
  const sep = value.indexOf('|');
  if (sep < 1) return null;
  const round = Number(value.slice(0, sep));
  const side = value.slice(sep + 1);
  if (!Number.isInteger(round) || round < 1) return null;
  if (side !== '' && side !== 'left' && side !== 'right') return null;
  return { round, side };
}

/** Pick the workout date closest on or before the message timestamp (else latest). */
export function defaultWorkoutDateForMessage(
  workouts: readonly CoachAttachableWorkout[],
  messageCreatedAt: number,
  conversationWorkoutDate?: string | null,
): string {
  if (conversationWorkoutDate && workouts.some((workout) => workout.date === conversationWorkoutDate)) {
    return conversationWorkoutDate;
  }
  const messageDate = formatDateKey(new Date(messageCreatedAt));
  const onOrBefore = workouts.find((workout) => workout.date <= messageDate);
  return onOrBefore?.date ?? workouts[0]?.date ?? '';
}

/** Rank Exercise Library suggestions by exact, prefix, then substring match across canonical names and aliases. */
export function matchLibraryExercises(
  exercises: readonly LibraryExerciseOption[],
  query: string,
  limit = 8,
): LibraryExerciseOption[] {
  const needle = normalizeText(query);
  if (!needle) {
    return exercises.filter((item) => item.isActive !== false).slice(0, limit);
  }
  const scored: Array<{ item: LibraryExerciseOption; score: number }> = [];
  for (const item of exercises) {
    const name = normalizeText(item.canonicalName);
    const aliases = (item.aliases ?? []).map(normalizeText);
    let score = 99;
    if (name === needle) score = 0;
    else if (aliases.some((alias) => alias === needle)) score = 1;
    else if (name.startsWith(needle)) score = 2;
    else if (aliases.some((alias) => alias.startsWith(needle))) score = 3;
    else if (name.includes(needle)) score = 4;
    else if (aliases.some((alias) => alias.includes(needle))) score = 5;
    else continue;
    if (item.isActive === false) score += 10;
    scored.push({ item, score });
  }
  scored.sort((a, b) => a.score - b.score || a.item.canonicalName.localeCompare(b.item.canonicalName));
  return scored.slice(0, limit).map((entry) => entry.item);
}

/**
 * Coach-only exercise naming & workout set attachment on a client video in
 * Coach OS Messages. Supports both attaching to a workout day / exercise /
 * optional specific set and naming an unscheduled exercise via Exercise
 * Library autocomplete with free-text fallback.
 */
export default function VideoContextControl({
  context,
  conversationWorkoutDate,
  conversationOccurrenceId,
  conversationExerciseName,
  messageCreatedAt,
  workouts,
  libraryExercises,
  onLoadLibrary,
  disabled,
  onSave,
  onOpenWorkout,
}: Props) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mode, setMode] = useState<Mode>('set');
  const [workoutDate, setWorkoutDate] = useState('');
  const [occurrenceId, setOccurrenceId] = useState('');
  const [selectedSet, setSelectedSet] = useState('');
  const [exerciseName, setExerciseName] = useState('');
  const [exerciseStableId, setExerciseStableId] = useState<string | null>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const listId = useId();

  const busy = disabled || saving;
  const hasWorkouts = workouts.length > 0;
  const chosenWorkout = workouts.find((workout) => workout.date === workoutDate) ?? null;
  const chosenExercise = chosenWorkout?.exercises.find((exercise) => exercise.occurrenceId === occurrenceId) ?? null;

  const matchedSetDetail = useMemo(() => {
    if (!context?.workoutDate || !context.occurrenceId || context.round == null) return null;
    const workout = workouts.find((candidate) => candidate.date === context.workoutDate);
    const exercise = workout?.exercises.find((candidate) => candidate.occurrenceId === context.occurrenceId);
    const side = context.side ?? '';
    return exercise?.sets.find((set) => set.round === context.round && set.side === side) ?? null;
  }, [context, workouts]);

  const suggestions = useMemo(
    () => matchLibraryExercises(libraryExercises, exerciseName),
    [libraryExercises, exerciseName],
  );

  function open(initialMode?: Mode) {
    onLoadLibrary?.();
    if (context) {
      if (context.workoutDate && hasWorkouts) {
        setMode(initialMode ?? 'set');
        setWorkoutDate(context.workoutDate);
        setOccurrenceId(context.occurrenceId ?? '');
        setSelectedSet(context.round != null ? setKey(context.round, context.side ?? '') : '');
        setExerciseName(context.exerciseName);
        setExerciseStableId(context.exerciseStableId);
      } else {
        setMode(initialMode ?? 'exercise');
        const fallbackDate = defaultWorkoutDateForMessage(workouts, messageCreatedAt, conversationWorkoutDate);
        setWorkoutDate(fallbackDate);
        setOccurrenceId('');
        setSelectedSet('');
        setExerciseName(context.exerciseName);
        setExerciseStableId(context.exerciseStableId);
      }
    } else {
      const startMode: Mode = initialMode ?? (hasWorkouts ? 'set' : 'exercise');
      setMode(startMode);
      const defaultDate = defaultWorkoutDateForMessage(workouts, messageCreatedAt, conversationWorkoutDate);
      const defaultWorkout = workouts.find((workout) => workout.date === defaultDate) ?? null;
      const defaultOccurrence = conversationOccurrenceId && defaultWorkout?.exercises.some((exercise) => exercise.occurrenceId === conversationOccurrenceId)
        ? conversationOccurrenceId
        : (defaultWorkout?.exercises.length === 1 ? defaultWorkout.exercises[0]!.occurrenceId : '');
      setWorkoutDate(defaultDate);
      setOccurrenceId(defaultOccurrence);
      setSelectedSet('');
      setExerciseName(conversationExerciseName || '');
      setExerciseStableId(null);
    }
    setSuggestionsOpen(false);
    setEditing(true);
  }

  function handleNameChange(value: string) {
    setExerciseName(value);
    const normalized = normalizeText(value);
    const exact = normalized
      ? libraryExercises.find((item) => normalizeText(item.canonicalName) === normalized)
      : undefined;
    setExerciseStableId(exact?.stableId ?? null);
    setSuggestionsOpen(true);
  }

  function pickLibraryExercise(option: LibraryExerciseOption) {
    setExerciseName(option.canonicalName);
    setExerciseStableId(option.stableId);
    setSuggestionsOpen(false);
  }

  async function submit(input: VideoContextSaveInput) {
    setSaving(true);
    try {
      await onSave(input);
      setEditing(false);
    } catch {
      /* The panel displays the error and keeps the editor open. */
    } finally {
      setSaving(false);
    }
  }

  function handleSave() {
    if (mode === 'set') {
      if (!workoutDate || !occurrenceId) return;
      const parsed = parseSetKey(selectedSet);
      void submit({
        mode: 'set',
        workoutDate,
        occurrenceId,
        round: parsed?.round ?? null,
        side: parsed ? parsed.side : null,
      });
      return;
    }
    const trimmed = exerciseName.trim();
    if (!trimmed) return;
    void submit({ mode: 'exercise', exerciseName: trimmed, exerciseStableId });
  }

  const canSave = mode === 'set' ? Boolean(workoutDate && occurrenceId) : Boolean(exerciseName.trim());

  if (editing) {
    return (
      <div className="comm-video-context-editor" role="region" aria-label="Tag client video">
        <div className="comm-video-context-tabs" role="group" aria-label="Tag mode">
          <button
            type="button"
            disabled={busy || !hasWorkouts}
            aria-pressed={mode === 'set'}
            onClick={() => setMode('set')}
          >
            Attach to workout set
          </button>
          <button
            type="button"
            disabled={busy}
            aria-pressed={mode === 'exercise'}
            onClick={() => setMode('exercise')}
          >
            Name exercise
          </button>
        </div>

        {mode === 'set' ? (
          <div className="comm-video-context-fields">
            <label>
              Workout
              <select
                aria-label="Workout"
                disabled={busy}
                value={workoutDate}
                onChange={(event) => {
                  const nextDate = event.target.value;
                  setWorkoutDate(nextDate);
                  const nextWorkout = workouts.find((workout) => workout.date === nextDate);
                  setOccurrenceId(nextWorkout?.exercises.length === 1 ? nextWorkout.exercises[0]!.occurrenceId : '');
                  setSelectedSet('');
                }}
              >
                <option value="">Select workout…</option>
                {workouts.map((workout) => {
                  const summary = workoutSummary(workout);
                  return (
                    <option key={workout.date} value={workout.date}>
                      {workout.date} · {workout.title}{summary ? ` (${summary})` : ''}
                    </option>
                  );
                })}
              </select>
            </label>
            {chosenWorkout && (
              <label>
                Exercise
                <select
                  aria-label="Exercise"
                  disabled={busy}
                  value={occurrenceId}
                  onChange={(event) => { setOccurrenceId(event.target.value); setSelectedSet(''); }}
                >
                  <option value="">Select exercise…</option>
                  {chosenWorkout.exercises.map((exercise) => {
                    const summary = exerciseSummary(exercise);
                    return (
                      <option key={exercise.occurrenceId} value={exercise.occurrenceId}>
                        {exercise.name}{summary ? ` — ${summary}` : ''}
                      </option>
                    );
                  })}
                </select>
              </label>
            )}
            {chosenExercise && chosenExercise.sets.length > 0 && (
              <label>
                Set (optional)
                <select
                  aria-label="Set (optional)"
                  disabled={busy}
                  value={selectedSet}
                  onChange={(event) => setSelectedSet(event.target.value)}
                >
                  <option value="">Whole exercise</option>
                  {chosenExercise.sets.map((set) => (
                    <option key={setKey(set.round, set.side)} value={setKey(set.round, set.side)}>
                      {formatSetOption(set)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        ) : (
          <div className="comm-video-context-fields">
            <label>
              Exercise name
              <div className="comm-video-context-combo">
                <input
                  type="text"
                  maxLength={200}
                  disabled={busy}
                  value={exerciseName}
                  placeholder="Search Exercise Library or type any name…"
                  aria-autocomplete="list"
                  aria-controls={listId}
                  aria-expanded={suggestionsOpen && suggestions.length > 0}
                  onFocus={() => { onLoadLibrary?.(); setSuggestionsOpen(true); }}
                  onBlur={() => { window.setTimeout(() => setSuggestionsOpen(false), 150); }}
                  onChange={(event) => handleNameChange(event.target.value)}
                />
                {suggestionsOpen && suggestions.length > 0 && (
                  <ul id={listId} role="listbox" className="comm-video-context-suggestions">
                    {suggestions.map((option) => (
                      <li key={option.stableId} role="option" aria-selected={exerciseStableId === option.stableId}>
                        <button
                          type="button"
                          onMouseDown={(event) => { event.preventDefault(); pickLibraryExercise(option); }}
                          onClick={() => pickLibraryExercise(option)}
                        >
                          <span>{option.canonicalName}</span>
                          {option.aliases && option.aliases.length > 0 && (
                            <span className="comm-muted"> ({option.aliases[0]})</span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </label>
            <p className="comm-muted comm-video-context-hint">
              {exerciseStableId
                ? 'Matched in Exercise Library — demo compare available in Mark up.'
                : exerciseName.trim()
                  ? 'Custom exercise name (not linked to an Exercise Library entry).'
                  : 'Pick from the Exercise Library or enter any unscheduled exercise.'}
            </p>
          </div>
        )}

        <div className="comm-video-context-actions">
          <button type="button" className="comm-primary" disabled={busy || !canSave} onClick={handleSave}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" disabled={saving} onClick={() => setEditing(false)}>Cancel</button>
          {context && (
            <button type="button" disabled={busy} onClick={() => void submit({ mode: 'clear' })}>Clear</button>
          )}
        </div>
      </div>
    );
  }

  // Untagged, the video is about whatever its conversation is.
  const about = context ?? (conversationExerciseName ? { exerciseName: conversationExerciseName, exerciseStableId: null, workoutDate: conversationWorkoutDate ?? null, round: null, side: null } : null);
  if (!about) {
    return (
      <div className="comm-video-context">
        <button type="button" className="comm-quiet" disabled={busy} onClick={() => open()}>Name exercise or attach to set</button>
      </div>
    );
  }
  const { workoutDate: date } = about;
  const logged = matchedSetDetail?.done ? ` (${matchedSetDetail.done})` : matchedSetDetail?.ticked ? ' (✓)' : '';
  const setLabel = formatVideoSetLabel(about.round, about.side);
  const text = [
    about.exerciseName,
    date && [workouts.find((workout) => workout.date === date)?.title, shortIsoDate(date, new Date().getFullYear())].filter(Boolean).join(', '),
    setLabel && `${setLabel}${logged}`,
    !date && about.exerciseStableId && 'Library',
  ].filter(Boolean).join(' · ');
  return (
    <div className="comm-video-context">
      {date && onOpenWorkout
        ? <button type="button" className="comm-text-link" disabled={busy} aria-label={`Open workout: ${text}`} onClick={() => onOpenWorkout(date)}>{text}</button>
        : <span>{text}</span>}
      <button type="button" className="comm-video-context-edit" disabled={busy} aria-label="Edit exercise and set" title="Edit exercise and set" onClick={() => open()}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z" /></svg>
      </button>
    </div>
  );
}
