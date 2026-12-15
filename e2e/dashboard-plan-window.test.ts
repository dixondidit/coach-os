import assert from 'node:assert/strict';
import test from 'node:test';
import type { D1Database } from '@cloudflare/workers-types';
import { serializeProps } from 'astro/runtime/server/serialize.js';
import { loadDashboardDays, planDaysGet, planWindow, planWindows } from '../src/lib/dashboardPlanWindow';
import { addDays, isDateKey, weekStart, weekStarts, weekWindow } from '../src/lib/planWeeks';
import { daySlots, markKey } from '../src/lib/completionMarks';
import type { ProgramDay } from '../src/lib/programGroups';
import { LAST_TIME_LOOKBACK_DAYS, lastTimeFor, prescriptionAt, setsForDays, type LoggedSetRecord } from '../src/lib/loggedSets';

// The client dashboard loads its plan a few weeks at a time (issue #503).

const email = 'window-client@example.com';
const day = (date: string, title = `Workout ${date}`): ProgramDay => ({
  date, title, nodes: [{ kind: 'group', title: 'Main', rounds: 3, children: [
    { kind: 'prescription', occurrenceId: `occurrence:${date}:squat`, exerciseStableId: 'exercise-squat', name: 'Goblet Squat', perRound: [{ reps: '10', load: '25#', rpe: '' }], uniform: true, notes: '' },
  ] }],
});

type MarkRow = { workout_date: string; occurrence_key: string; round: number; side: string };

/** Answers the dashboard's reads: the client and plan, and Completion Marks by date; every other lookup is empty. */
function fakeDb(plan: ProgramDay[], marks: MarkRow[] = [], status = 'active', failing = '') {
  return {
    prepare(sql: string) {
      return {
        all: async () => ({ results: [] }),
        bind(...args: unknown[]) {
          return {
            first: async () => sql.includes('FROM clients') ? { email, name: 'Window Client', status }
              : sql.includes('FROM client_plans') ? { email, data: JSON.stringify({ name: 'Window Client', trainingPlan: plan }) }
              : null,
            all: async () => {
              if (failing && sql.includes(failing)) throw new Error(`${failing} is unreadable`);
              return { results: sql.includes('FROM workout_checks')
                ? marks.filter((mark) => mark.workout_date >= String(args[1]) && mark.workout_date <= String(args[2]))
                : [] };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

test('a window is the week holding the date and one week either side, Sunday to Saturday', () => {
  // 2026-12-01 is a Tuesday; its week starts Sunday 2026-11-29.
  assert.equal(weekStart('2026-12-01'), '2026-11-29');
  assert.equal(weekStart('2026-11-29'), '2026-11-29');
  assert.deepEqual(weekWindow('2026-12-01'), { from: '2026-11-22', to: '2026-12-12' });
  assert.deepEqual(weekStarts('2026-11-22', '2026-12-12'), ['2026-11-22', '2026-11-29', '2026-12-06']);
  // Across a year end and a leap day.
  assert.deepEqual(weekWindow('2027-01-01'), { from: '2026-12-20', to: '2027-01-09' });
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  for (const invalid of ['2026-02-30', '2026-1-05', '0000-01-01', '9999-12-25', '', null, 'today']) assert.equal(isDateKey(invalid), false, String(invalid));
});

test('planWindow keeps the days in range and the first workout after it, and nothing else', () => {
  const plan = [day('2026-10-05'), day('2026-11-23'), day('2026-12-12'), day('2027-01-20'), day('2026-12-30')];
  assert.deepEqual(planWindow(plan, '2026-11-22', '2026-12-12').map((entry) => entry.date), ['2026-11-23', '2026-12-12', '2026-12-30']);
  // No workout after the range: just the range.
  assert.deepEqual(planWindow(plan, '2027-01-10', '2027-01-30').map((entry) => entry.date), ['2027-01-20']);
});

test('planWindows joins today\'s window and a ?date= window, each day once, in date order', () => {
  const plan = [day('2026-12-02'), day('2026-09-09'), day('2026-10-05'), day('2026-12-14')];
  const days = planWindows(plan, [weekWindow('2026-12-01'), weekWindow('2026-09-09')]);
  assert.deepEqual(days.map((entry) => entry.date), ['2026-09-09', '2026-10-05', '2026-12-02', '2026-12-14']);
});

test('loadDashboardDays sends marks only for the days it shows, not the gap between windows', async () => {
  const days = [day('2026-09-09'), day('2026-12-02')];
  const marks: MarkRow[] = ['2026-09-09', '2026-10-20', '2026-12-02'].map((date) => ({ workout_date: date, occurrence_key: `occurrence:${date}:squat`, round: 1, side: '' }));
  const loaded = await loadDashboardDays(fakeDb(days, marks), email, days);
  assert.deepEqual(Object.keys(loaded.checks), ['2026-09-09', '2026-12-02']);
  assert.equal(loaded.progressFailed, false);
});

test('GET plan-days answers the window with its marks, and refuses what it cannot answer', async () => {
  const plan = [day('2026-09-07'), day('2026-09-09'), day('2026-10-05'), day('2026-12-02')];
  const marks: MarkRow[] = [
    { workout_date: '2026-09-07', occurrence_key: 'occurrence:2026-09-07:squat', round: 1, side: 'none' },
    { workout_date: '2026-12-02', occurrence_key: 'occurrence:2026-12-02:squat', round: 1, side: 'none' },
  ];
  const get = (query: string, db = fakeDb(plan, marks), user: { email?: string } | undefined = { email }) =>
    planDaysGet({ db, locals: { user }, url: new URL(`https://dashboard.test/api/feedback/plan-days?${query}`) });

  const response = await get('from=2026-08-30&to=2026-09-19');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  const body = await response.json() as { plan: ProgramDay[]; checks: Record<string, string[]>; loggedSets: LoggedSetRecord[] };
  // The two days in range, then the next workout after it for the rest-day bridge.
  assert.deepEqual(body.plan.map((entry) => entry.date), ['2026-09-07', '2026-09-09', '2026-10-05']);
  assert.deepEqual(body.checks, { '2026-09-07': ['occurrence:2026-09-07:squat|1|none'] });
  assert.deepEqual(body.loggedSets, []);

  assert.equal((await get('from=2026-08-30&to=2026-09-19', fakeDb(plan), {})).status, 401);
  assert.equal((await get('from=2026-09-19&to=2026-08-30')).status, 400);
  assert.equal((await get('from=2026-02-30&to=2026-03-02')).status, 400);
  assert.equal((await get('from=2026-01-01&to=2026-03-05')).status, 400, 'more than nine weeks at once');
  assert.equal((await get('from=2026-08-30&to=2026-09-19', fakeDb(plan, [], 'archived'))).status, 404);
  // A week loads once, so it never loads without the client's saved progress.
  assert.equal((await get('from=2026-08-30&to=2026-09-19', fakeDb(plan, marks, 'active', 'FROM workout_checks'))).status, 503);
  assert.equal((await get('from=2026-08-30&to=2026-09-19', fakeDb(plan, marks, 'active', 'FROM logged_sets'))).status, 503);
  const broken = { prepare() { throw new Error('D1 is down'); } } as unknown as D1Database;
  assert.equal((await get('from=2026-08-30&to=2026-09-19', broken)).status, 503);
});

/**
 * A representative client: Monday, Wednesday and Friday workouts for three
 * months either side of today, each four sections of two exercises with media
 * snapshots, a Guide Link and markers, every past set ticked and half logged.
 */
function multiMonthPlan(today: string) {
  const uuid = (index: number, prefix: string) => `${prefix}-${String(index).padStart(8, '0')}-4a5b-8c9d-${String(index * 7919).padStart(12, '0')}`;
  const exercises = Array.from({ length: 40 }, (_, index) => ({
    stableId: uuid(index, 'exer'),
    name: `Exercise ${index}`,
    media: Array.from({ length: index % 3 === 0 ? 2 : 1 }, (_, order) => ({
      exerciseMediaStableId: uuid(index * 10 + order, 'emed'), mediaAssetStableId: uuid(index * 10 + order, 'asst'),
      mediaType: order ? 'image' as const : 'video' as const, isPrimary: order === 0, displayOrder: order, caption: order ? 'Side view' : null,
      accessibilityDescription: 'A person demonstrates the exercise from the side with a neutral spine and a controlled tempo.',
      thumbnail: { mediaAssetStableId: uuid(index * 10 + order, 'thmb'), timeSeconds: null },
    })),
  }));
  const marker = { stableId: 'marker-tempo', label: 'Slow tempo', compactIdentity: { kind: 'text' as const, value: '3-1-1' }, shape: 'capsule' as const, color: 'teal' as const };
  const plan: ProgramDay[] = [];
  for (let offset = -91; offset <= 91; offset += 1) {
    const date = addDays(today, offset);
    if (![1, 3, 5].includes(new Date(`${date}T00:00:00Z`).getUTCDay())) continue;
    plan.push({ date, title: `Workout ${date}`, nodes: ['Warm-up', 'Strength A', 'Strength B', 'Finisher'].map((title, section) => ({
      kind: 'group' as const, title, rounds: 1, ...(section === 1 ? { notes: 'Rest as needed.', notesHtml: '<p>Rest as needed.</p>\n' } : {}),
      children: [{ kind: 'group' as const, rounds: 3, rest: '60s', children: [0, 1].map((child) => {
        const exercise = exercises[(plan.length * 3 + section * 2 + child) % exercises.length];
        return {
          kind: 'prescription' as const, occurrenceId: `occurrence:${uuid(plan.length * 100 + section * 2 + child, 'occr')}`,
          exerciseStableId: exercise.stableId, name: exercise.name, perRound: [{ reps: '10', load: '25#', rpe: '7', duration: '' }], uniform: true,
          notes: child ? '' : 'Keep ribs down and breathe out on the way up.', exerciseMedia: exercise.media,
          ...(child ? {} : { markers: [marker] }), ...(section === 1 ? { guides: [{ slug: 'squat', title: 'Squat mechanics', path: '/dashboard/guides/squat' }] } : {}),
        };
      }) }],
    })) });
  }
  const checks: Record<string, string[]> = {};
  const loggedSets: LoggedSetRecord[] = [];
  for (const entry of plan.filter((workout) => workout.date < today)) {
    const slots = daySlots(entry);
    checks[entry.date] = slots.map(markKey);
    for (const slot of slots.filter((_, index) => index % 2 === 0)) {
      const prescription = prescriptionAt(entry, slot.path);
      loggedSets.push({ date: entry.date, occurrence: slot.occurrence, round: slot.round, side: slot.side, weightLb: 25 + slot.round, reps: 10, holdSeconds: null, level: null, rpm: null, exerciseStableId: prescription?.exerciseStableId ?? null, exerciseName: slot.name });
    }
  }
  return { plan, checks, loggedSets };
}

/** How `/dashboard` hydrates the island; the serializer only reads it for error messages. */
const island: Parameters<typeof serializeProps>[1] = { displayName: 'WeeklyManager', hydrate: 'load', astroStaticSlot: true };

test('the dashboard renders with three weeks of a multi-month plan, not six months, and only the Logged Sets they need', async () => {
  const today = '2026-12-01';
  const everything = multiMonthPlan(today);
  // What /dashboard serialized before #503: every day within three months, with all their marks and sets.
  const before = serializeProps({ plan: everything.plan, checks: everything.checks, loggedSets: everything.loggedSets }, island);

  const loaded = weekWindow(today);
  const days = planWindows(everything.plan, [loaded]);
  const inWindow = new Set(days.map((entry) => entry.date));
  const after = serializeProps({
    plan: days,
    loaded: [loaded],
    checks: Object.fromEntries(Object.entries(everything.checks).filter(([date]) => inWindow.has(date))),
    // What loadLoggedSetsForPlan reads for these days, trimmed as loadDashboardDays trims it.
    loggedSets: setsForDays(everything.loggedSets.filter((set) => set.date >= addDays(days[0].date, -LAST_TIME_LOOKBACK_DAYS) && set.date <= days[days.length - 1].date), days),
  }, island);

  // Shape: the three weeks around today, plus the next workout after them.
  assert.deepEqual(days.map((entry) => entry.date), [
    '2026-11-23', '2026-11-25', '2026-11-27', '2026-11-30', '2026-12-02', '2026-12-04', '2026-12-07', '2026-12-09', '2026-12-11', '2026-12-14',
  ]);
  console.log(`WeeklyManager props on the fixture: ${before.length} bytes before, ${after.length} after (${Math.round(100 * after.length / before.length)}%)`);
  assert.ok(after.length < before.length / 5, `${after.length} should be under a fifth of ${before.length}`);
});

test('trimmed Logged Sets answer "last time" exactly as all of them do', () => {
  const today = '2026-12-01';
  const { plan, loggedSets } = multiMonthPlan(today);
  const loaded = weekWindow(today);
  const days = planWindow(plan, loaded.from, loaded.to);
  const trimmed = setsForDays(loggedSets, days);
  assert.ok(trimmed.length < loggedSets.length / 3, `${trimmed.length} of ${loggedSets.length}`);
  // Every set logged on the window's days is kept, for the days' own logs.
  const dates = new Set(days.map((entry) => entry.date));
  assert.deepEqual(trimmed.filter((set) => dates.has(set.date)), loggedSets.filter((set) => dates.has(set.date)));
  let compared = 0;
  let fromBefore = 0;
  for (const entry of days) {
    for (const leaf of entry.nodes.flatMap((node) => node.kind === 'group' ? node.children.flatMap((child) => child.kind === 'group' ? child.children : [child]) : [node])) {
      if (leaf.kind !== 'prescription') continue;
      const expected = lastTimeFor(loggedSets, leaf, entry.date);
      assert.deepEqual(lastTimeFor(trimmed, leaf, entry.date), expected, `${leaf.name} on ${entry.date}`);
      compared += 1;
      if (expected && expected.date < days[0].date) fromBefore += 1;
    }
  }
  assert.ok(compared > 50);
  // Most of the window's exercises were last done before it, so the trim had to keep those.
  assert.ok(fromBefore > 20, `${fromBefore} last times from before the window`);
});

test('"last time" looks a year back from each day, however many weeks are loaded', () => {
  const squat = { exerciseStableId: 'exercise-squat', name: 'Goblet Squat' };
  const logged = (date: string): LoggedSetRecord => ({ date, occurrence: `occurrence:${date}`, round: 1, side: '', weightLb: 40, reps: 10, holdSeconds: null, level: null, rpm: null, ...{ exerciseStableId: squat.exerciseStableId, exerciseName: squat.name } });
  const records = [logged('2026-03-04')];
  // 362 days before 2027-03-01: within the year. The old page showed it too, opened
  // on 2026-12-01 (three months back to 2026-09-01, then six months before that).
  assert.equal(lastTimeFor(records, squat, '2027-03-01')?.date, '2026-03-04');
  // 369 days before 2027-03-08: past the reach, even with the record loaded.
  assert.equal(lastTimeFor(records, squat, '2027-03-08'), null);
});

test('loadDashboardDays parses group notes server-side and keeps a failed lookup from failing the page', async () => {
  const noted: ProgramDay = { ...day('2026-12-02'), nodes: [{ kind: 'group', title: 'Main', rounds: 1, notes: '**Brace** first', children: [] }] };
  const failing = { prepare() { throw new Error('D1 is down'); } } as unknown as D1Database;
  const loaded = await loadDashboardDays(failing, email, [noted]);
  assert.deepEqual(loaded.checks, {});
  assert.deepEqual(loaded.loggedSets, []);
  assert.equal(loaded.progressFailed, true);
  // An empty plan reads no progress, so it has none to miss (issue #517).
  assert.equal((await loadDashboardDays(failing, email, [])).progressFailed, false);
  const [group] = loaded.plan[0].nodes;
  assert.ok(group.kind === 'group' && group.notesHtml?.includes('<strong>Brace</strong>'));
});
