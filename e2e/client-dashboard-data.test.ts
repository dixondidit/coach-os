import test from 'node:test';
import assert from 'node:assert/strict';
import { clientDashboardGet } from '../src/lib/clientDashboardRoute.ts';
import { resolveClientDashboardTarget } from '../src/lib/clientDashboardData.ts';

function dbFor(client: { email: string; status: string } | null = { email: 'Client@Example.com', status: 'active' }) {
  const queries: Array<{ sql: string; args: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          queries.push({ sql, args });
          return {
            async first() { return sql.includes('FROM clients') ? client : null; },
            async all() { return { results: sql.includes('client_resources') ? [{ id: 7, client_email: 'Client@Example.com', title: 'Plan', type: 'link', url: 'https://example.com', created_at: 1 }] : [] }; },
          };
        },
      };
    },
  };
  return { db: db as never, queries };
}

function failingResourceDb() {
  return {
    prepare(sql: string) {
      return { bind() { return {
        async first() { return sql.includes('FROM clients') ? { email: 'client@example.com', status: 'active' } : null; },
        async all() { throw new Error('database unavailable'); },
      }; } };
    },
  } as never;
}

const service = { sub: 'coach-os-service' };
const url = (email: string, resource: string) => new URL(`https://worker.example/api/admin/client-dashboard?email=${encodeURIComponent(email)}&resource=${encodeURIComponent(resource)}`);

test('dashboard data endpoint rejects browser identities before querying client data', async () => {
  const { db, queries } = dbFor();
  const response = await clientDashboardGet({ db, identity: { sub: 'coach-user', email: 'coach@example.com' }, serviceSub: service.sub, url: url('client@example.com', 'resources') });
  assert.equal(response.status, 401);
  assert.equal(queries.length, 0);
});

test('resource snapshot resolves the canonical client and returns private no-store data', async () => {
  const { db, queries } = dbFor();
  const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: url(' CLIENT@example.com ', 'resources') });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const payload = await response.json() as { clientEmail: string; resources: Array<{ id: number }> };
  assert.equal(payload.clientEmail, 'Client@Example.com');
  assert.deepEqual(payload.resources.map(item => item.id), [7]);
  assert.ok(queries.every(query => !query.args.some(value => typeof value === 'string' && value.toLowerCase() === 'other@example.com')));
});

test('unexpected projection errors return a private no-store server error', async () => {
  const response = await clientDashboardGet({ db: failingResourceDb(), identity: service, serviceSub: service.sub, url: url('client@example.com', 'resources') });
  assert.equal(response.status, 500);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { error: 'Client dashboard data could not be loaded' });
});

test('archived clients see an unavailable workout while unknown clients are denied', async () => {
  const { db: archivedDb } = dbFor({ email: 'client@example.com', status: 'archived' });
  const archived = await clientDashboardGet({ db: archivedDb, identity: service, serviceSub: service.sub, url: url('client@example.com', 'workout') });
  assert.equal(archived.status, 200);
  assert.equal((await archived.json() as { available: boolean }).available, false);

  const { db: missingDb } = dbFor(null);
  const missing = await clientDashboardGet({ db: missingDb, identity: service, serviceSub: service.sub, url: url('client@example.com', 'resources') });
  assert.equal(missing.status, 404);
});

// `failing` makes every query whose SQL matches it throw, as a D1 outage on that table would.
function workoutDb(checks: () => unknown[], plan: unknown[] = [], client: Record<string, unknown> = {}, failing: RegExp | null = null) {
  const queries: Array<{ sql: string; args: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return { bind(...args: unknown[]) {
        queries.push({ sql, args });
        if (failing?.test(sql)) throw new Error('database unavailable');
        return {
          async first() {
            if (sql.includes('FROM clients')) return { email: 'Client@Example.com', name: 'Client', status: 'active', ...client };
            if (sql.includes('FROM client_plans')) return { email: 'client@example.com', data: JSON.stringify({ trainingPlan: plan }) };
            return null;
          },
          async all() { return { results: sql.includes('workout_checks') ? checks() : [] }; },
        };
      } };
    },
  };
  return { db: db as never, queries };
}

test('the workout preview carries the client\'s saved Completion Marks for the days it shows', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const plan = [{ date: today, title: 'Today', nodes: [] }];
  const { db, queries } = workoutDb(() => [{ workout_date: today, occurrence_key: 'squat', round: 1, side: '' }, { workout_date: today, occurrence_key: 'split', round: 2, side: 'left' }], plan);
  const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: url('client@example.com', 'workout') });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as { checks: unknown }).checks, { [today]: ['squat|1|', 'split|2|left'] });
  const read = queries.find(query => query.sql.includes('workout_checks'));
  assert.deepEqual(read?.args, ['client@example.com', today, today]);
  assert.ok(queries.every(query => !/\b(INSERT|UPDATE|DELETE)\b/i.test(query.sql)));
});

test('the workout preview follows the client\'s Write workouts out round by round and Auto-start rest timer settings (issues #419, #485)', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const plan = [{ date: today, title: 'Today', nodes: [] }];
  const on = await clientDashboardGet({ db: workoutDb(() => [], plan, { on_for_client: 1, auto_rest_timer: 1 }).db, identity: service, serviceSub: service.sub, url: url('client@example.com', 'workout') });
  const onBody = await on.json() as { roundsWrittenOut: boolean; autoRestTimer: boolean };
  assert.equal(onBody.roundsWrittenOut, true);
  assert.equal(onBody.autoRestTimer, true);
  const off = await clientDashboardGet({ db: workoutDb(() => [], plan).db, identity: service, serviceSub: service.sub, url: url('client@example.com', 'workout') });
  const offBody = await off.json() as { roundsWrittenOut: boolean; autoRestTimer: boolean };
  assert.equal(offBody.roundsWrittenOut, false);
  assert.equal(offBody.autoRestTimer, false);
});

type WorkoutPayload = { available: boolean; paused: boolean; coachNote: unknown; checks: unknown; loggedSets: unknown; roundsWrittenOut: unknown; autoRestTimer: unknown; availability: unknown };
async function workoutPayload(db: never) {
  const original = console.error;
  console.error = () => {};
  try {
    const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: url('client@example.com', 'workout') });
    assert.equal(response.status, 200);
    return await response.json() as WorkoutPayload;
  } finally { console.error = original; }
}

test('a paused preview keeps history and omits coaching prompts', async () => {
  const { db, queries } = workoutDb(() => [], [], { status: 'paused' });
  const payload = await workoutPayload(db);
  assert.equal(payload.available, true);
  assert.equal(payload.paused, true);
  assert.equal(payload.coachNote, null);
  assert.ok(!queries.some(query => query.sql.includes('session_recap_publications')));
});

test('the workout read reports every lookup ok, empty results included (issue #458)', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const { db, queries } = workoutDb(() => [], [{ date: today, title: 'Today', nodes: [] }]);
  const payload = await workoutPayload(db);
  assert.deepEqual(payload.availability, { checks: 'ok', loggedSets: 'ok', roundsWrittenOut: 'ok', autoRestTimer: 'ok', runs: 'ok' });
  assert.deepEqual([payload.checks, payload.loggedSets, payload.roundsWrittenOut, payload.autoRestTimer], [{}, [], false, false]);
  // Empty because the tables answered with no rows, not because the lookups were skipped.
  for (const table of ['workout_checks', 'logged_sets', 'rounds_written_out', 'auto_rest_timer', 'client_runs']) assert.ok(queries.some(query => query.sql.includes(table)), table);
});

test('the workout preview still renders when Completion Marks cannot load, and says so while empty Logged Sets stay ok (issue #458)', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const { db, queries } = workoutDb(() => { throw new Error('database unavailable'); }, [{ date: today, title: 'Today', nodes: [] }]);
  const payload = await workoutPayload(db);
  assert.equal(payload.available, true);
  assert.deepEqual(payload.availability, { checks: 'unavailable', loggedSets: 'ok', roundsWrittenOut: 'ok', autoRestTimer: 'ok', runs: 'ok' });
  assert.deepEqual([payload.checks, payload.loggedSets], [{}, []]);
  assert.ok(queries.some(query => query.sql.includes('logged_sets')));
});

test('failed Logged Sets, rounds-written-out, and auto-rest-timer lookups are each unavailable with their fallbacks (issues #458, #485)', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const plan = [{ date: today, title: 'Today', nodes: [] }];
  const sets = await workoutPayload(workoutDb(() => [], plan, {}, /logged_sets/).db);
  assert.deepEqual(sets.availability, { checks: 'ok', loggedSets: 'unavailable', roundsWrittenOut: 'ok', autoRestTimer: 'ok', runs: 'ok' });
  assert.deepEqual(sets.loggedSets, []);
  // The client has the setting on, so `false` here is the fallback and not their answer.
  const rounds = await workoutPayload(workoutDb(() => [], plan, { on_for_client: 1 }, /rounds_written_out/).db);
  assert.deepEqual(rounds.availability, { checks: 'ok', loggedSets: 'ok', roundsWrittenOut: 'unavailable', autoRestTimer: 'ok', runs: 'ok' });
  assert.equal(rounds.roundsWrittenOut, false);
  const rest = await workoutPayload(workoutDb(() => [], plan, { auto_rest_timer: 1 }, /auto_rest_timer/).db);
  assert.deepEqual(rest.availability, { checks: 'ok', loggedSets: 'ok', roundsWrittenOut: 'ok', autoRestTimer: 'unavailable', runs: 'ok' });
  assert.equal(rest.autoRestTimer, false);
});

test('communication snapshot uses the client projection without write-capable D1 methods', async () => {
  const { db, queries } = dbFor();
  const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: url('client@example.com', 'communication') });
  assert.equal(response.status, 200);
  const payload = await response.json() as { clientEmail: string; conversations: unknown[]; brief?: unknown };
  assert.equal(payload.clientEmail, 'Client@Example.com');
  assert.deepEqual(payload.conversations, []);
  assert.equal('brief' in payload, false);
  assert.ok(queries.some(query => query.sql.includes('projected_conversations')));
  assert.ok(queries.every(query => !/\b(INSERT|UPDATE|DELETE)\b/i.test(query.sql)));
});

test('activity returns the client\'s latest visit and every visit, read-only and case-insensitive (#343)', async () => {
  const queries: Array<{ sql: string; args: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return { bind(...args: unknown[]) {
        queries.push({ sql, args });
        return {
          async first() {
            return sql.includes('FROM clients') ? { email: 'Client@Example.com', status: 'active' } : null;
          },
          async all() { return { results: sql.includes('client_activity') ? [{ id: 9, path: '/dashboard', created_at: 1_762_700_000 }, { id: 8, path: '/dashboard/library', created_at: 1_762_690_000 }] : [] }; },
        };
      } };
    },
  };
  const response = await clientDashboardGet({ db: db as never, identity: service, serviceSub: service.sub, url: url('client@example.com', 'activity') });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), {
    clientEmail: 'Client@Example.com',
    latestVisitAt: 1_762_700_000,
    visits: [{ id: 9, path: '/dashboard', createdAt: 1_762_700_000 }, { id: 8, path: '/dashboard/library', createdAt: 1_762_690_000 }],
  });
  const reads = queries.filter(query => query.sql.includes('client_activity'));
  assert.equal(reads.length, 1);
  assert.match(reads[0].sql, /lower\(client_email\) = lower\(\?\)/);
  assert.doesNotMatch(reads[0].sql, /\bLIMIT\b/i, 'the history is the full history');
  assert.deepEqual(reads[0].args, ['Client@Example.com']);
  assert.ok(queries.every(query => !/\b(INSERT|UPDATE|DELETE)\b/i.test(query.sql)));
});

test('activity summary reads just the latest visit and the unread count, without writes', async () => {
  const { db, queries } = dbFor();
  const summary = url('client@example.com', 'activity');
  summary.searchParams.set('summary', '1');
  const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: summary });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { clientEmail: 'Client@Example.com', latestVisitAt: null, visits: [], unread: 0 });
  assert.ok(queries.some(query => query.sql.includes('max(created_at) AS latest')));
  assert.ok(queries.some(query => query.sql.includes('COUNT(*) AS unread')));
  assert.ok(queries.every(query => !/INSERT|UPDATE |DELETE |SELECT id, path/i.test(query.sql)));
});

test('Today inbox resolves the client without reading visits or changing read receipts', async () => {
  const { db, queries } = dbFor();
  const summary = url('client@example.com', 'activity');
  summary.searchParams.set('summary', 'inbox');
  const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: summary });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { clientEmail: 'Client@Example.com', threads: [] });
  assert.deepEqual(queries.find(query => query.sql.includes('client_message_videos'))?.args,
    ['Client@Example.com', 'Client@Example.com']);
  assert.ok(queries.every(query => !/INSERT|UPDATE |DELETE |client_activity/i.test(query.sql)));
});

test('activity is refused to browser identities and reads no visits for them', async () => {
  const { db, queries } = dbFor();
  const response = await clientDashboardGet({ db, identity: { sub: 'coach-user', email: 'coach@example.com' }, serviceSub: service.sub, url: url('client@example.com', 'activity') });
  assert.equal(response.status, 401);
  assert.equal(queries.length, 0);
});

test('a client with no visits gets an empty history, not an error', async () => {
  const { db } = dbFor();
  const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: url('client@example.com', 'activity') });
  assert.equal(response.status, 200);
  const payload = await response.json() as { latestVisitAt: unknown; visits: unknown[] };
  assert.equal(payload.latestVisitAt, null);
  assert.deepEqual(payload.visits, []);
});

// Issue #371: a D1 failure is an error, never a 404.

/** A database whose reads matching `failing` throw (or return `plan` for client_plans). */
function brokenDb(failing: RegExp | null, plan: string | null = null) {
  return {
    prepare(sql: string) {
      return { bind() { return {
        async first() {
          if (failing?.test(sql)) throw new Error('D1_ERROR: storage operation exceeded timeout');
          if (sql.includes('FROM clients')) return { email: 'client@example.com', name: 'Client', status: 'active' };
          if (sql.includes('FROM client_plans')) return plan === null ? null : { email: 'client@example.com', data: plan };
          return null;
        },
        async all() { return { results: [] }; },
      }; } };
    },
  } as never;
}

test('a failed registry or plan read, or an unreadable plan, is an error', async () => {
  const original = console.error;
  console.error = () => {};
  try {
    for (const db of [brokenDb(/FROM clients/), brokenDb(/FROM client_plans/), brokenDb(null, '{not json')]) {
      await assert.rejects(resolveClientDashboardTarget(db, 'client@example.com'));
      const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: url('client@example.com', 'workout') });
      assert.equal(response.status, 500);
    }
  } finally {
    console.error = original;
  }
});

test('a client with a D1 plan gets that plan, and a registered client without one gets no workout', async () => {
  const target = await resolveClientDashboardTarget(brokenDb(null, JSON.stringify({ name: 'Old', trainingPlan: [{ date: '2026-11-09', title: 'Lower', nodes: [] }] })), ' Client@Example.com ');
  assert.deepEqual(target, { exists: true, archived: false, paused: false, email: 'client@example.com', clientData: { name: 'Client', trainingPlan: [{ date: '2026-11-09', title: 'Lower', nodes: [] }] } });
  assert.deepEqual(await resolveClientDashboardTarget(brokenDb(null), 'client@example.com'), { exists: true, archived: false, email: 'client@example.com', clientData: null });
});

test('progress reads only the canonical client\'s marks and sets, for the preview, and writes nothing (#466)', async () => {
  const { db, queries } = dbFor();
  const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: url(' CLIENT@example.com ', 'progress') });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const payload = await response.json() as { clientEmail: string; summary: { workouts: number; moments: unknown[] } };
  assert.equal(payload.clientEmail, 'Client@Example.com');
  assert.deepEqual([payload.summary.workouts, payload.summary.moments], [0, []]);
  const reads = queries.filter(query => /workout_checks|logged_sets/.test(query.sql));
  assert.equal(reads.length, 2);
  assert.ok(reads.every(query => query.args.length === 1 && query.args[0] === 'client@example.com'));
  assert.ok(queries.every(query => !/\b(INSERT|UPDATE|DELETE)\b|client_activity/i.test(query.sql)));
});

test('an archived client\'s preview has no progress, as their own page has none (#466)', async () => {
  const { db, queries } = dbFor({ email: 'client@example.com', status: 'archived' });
  const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: url('client@example.com', 'progress') });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { summary: unknown }).summary, null);
  assert.ok(queries.every(query => !/workout_checks|logged_sets/.test(query.sql)));
});

test('the preview reads one Progress exercise\'s days by key, and nothing for an archived client (#524 L9)', async () => {
  const exerciseUrl = (exercise: string | null, email = 'client@example.com') => {
    const target = url(email, 'feedback/progress-exercise');
    if (exercise !== null) target.searchParams.set('exercise', exercise);
    return target;
  };
  const row = { workout_date: '2026-11-16', occurrence_key: 'row', round: 1, side: '', weight_lb: 150, reps: 10, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' };
  const loggedDb = (status: string) => ({ prepare(sql: string) { return { bind() { return {
    async first() { return sql.includes('FROM clients') ? { email: 'client@example.com', status } : null; },
    async all() { return { results: sql.includes('logged_sets') ? [row] : [] }; },
  }; } }; } }) as never;
  const get = (target: URL, db = loggedDb('active')) => clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: target });

  const response = await get(exerciseUrl('id:ex-row'));
  assert.equal(response.status, 200);
  const payload = await response.json() as { clientEmail: string; exercise: { key: string; sessions: unknown[] } };
  assert.deepEqual([payload.clientEmail, payload.exercise.key, payload.exercise.sessions.length], ['client@example.com', 'id:ex-row', 1]);
  assert.equal((await get(exerciseUrl(null))).status, 400);
  assert.equal((await get(exerciseUrl('ex-row'))).status, 400);
  const missing = await get(exerciseUrl('id:ex-squat'));
  assert.deepEqual([missing.status, await missing.json()], [404, { error: 'Exercise not found' }]);
  assert.equal((await get(exerciseUrl('id:ex-row'), loggedDb('archived'))).status, 404);

  // The preview's summary carries only the exercise index, as the client's own page does; days come from the read above.
  const summary = await (await get(url('client@example.com', 'progress'))).json() as { summary: { exercises: Array<Record<string, unknown>> } };
  assert.deepEqual(
    summary.summary.exercises.map((exercise) => Object.keys(exercise).sort()),
    [['bestLabel', 'key', 'lastLoggedDate', 'loggedDays', 'name']],
  );
});

// Issue #521: the Cockpit's week read takes its dates from the request, never from the days still in the plan.

const weekUrl = (from: string | null, to: string | null) => {
  const target = url('client@example.com', 'week-ledger');
  if (from !== null) target.searchParams.set('from', from);
  if (to !== null) target.searchParams.set('to', to);
  return target;
};

/** A client whose plan is `plan`, with one tick and one logged set on 2030-01-09; reads matching `failing` throw. */
function ledgerDb(plan: unknown[], failing: RegExp | null = null) {
  const queries: Array<{ sql: string; args: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return { bind(...args: unknown[]) {
        queries.push({ sql, args });
        if (failing?.test(sql)) throw new Error('database unavailable');
        return {
          async first() {
            if (sql.includes('FROM clients')) return { email: 'Client@Example.com', name: 'Client', status: 'active', on_for_client: 1 };
            if (sql.includes('FROM client_plans')) return { email: 'client@example.com', data: JSON.stringify({ trainingPlan: plan }) };
            return null;
          },
          async all() {
            if (sql.includes('workout_checks')) return { results: [{ workout_date: '2030-01-09', occurrence_key: 'squat', round: 1, side: '' }] };
            if (sql.includes('logged_sets')) return { results: [{ workout_date: '2030-01-09', occurrence_key: 'squat', round: 1, side: '', weight_lb: 95, reps: 5, hold_seconds: null, level: null, exercise_stable_id: null, exercise_name: 'Squat' }] };
            return { results: [] };
          },
        };
      } };
    },
  };
  return { db: db as never, queries };
}

type WeekLedgerPayload = { clientEmail: string; from: string; to: string; plan: Array<{ date: string }>; checks: Record<string, string[]>; loggedSets: Array<{ date: string; weightLb: number }>; roundsWrittenOut: boolean; availability: Record<string, string> };
async function weekLedger(db: never, from = '2030-01-07', to = '2030-01-13') {
  const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: weekUrl(from, to) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  return await response.json() as WeekLedgerPayload;
}

test('the week ledger reads marks and sets on the requested dates after the latest workout was removed from the plan', async () => {
  // The plan still has Monday; Wednesday's workout, which the client did, was removed.
  const { db, queries } = ledgerDb([{ date: '2029-12-30', title: 'Old', nodes: [] }, { date: '2030-01-07', title: 'Monday', nodes: [] }]);
  const payload = await weekLedger(db);
  assert.equal(payload.clientEmail, 'Client@Example.com');
  assert.deepEqual(payload.plan.map(day => day.date), ['2030-01-07']);
  assert.deepEqual(payload.checks, { '2030-01-09': ['squat|1|'] });
  assert.deepEqual(payload.loggedSets.map(set => [set.date, set.weightLb]), [['2030-01-09', 95]]);
  assert.equal(payload.roundsWrittenOut, true);
  assert.deepEqual(payload.availability, { checks: 'ok', loggedSets: 'ok', roundsWrittenOut: 'ok', runs: 'ok', videos: 'ok' });
  // Both reads are bounded by the requested week, not by Monday, and nothing is written.
  for (const table of ['workout_checks', 'logged_sets']) {
    assert.deepEqual(queries.find(query => query.sql.includes(table))?.args, ['client@example.com', '2030-01-07', '2030-01-13'], table);
  }
  assert.ok(queries.every(query => !/\b(INSERT|UPDATE|DELETE)\b/i.test(query.sql)));
});

test('the week ledger still reads recorded work when the only published workout was removed', async () => {
  const payload = await weekLedger(ledgerDb([]).db);
  assert.deepEqual(payload.plan, []);
  assert.deepEqual(payload.checks, { '2030-01-09': ['squat|1|'] });
  assert.equal(payload.loggedSets.length, 1);
});

test('the week ledger marks each failed lookup unavailable on its own', async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const payload = await weekLedger(ledgerDb([], /logged_sets/).db);
    assert.deepEqual(payload.availability, { checks: 'ok', loggedSets: 'unavailable', roundsWrittenOut: 'ok', runs: 'ok', videos: 'ok' });
    assert.deepEqual(payload.loggedSets, []);
    assert.deepEqual(payload.checks, { '2030-01-09': ['squat|1|'] });
  } finally { console.error = original; }
});

test('the week ledger refuses a missing, reversed or over-long range, and browser identities, before reading anything', async () => {
  for (const [from, to] of [[null, '2030-01-13'], ['2030-01-07', null], ['2030-01-13', '2030-01-07'], ['2030-01-01', '2030-02-01'], ['2030-02-30', '2030-03-01'], ['tomorrow', '2030-01-13']] as const) {
    const { db, queries } = ledgerDb([]);
    const response = await clientDashboardGet({ db, identity: service, serviceSub: service.sub, url: weekUrl(from, to) });
    assert.equal(response.status, 400, `${from}..${to}`);
    assert.equal(queries.length, 0);
  }
  // A month is the widest range.
  assert.equal((await weekLedger(ledgerDb([]).db, '2030-01-01', '2030-01-31')).to, '2030-01-31');
  const { db, queries } = ledgerDb([]);
  const browser = await clientDashboardGet({ db, identity: { sub: 'coach-user', email: 'coach@example.com' }, serviceSub: service.sub, url: weekUrl('2030-01-07', '2030-01-13') });
  assert.equal(browser.status, 401);
  assert.equal(queries.length, 0);
});

test('preview progress and exercise-detail agree on defaultTimeZone when process.env and client time_zone are unset', async (t) => {
  const prevTz = process.env.COACH_DEFAULT_TIME_ZONE;
  delete process.env.COACH_DEFAULT_TIME_ZONE;
  t.after(() => {
    if (prevTz === undefined) delete process.env.COACH_DEFAULT_TIME_ZONE;
    else process.env.COACH_DEFAULT_TIME_ZONE = prevTz;
  });

  const logged = [
    { workout_date: '2026-11-16', occurrence_key: 'row', round: 1, side: '', weight_lb: 150, reps: 10, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
    { workout_date: '2026-11-27', occurrence_key: 'row', round: 1, side: '', weight_lb: 165, reps: 8, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
  ];
  const db = {
    prepare(sql: string) {
      return {
        bind() {
          return {
            async first() { return sql.includes('FROM clients') ? { email: 'client@example.com', status: 'active', time_zone: null } : null; },
            async all() { return { results: sql.includes('logged_sets') ? logged : [] }; },
          };
        },
      };
    },
  } as never;

  const now = new Date('2026-11-27T01:00:00Z');
  const summaryResponse = await clientDashboardGet({
    db,
    identity: service,
    serviceSub: service.sub,
    url: url('client@example.com', 'progress'),
    now,
    defaultTimeZone: 'America/Chicago',
  });
  assert.equal(summaryResponse.status, 200);
  const summaryPayload = await summaryResponse.json() as {
    summary: { today: string; exercises: Array<{ lastLoggedDate: string | null }> };
  };
  assert.equal(summaryPayload.summary.today, '2026-11-26');
  assert.equal(summaryPayload.summary.exercises[0]?.lastLoggedDate, '2026-11-16');

  const exerciseUrl = url('client@example.com', 'feedback/progress-exercise');
  exerciseUrl.searchParams.set('exercise', 'id:ex-row');
  const exerciseResponse = await clientDashboardGet({
    db,
    identity: service,
    serviceSub: service.sub,
    url: exerciseUrl,
    now,
    defaultTimeZone: 'America/Chicago',
  });
  assert.equal(exerciseResponse.status, 200);
  const exercisePayload = await exerciseResponse.json() as {
    exercise: { sessions: Array<{ date: string }> };
  };
  assert.deepEqual(exercisePayload.exercise.sessions.map((session) => session.date), ['2026-11-16']);
});
