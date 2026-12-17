import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import './support/css-modules';
import { markKey, type CompletionMark } from '../src/lib/completionMarks';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';
import { nextScheduledWorkout, recentUnfinishedWorkout } from '../src/lib/restDayBridge';

const { RestDayView } = await import('../src/components/dashboard/WeeklyManager');

const ex = (name: string, occurrenceId: string): Prescription => ({
  kind: 'prescription',
  occurrenceId,
  name,
  perRound: [{ reps: '10', load: '', rpe: '' }],
  uniform: true,
  notes: '',
});

const group = (rounds: number, children: Group['children'], extra: Partial<Group> = {}): Group => ({
  kind: 'group',
  rounds,
  children,
  ...extra,
});

const checkedFrom = (byDate: Record<string, string[]>) => {
  const sets = new Map(Object.entries(byDate).map(([date, keys]) => [date, new Set(keys)]));
  return (date: string, mark: CompletionMark) => Boolean(sets.get(date)?.has(markKey(mark)));
};

test('nextScheduledWorkout returns null on empty plan, invalid date, or no future sessions', () => {
  assert.equal(nextScheduledWorkout([], '2026-11-30'), null);
  assert.equal(nextScheduledWorkout([{ date: '2026-11-30', title: 'Today', nodes: [ex('Row', 'r1')] }], '2026-11-30'), null);
  assert.equal(nextScheduledWorkout([{ date: '2026-11-29', title: 'Yesterday', nodes: [ex('Row', 'r1')] }], '2026-11-30'), null);
  assert.equal(nextScheduledWorkout([{ date: '2026-12-01', title: 'Tomorrow', nodes: [ex('Row', 'r1')] }], ''), null);
  assert.equal(nextScheduledWorkout([{ date: '2026-12-01', title: 'Tomorrow', nodes: [ex('Row', 'r1')] }], 'not-a-date'), null);
});

test('nextScheduledWorkout handles tomorrow across month, year, and DST boundaries', () => {
  const plan: ProgramDay[] = [
    {
      date: '2026-12-01',
      title: 'Upper Body B',
      nodes: [
        group(1, [ex('Band Pull-apart', 'band'), ex('Dead Bug', 'bug')], { title: 'Prep' }),
        group(1, [group(3, [ex('Bench Press', 'bench'), ex('Cable Row', 'row')])], { title: 'Strength' }),
      ],
    },
    {
      date: '2027-01-01',
      title: 'New Year Mobility',
      nodes: [ex('CARs', 'cars')],
    },
    {
      date: '2026-11-02',
      title: 'Post-DST Lift',
      nodes: [ex('Goblet Squat', 'squat')],
    },
  ];

  const tomorrow = nextScheduledWorkout(plan, '2026-11-30');
  assert.deepEqual(tomorrow, {
    date: '2026-12-01',
    title: 'Upper Body B',
    sectionCount: 2,
    exerciseNames: ['Band Pull-apart', 'Dead Bug'],
    exerciseCount: 4,
    daysAway: 1,
    weekday: 'Tuesday',
    readableDate: 'Tuesday, Dec 1',
    relativeLabel: 'Tomorrow',
  });

  const newYear = nextScheduledWorkout(plan, '2026-12-31');
  assert.equal(newYear?.date, '2027-01-01');
  assert.equal(newYear?.daysAway, 1);
  assert.equal(newYear?.relativeLabel, 'Tomorrow');
  assert.equal(newYear?.weekday, 'Friday');

  // Nov 1, 2026 is US DST fallback (25-hour local day); UTC day math keeps daysAway exact.
  const dstNext = nextScheduledWorkout(plan, '2026-11-01');
  assert.equal(dstNext?.date, '2026-11-02');
  assert.equal(dstNext?.daysAway, 1);
  assert.equal(dstNext?.relativeLabel, 'Tomorrow');
});

test('nextScheduledWorkout picks earliest session from unsorted plan, handles next week, and honours referenceDate', () => {
  const plan: ProgramDay[] = [
    { date: '2026-12-10', title: 'Later next week', nodes: [ex('Deadlift', 'dl')] },
    { date: '2026-12-07', title: 'Next Monday Lift', nodes: [ex('Squat', 'sq'), ex('Lunge', 'lu')] },
    // Duplicate date entry should lose to first match, matching WeeklyManager.planByDate.
    { date: '2026-12-07', title: 'Duplicate entry', nodes: [] },
    { date: '2026-12-03', title: 'Thursday Conditioning', nodes: [ex('Bike', 'bk')] },
  ];

  const inThreeDays = nextScheduledWorkout(plan, '2026-11-30');
  assert.equal(inThreeDays?.date, '2026-12-03');
  assert.equal(inThreeDays?.daysAway, 3);
  assert.equal(inThreeDays?.relativeLabel, 'In 3 days');

  const nextWeek = nextScheduledWorkout(plan, '2026-12-03');
  assert.equal(nextWeek?.date, '2026-12-07');
  assert.equal(nextWeek?.title, 'Next Monday Lift');
  assert.equal(nextWeek?.daysAway, 4);
  assert.equal(nextWeek?.relativeLabel, 'In 4 days');

  // 7+ days away uses the readable date rather than "In 7 days".
  const weekAhead = nextScheduledWorkout(plan.filter((d) => d.date >= '2026-12-07'), '2026-11-30');
  assert.equal(weekAhead?.date, '2026-12-07');
  assert.equal(weekAhead?.daysAway, 7);
  assert.equal(weekAhead?.relativeLabel, 'Monday, Dec 7');

  // Viewing a future empty day (Dec 6) when today is Nov 30: Dec 7 is 7 days from today, NOT "Tomorrow".
  const fromFutureDay = nextScheduledWorkout(plan, '2026-12-06', '2026-11-30');
  assert.equal(fromFutureDay?.date, '2026-12-07');
  assert.equal(fromFutureDay?.daysAway, 1);
  assert.equal(fromFutureDay?.relativeLabel, 'Monday, Dec 7');

  // Viewing a past rest day (Nov 29) when today (Nov 30) has a workout: relativeLabel is "Today".
  const pastViewingToday = nextScheduledWorkout(
    [{ date: '2026-11-30', title: 'Today Session', nodes: [ex('Row', 'r1')] }],
    '2026-11-29',
    '2026-11-30',
  );
  assert.equal(pastViewingToday?.relativeLabel, 'Today');
});

test('recentUnfinishedWorkout returns most recent unfinished session within 6 days and ignores completed ones', () => {
  const plan: ProgramDay[] = [
    {
      date: '2026-11-23', // 7 days before Nov 30: outside the 6-day window.
      title: 'Too Old',
      nodes: [ex('Old Lift', 'old')],
    },
    {
      date: '2026-11-24', // 6 days before Nov 30: inside the 6-day window.
      title: 'Six Days Ago',
      nodes: [ex('Edge Lift', 'edge')],
    },
    {
      date: '2026-11-27', // 3 days before Nov 30: partially finished (1 of 2 trackable sections done; empty notes section ignored).
      title: 'Friday Lower',
      nodes: [
        group(1, [ex('Warmup', 'w1')], { title: 'Prep' }),
        group(1, [ex('Squat', 'sq1'), ex('RDL', 'rdl1')], { title: 'Strength' }),
        group(1, [], { title: 'Notes' }),
      ],
    },
    {
      date: '2026-11-29', // 1 day before Nov 30: fully completed.
      title: 'Sunday Recovery',
      nodes: [ex('Mobility', 'mob1')],
    },
    {
      date: '2026-11-30', // Same day as beforeDate: excluded.
      title: 'Today',
      nodes: [ex('Press', 'pr1')],
    },
    {
      date: '2026-12-01', // Future day: excluded.
      title: 'Tomorrow',
      nodes: [ex('Pull', 'pu1')],
    },
  ];

  // Nov 29 is completed, so Nov 27 is returned with 1 of 2 sections done.
  const catchUp = recentUnfinishedWorkout(
    plan,
    '2026-11-30',
    checkedFrom({
      '2026-11-29': ['mob1|1|'],
      '2026-11-27': ['w1|1|', 'sq1|1|'],
    }),
  );
  assert.deepEqual(catchUp, {
    date: '2026-11-27',
    title: 'Friday Lower',
    sectionsDone: 1,
    sectionsTotal: 2,
    exerciseCount: 3,
    daysAgo: 3,
    started: true,
    nextExercise: 'RDL',
    weekday: 'Friday',
    readableDate: 'Friday, Nov 27',
    dayLabel: 'Friday',
  });

  // Once Nov 27 is also fully ticked, falls back to the 6-day boundary (Nov 24).
  const atBoundary = recentUnfinishedWorkout(
    plan,
    '2026-11-30',
    checkedFrom({
      '2026-11-29': ['mob1|1|'],
      '2026-11-27': ['w1|1|', 'sq1|1|', 'rdl1|1|'],
    }),
  );
  assert.equal(atBoundary?.date, '2026-11-24');
  assert.equal(atBoundary?.daysAgo, 6);
  assert.equal(atBoundary?.sectionsDone, 0);
  assert.equal(atBoundary?.sectionsTotal, 1);
  assert.equal(atBoundary?.started, false);

  // Once Nov 24 is also ticked, Nov 23 (7 days ago) is NOT returned.
  const allCaughtUp = recentUnfinishedWorkout(
    plan,
    '2026-11-30',
    checkedFrom({
      '2026-11-29': ['mob1|1|'],
      '2026-11-27': ['w1|1|', 'sq1|1|', 'rdl1|1|'],
      '2026-11-24': ['edge|1|'],
    }),
  );
  assert.equal(allCaughtUp, null);
});

test('recentUnfinishedWorkout handles empty plan, multi-round/sided slots, and referenceDate labels', () => {
  assert.equal(recentUnfinishedWorkout([], '2026-11-30', () => false), null);
  assert.equal(recentUnfinishedWorkout([{ date: '2026-11-29', title: 'Empty', nodes: [] }], '2026-11-30', () => false), null);

  const sidedDay: ProgramDay = {
    date: '2026-11-29',
    title: 'Single Leg',
    nodes: [group(2, [ex('Split Squat', 'split')], { sideOrder: 'left-right', title: 'Legs' })],
  };

  // Missing round 2 right side -> still unfinished.
  const missingOneSide = recentUnfinishedWorkout(
    [sidedDay],
    '2026-11-30',
    checkedFrom({ '2026-11-29': ['split|1|left', 'split|1|right', 'split|2|left'] }),
  );
  assert.equal(missingOneSide?.date, '2026-11-29');
  assert.equal(missingOneSide?.dayLabel, 'yesterday');
  assert.equal(missingOneSide?.sectionsDone, 0);
  assert.equal(missingOneSide?.sectionsTotal, 1);
  assert.equal(missingOneSide?.started, true);

  // All 4 slots ticked -> completed, disappears.
  const allSidesDone = recentUnfinishedWorkout(
    [sidedDay],
    '2026-11-30',
    checkedFrom({ '2026-11-29': ['split|1|left', 'split|1|right', 'split|2|left', 'split|2|right'] }),
  );
  assert.equal(allSidesDone, null);

  // Viewing a past rest day (Nov 19) when today is Nov 30: Nov 18 gets a readable date, not "yesterday".
  const olderDay: ProgramDay = { date: '2026-11-18', title: 'Older Session', nodes: [ex('Row', 'r1')] };
  const fromPastRestDay = recentUnfinishedWorkout([olderDay], '2026-11-19', () => false, '2026-11-30');
  assert.equal(fromPastRestDay?.dayLabel, 'Wednesday, Nov 18');
});

test('RestDayView renders empty state, up-next card, catch-up card, and suppresses catch-up on future days', () => {
  const noop = () => {};
  const next = {
    date: '2026-12-01',
    title: 'Upper Body B',
    sectionCount: 2,
    exerciseNames: ['Band Pull-apart', 'Dead Bug'],
    exerciseCount: 5,
    daysAway: 1,
    weekday: 'Tuesday',
    readableDate: 'Tuesday, Dec 1',
    relativeLabel: 'Tomorrow',
  };
  const unfinished = {
    date: '2026-11-29',
    title: 'Lower Body A',
    sectionsDone: 1,
    sectionsTotal: 3,
    exerciseCount: 7,
    daysAgo: 1,
    started: true,
    nextExercise: 'RDL',
    weekday: 'Sunday',
    readableDate: 'Sunday, Nov 29',
    dayLabel: 'yesterday',
  };

  const render = (changes: Partial<Parameters<typeof RestDayView>[0]> = {}) => renderToStaticMarkup(
    <RestDayView isFuture={false} todayKey="2026-11-30" selectedDate="2026-11-30" nextWorkout={next} unfinishedWorkout={unfinished} onJumpToDate={noop} {...changes} />,
  );
  const empty = render({ nextWorkout: null, unfinishedWorkout: null });
  assert.match(empty, /No more workouts this week/);
  assert.match(empty, /View next week/);
  assert.match(empty, /Message coach/);
  assert.doesNotMatch(empty, /Resume|Up next/);

  const both = render();
  assert.match(both, /Up next · Tomorrow · Tuesday, Dec 1/);
  assert.match(both, /Upper Body B/);
  assert.match(both, /2 sections · 5 exercises/);
  assert.match(both, /Preview workout/);
  assert.match(both, /In progress · Sunday, Nov 29/);
  assert.match(both, /Lower Body A/);
  assert.match(both, /1 of 3 sections done/);
  assert.match(both, /Resume workout/);
  assert.ok(both.indexOf('Up next') < both.indexOf('In progress'));

  const untouched = render({ unfinishedWorkout: { ...unfinished, started: false, sectionsDone: 0 } });
  assert.match(untouched, /View Sunday/);
  assert.doesNotMatch(untouched, /Resume|Unfinished|In progress/);

  const future = render({ isFuture: true });
  assert.match(future, /Up next/);
  assert.doesNotMatch(future, /Resume|Previous workout|In progress/);

  const coachNote = { sessionId: 'client/session', date: '2026-11-28', text: 'Slow the lowering phase.' };
  const withNote = render({ coachNote });
  assert.match(withNote, /Slow the lowering phase/);
  assert.match(withNote, /href="\/dashboard\/sessions\?session=client%2Fsession"/);
  assert.ok(withNote.indexOf('Up next') < withNote.indexOf('Slow the lowering phase'));
  assert.doesNotMatch(render({ coachNote, selectedDate: '2026-11-20' }), /Read full recap/);

  const paused = render({ paused: true, coachNote });
  assert.match(paused, /View past workouts/);
  assert.match(paused, /Message coach/);
  assert.doesNotMatch(paused, /Resume|Up next|Preview|In progress|Read full recap/);
});
