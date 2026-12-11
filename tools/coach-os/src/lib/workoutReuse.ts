import { prescriptionLeaves, type ProgramDay, type ProgramNode } from '../../../../src/lib/programGroups';
import { copyDayForDate } from './programWeek';

export type WorkoutHistorySort = 'newest' | 'oldest';
export type WorkoutReuseMode = 'append' | 'replace';
export type WorkoutReuseBatch = { targets: Array<{ date: string; mode: WorkoutReuseMode; before: ProgramDay; appliedTitle: string; copiedNodes: Array<{ occurrenceIds: string[]; snapshot: ProgramNode }> }> };

type ApplyWorkoutReuseInput = {
  source: ProgramDay;
  selectedIndices: number[];
  destinationDates: string[];
  destinations: Record<string, ProgramDay>;
  mode: WorkoutReuseMode;
  occurrenceIdFactory?: () => string;
};

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function searchHistoricalWorkouts(workouts: readonly ProgramDay[], query: { search?: string; from?: string; to?: string; sort?: WorkoutHistorySort } = {}) {
  const term = (query.search || '').trim().toLowerCase();
  return workouts
    .filter((workout) => !query.from || workout.date >= query.from)
    .filter((workout) => !query.to || workout.date <= query.to)
    .filter((workout) => {
      if (!term) return true;
      const names = prescriptionLeaves(workout).map(({ prescription }) => prescription.name);
      return [workout.title, workout.date, formatDate(workout.date), ...names].some((value) => value.toLowerCase().includes(term));
    })
    .toSorted((left, right) => (query.sort === 'oldest' ? 1 : -1) * left.date.localeCompare(right.date));
}

export function selectableWorkoutGroupIndices(workout: ProgramDay) {
  return workout.nodes.flatMap((node, index) => hasPrescriptions(node) ? [index] : []);
}

export function applyWorkoutReuse(input: ApplyWorkoutReuseInput): { days: Record<string, ProgramDay>; batch: WorkoutReuseBatch } {
  const selected = [...new Set(input.selectedIndices)]
    .filter((index) => index >= 0 && index < input.source.nodes.length)
    .filter((index) => hasPrescriptions(input.source.nodes[index]));
  if (!selected.length) throw new Error('Select at least one non-empty workout group.');
  const dates = [...new Set(input.destinationDates)].sort();
  if (!dates.length) throw new Error('Choose at least one destination date.');
  if (dates.some((date) => !isCalendarDate(date))) throw new Error('Choose valid destination dates in YYYY-MM-DD format.');

  const days = { ...input.destinations };
  const targets: WorkoutReuseBatch['targets'] = [];
  for (const date of dates) {
    const before = clone(days[date] || { date, title: defaultTitle(date), nodes: [] });
    const sourceSelection = { ...input.source, nodes: selected.map((index) => input.source.nodes[index]) };
    const copied = copyDayForDate(sourceSelection, date, input.occurrenceIdFactory);
    const next = input.mode === 'replace' ? copied : { ...before, nodes: [...before.nodes, ...copied.nodes] };
    days[date] = next;
    targets.push({ date, mode: input.mode, before, appliedTitle: next.title, copiedNodes: copied.nodes.map((node) => ({ occurrenceIds: occurrenceIds(node), snapshot: clone(node) })) });
  }
  return { days, batch: { targets } };
}

export function undoWorkoutReuse(destinations: Record<string, ProgramDay>, batch: WorkoutReuseBatch): { ok: true; days: Record<string, ProgramDay> } | { ok: false; reason: string } {
  const matches = new Map<string, number[]>();
  for (const target of batch.targets) {
    const current = destinations[target.date];
    if (!current) return { ok: false, reason: `Cannot undo because ${target.date} is no longer available.` };
    const indices: number[] = [];
    for (const copied of target.copiedNodes) {
      const index = current.nodes.findIndex((node) => sameIds(occurrenceIds(node), copied.occurrenceIds));
      if (index < 0 || JSON.stringify(current.nodes[index]) !== JSON.stringify(copied.snapshot)) {
        return { ok: false, reason: `Cannot undo because copied workout content on ${target.date} was edited. Keep those edits or remove them manually.` };
      }
      indices.push(index);
    }
    matches.set(target.date, indices);
  }

  const days = { ...destinations };
  for (const target of batch.targets) {
    const current = days[target.date];
    const copiedIndices = new Set(matches.get(target.date));
    const unrelated = current.nodes.filter((_, index) => !copiedIndices.has(index));
    const { notes: _currentNotes, ...restCurrent } = current;
    const restoredNotes = target.mode === 'replace'
      ? (target.before.notes ? { notes: target.before.notes } : {})
      : (current.notes ? { notes: current.notes } : {});
    days[target.date] = { ...restCurrent, ...restoredNotes, title: current.title === target.appliedTitle ? target.before.title : current.title, nodes: target.mode === 'replace' ? [...clone(target.before.nodes), ...unrelated] : unrelated };
  }
  return { ok: true, days };
}

function occurrenceIds(node: ProgramNode) {
  return prescriptionLeaves({ date: '', title: '', nodes: [node] }).map(({ prescription }) => prescription.occurrenceId).filter((id): id is string => Boolean(id)).sort();
}
function hasPrescriptions(node: ProgramNode) { return prescriptionLeaves({ date: '', title: '', nodes: [node] }).length > 0; }
function sameIds(left: string[], right: string[]) { return left.length === right.length && left.every((id, index) => id === right[index]); }
function defaultTitle(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Workout';
  const parsed = new Date(`${date}T00:00:00Z`);
  return `${parsed.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })} Workout`;
}
function formatDate(date: string) {
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? date : parsed.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
function isCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
