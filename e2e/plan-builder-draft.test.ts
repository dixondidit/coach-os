// The pure draft, copy and template rules extracted from PlanBuilder (#506).
import { reviewPublication } from '../tools/coach-os/src/lib/planBuilderPublication';
import assert from 'node:assert/strict';
import test from 'node:test';
import { prescriptionLeaves } from '../src/lib/programGroups';
import type { ProgramDay } from '../tools/coach-os/src/lib/programGroups';
import {
  datesWithContent,
  dayFromTemplate,
  dayPasteStamps,
  destinationDays,
  draftSignature,
  initialStagedSessions,
  mergeDraftSessions,
  publishSessions,
  railPrescription,
  sessionHasContent,
  stageWeek,
  stampStaged,
  stampWeek,
  templateFromDay,
  weekDatesFrom,
  weekPasteStamps,
  weekSessionsFor,
} from '../tools/coach-os/src/lib/planBuilderDraft';

const prescription = (name: string, extra: Record<string, unknown> = {}) => ({
  kind: 'prescription' as const,
  name,
  perRound: [{ reps: '10', load: '', rpe: '' }],
  uniform: true,
  notes: '',
  occurrenceId: `occurrence:${name}`,
  ...extra,
});
const day = (date: string, title = 'Workout', names: string[] = ['Squat']): ProgramDay => ({
  date,
  title,
  nodes: names.length ? [{ kind: 'group', rounds: 1, title: 'Main', children: names.map((name) => prescription(name)) }] : [],
});
const empty = (date: string): ProgramDay => ({ date, title: 'Empty', nodes: [] });
const occurrences = (session: ProgramDay) => prescriptionLeaves(session).map(({ prescription: item }) => item.occurrenceId);

const week = weekDatesFrom('2026-11-30');

test('a week is the seven dates from its Monday', () => {
  assert.deepEqual(week, ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']);
});

test('a day has content only when its tree holds a prescription', () => {
  assert.equal(sessionHasContent(day('2026-11-30')), true);
  assert.equal(sessionHasContent(empty('2026-11-30')), false);
  assert.equal(sessionHasContent({ date: '2026-11-30', title: '', nodes: [{ kind: 'group', rounds: 1, title: 'Main', children: [] }] }), false);
});

test('the draft merges staged days under the week on screen, sorted by date', () => {
  const merged = mergeDraftSessions(
    { '2026-12-08': day('2026-12-08', 'Staged'), '2026-12-01': day('2026-12-01', 'Stale staged') },
    [day('2026-12-01', 'On screen'), day('2026-11-30', 'Monday')],
  );
  assert.deepEqual(merged.map(({ date, title }) => [date, title]), [
    ['2026-11-30', 'Monday'],
    ['2026-12-01', 'On screen'],
    ['2026-12-08', 'Staged'],
  ]);
  assert.notEqual(draftSignature(merged, '2026-11-30', ''), draftSignature(merged, '2026-11-30', 'notes'));
});

test('a saved shifted week stages only the draft days outside its nearest Monday week', () => {
  // A Sunday-start draft from before #351 opens on the Monday after it; its Sunday is staged.
  const plan = [day('2026-11-29', 'Sunday'), day('2026-11-30', 'Monday'), day('2026-12-07', 'Next Monday')];
  const staged = initialStagedSessions('2026-11-29', ['2026-11-29', '2026-11-30', '2026-12-07'], plan);
  assert.deepEqual(Object.keys(staged).sort(), ['2026-11-29', '2026-12-07']);
  assert.notEqual(staged['2026-11-29'], plan[0], 'staged sessions are copies');
  assert.deepEqual(initialStagedSessions(null, ['2026-12-07'], plan), {});
  assert.deepEqual(initialStagedSessions('2026-11-30', [], plan), {}, 'only dates the saved draft holds are staged');
});

test('a week reads staged, then published, then the load-time plan, then an empty default day', () => {
  const trainingPlan = [day('2026-11-30', 'Loaded'), day('2026-12-01', 'Loaded'), day('2026-12-02', 'Loaded')];
  const sessions = weekSessionsFor(week, {
    staged: { '2026-11-30': day('2026-11-30', 'Staged') },
    published: { '2026-11-30': day('2026-11-30', 'Published'), '2026-12-01': empty('2026-12-01') },
    trainingPlan,
  });
  assert.deepEqual(sessions.map((session) => session.title), ['Staged', 'Empty', 'Loaded', 'Thursday Workout', 'Friday Workout', 'Saturday Workout', 'Sunday Workout']);
  assert.notEqual(sessions[2], trainingPlan[2], 'editing never reaches the loaded plan');
});

test('a day this editor cleared and published no longer shows as holding a plan', () => {
  const dates = datesWithContent(
    [day('2026-11-30'), day('2026-12-01'), empty('2026-12-02')],
    { '2026-12-01': empty('2026-12-01'), '2026-12-03': day('2026-12-03') },
  );
  assert.deepEqual([...dates].sort(), ['2026-11-30', '2026-12-03']);
});

test('reuse destinations take the latest source: load, published, staged, then on screen', () => {
  const days = destinationDays(
    [day('2026-11-30', 'Loaded'), day('2026-12-01', 'Loaded'), day('2026-12-02', 'Loaded'), day('2026-12-03', 'Loaded')],
    { '2026-12-01': day('2026-12-01', 'Published'), '2026-12-02': day('2026-12-02', 'Published') },
    { '2026-12-02': day('2026-12-02', 'Staged'), '2026-12-03': day('2026-12-03', 'Staged') },
    [day('2026-12-03', 'On screen')],
  );
  assert.deepEqual(Object.fromEntries(Object.entries(days).map(([date, session]) => [date, session.title])), {
    '2026-11-30': 'Loaded',
    '2026-12-01': 'Published',
    '2026-12-02': 'Staged',
    '2026-12-03': 'On screen',
  });
});

test('a publication drops empty days and the workshop draft flag, and lifts flat drafts into trees', () => {
  const flagged: ProgramDay = { date: '2026-11-30', title: 'Draft', nodes: [{ kind: 'group', rounds: 1, title: 'Main', children: [prescription('Lunge', { draft: true })] }] };
  const flat = { date: '2026-12-01', title: 'Flat', sections: [{ title: 'Main', exercises: [{ name: 'Row', sets: '3', reps: '10' }] }] } as unknown as ProgramDay;
  const published = publishSessions([flagged, empty('2026-12-02'), flat]);
  assert.deepEqual(published.map((session) => session.date), ['2026-11-30', '2026-12-01']);
  assert.equal('draft' in prescriptionLeaves(published[0])[0].prescription, false);
  assert.deepEqual(prescriptionLeaves(published[1]).map(({ prescription: item }) => item.name), ['Row']);
});

test('pasting a day replaces dates on screen, stages dates off screen, and mints fresh occurrences per date', () => {
  const source = day('2026-11-30', 'Push');
  const stamped = dayPasteStamps(source, ['2026-12-02', '2026-12-09']);
  const onScreen = [day('2026-11-30', 'Push'), day('2026-12-02', 'Old Wednesday')];
  assert.deepEqual(stampWeek(onScreen, stamped).map((session) => session.title), ['Push', 'Push']);
  const staged = stampStaged({ '2026-12-02': day('2026-12-02', 'Stale staged'), '2026-12-20': day('2026-12-20', 'Kept') }, stamped, week);
  assert.deepEqual(Object.keys(staged).sort(), ['2026-12-09', '2026-12-20']);
  assert.equal(staged['2026-12-09'].date, '2026-12-09');
  const ids = [...stamped.values()].flatMap(occurrences);
  assert.equal(new Set([...ids, ...occurrences(source)]).size, ids.length + 1, 'every copy is a new occurrence');
});

test('pasting a week lands each day on the same weekday of every target week', () => {
  const sessions = week.map((date, i) => day(date, `Day ${i}`, i % 2 ? [] : ['Squat']));
  const stamped = weekPasteStamps(sessions, ['2026-12-07', '2026-12-21']);
  assert.equal(stamped.size, 14);
  assert.equal(stamped.get('2026-12-07')!.title, 'Day 0');
  assert.equal(stamped.get('2026-12-27')!.title, 'Day 6');
  assert.equal(stamped.get('2026-12-08')!.nodes.length, 0);
});

test('a template is the undated shape and lands on a date with fresh occurrences', () => {
  const source = day('2026-11-30', 'Lower');
  const stored = JSON.stringify(templateFromDay(source));
  assert.equal('date' in JSON.parse(stored), false);
  const applied = dayFromTemplate(stored, '2026-12-04');
  assert.equal(applied.date, '2026-12-04');
  assert.equal(applied.title, 'Lower');
  assert.notDeepEqual(occurrences(applied), occurrences(source));
  const legacy = dayFromTemplate(JSON.stringify({ title: 'Old', sections: [{ title: 'Main', exercises: [{ name: 'Row' }] }] }), '2026-12-04');
  assert.deepEqual(prescriptionLeaves(legacy).map(({ prescription: item }) => item.name), ['Row']);
  assert.throws(() => dayFromTemplate('not json', '2026-12-04'));
});

test('a Rail exercise becomes a uniform ten-rep prescription carrying its identity', () => {
  const pulled = railPrescription({ name: 'Goblet Squat', stableId: 'exercise:goblet', default_demo_url: null });
  assert.equal(pulled.name, 'Goblet Squat');
  assert.equal(pulled.exerciseStableId, 'exercise:goblet');
  assert.deepEqual(pulled.perRound, [{ reps: '10', load: '', rpe: '' }]);
  assert.equal(pulled.uniform, true);
});

test('publication review groups actual edits, removed dates and future additions without showing untouched days', () => {
  const original = [day('2026-12-01'), day('2026-12-02'), day('2026-12-03'), day('2026-12-04')];
  const edited = [day('2026-12-08'), day('2026-12-01', 'New title'), empty('2026-12-02'), day('2026-12-04')];
  assert.deepEqual(reviewPublication(edited, original).map(change => [change.date, change.kind]),
    [['2026-12-01', 'Edited'], ['2026-12-02', 'Removed'], ['2026-12-08', 'Added']]);
});

test('leaving a week stages its edits and a loaded draft, and nothing untouched', () => {
  const [mon, tue, wed, thu] = week;
  const trainingPlan = [day(mon, 'Published'), day(tue, 'Drafted'), day(wed, 'Published')];
  const sources = { published: {}, trainingPlan, draftDates: [tue], draftOriginals: [day(tue, 'Original')] };
  const shown = weekSessionsFor(week, { staged: {}, published: {}, trainingPlan });
  assert.deepEqual(Object.keys(stageWeek({}, shown, sources)), [tue], 'an unedited draft day would be missing from the next save');

  const edited = shown.map((session) => session.date === mon ? { ...session, title: 'Edited' } : session.date === wed ? empty(wed) : session);
  const staged = stageWeek({ '2026-12-20': day('2026-12-20', 'Kept') }, edited, sources);
  assert.deepEqual(Object.fromEntries(Object.entries(staged).map(([date, session]) => [date, session.title])), { [mon]: 'Edited', [tue]: 'Drafted', [wed]: 'Empty', '2026-12-20': 'Kept' });
  assert.notEqual(staged[mon], edited[0], 'staged sessions are copies');
  assert.deepEqual(weekSessionsFor(week, { staged, published: {}, trainingPlan }), edited, 'the week reopens as it was left');

  // Put back by hand: the stale staged copy must not return.
  assert.deepEqual(Object.keys(stageWeek({ [mon]: day(mon, 'Edited') }, shown, sources)), [tue]);
  // Reverting a drafted day to what the client has is itself an edit of the draft.
  const reverted = shown.map((session) => session.date === tue ? day(tue, 'Original') : session);
  assert.equal(stageWeek({}, reverted, sources)[tue].title, 'Original');
  // A published day reads as published, so it is not staged again.
  assert.deepEqual(stageWeek({}, [day(thu, 'Now live')], { ...sources, published: { [thu]: day(thu, 'Now live') } }), {});
});
