import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import './support/css-modules';
import { programDaySchema } from '../src/lib/planPublication';
import { loadDashboardDays } from '../src/lib/dashboardPlanWindow';
import { DashboardRuntimeProvider } from '../src/lib/dashboardRuntime';
import { daySlots } from '../src/lib/completionMarks';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';
import { copyDayForDate, clearDay, swapDays } from '../tools/coach-os/src/lib/programWeek';
import { dayFromTemplate, publishSessions, templateFromDay } from '../tools/coach-os/src/lib/planBuilderDraft';
import { applyWorkoutReuse, undoWorkoutReuse } from '../tools/coach-os/src/lib/workoutReuse';
import { prepareDraftDay, slimDay } from '../tools/coach-os/src/lib/workoutDraft';

const { default: ExerciseRow } = await import('../src/components/dashboard/ExerciseRow');
const { WorkoutDateContext } = await import('../src/components/dashboard/workoutDateContext');
const { default: PrintSheet } = await import('../src/components/dashboard/PrintSheet');
const { CompletionContext, LogContext, WorkoutSection, notesDigest, sectionsOf } = await import('../src/components/dashboard/WeeklyManager');
type DayLog = import('../src/components/dashboard/WeeklyManager').DayLog;

const move = (name: string, reps: string, load = '', duration?: string, occurrenceId = `occ:${name}`): Prescription => ({
  kind: 'prescription',
  occurrenceId,
  name,
  perRound: [{ reps, load, rpe: '', ...(duration ? { duration } : {}) }],
  uniform: true,
  notes: '',
});

const dayWithNote: ProgramDay = {
  date: '2026-12-04',
  title: 'Day C: Conditioning',
  notes: '8 rounds of intervals. Carries up to **40**.',
  nodes: [{
    kind: 'group',
    rounds: 1,
    title: 'Conditioning',
    children: [{
      kind: 'group',
      rounds: 3,
      rest: '90s',
      children: [move('Assault Bike Sprint', '30s'), move('Suitcase Carry', '8', '40 lb')],
    }],
  }],
};

test('ProgramDay.notes passes schema, renders notesHtml in loadDashboardDays, and prints on PrintSheet', async () => {
  assert.equal(programDaySchema.safeParse(dayWithNote).success, true);

  // Stub D1 returning empty rows so loadDashboardDays runs its Markdown step cleanly.
  const emptyDb = {
    prepare: () => ({
      bind: () => ({ all: async () => ({ results: [] }), first: async () => null }),
      all: async () => ({ results: [] }),
      first: async () => null,
    }),
  } as unknown as Parameters<typeof loadDashboardDays>[0];

  const loaded = await loadDashboardDays(emptyDb, 'client@example.com', [dayWithNote]);
  assert.equal(loaded.plan.length, 1);
  assert.match(loaded.plan[0].notesHtml ?? '', /<strong>40<\/strong>/);

  const printed = renderToStaticMarkup(createElement(PrintSheet, {
    session: dayWithNote,
    clientName: 'Test Client',
    images: false,
    stills: {},
  }));
  assert.match(printed, /8 rounds of intervals/);
  assert.match(printed, /<strong>40<\/strong>/);
});

test('per-day notes survive copy, swap, templates, publish, reuse/undo, and draft-workout', () => {
  const copied = copyDayForDate(dayWithNote, '2026-12-11');
  assert.equal(copied.notes, dayWithNote.notes);

  const other: ProgramDay = { date: '2026-12-05', title: 'Rest', nodes: [] };
  const swapped = swapDays([dayWithNote, other], '2026-12-04', '2026-12-05');
  assert.equal(swapped[0].notes, undefined);
  assert.equal(swapped[1].notes, dayWithNote.notes);

  const cleared = clearDay([dayWithNote], '2026-12-04', 'Friday Workout');
  assert.equal(cleared[0].notes, undefined);

  const tpl = templateFromDay(dayWithNote);
  assert.equal(tpl.notes, dayWithNote.notes);
  const fromTpl = dayFromTemplate(JSON.stringify(tpl), '2026-12-18');
  assert.equal(fromTpl.notes, dayWithNote.notes);

  const published = publishSessions([dayWithNote]);
  assert.equal(published[0].notes, dayWithNote.notes);

  const reuseTarget: ProgramDay = { date: '2026-12-11', title: 'Old Day', notes: 'Old note', nodes: [] };
  const reused = applyWorkoutReuse({
    source: dayWithNote,
    selectedIndices: [0],
    destinationDates: ['2026-12-11'],
    destinations: { '2026-12-11': reuseTarget },
    mode: 'replace',
  });
  assert.equal(reused.days['2026-12-11'].notes, dayWithNote.notes);
  const undone = undoWorkoutReuse(reused.days, reused.batch);
  assert.equal(undone.ok, true);
  if (undone.ok) assert.equal(undone.days['2026-12-11'].notes, 'Old note');

  assert.equal(slimDay(dayWithNote).notes, dayWithNote.notes);
  const prepared = prepareDraftDay(
    { date: '2026-12-04', title: 'Day C', notes: '  Keep hinge crisp.  ', nodes: dayWithNote.nodes },
    { date: '2026-12-04', library: [] },
  );
  assert.equal(prepared.ok, true);
  if (prepared.ok) assert.equal(prepared.day.notes, 'Keep hinge crisp.');
});

test('ExerciseRow drops "reps" on bare counts, keeps time-denominated holds, and uses icon buttons for Log and Form check', () => {
  const row = move('Seated Cable Row', '6-10', '170 lb');
  const hold = move('Plank', '', '', '45s');
  const dayLog: DayLog = {
    date: '2026-12-04',
    slots: daySlots({ date: '2026-12-04', title: 'T', nodes: [row] }),
    valuesFor: () => null,
    records: [],
    canLog: true,
    setValues: () => undefined,
  };

  const html = renderToStaticMarkup(
    createElement(DashboardRuntimeProvider, {
      value: { readOnly: false },
      children: createElement(WorkoutDateContext.Provider, { value: '2026-12-04' },
        createElement(ExerciseRow, {
          prescription: row,
          check: { checked: false, onToggle: () => undefined },
          log: {
            slots: dayLog.slots,
            details: row.perRound,
            values: [null],
            lastTime: {
              date: '2026-11-27',
              sets: [{ date: '2026-11-27', occurrence: 'occ:Seated Cable Row', round: 1, side: '', exerciseStableId: null, exerciseName: 'Seated Cable Row', weightLb: 165, reps: 10, holdSeconds: null, level: null, rpm: null }],
            },
            canLog: true,
            onSave: () => undefined,
          },
        }),
      ),
    }),
  );

  // No repeated "reps" word, no text "Log" / "Form check" labels on the row; accessible labels stay intact.
  assert.doesNotMatch(html, /6-10\s*reps/);
  assert.match(html, />6-10</);
  assert.match(html, /aria-label="Log Seated Cable Row"/);
  assert.match(html, /data-logged="false"/);
  assert.match(html, /aria-label="Form check for Seated Cable Row"/);
  assert.doesNotMatch(html, />Log</);
  assert.doesNotMatch(html, />Form check</);

  const holdHtml = renderToStaticMarkup(createElement(ExerciseRow, { prescription: hold }));
  assert.match(holdHtml, />45s</);
  assert.doesNotMatch(holdHtml, /Hold 45s/);
});

test('plain superset renders concise shape caption instead of repeating exercise names', () => {
  const group: Group = {
    kind: 'group',
    rounds: 3,
    rest: '90s',
    title: 'Main',
    children: [
      { kind: 'prescription', occurrenceId: 'occ:a', name: 'Bench Press', uniform: false, perRound: [{ reps: '15', load: '100#', rpe: '' }, { reps: '12', load: '120#', rpe: '' }, { reps: '10', load: '140#', rpe: '' }], notes: '' },
      { kind: 'prescription', occurrenceId: 'occ:b', name: 'Row', uniform: false, perRound: [{ reps: '15', load: '100#', rpe: '' }, { reps: '12', load: '120#', rpe: '' }, { reps: '10', load: '140#', rpe: '' }], notes: '' },
    ],
  };
  const day: ProgramDay = { date: '2026-12-04', title: 'Day A', nodes: [group] };
  const section = sectionsOf(day)[0];
  const html = renderToStaticMarkup(
    createElement(CompletionContext.Provider, { value: { isChecked: () => false, setMarks: () => undefined, locked: false } },
      createElement(LogContext.Provider, { value: null },
        createElement(WorkoutSection, {
          section,
          open: true,
          done: new Set<number>(),
          onOpen: () => undefined,
          onClose: () => undefined,
          onToggleRound: () => undefined,
          onRoundDone: () => undefined,
        }),
      ),
    ),
  );
  assert.match(html, /Superset · back to back · each round changes/);
  assert.doesNotMatch(html, /Bench Press, then Row/);
});

test('notesDigest changes when coach notes change and stays deterministic for identical HTML', () => {
  const a = notesDigest('<p>Week 1 notes</p>');
  const b = notesDigest('<p>Week 1 notes</p>  ');
  const c = notesDigest('<p>Week 2 notes</p>');
  assert.equal(a, b);
  assert.notEqual(a, c);
});
