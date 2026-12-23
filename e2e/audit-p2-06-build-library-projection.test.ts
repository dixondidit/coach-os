// Audit P2-06: Build must project the freshly published Library, not stale
// local mirror fields, for identities it already mirrors. Synthetic SQLite and
// a closed fake Library transport only; no production requests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'audit-p2-06-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.COACH_OS_LIBRARY_API_URL = 'https://library.invalid';
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
local.exec(`
  INSERT INTO exercises(id,name,is_active) VALUES(1,'Old Squat',1),(2,'Staged Lunge',1);
  INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:squat'),(2,'exercise:staged');
  INSERT INTO tags(id,stable_id,name,normalized_name,governance_status) VALUES(1,'tag:legs','Legs','legs','active');
  INSERT INTO modalities(id,stable_id,name,normalized_name,governance_status) VALUES(1,'modality:strength','Strength','strength','active');
  INSERT INTO exercise_tags(exercise_id,tag_id) VALUES(1,1),(2,1);
  INSERT INTO exercise_modalities(exercise_id,modality_id) VALUES(1,1),(2,1);
  INSERT INTO exercise_aliases(exercise_id,alias,normalized_alias) VALUES(1,'Old Alias','old alias');
  INSERT INTO exercise_media(id,exercise_id,url,media_type,is_primary,display_order) VALUES(1,1,'https://old.example/squat.gif','external',1,0),(2,2,'https://local.example/lunge.gif','external',1,0);
  INSERT INTO library_change_fields(stable_id,field,proposed_value,baseline_version) VALUES('exercise:staged','newExercise','{}','v1');
`);
const { loadClientWorkspace } = await import('../tools/coach-os/src/lib/clientWorkspaceLoader');
const { db } = await import('../tools/coach-os/src/db');
test.after(() => { db.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const term = (stableId: string, type: 'tag' | 'modality', name: string) => ({ stableId, type, name, governanceStatus: 'active' });
const media = (url: string) => ({ stableId: `exercise-media:${url}`, mediaAssetStableId: null, url, mediaType: 'external', isPrimary: true, displayOrder: 0, caption: null, accessibilityDescription: null, thumbnail: null });
type RemoteExercise = ReturnType<typeof remoteSquat>;
function remoteSquat(overrides: Record<string, unknown> = {}) {
  const exerciseMedia = [media('https://old.example/squat.gif')];
  return {
    sourceId: 77, stableId: 'exercise:squat', canonicalName: 'Old Squat', isActive: true,
    primaryDemo: exerciseMedia[0], media: exerciseMedia,
    tags: [term('tag:legs', 'tag', 'Legs')], modalities: [term('modality:strength', 'modality', 'Strength')], aliases: ['Old Alias'],
    historicalPrescriptionCount: 0, directAssignmentCount: 0, malformedLegacyFields: [],
    ...overrides,
  };
}

async function load(remote: RemoteExercise[] | 'unavailable') {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/admin/client-plan') return Response.json({ data: null });
    if (url.pathname === '/api/admin/library/snapshot') {
      if (remote === 'unavailable') return Response.json({ error: 'down' }, { status: 503 });
      return Response.json({ version: 'synthetic', exercises: remote, vocabulary: [], resolutions: [], unresolvedPrescriptions: [] });
    }
    throw new Error(`Unexpected transport ${url.href}`);
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    const workspace = await loadClientWorkspace('client@example.test');
    return {
      squat: workspace.initialExercises.find((exercise) => exercise.stableId === 'exercise:squat')!,
      staged: workspace.initialExercises.find((exercise) => exercise.stableId === 'exercise:staged')!,
    };
  } finally { globalThis.fetch = originalFetch; console.error = originalError; }
}

test('Build requests the published Library while the client plan is still pending', async t => {
  const plan = Promise.withResolvers<Response>();
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    requests.push(input.pathname);
    if (input.pathname === '/api/admin/client-plan') return plan.promise;
    if (input.pathname === '/api/admin/library/snapshot') return Response.json({
      version: 'synthetic', exercises: [remoteSquat({ canonicalName: 'Front Squat' })],
      vocabulary: [], resolutions: [], unresolvedPrescriptions: [],
    });
    throw new Error(`Unexpected transport ${input.pathname}`);
  });

  const loading = loadClientWorkspace('client@example.test');
  const started = requests.slice();
  plan.resolve(Response.json({ data: JSON.stringify({ name: 'Sample', trainingPlan: [] }) }));
  const workspace = await loading;
  assert.deepEqual(started.sort(), ['/api/admin/client-plan', '/api/admin/library/snapshot']);
  assert.equal(workspace.initialData.name, 'Sample');
  assert.equal(workspace.initialExercises.find(item => item.id === 1)?.name, 'Front Squat');
});

test('a successful Library read cannot turn a failed client plan read into an empty plan', async t => {
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    if (input.pathname === '/api/admin/client-plan') return Response.json({ error: 'Plan unavailable' }, { status: 503 });
    return Response.json({ version: 'synthetic', exercises: [], vocabulary: [], resolutions: [], unresolvedPrescriptions: [] });
  });
  await assert.rejects(loadClientWorkspace('client@example.test'), /Plan unavailable/);
});

test('a published rename replaces the stale local canonical name and aliases, keeping the local ID', async () => {
  const { squat } = await load([remoteSquat({ canonicalName: 'Front Squat', aliases: ['Squat'] })]);
  assert.equal(squat.name, 'Front Squat');
  assert.deepEqual(squat.aliases, ['Squat']);
  assert.equal(squat.id, 1, 'history and assignments still key on the local exercise ID');
});

test('a published archive makes the mirrored exercise inactive', async () => {
  const { squat } = await load([remoteSquat({ isActive: false })]);
  assert.equal(squat.isActive, false);
});

test('a published classification change replaces local tags and modalities', async () => {
  const { squat } = await load([remoteSquat({ tags: [term('tag:power', 'tag', 'Power')], modalities: [term('modality:mobility', 'modality', 'Mobility')] })]);
  assert.deepEqual(squat.tagTerms, [{ name: 'Power', governanceStatus: 'active' }]);
  assert.deepEqual(squat.modalityTerms, [{ name: 'Mobility', governanceStatus: 'active' }]);
});

test('known-empty published media stays empty instead of restoring the old local demonstration', async () => {
  const { squat } = await load([remoteSquat({ primaryDemo: null, media: [] })]);
  assert.deepEqual(squat.exerciseMedia ?? [], []);
  assert.equal(squat.default_demo_url, null);
});

test('replaced published media is used', async () => {
  const replacement = media('https://new.example/squat.mp4');
  const { squat } = await load([remoteSquat({ primaryDemo: replacement, media: [replacement] })]);
  assert.deepEqual(squat.exerciseMedia?.map((item: { url?: string }) => item.url), ['https://new.example/squat.mp4']);
  assert.equal(squat.default_demo_url, 'https://new.example/squat.mp4');
});

test('an unavailable snapshot falls back to the local mirror', async () => {
  const { squat } = await load('unavailable');
  assert.equal(squat.name, 'Old Squat');
  assert.equal(squat.isActive, true);
  assert.deepEqual(squat.tagTerms, [{ name: 'Legs', governanceStatus: 'active' }]);
  assert.deepEqual(squat.aliases, ['Old Alias']);
  assert.deepEqual(squat.exerciseMedia?.map((item: { url?: string }) => item.url), ['https://old.example/squat.gif']);
  assert.equal(squat.default_demo_url, 'https://old.example/squat.gif');
});

test('a locally staged, unpublished exercise keeps its local projection', async () => {
  const { staged } = await load([remoteSquat()]);
  assert.equal(staged.name, 'Staged Lunge');
  assert.equal(staged.isActive, true);
  assert.equal(staged.isDraft, true);
  assert.equal(staged.id, 2);
  assert.deepEqual(staged.tagTerms, [{ name: 'Legs', governanceStatus: 'active' }]);
  assert.deepEqual(staged.exerciseMedia?.map((item: { url?: string }) => item.url), ['https://local.example/lunge.gif']);
});

test('a mirrored, unstaged identity absent from the published Library is no longer offered', async () => {
  const { squat } = await load([]);
  assert.equal(squat.isActive, false);
  assert.equal(squat.id, 1);
});

test('reopening Build after a Library publication reflects it without a pull', async () => {
  const before = await load([remoteSquat()]);
  assert.equal(before.squat.name, 'Old Squat');
  const after = await load([remoteSquat({ canonicalName: 'Goblet Squat', primaryDemo: null, media: [] })]);
  assert.equal(after.squat.name, 'Goblet Squat');
  assert.deepEqual(after.squat.exerciseMedia ?? [], []);
  assert.equal((local.prepare('SELECT name FROM exercises WHERE id = 1').get() as { name: string }).name, 'Old Squat', 'the local mirror is not rewritten');
});
