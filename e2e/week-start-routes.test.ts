// #351 at the Coach OS boundary: a draft or publication for a week that does not
// start on Monday is refused, and a draft saved shifted before #351 is still the
// draft a publication of the week Build opened it on consumes. Synthetic SQLite
// and a closed fake Worker transport only, as in the audit P2-07 tests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLAN_PUBLICATION_PRECONDITION } from '../src/lib/planPublication';

const directory = mkdtempSync(join(tmpdir(), 'week-start-routes-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.invalid';
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
delete process.env.CLOUDFLARE_ACCOUNT_ID;
delete process.env.CLOUDFLARE_API_TOKEN;
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
local.exec("INSERT INTO exercises(id,name) VALUES(1,'Synthetic Squat'); INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:synthetic')");
const { POST: saveDraft } = await import('../tools/coach-os/src/pages/api/draft');
const { POST: publish } = await import('../tools/coach-os/src/pages/api/publish');
const { db } = await import('../tools/coach-os/src/db');
test.after(() => { db.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const email = 'week-start@example.test';
const MONDAY = '2026-11-09';
const day = (date: string, title = 'Workout') => ({ date, title, nodes: [{ kind: 'prescription' as const, name: 'Synthetic Squat', exerciseStableId: 'exercise:synthetic', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' }] });
const request = (body: unknown) => ({ request: new Request('https://coach.invalid/api', { method: 'POST', body: JSON.stringify(body) }) }) as any;
const draftRow = () => local.prepare('SELECT * FROM local_drafts WHERE client_email = ?').get(email) as Record<string, unknown> | undefined;

let remote: string | null = null;
let transportCalls = 0;
async function withWorker<T>(run: () => T | Promise<T>): Promise<Awaited<T>> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    transportCalls += 1;
    const url = new URL(String(input));
    if (url.pathname === '/api/admin/client-plan') return Response.json({ data: remote, publicationPrecondition: PLAN_PUBLICATION_PRECONDITION });
    if (url.pathname === '/api/admin/library/snapshot') return Response.json({ version: 'synthetic', exercises: [], vocabulary: [], resolutions: [], unresolvedPrescriptions: [] });
    if (url.pathname === '/api/admin/save-plan') {
      const body = JSON.parse(String(init?.body));
      if (body.expectedData !== remote) return Response.json({ error: 'conflict' }, { status: 409 });
      remote = body.data;
      return Response.json({ success: true });
    }
    throw new Error(`Unexpected transport ${url.href}`);
  };
  try { return await run() as Awaited<T>; } finally { globalThis.fetch = originalFetch; }
}

function reset() {
  remote = JSON.stringify({ name: 'Synthetic Client', email, joined: '2026-10-01', trainingPlan: [] });
  transportCalls = 0;
  local.exec('DELETE FROM local_drafts; DELETE FROM history');
}

// Tuesday (the evening bug), Sunday (the March change), not a date, a bad calendar date.
const SHIFTED = ['2026-11-10', '2026-11-08', 'next monday', '2026-02-30', 20261109];

test('the draft route refuses a weekStart that is not a Monday and stores nothing', async () => {
  for (const weekStart of SHIFTED) {
    reset();
    const response = await saveDraft(request({ email, weekStart, weekPlan: [day('2026-11-10')] }));
    assert.equal(response.status, 400, String(weekStart));
    assert.match((await response.json()).error, /Monday/);
    assert.equal(draftRow(), undefined, String(weekStart));
  }
  reset();
  const saved = await saveDraft(request({ email, weekStart: MONDAY, weekPlan: [day('2026-11-10')] }));
  assert.equal(saved.status, 200, await saved.text());
  assert.equal(draftRow()!.week_start, MONDAY);
});

test('the publish route refuses a weekStart that is not a Monday before reaching the Worker', async () => {
  for (const weekStart of SHIFTED) {
    reset();
    const response = await withWorker(() => publish(request({ email, weekStart, trainingPlan: [day('2026-11-10')] })));
    assert.equal(response.status, 400, String(weekStart));
    assert.match((await response.json()).error, /Monday/);
    assert.equal(transportCalls, 0, `${weekStart} reached the Worker`);
    assert.deepEqual(JSON.parse(remote!).trainingPlan, []);
  }
});

test('the publish route still accepts a Monday weekStart, or none', async () => {
  for (const weekStart of [MONDAY, undefined, null]) {
    reset();
    const response = await withWorker(() => publish(request({ email, weekStart, trainingPlan: [day('2026-11-10')] })));
    assert.equal(response.status, 200, `${weekStart}: ${await response.clone().text()}`);
    assert.deepEqual(JSON.parse(remote!).trainingPlan.map((item: { date: string }) => item.date), ['2026-11-10']);
  }
});

test('publishing the Monday week consumes the draft it was opened from, even one saved shifted before #351', async () => {
  reset();
  // A Tuesday-based draft from the evening bug: Tue 10 Nov to Mon 16 Nov.
  local.prepare('INSERT INTO local_drafts(client_email,week_start,week_plan,coach_notes,saved_at) VALUES(?,?,?,NULL,?)').run(email, '2026-11-10', JSON.stringify([day('2026-11-10'), day('2026-11-16', 'Carried day')]), 1_800_000_000);
  // Build opens it on Monday 9 Nov, carries 16 Nov along, and publishes both.
  const response = await withWorker(() => publish(request({ email, weekStart: MONDAY, supersedesDraftSavedAt: 1_800_000_000, trainingPlan: [day('2026-11-10'), day('2026-11-16', 'Carried day')] })));
  assert.equal(response.status, 200, await response.text());
  assert.equal(draftRow(), undefined, 'the superseded shifted draft is consumed');
  assert.deepEqual(JSON.parse(remote!).trainingPlan.map((item: { date: string }) => item.date), ['2026-11-10', '2026-11-16']);
});

test('a draft for another week survives a publication, shifted or not', async () => {
  reset();
  local.prepare('INSERT INTO local_drafts(client_email,week_start,week_plan,coach_notes,saved_at) VALUES(?,?,?,NULL,?)').run(email, '2026-11-17', JSON.stringify([day('2026-11-17')]), 1_800_000_000);
  const response = await withWorker(() => publish(request({ email, weekStart: MONDAY, supersedesDraftSavedAt: 1_800_000_000, trainingPlan: [day('2026-11-10')] })));
  assert.equal(response.status, 200, await response.text());
  assert.equal(draftRow()!.week_start, '2026-11-17', 'a Tuesday draft for the next week stands for 16 Nov, not 9 Nov');
});
