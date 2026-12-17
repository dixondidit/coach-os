import assert from 'node:assert/strict';
import test from 'node:test';
import { mapPrescriptions, prescriptionLeaves } from '../src/lib/programGroups';
import { INITIAL_INSTRUCTION_MARKERS, snapshotInstructionMarker } from '../src/lib/instructionMarkers';
import { sessionToDay, type ProgramDay, type ProgramNode } from '../tools/coach-os/src/lib/programGroups';
import {
  summariseDay,
  copyDayForDate,
  copyDayOnto,
  clearDay,
  moveDayOnto,
  swapDays,
} from '../tools/coach-os/src/lib/programWeek';

const prescription = (name: string, extra: Record<string, unknown> = {}) => ({
  kind: 'prescription' as const,
  name,
  perRound: [{ reps: '', load: '', rpe: '' }],
  uniform: true,
  notes: '',
  ...extra,
});

/**
 * A day exercising every shape the Week column has to render: a plain exercise
 * (group-of-one) at x4, a circuit of x3 whose second member is a nested pair
 * at x2, plus a ramp, a draft flag and a present demo.
 */
function richDay(date = '2026-07-20', title = 'Push'): ProgramDay {
  return {
    date,
    title,
    nodes: [{
      kind: 'group', rounds: 1, title: 'Main Set', children: [
        { kind: 'group', rounds: 4, children: [prescription('Bench')] },
        {
          kind: 'group', rounds: 3, children: [
            prescription('Row', { uniform: false, perRound: [{ reps: '10', load: '', rpe: '' }, { reps: '8', load: '', rpe: '' }], demo: { video: 'https://example.com/row.mp4' } }),
            {
              kind: 'group', rounds: 2, children: [
                prescription('Curl', { draft: true }),
                prescription('Pushdown'),
              ],
            },
          ],
        },
      ],
    }],
  };
}

test('a week column reads a day as block titles, exercise names and round-pills', () => {
  const summary = summariseDay(richDay());

  assert.deepEqual(summary.blocks.map((block) => block.title), ['Main Set']);
  assert.deepEqual(summary.blocks[0].rows, [
    { kind: 'exercise', depth: 0, rounds: 4, name: 'Bench', draft: false, ramp: false, hasDemo: false },
    { kind: 'bracket', depth: 0, rounds: 3, nested: false },
    { kind: 'exercise', depth: 1, rounds: 3, name: 'Row', draft: false, ramp: true, hasDemo: true },
    { kind: 'bracket', depth: 1, rounds: 2, nested: true },
    { kind: 'exercise', depth: 2, rounds: 2, name: 'Curl', draft: true, ramp: false, hasDemo: false },
    { kind: 'exercise', depth: 2, rounds: 2, name: 'Pushdown', draft: false, ramp: false, hasDemo: false },
  ]);
  assert.deepEqual(
    { exercises: summary.exerciseCount, groups: summary.groupCount, empty: summary.isEmpty },
    { exercises: 4, groups: 2, empty: false },
  );
});

test('a group-of-one draws no bracket at any depth, matching the Day canvas', () => {
  // The two zoom levels must agree about the same day: the Day canvas renders a
  // group-of-one as a plain row wearing its own round count, nested or not.
  const day: ProgramDay = {
    date: 'd', title: 't',
    nodes: [{
      kind: 'group', rounds: 1, title: 'Block', children: [{
        kind: 'group', rounds: 3, children: [
          prescription('Straight'),
          { kind: 'group', rounds: 2, children: [prescription('Alone')] },
        ],
      }],
    }],
  };

  assert.deepEqual(summariseDay(day).blocks[0].rows.map((row) => row.kind), ['bracket', 'exercise', 'exercise']);
  assert.equal(summariseDay(day).groupCount, 1);
});

test('Week rows preserve owning Group and Prescription marker snapshots', () => {
  const singleSide = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[0]);
  const alternating = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[1]);
  const pulses = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[3]);
  const lacticStyle = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[4]);
  const day: ProgramDay = {
    date: 'd', title: 't',
    nodes: [{
      kind: 'group', rounds: 1, title: 'Block', markers: [lacticStyle], children: [
        {
          kind: 'group', rounds: 3, markers: [singleSide], children: [
            prescription('Straight', { markers: [pulses] }),
          ],
        },
        {
          kind: 'group', rounds: 2, markers: [alternating], children: [
            prescription('Row'), prescription('Curl'),
          ],
        },
      ],
    }],
  };

  const block = summariseDay(day).blocks[0];
  assert.deepEqual(block.markers, [lacticStyle]);
  const rows = block.rows;
  assert.deepEqual(rows[0].kind === 'exercise' && rows[0].groupMarkers, [singleSide]);
  assert.deepEqual(rows[0].kind === 'exercise' && rows[0].markers, [pulses]);
  assert.deepEqual(rows[1].kind === 'bracket' && rows[1].markers, [alternating]);
});

test('an untitled block falls back to its position, and an empty day reads empty', () => {
  const untitled: ProgramNode = { kind: 'group', rounds: 1, children: [] };
  assert.equal(summariseDay({ date: 'd', title: 't', nodes: [untitled] }).blocks[0].title, 'Block 1');
  assert.equal(summariseDay({ date: 'd', title: 't', nodes: [] }).isEmpty, true);
});

test('a stored legacy session projects to one exercise wearing its sets', () => {
  const day = sessionToDay({
    date: 'mon', title: 'Push',
    sections: [{ title: 'Main Set', exercises: [{ name: 'Bench', sets: '4', reps: '8', load: '60', notes: '' }] }],
  });

  assert.deepEqual(summariseDay(day).blocks[0].rows, [
    { kind: 'exercise', depth: 0, rounds: 4, target: '8', name: 'Bench', draft: false, ramp: false, hasDemo: false },
  ]);
});

function week(): ProgramDay[] {
  return [
    richDay('mon', 'Push'),
    { date: 'tue', title: 'Tuesday Workout', nodes: [] },
    { date: 'wed', title: 'Legs', nodes: [{ kind: 'group', rounds: 1, title: 'Squat block', children: [] }] },
  ];
}

test('copying a day stamps its shape onto another date, which keeps its own date', () => {
  const days = week();
  const next = copyDayOnto(days, 'mon', 'tue');

  assert.equal(next[1].date, 'tue', 'the target keeps its place on the calendar spine');
  assert.equal(next[1].title, 'Push');
  assert.equal(summariseDay(next[1]).exerciseCount, 4);
  assert.deepEqual(next[0], days[0], 'the source is untouched');
  assert.notEqual(next[1].nodes[0], days[0].nodes[0], 'the stamp is a deep clone');
});

test('copying a day recursively mints fresh Prescription occurrence identities', () => {
  let sourceIndex = 0;
  const source = mapPrescriptions(richDay(), ({ prescription: item }) => ({
    ...item,
    occurrenceId: `occurrence:source-${++sourceIndex}`,
  }));
  let copyIndex = 0;

  const copied = copyDayForDate(source, '2026-07-22', () => `occurrence:copy-${++copyIndex}`);

  assert.deepEqual(
    prescriptionLeaves(copied).map(({ prescription: item }) => item.occurrenceId),
    ['occurrence:copy-1', 'occurrence:copy-2', 'occurrence:copy-3', 'occurrence:copy-4'],
  );
  assert.deepEqual(
    prescriptionLeaves(source).map(({ prescription: item }) => item.occurrenceId),
    ['occurrence:source-1', 'occurrence:source-2', 'occurrence:source-3', 'occurrence:source-4'],
    'the source identities are unchanged',
  );
});

test('copying a generated default title rewrites it independently for each destination date', () => {
  const source = richDay('2026-07-20', 'Monday Workout');

  const copies = [
    copyDayForDate(source, '2026-07-22'),
    copyDayForDate(source, '2026-07-26'),
    copyDayForDate(source, '2026-07-27'),
  ];

  assert.deepEqual(
    copies.map(({ date, title }) => ({ date, title })),
    [
      { date: '2026-07-22', title: 'Wednesday Workout' },
      { date: '2026-07-26', title: 'Sunday Workout' },
      { date: '2026-07-27', title: 'Monday Workout' },
    ],
  );
  assert.equal(source.title, 'Monday Workout', 'the source title is unchanged');
  assert.equal(source.date, '2026-07-20', 'the source date is unchanged');
  assert.notEqual(copies[0].nodes[0], source.nodes[0], 'each copy owns a deep-cloned tree');
  assert.notEqual(copies[0].nodes[0], copies[1].nodes[0], 'destinations do not share copied nodes');
});

test('copying preserves custom titles using an exact case-sensitive default-title match', () => {
  assert.equal(copyDayForDate(richDay('2026-07-20', 'Push'), '2026-07-22').title, 'Push');
  assert.equal(
    copyDayForDate(richDay('2026-07-20', 'monday workout'), '2026-07-22').title,
    'monday workout',
  );
});

test('copying a default-titled day over an occupied destination rewrites the weekday title', () => {
  const days = [
    richDay('2026-07-20', 'Monday Workout'),
    richDay('2026-07-22', 'Legs'),
  ];

  const next = copyDayOnto(days, '2026-07-20', '2026-07-22');

  assert.equal(next[1].title, 'Wednesday Workout');
  assert.deepEqual(summariseDay(next[1]).blocks.map((block) => block.title), ['Main Set']);
});

test('copying over an occupied day replaces it', () => {
  const next = copyDayOnto(week(), 'mon', 'wed');
  assert.deepEqual(summariseDay(next[2]).blocks.map((block) => block.title), ['Main Set']);
});

test('copying a day onto another calendar date uses fresh occurrence identities', () => {
  let copyIndex = 0;

  const next = copyDayOnto(week(), 'mon', 'tue', () => `occurrence:onto-${++copyIndex}`);

  assert.deepEqual(
    prescriptionLeaves(next[1]).map(({ prescription: item }) => item.occurrenceId),
    ['occurrence:onto-1', 'occurrence:onto-2', 'occurrence:onto-3', 'occurrence:onto-4'],
  );
});

test('arrange ops are no-ops for the same date or a date outside the window', () => {
  const days = week();
  assert.equal(copyDayOnto(days, 'mon', 'mon'), days);
  assert.equal(copyDayOnto(days, 'sun', 'tue'), days);
  assert.equal(copyDayOnto(days, 'mon', 'sun'), days);
  assert.equal(clearDay(days, 'sun'), days);
  assert.equal(moveDayOnto(days, 'mon', 'mon'), days);
  assert.equal(swapDays(days, 'mon', 'mon'), days);
});

test('clearing a day empties it, resetting the header only when given one', () => {
  assert.deepEqual(clearDay(week(), 'wed', 'Wednesday Workout')[2], {
    date: 'wed', title: 'Wednesday Workout', nodes: [],
  });
  assert.equal(clearDay(week(), 'wed')[2].title, 'Legs');
});

test('moving a day stamps the target and empties the source', () => {
  const next = moveDayOnto(week(), 'mon', 'tue', 'Monday Workout');

  assert.equal(next[1].title, 'Push');
  assert.equal(summariseDay(next[1]).exerciseCount, 4);
  assert.deepEqual(next[0], { date: 'mon', title: 'Monday Workout', nodes: [] });
});

test('moving and swapping days preserve existing Prescription occurrence identities', () => {
  let sourceIndex = 0;
  const source = mapPrescriptions(richDay('mon', 'Push'), ({ prescription: item }) => ({
    ...item,
    occurrenceId: `occurrence:source-${++sourceIndex}`,
  }));
  let otherIndex = 0;
  const other = mapPrescriptions(richDay('tue', 'Pull'), ({ prescription: item }) => ({
    ...item,
    occurrenceId: `occurrence:other-${++otherIndex}`,
  }));

  const moved = moveDayOnto([source, { date: 'tue', title: 'Tuesday Workout', nodes: [] }], 'mon', 'tue');
  assert.deepEqual(
    prescriptionLeaves(moved[1]).map(({ prescription: item }) => item.occurrenceId),
    ['occurrence:source-1', 'occurrence:source-2', 'occurrence:source-3', 'occurrence:source-4'],
  );

  const swapped = swapDays([source, other], 'mon', 'tue');
  assert.deepEqual(
    prescriptionLeaves(swapped[0]).map(({ prescription: item }) => item.occurrenceId),
    ['occurrence:other-1', 'occurrence:other-2', 'occurrence:other-3', 'occurrence:other-4'],
  );
  assert.deepEqual(
    prescriptionLeaves(swapped[1]).map(({ prescription: item }) => item.occurrenceId),
    ['occurrence:source-1', 'occurrence:source-2', 'occurrence:source-3', 'occurrence:source-4'],
  );
});

test('moving a default-titled day preserves its title because retitling is copy-only', () => {
  const days = [
    richDay('2026-07-20', 'Monday Workout'),
    { date: '2026-07-22', title: 'Wednesday Workout', nodes: [] },
  ];

  const next = moveDayOnto(days, '2026-07-20', '2026-07-22', 'Monday Workout');

  assert.equal(next[1].title, 'Monday Workout');
});

test('swapping two days exchanges their shapes and titles, leaving the rest alone', () => {
  const days = week();
  const next = swapDays(days, 'mon', 'wed');

  assert.deepEqual([next[0].title, next[2].title], ['Legs', 'Push']);
  assert.deepEqual(
    [summariseDay(next[0]).exerciseCount, summariseDay(next[2]).exerciseCount],
    [0, 4],
  );
  assert.deepEqual(next[1], days[1]);
});
