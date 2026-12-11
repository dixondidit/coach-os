import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Prescription, ProgramDay } from '../src/lib/programGroups';

// Today's week strip (#461) comes from the mirrored published plans and the
// work recorded on them, never from `history`. One temp coach.db for the file;
// the empty install lives in today-week-strip-empty.test.ts (the db is a
// singleton per process).

const ex = (name: string, occurrenceId: string): Prescription => ({
  kind: 'prescription', name, perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '', occurrenceId,
});

test('the strip reads published plans and recorded work, and survives broken rows', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const coachDir = fileURLToPath(new URL('../tools/coach-os/', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'today-strip-'));
  const dbPath = join(directory, 'coach.db');
  execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/upgrade-database.ts'], { cwd: coachDir, env: { ...process.env, COACH_OS_DB_PATH: dbPath }, stdio: 'ignore' });

  const saved = { dbPath: process.env.COACH_OS_DB_PATH, sessions: process.env.COACH_OS_SESSION_DATA_DIR, error: console.error };
  const restoreEnv = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  process.env.COACH_OS_DB_PATH = dbPath;
  process.env.COACH_OS_SESSION_DATA_DIR = join(directory, 'sessions');
  console.error = () => {};
  const { db } = await import('../tools/coach-os/src/db');
  const { loadTodayDashboard } = await import('../tools/coach-os/src/lib/todayDashboardLoader');
  const { addDays, weekStartOf } = await import('../tools/coach-os/src/lib/todayDashboard');
  const sqlite = db.$client;

  const now = new Date();
  // The loader names today in the coach's configured time zone.
  const today = (await import('../tools/coach-os/src/lib/dateKeys')).coachDay(now);
  const monday = weekStartOf(today);
  const [mon, tue, wed, thu, fri, sat] = [0, 1, 2, 3, 4, 5].map((offset) => addDays(monday, offset));
  const day = (date: string, title: string, nodes: Prescription[]): ProgramDay => ({ date, title, nodes });
  const at = '2030-01-02T18:00:00.000Z';
  const alexOf = async () => (await loadTodayDashboard(now)).clients.find((client) => client.email === 'alex@example.test')!;
  const stateOf = (week: Awaited<ReturnType<typeof alexOf>>['week']) => Object.fromEntries(week.map((cell) => [cell.date, cell.state]));

  try {
    sqlite.prepare('INSERT INTO clients (email, name, status) VALUES (?, ?, ?)').run('alex@example.test', 'Alex Example', 'active');
    sqlite.prepare('INSERT INTO clients (email, name, status) VALUES (?, ?, ?)').run('bob@example.test', 'Bob Example', 'active');
    sqlite.prepare('INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, 1)').run('Alex@Example.test', JSON.stringify({
      trainingPlan: [
        day(mon, 'Full', [ex('Row', 'row'), ex('Press', 'press')]),
        day(tue, 'Partial', [ex('Squat', 'squat'), ex('Lunge', 'lunge')]),
        day(wed, 'Untouched', [ex('Bike', 'bike')]),
        day(addDays(monday, 14), 'Later', [ex('Deadlift', 'dl')]),
      ],
    }));
    // Bob's plan is unreadable; Alex's strip must not care.
    sqlite.prepare('INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, 1)').run('bob@example.test', '{ not json');
    // Work was done on a day the history table knows about, with no published day.
    sqlite.prepare('INSERT INTO history (client_email, date) VALUES (?, ?)').run('alex@example.test', fri);
    sqlite.prepare('INSERT INTO local_drafts (client_email, week_start, week_plan) VALUES (?, ?, ?)').run('alex@example.test', monday, JSON.stringify([
      day(thu, 'Draft only', [ex('Curl', 'curl')]),
      day(wed, 'Draft over published', [ex('Bike', 'bike')]),
      day(sat, 'Draft with nothing', []),
    ]));
    sqlite.exec(`
      INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES
        ('alex@example.test', '${mon}', 'row', 1, '', 1, 'Row', '${at}'),
        ('alex@example.test', '${mon}', 'press', 1, '', 1, 'Press', '${at}'),
        ('alex@example.test', '${tue}', 'squat', 1, '', 1, 'Squat', '${at}'),
        ('alex@example.test', '${tue}', 'bird-dog', 1, '', 1, 'Bird Dog', '${at}');
    `);

    const alex = await alexOf();
    const states = stateOf(alex.week);
    // The strip comes from published plans: the history day is rest.
    assert.equal(states[fri!], 'rest');
    assert.equal(states[mon!], 'recorded');
    assert.equal(states[tue!], 'some');
    assert.equal(states[wed!], 'prescribed');
    assert.equal(alex.week.find((cell) => cell.date === tue)!.planChanged, true);
    assert.equal(alex.week.find((cell) => cell.date === mon)!.planChanged, false);
    assert.equal(alex.week.find((cell) => cell.date === mon)!.title, 'Full');
    assert.equal(alex.week.find((cell) => cell.date === wed)!.isPast, wed! < today);
    // A day later than this week is not in the strip.
    assert.equal(alex.week.length, 7);
    assert.equal(alex.programme.kind, 'ahead');
    assert.deepEqual(alex.programme, { kind: 'ahead', through: addDays(monday, 14) });

    // Drafts mark unpublished days only; a draft day with nothing in it is no draft.
    const draftFlags = Object.fromEntries(alex.week.map((cell) => [cell.date, cell.draft]));
    assert.equal(draftFlags[thu!], true);
    assert.equal(states[thu!], 'rest');
    assert.equal(draftFlags[wed!], false);
    assert.equal(draftFlags[sat!], false);

    // Bob's broken plan leaves him with an empty strip and no programme.
    const bob = (await loadTodayDashboard(now)).clients.find((client) => client.email === 'bob@example.test')!;
    assert.ok(bob.week.every((cell) => cell.state === 'rest'));
    assert.deepEqual(bob.programme, { kind: 'stale', last: null });
    assert.equal((await loadTodayDashboard(now)).recordedWorkKnown, true);

    // Valid JSON in an odd shape must not break everyone else's strip either.
    sqlite.prepare('INSERT INTO clients (email, name, status) VALUES (?, ?, ?)').run('odd@example.test', 'Odd Example', 'active');
    sqlite.prepare('INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, 1)').run('odd@example.test', JSON.stringify({ trainingPlan: ['oops', 5, null, { date: mon }] }));
    const withOdd = (await loadTodayDashboard(now)).clients.find((client) => client.email === 'alex@example.test')!;
    assert.equal(stateOf(withOdd.week)[mon!], 'recorded');
    assert.deepEqual(withOdd.programme, { kind: 'ahead', through: addDays(monday, 14) });
  } finally {
    console.error = saved.error;
    restoreEnv('COACH_OS_DB_PATH', saved.dbPath);
    restoreEnv('COACH_OS_SESSION_DATA_DIR', saved.sessions);
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
