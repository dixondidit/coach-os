// #374: the client workspace names "today" by the coach's calendar
// (America/Chicago here), not UTC. At 8 pm Central the UTC date is already
// tomorrow, so a UTC "today" reported tomorrow's workout as already past.
// Synthetic SQLite and a fake Worker only.
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const coachDir = fileURLToPath(new URL('../tools/coach-os/', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'coach-local-today-'));
const dbPath = join(directory, 'coach.db');
const sessionDir = join(directory, 'session-data');
mkdirSync(sessionDir);
execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/upgrade-database.ts'], {
  cwd: coachDir, env: { ...process.env, COACH_OS_DB_PATH: dbPath }, stdio: 'ignore',
});
const prevCoachTimeZone = process.env.COACH_DEFAULT_TIME_ZONE;
process.env.COACH_DEFAULT_TIME_ZONE = 'America/Chicago';
process.env.COACH_OS_DB_PATH = dbPath;
process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.invalid';
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
const { db } = await import('../tools/coach-os/src/db');
const { loadClientWorkspace } = await import('../tools/coach-os/src/lib/clientWorkspaceLoader');

const EMAIL = 'evening@example.test';
// Wednesday 11 November 2026, 8 pm Central (CST, UTC-6): already Thursday in UTC.
const EVENING = new Date('2026-11-12T02:00:00Z');
const MORNING = new Date('2026-11-11T15:00:00Z');
const prescription = (date: string) => ({ kind: 'prescription', name: 'Back Squat', exerciseStableId: 'exercise:squat', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '', occurrenceId: `squat-${date}` });
const trainingPlan = ['2026-11-10', '2026-11-11', '2026-11-12'].map((date) => ({ date, title: `Workout ${date}`, nodes: [prescription(date)] }));
const plan = JSON.stringify({ name: 'Evening Client', email: EMAIL, trainingPlan });

test.before(() => {
  db.$client.exec(`
    INSERT INTO clients (email, name, status, joined_on, display_order, created_at, updated_at) VALUES ('${EMAIL}', 'Evening Client', 'active', '2026-10-01', 0, 1, 1);
    INSERT INTO exercises (id, name, tags, is_active) VALUES (1, 'Back Squat', '[]', 1);
    INSERT INTO exercise_identities (exercise_id, stable_id) VALUES (1, 'exercise:squat');
    INSERT INTO history (client_email, date, exercise_id, sets, reps) VALUES
      ('${EMAIL}', '2026-11-10', 1, '3', '8'), ('${EMAIL}', '2026-11-11', 1, '3', '8'), ('${EMAIL}', '2026-11-12', 1, '3', '8');
  `);
  db.$client.prepare('INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, 1)').run(EMAIL, plan);
});

test.after(() => {
  if (prevCoachTimeZone === undefined) delete process.env.COACH_DEFAULT_TIME_ZONE;
  else process.env.COACH_DEFAULT_TIME_ZONE = prevCoachTimeZone;
  mock.timers.reset();
  db.$client.close();
  rmSync(directory, { recursive: true, force: true });
});

async function workspaceAt(now: Date) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/admin/client-plan') return Response.json({ data: plan });
    if (url.pathname === '/api/admin/library/snapshot') return Response.json({ version: 'synthetic', exercises: [], vocabulary: [], resolutions: [], unresolvedPrescriptions: [] });
    throw new Error(`Unexpected transport ${url.href}`);
  };
  mock.timers.enable({ apis: ['Date'], now: now.getTime() });
  try { return await loadClientWorkspace(EMAIL); } finally { mock.timers.reset(); globalThis.fetch = originalFetch; }
}

test('at 8 pm Central the workspace offers only workouts before the Central date as past', async () => {
  const workspace = await workspaceAt(EVENING);
  assert.deepEqual(workspace.publishedWorkouts.map((workout: { date: string }) => workout.date), ['2026-11-10']);
  assert.deepEqual(workspace.publishedDates, ['2026-11-10', '2026-11-11', '2026-11-12']);
});

test('in the morning the workspace gives the same past workouts', async () => {
  const workspace = await workspaceAt(MORNING);
  assert.deepEqual(workspace.publishedWorkouts.map((workout: { date: string }) => workout.date), ['2026-11-10']);
});
