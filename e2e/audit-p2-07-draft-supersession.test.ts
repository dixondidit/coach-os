// P2-07 follow-up: a publication supersedes the draft its editor saved or loaded
// (`supersedesDraftSavedAt`), even when the editor changed the plan afterward or
// the draft is a legacy NULL-metadata row. The P1 conditional delete still keys
// on the captured row, so a save landing during the request survives.
// Synthetic SQLite and a closed fake Worker transport only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLAN_PUBLICATION_PRECONDITION } from '../src/lib/planPublication';

const directory = mkdtempSync(join(tmpdir(), 'audit-p2-07-supersession-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.invalid';
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
delete process.env.CLOUDFLARE_ACCOUNT_ID;
delete process.env.CLOUDFLARE_API_TOKEN;
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
local.exec("INSERT INTO exercises(id,name) VALUES(1,'Synthetic Squat'); INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:synthetic')");
const { loadClientWorkspace } = await import('../tools/coach-os/src/lib/clientWorkspaceLoader');
const { POST: saveDraft } = await import('../tools/coach-os/src/pages/api/draft');
const { POST: publish } = await import('../tools/coach-os/src/pages/api/publish');
const { db } = await import('../tools/coach-os/src/db');
test.after(() => { db.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const email = 'supersession@example.test';
const weekStart = '2026-10-12';
const SAVED_AT = 123;
const day = (title: string) => ({ date: '2026-10-14', title, nodes: [{ kind: 'prescription' as const, name: 'Synthetic Squat', exerciseStableId: 'exercise:synthetic', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' }] });
const request = (body: unknown) => ({ request: new Request('https://coach.invalid/api', { method: 'POST', body: JSON.stringify(body) }) }) as any;
const draftRow = () => local.prepare('SELECT * FROM local_drafts WHERE client_email = ?').get(email) as Record<string, unknown> | undefined;
const pinSavedAt = () => local.prepare('UPDATE local_drafts SET saved_at = ? WHERE client_email = ?').run(SAVED_AT, email);

let remote: string | null = null;
let beforeWrite = async () => {};
async function withWorker<T>(run: () => T | Promise<T>): Promise<Awaited<T>> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/admin/client-plan') return Response.json({ data: remote, publicationPrecondition: PLAN_PUBLICATION_PRECONDITION });
    if (url.pathname === '/api/admin/library/snapshot') return Response.json({ version: 'synthetic', exercises: [], vocabulary: [], resolutions: [], unresolvedPrescriptions: [] });
    if (url.pathname === '/api/admin/save-plan') {
      const body = JSON.parse(String(init?.body));
      await beforeWrite();
      if (body.expectedData !== remote) return Response.json({ error: 'conflict' }, { status: 409 });
      remote = body.data;
      return Response.json({ success: true });
    }
    throw new Error(`Unexpected transport ${url.href}`);
  };
  try { return await run() as Awaited<T>; } finally { globalThis.fetch = originalFetch; }
}

function reset() {
  remote = JSON.stringify({ name: 'Synthetic Client', email, joined: '2026-10-01', coachNotes: 'Published notes', trainingPlan: [day('Published before')] });
  beforeWrite = async () => {};
  local.exec('DELETE FROM local_drafts; DELETE FROM history');
}

/** Save a draft, then publish further edits that no longer match it. */
async function saveThenPublishEdited(extra: Record<string, unknown> = {}) {
  await saveDraft(request({ email, weekStart, weekPlan: [day('Saved draft')], coachNotes: 'Draft notes' }));
  pinSavedAt();
  return withWorker(() => publish(request(Object.assign({ email, weekStart, trainingPlan: [day('Edited after saving')], coachNotes: 'Edited notes', supersedesDraftSavedAt: SAVED_AT }, extra))));
}

test('a draft the editor saved and then edited past is removed by publishing with its token; reload shows the published plan', async () => {
  reset();
  const response = await saveThenPublishEdited();
  assert.equal(response.status, 200, await response.text());
  assert.equal(draftRow(), undefined);
  const workspace = await withWorker(() => loadClientWorkspace(email));
  assert.equal(workspace.draftSavedAt, null);
  assert.equal(workspace.initialData.trainingPlan[0].title, 'Edited after saving');
  assert.equal(workspace.initialData.coachNotes, 'Edited notes');
});

test('a save landing during the request survives even when its timestamp equals the token', async () => {
  reset();
  let expected: unknown;
  beforeWrite = async () => {
    await saveDraft(request({ email, weekStart, weekPlan: [day('Saved during publication')], coachNotes: 'Later notes' }));
    pinSavedAt();
    expected = draftRow();
  };
  const response = await saveThenPublishEdited();
  assert.equal(response.status, 200);
  assert.deepEqual(draftRow(), expected);
  assert.equal((draftRow() as { week_plan: string }).week_plan.includes('Saved during publication'), true);
});

test('a legacy NULL-metadata draft is cleared through the token', async () => {
  reset();
  local.prepare('INSERT INTO local_drafts(client_email,week_start,week_plan,coach_notes,video_upload_url,saved_at) VALUES(?,?,?,NULL,NULL,?)').run(email, weekStart, JSON.stringify([day('Legacy draft')]), SAVED_AT);
  // The reloaded editor publishes the inherited published metadata.
  const response = await withWorker(() => publish(request({ email, weekStart, trainingPlan: [day('Legacy draft')], coachNotes: 'Published notes', supersedesDraftSavedAt: SAVED_AT })));
  assert.equal(response.status, 200);
  assert.equal(draftRow(), undefined);
});

for (const [label, extra] of [
  ['a stale token', { supersedesDraftSavedAt: SAVED_AT - 1 }],
  ['no token', { supersedesDraftSavedAt: null }],
  ['an omitted token', { supersedesDraftSavedAt: undefined }],
  ['a token for another week', { weekStart: '2026-10-19' }],
] as const) {
  test(`${label} keeps a nonmatching draft`, async () => {
    reset();
    let before: unknown;
    const response = await (async () => {
      await saveDraft(request({ email, weekStart, weekPlan: [day('Saved draft')], coachNotes: 'Draft notes' }));
      pinSavedAt();
      before = draftRow();
      return withWorker(() => publish(request(Object.assign({ email, weekStart, trainingPlan: [day('Edited after saving')], coachNotes: 'Edited notes', supersedesDraftSavedAt: SAVED_AT }, extra))));
    })();
    assert.equal(response.status, 200);
    assert.deepEqual(draftRow(), before);
  });
}

for (const malformed of ['123', 1.5, -1, { savedAt: 123 }, true]) {
  test(`a malformed token (${JSON.stringify(malformed)}) is rejected before any publication`, async () => {
    reset();
    const baseline = remote;
    await saveDraft(request({ email, weekStart, weekPlan: [day('Saved draft')], coachNotes: 'Draft notes' }));
    const before = draftRow();
    const response = await withWorker(() => publish(request({ email, weekStart, trainingPlan: [day('Edited')], coachNotes: '', supersedesDraftSavedAt: malformed })));
    assert.equal(response.status, 400);
    assert.equal(remote, baseline);
    assert.deepEqual(draftRow(), before);
  });
}
