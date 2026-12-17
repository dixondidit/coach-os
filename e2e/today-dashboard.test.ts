import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQueue, buildWeek, nextClientAction, deriveSessionSignals, describeProgramme, draftState, relativeTime, selectNewIntakes, weekStartOf,
  type TodayClient,
} from '../tools/coach-os/src/lib/todayDashboard';
import type { DayFacts } from '../tools/coach-os/src/lib/dayLedger';

const TODAY = '2026-10-15'; // a Thursday

function client(overrides: Partial<TodayClient> = {}): TodayClient {
  return {
    email: 'anna@example.com', name: 'Anna', status: 'active',
    week: buildWeek(TODAY), programme: { kind: 'ahead', through: '2026-10-18' },
    draft: null, sessions: { toReview: 0, processing: 0, failed: 0 },
    ...overrides,
  };
}

test('weeks start on Monday, including when today is Monday or Sunday', () => {
  assert.equal(weekStartOf('2026-10-15'), '2026-10-12');
  assert.equal(weekStartOf('2026-10-12'), '2026-10-12');
  assert.equal(weekStartOf('2026-10-18'), '2026-10-12');
});

test('the week board marks prescribed days, their state, drafts, today, and the past', () => {
  const facts = new Map<string, DayFacts>([
    ['2026-10-13', { state: 'recorded', title: 'Upper', planChanged: false }],
    ['2026-10-17', { state: 'some', title: '', planChanged: true }],
  ]);
  const week = buildWeek(TODAY, facts, new Set(['2026-10-14', '2026-10-17']));
  assert.deepEqual(week.map((day) => day.weekday), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
  assert.deepEqual(week.map((day) => day.state), ['rest', 'recorded', 'rest', 'rest', 'rest', 'some', 'rest']);
  assert.deepEqual(week.map((day) => day.title), ['', 'Upper', '', '', '', '', '']);
  assert.deepEqual(week.map((day) => day.planChanged), [false, false, false, false, false, true, false]);
  // A draft marks only a day with no published workout.
  assert.deepEqual(week.map((day) => day.draft), [false, false, true, false, false, false, false]);
  // `inWeek` picks another week.
  assert.equal(buildWeek(TODAY, facts, new Set(), '2026-10-20')[0]!.date, '2026-10-19');
  assert.deepEqual(week.map((day) => day.dayNumber), [12, 13, 14, 15, 16, 17, 18]);
  assert.deepEqual(week.map((day) => day.prescribed), [false, true, false, false, false, true, false]);
  assert.deepEqual(week.map((day) => day.isToday), [false, false, false, true, false, false, false]);
  assert.deepEqual(week.map((day) => day.isPast), [true, true, true, false, false, false, false]);
});

test('a client is stale when nothing is prescribed from today onward', () => {
  assert.deepEqual(describeProgramme(TODAY, null), { kind: 'stale', last: null });
  assert.deepEqual(describeProgramme(TODAY, '2026-10-14'), { kind: 'stale', last: '2026-10-14' });
  assert.deepEqual(describeProgramme(TODAY, TODAY), { kind: 'ends-today' });
  assert.deepEqual(describeProgramme(TODAY, '2026-10-24'), { kind: 'ahead', through: '2026-10-24' });
});

test('session signals follow the newest job, then the recap approval', () => {
  const summaries = [
    { id: 'approved', revision: 3, approvals: { recap: 3 } },
    { id: 'edited-after-approval', revision: 4, approvals: { recap: 3 } },
    { id: 'never-approved', revision: 1, approvals: { recap: null } },
    { id: 'retrying', revision: 1, approvals: { recap: null } },
    { id: 'broken', revision: 1, approvals: { recap: null } },
  ];
  const jobs = [
    { sessionId: 'retrying', state: 'failed', createdAt: 1 },
    { sessionId: 'retrying', state: 'transcribing', createdAt: 2 },
    { sessionId: 'broken', state: 'completed', createdAt: 1 },
    { sessionId: 'broken', state: 'conflict', createdAt: 2 },
    { sessionId: 'approved', state: 'completed', createdAt: 1 },
    { sessionId: 'gone', state: 'failed', createdAt: 1 },
  ];
  assert.deepEqual(deriveSessionSignals(summaries, jobs), { toReview: 2, processing: 1, failed: 1 });
});

test('a local draft reports its week, session count and workout dates, tolerating bad JSON', () => {
  assert.equal(draftState(undefined), null);
  assert.deepEqual(draftState({ weekStart: '2026-10-12', weekPlan: '[{"date":"2026-10-13","nodes":[{}]},{"date":"2026-10-15","nodes":[]},{"date":"2026-10-16"},null]', savedAt: 10 }), { weekStart: '2026-10-12', savedAt: 10, sessionCount: 4, dates: ['2026-10-13'] });
  assert.deepEqual(draftState({ weekStart: '2026-10-12', weekPlan: 'nope', savedAt: null }), { weekStart: '2026-10-12', savedAt: null, sessionCount: 0, dates: [] });
});

test('new intakes exclude people who are already clients and keep the newest first', () => {
  const rows = [
    { id: 1, name: 'Old Test', email: 'Coach@Example.com', status: 'new', createdAt: 100, data: '{"answers":{"primaryGoal":"Get strong"}}' },
    { id: 2, name: 'Jane', email: 'jane@example.com', status: 'new', createdAt: 200, data: '{"answers":{"primaryGoal":"  Run a 10k  "}}' },
    { id: 3, name: 'Handled', email: 'handled@example.com', status: 'converted', createdAt: 300, data: '{}' },
    { id: 4, name: 'Earlier', email: 'early@example.com', status: null, createdAt: 50, data: 'not json' },
  ];
  const intakes = selectNewIntakes(rows, new Set(['coach@example.com']), 5);
  assert.deepEqual(intakes.map((intake) => [intake.name, intake.goal]), [['Jane', 'Run a 10k'], ['Earlier', null]]);
  assert.equal(selectNewIntakes(rows, new Set(), 1).length, 1);
});

test('the queue orders failures, reviews, follow-ups, drafts, stale plans, then intakes, and ignores paused clients with no plan', () => {
  const now = Date.parse('2026-10-15T12:00:00');
  const queue = buildQueue([
    client({ name: 'Anna', email: 'anna@example.com', programme: { kind: 'stale', last: '2026-10-14' } }),
    client({ name: 'Bob', email: 'bob@example.com', sessions: { toReview: 1, processing: 1, failed: 0, tasks: [{ id: 'two', label: 'Dec 1 · Review', failed: false }] } }),
    client({ name: 'Pat', email: 'pat@example.com', status: 'paused', programme: { kind: 'stale', last: null } }),
    client({ name: 'Peter', email: 'peter@example.com', draft: { weekStart: '2026-10-12', savedAt: now / 1000 - 2 * 3600, sessionCount: 3, dates: [] }, sessions: { toReview: 0, processing: 0, failed: 1, tasks: [{ id: 'one', label: 'Dec 1 · Failed', failed: true }] } }),
  ], [{ id: 9, name: 'Jane', email: 'jane@example.com', createdAt: now / 1000 - 3 * 86400, goal: 'Run a 10k' }], now, [{ client: 'Bob', key: 'k1', title: 'Send plan', deadline: '2026-10-15' }]);
  const followUps = queue.splice(2, 1)[0]!;
  assert.deepEqual([followUps.kind, followUps.what, followUps.href], ['follow-ups', 'Send plan · Due Oct 15', '/follow-ups#task-k1']);
  assert.deepEqual(queue.map((item) => [item.kind, item.who]), [
    ['session-failed', 'Peter'], ['session-review', 'Bob'], ['draft-unpublished', 'Peter'], ['plan-stale', 'Anna'], ['intake-new', 'Jane'],
  ]);
  assert.equal(queue[0]!.href, '/builder/peter%40example.com?view=sessions&session=one');
  assert.equal(queue[1]!.what, 'Dec 1 · Review');
  assert.equal(queue[2]!.what, 'Unpublished draft for the week of Oct 12, saved 2h ago');
  assert.equal(queue[2]!.href, '/builder/peter%40example.com?view=build');
  assert.equal(queue[3]!.what, 'Nothing scheduled since Wed, Oct 14');
  assert.equal(queue[4]!.what, 'New intake 3 days ago: Run a 10k');
  assert.equal(queue[4]!.href, '/#add-client-9');
});

test('relative time reads naturally at each scale', () => {
  const now = Date.parse('2026-10-15T12:00:00');
  assert.equal(relativeTime(null, now), 'earlier');
  assert.equal(relativeTime(now / 1000 - 20, now), 'just now');
  assert.equal(relativeTime(now / 1000 - 5 * 60, now), '5 min ago');
  assert.equal(relativeTime(now / 1000 - 3 * 3600, now), '3h ago');
  assert.equal(relativeTime(now / 1000 - 26 * 3600, now), 'yesterday');
  assert.equal(relativeTime(now / 1000 - 4 * 86400, now), '4 days ago');
  assert.equal(relativeTime(now / 1000 - 21 * 86400, now), '3 weeks ago');
});

test('the roster gives review priority over drafts and prompts for programming only for active clients', () => {
  const next = (row: TodayClient) => nextClientAction(row, weekStartOf(TODAY));
  const ends = client({ programme: { kind: 'ends-today' } });
  const draft = { weekStart: TODAY, savedAt: null, sessionCount: 1, dates: [TODAY] };
  assert.equal(next(client()), null);
  assert.equal(next({ ...ends, status: 'paused' }), null);
  assert.deepEqual(next(ends), { label: 'Build next week', href: '/builder/anna%40example.com?view=build&date=2026-10-19' });
  assert.equal(next(client({ programme: { kind: 'stale', last: null } }))?.label, 'Plan workouts');
  assert.equal(next({ ...ends, draft })?.label, 'Open draft');
  assert.deepEqual(next({ ...ends, draft, sessions: { failed: 0, processing: 0, toReview: 1 } }),
    { label: 'Review sessions', href: '/builder/anna%40example.com?view=sessions' });
});

test('Today links to the failed session and warns two calendar days ahead, excluding paused plans', () => {
  const now = new Date(2026, 9, 15, 10).getTime();
  const plan = client({ programme: { kind: 'ahead', through: '2026-10-17' } });
  const queue = buildQueue([plan, { ...plan, status: 'paused' }], [], now, [], '2026-10-15');
  assert.equal(queue.length, 1);
  assert.match(queue[0]!.what, /2 days/);
  const sessions = deriveSessionSignals([{ id: 'first', title: 'Run', date: '2026-10-14', revision: 1, approvals: { recap: null } }], [{ sessionId: 'first', state: 'failed', createdAt: 1 }]);
  assert.match(buildQueue([{ ...plan, sessions }], [], now)[0]!.href, /session=first/);
});
