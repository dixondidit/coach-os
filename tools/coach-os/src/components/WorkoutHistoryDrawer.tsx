import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Prescription, ProgramDay } from '../../../../src/lib/programGroups';
import { searchHistoricalWorkouts, selectableWorkoutGroupIndices, type WorkoutHistorySort, type WorkoutReuseMode } from '../lib/workoutReuse';
import GroupCanvas from './GroupCanvas';

export type WorkoutReuseRequest = { source: ProgramDay; selectedIndices: number[]; destinationDates: string[]; mode: WorkoutReuseMode };

export default function WorkoutHistoryDrawer({ workouts, destinations, recordedHint, onApply, onUndo, undoAvailable, undoError, onClose }: {
  workouts: ProgramDay[];
  /** Each previewed exercise's latest recorded line, as Build's canvas shows it (#532). */
  recordedHint?: (prescription: Prescription) => string | null;
  destinations: Record<string, ProgramDay>;
  onApply: (request: WorkoutReuseRequest) => void;
  onUndo: () => void;
  undoAvailable: boolean;
  undoError: string | null;
  onClose: () => void;
}) {
  const tomorrow = localCalendarDate(addLocalDays(new Date(), 1));
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const initialWorkout = useMemo(() => searchHistoricalWorkouts(workouts)[0], [workouts]);
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [sort, setSort] = useState<WorkoutHistorySort>('newest');
  const results = useMemo(() => searchHistoricalWorkouts(workouts, { search, from, to, sort }), [workouts, search, from, to, sort]);
  const [selectedDate, setSelectedDate] = useState(initialWorkout?.date || '');
  const source = results.find((workout) => workout.date === selectedDate) || results[0] || null;
  const selectable = source ? selectableWorkoutGroupIndices(source) : [];
  const [selectedGroups, setSelectedGroups] = useState<Set<number>>(() => new Set(initialWorkout ? selectableWorkoutGroupIndices(initialWorkout) : []));
  const [dateInput, setDateInput] = useState(tomorrow);
  const [destinationDates, setDestinationDates] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<WorkoutReuseMode>('append');
  useEffect(() => {
    if (!source || source.date === selectedDate) return;
    setSelectedDate(source.date);
    setSelectedGroups(new Set(selectableWorkoutGroupIndices(source)));
  }, [source?.date, selectedDate]);
  useEffect(() => {
    returnFocusRef.current = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => { returnFocusRef.current?.focus({ preventScroll: true }); };
  }, []);

  const chooseSource = (workout: ProgramDay) => {
    setSelectedDate(workout.date);
    setSelectedGroups(new Set(selectableWorkoutGroupIndices(workout)));
  };
  const toggleGroup = (index: number) => setSelectedGroups((current) => {
    const next = new Set(current);
    next.has(index) ? next.delete(index) : next.add(index);
    return next;
  });
  const addDate = () => {
    if (dateInput < tomorrow) return;
    setDestinationDates((current) => new Set([...current, dateInput]));
  };
  const trapFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
    if (event.key !== 'Tab') return;
    const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [tabindex="0"]') || []).filter((node) => node.getClientRects().length > 0);
    const first = controls[0]; const last = controls.at(-1);
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  };

  return <div ref={dialogRef} tabIndex={-1} onKeyDown={trapFocus} role="dialog" aria-modal="true" aria-labelledby="workout-reuse-title" className="fixed inset-0 z-50 overflow-y-auto bg-coach-ink/60 p-4 text-coach-ink">
    <div className="mx-auto min-h-full max-w-6xl rounded-xl border border-coach-border bg-coach-surface p-5 shadow-xl">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-coach-border pb-4">
        <div><h2 id="workout-reuse-title" className="text-2xl font-extrabold text-coach-ink">Reuse a workout</h2><p className="text-sm text-coach-muted">Find it, preview the full structure, then copy intact groups to future dates.</p></div>
        <div className="flex gap-2">{undoAvailable && <button type="button" onClick={onUndo} className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Undo last batch</button>}<button type="button" onClick={onClose} className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Close</button></div>
      </div>
      {undoError && <p role="alert" className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-900">{undoError}</p>}
      <div className="mt-5 grid gap-4 md:grid-cols-[minmax(240px,.7fr)_minmax(0,1.3fr)]">
        <aside>
          <div className="grid gap-2 rounded-xl border border-coach-border bg-coach-card p-3">
            <label className="text-sm font-semibold text-coach-ink">Search history<input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Exercise, workout name, or date" className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-coach-ink outline-hidden focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20" /></label>
            <div className="grid grid-cols-2 gap-2"><label className="text-xs font-semibold text-coach-ink">From<input type="date" value={from} onChange={(event) => setFrom(event.target.value)} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card p-2 text-coach-ink outline-hidden focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20" /></label><label className="text-xs font-semibold text-coach-ink">To<input type="date" value={to} onChange={(event) => setTo(event.target.value)} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card p-2 text-coach-ink outline-hidden focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20" /></label></div>
            <label className="text-xs font-semibold text-coach-ink">Order<select value={sort} onChange={(event) => setSort(event.target.value as WorkoutHistorySort)} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card p-2 text-coach-ink outline-hidden focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20"><option value="newest">Newest first</option><option value="oldest">Oldest first</option></select></label>
          </div>
          <div className="mt-3 grid gap-2" aria-label="Workout history results">{results.map((workout) => <button key={`${workout.date}:${workout.title}`} type="button" aria-pressed={source?.date === workout.date} onClick={() => chooseSource(workout)} className="rounded-xl border border-coach-border bg-coach-card p-3 text-left transition-colors hover:border-coach-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus aria-pressed:border-coach-accent aria-pressed:bg-coach-accent-soft"><strong className="block text-coach-ink">{workout.title}</strong><span className="text-xs text-coach-muted">{formatDate(workout.date)}</span></button>)}{!results.length && <p className="rounded-xl border border-dashed border-coach-border p-5 text-sm text-coach-muted">No workouts match these filters.</p>}</div>
        </aside>
        <section className="min-w-0 rounded-xl border border-coach-border bg-coach-card p-4">
          {!source ? <p className="p-8 text-center text-coach-muted">No source workout is available.</p> : <>
            <div className="flex flex-wrap items-center justify-between gap-3"><div><h3 className="text-lg font-bold text-coach-ink">{source.title}</h3><p className="text-xs text-coach-muted">{formatDate(source.date)}</p></div><div className="flex gap-2"><button type="button" onClick={() => setSelectedGroups(new Set(selectable))} className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Select whole workout</button><button type="button" onClick={() => setSelectedGroups(new Set())} className="rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Clear</button></div></div>
            <div className="mt-4 space-y-3">{source.nodes.map((node, index) => {
              const enabled = selectable.includes(index);
              return <article key={index} className="rounded-xl border border-coach-border p-3"><label className="mb-3 flex items-center gap-2 text-sm font-semibold text-coach-ink"><input type="checkbox" disabled={!enabled} checked={selectedGroups.has(index)} onChange={() => toggleGroup(index)} className="accent-coach-accent" />{enabled ? `Copy group ${index + 1}` : `Group ${index + 1} is empty`}</label><GroupCanvas day={{ ...source, nodes: [node] }} recordedHint={recordedHint} /></article>;
            })}</div>
            <div className="mt-5 rounded-xl border border-coach-border bg-coach-surface p-4">
              <div className="grid gap-3 sm:grid-cols-[1fr_auto]"><label className="text-sm font-semibold text-coach-ink">Future destination<input type="date" min={tomorrow} value={dateInput} onChange={(event) => setDateInput(event.target.value)} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-coach-ink outline-hidden focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20" /></label><button type="button" onClick={addDate} className="self-end rounded-lg border border-coach-border bg-coach-card px-4 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Add date</button></div>
              <div className="mt-3 flex flex-wrap gap-2">{[...destinationDates].sort().map((date) => <button key={date} type="button" onClick={() => setDestinationDates((current) => new Set([...current].filter((item) => item !== date)))} className="rounded-full border border-coach-accent/30 bg-coach-accent-soft px-3 py-1 text-sm font-semibold text-coach-accent transition-colors hover:bg-coach-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">{formatDate(date)} ×</button>)}</div>
              <label className="mt-3 block text-sm font-semibold text-coach-ink">On each selected date<select value={mode} onChange={(event) => setMode(event.target.value as WorkoutReuseMode)} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-coach-ink outline-hidden focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20"><option value="append">Add after existing groups</option><option value="replace">Replace the workout</option></select></label>
            </div>
            <div className="mt-5"><h3 className="font-bold text-coach-ink">Destination previews</h3>{[...destinationDates].sort().map((date) => {
              const existing = destinations[date] || { date, title: 'Empty workout', nodes: [] };
              const chosen = source.nodes.filter((_, index) => selectedGroups.has(index));
              const preview = mode === 'replace' ? { ...source, date, nodes: chosen } : { ...existing, nodes: [...existing.nodes, ...chosen] };
              return <details key={date} className="mt-2 rounded-xl border border-coach-border bg-coach-card p-3"><summary className="cursor-pointer font-semibold text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">{formatDate(date)} · {mode === 'replace' ? `replace ${existing.nodes.length} existing groups` : `${existing.nodes.length} existing groups + ${chosen.length}`}</summary><div className="mt-3"><GroupCanvas day={preview} recordedHint={recordedHint} /></div></details>;
            })}</div>
            <div className="mt-5 flex justify-end"><button type="button" disabled={!selectedGroups.size || !destinationDates.size} onClick={() => onApply({ source, selectedIndices: [...selectedGroups], destinationDates: [...destinationDates], mode })} className="rounded-lg bg-coach-accent px-5 py-2 font-bold text-white transition-colors hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:bg-coach-border disabled:text-coach-muted">Copy to {destinationDates.size} {destinationDates.size === 1 ? 'day' : 'days'}</button></div>
          </>}
        </section>
      </div>
    </div>
  </div>;
}

function formatDate(value: string) {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
function addLocalDays(value: Date, days: number) { return new Date(value.getFullYear(), value.getMonth(), value.getDate() + days); }
function localCalendarDate(value: Date) {
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}
