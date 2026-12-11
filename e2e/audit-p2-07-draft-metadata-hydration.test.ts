// Audit P2-07: every draft-owned field must survive a reload into Build.
// Semantics: a NULL draft column (legacy row, or a field never sent) inherits the
// published value; any string, including an intentionally empty one, is the draft.
// Synthetic SQLite and a closed fake Worker transport only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLAN_PUBLICATION_PRECONDITION } from '../src/lib/planPublication';

const directory = mkdtempSync(join(tmpdir(), 'audit-p2-07-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.invalid';
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
delete process.env.CLOUDFLARE_ACCOUNT_ID;
delete process.env.CLOUDFLARE_API_TOKEN;
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
local.exec("INSERT INTO exercises(id,name) VALUES(1,'Synthetic Squat'); INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:synthetic')");
const { loadClientWorkspace } = await import('../tools/coach-os/src/lib/clientWorkspaceLoader');
const { POST: saveDraft, GET: getDraft } = await import('../tools/coach-os/src/pages/api/draft');
const { POST: publish } = await import('../tools/coach-os/src/pages/api/publish');
const { db } = await import('../tools/coach-os/src/db');
test.after(() => { db.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const email = 'draft-fields@example.test';
const weekStart = '2026-10-12';
const day = (title = 'Published day') => ({ date: '2026-10-14', title, nodes: [{ kind: 'prescription' as const, name: 'Synthetic Squat', exerciseStableId: 'exercise:synthetic', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' }] });
const publishedPlan = { name: 'Synthetic Client', email, joined: '2026-10-01', coachNotes: 'Published notes', videoUploadUrl: 'https://legacy.example/upload', trainingPlan: [day()] };
const request = (body: unknown) => ({ request: new Request('https://coach.invalid/api', { method: 'POST', body: JSON.stringify(body) }), url: new URL(`https://coach.invalid/api/draft?email=${encodeURIComponent(email)}`) }) as any;
const draftRow = () => local.prepare('SELECT * FROM local_drafts WHERE client_email = ?').get(email) as Record<string, unknown> | undefined;

let remote: string | null = null;
async function withWorker<T>(run: () => T | Promise<T>): Promise<Awaited<T>> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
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
  remote = JSON.stringify(publishedPlan);
  local.exec('DELETE FROM local_drafts; DELETE FROM history');
}

/** What PlanBuilder initializes its editable metadata from. */
async function reload() {
  const workspace = await withWorker(() => loadClientWorkspace(email));
  return { workspace, coachNotes: workspace.initialData?.coachNotes || '' };
}

test('save, reload, then publish keeps the saved draft notes and consumes the draft', async () => {
  reset();
  await saveDraft(request({ email, weekStart, weekPlan: [day('Draft day')], coachNotes: 'Draft notes' }));
  const loaded = await reload();
  assert.equal(loaded.workspace.draftSavedAt, draftRow()!.saved_at);
  assert.equal(loaded.coachNotes, 'Draft notes');
  assert.equal(loaded.workspace.initialData.trainingPlan[0].title, 'Draft day');
  // Saving again from the reloaded editor must not revert to the published values.
  await saveDraft(request({ email, weekStart, weekPlan: [day('Draft day')], coachNotes: loaded.coachNotes }));
  assert.equal(draftRow()!.coach_notes, 'Draft notes');
  assert.equal(draftRow()!.video_upload_url, null, 'the retired column is never written');
  const response = await withWorker(() => publish(request({ email, weekStart, trainingPlan: [day('Draft day')], coachNotes: loaded.coachNotes })));
  assert.equal(response.status, 200, await response.text());
  const published = JSON.parse(remote!);
  assert.equal(published.coachNotes, 'Draft notes');
  assert.equal(published.videoUploadUrl, 'https://legacy.example/upload', 'a legacy stored value is untouched');
  assert.equal(draftRow(), undefined, 'the matching draft is consumed by the P1 conditional cleanup');
});

test('an intentionally cleared value stays empty after reload and publishes as empty', async () => {
  reset();
  await saveDraft(request({ email, weekStart, weekPlan: [day()], coachNotes: '' }));
  const loaded = await reload();
  assert.equal(loaded.workspace.initialData.coachNotes, '');
  const response = await withWorker(() => publish(request({ email, weekStart, trainingPlan: [day()], coachNotes: loaded.coachNotes })));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(remote!).coachNotes, '');
  assert.equal(draftRow(), undefined);
});

test('a legacy draft row with NULL metadata inherits the published values', async () => {
  reset();
  local.prepare('INSERT INTO local_drafts(client_email,week_start,week_plan,coach_notes,video_upload_url) VALUES(?,?,?,NULL,NULL)').run(email, weekStart, JSON.stringify([day('Legacy draft day')]));
  const loaded = await reload();
  assert.equal(loaded.coachNotes, 'Published notes');
  assert.equal(loaded.workspace.initialData.trainingPlan[0].title, 'Legacy draft day');
});

test('a draft saved without metadata fields stores NULL and inherits the published values', async () => {
  reset();
  await saveDraft(request({ email, weekStart, weekPlan: [day()] }));
  assert.equal(draftRow()!.coach_notes, null);
  const loaded = await reload();
  assert.equal(loaded.coachNotes, 'Published notes');
});

test('with no draft, Build initializes from the published values', async () => {
  reset();
  const loaded = await reload();
  assert.equal(loaded.workspace.draftSavedAt, null);
  assert.equal(loaded.coachNotes, 'Published notes');
});

test('a draft for a client with no published plan hydrates its metadata', async () => {
  reset();
  remote = null;
  await saveDraft(request({ email, weekStart, weekPlan: [day()], coachNotes: 'First notes' }));
  const loaded = await reload();
  assert.equal(loaded.coachNotes, 'First notes');
});

test('the draft route rejects non-string metadata instead of storing it', async () => {
  reset();
  const response = await saveDraft(request({ email, weekStart, weekPlan: [day()], coachNotes: 42 }));
  assert.equal(response.status, 400);
  assert.equal(draftRow(), undefined);
  const saved = await saveDraft(request({ email, weekStart, weekPlan: [day()], coachNotes: 'x' }));
  const body = await saved.json();
  assert.equal(body.savedAt, draftRow()!.saved_at, 'the saved timestamp comes from the stored row');
  const fetched = await (await getDraft(request(null))).json();
  assert.equal(fetched.savedAt, draftRow()!.saved_at);
});

test('a videoUploadUrl in a draft or publish body is ignored and a stored legacy value is left untouched (#340)', async () => {
  reset();
  await saveDraft(request({ email, weekStart, weekPlan: [day('Draft day')], coachNotes: 'Draft notes', videoUploadUrl: 'https://draft.example/upload' }));
  assert.equal(draftRow()!.video_upload_url, null);
  const loaded = await reload();
  assert.equal(loaded.workspace.initialData.videoUploadUrl, 'https://legacy.example/upload', 'only the stored plan supplies it; the draft does not');
  const response = await withWorker(() => publish(request({ email, weekStart, trainingPlan: [day('Draft day')], coachNotes: 'Draft notes', videoUploadUrl: 'https://body.example/upload' })));
  assert.equal(response.status, 200, await response.text());
  assert.equal(JSON.parse(remote!).videoUploadUrl, 'https://legacy.example/upload');
  assert.equal(JSON.parse(remote!).coachNotes, 'Draft notes');
});
