import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { emptySessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { DELETE, GET } from '../tools/coach-os/src/pages/api/sessions';
import { getSessionProcessingStore, getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { LIVE_INTAKE_MS } from '../tools/coach-os/src/lib/sessionProcessing';

const origin = 'https://coachos.example.ts.net';
const client = 'client@example.com';
const dataDir = await mkdtemp(join(tmpdir(), 'legacybrand-session-delete-test-'));
process.env.COACH_OS_SESSION_DATA_DIR = dataDir;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;

function context(req: Request) { return { request: req, url: new URL(req.url) } as any; }

function deleteRequest(body: unknown, headers: Record<string, string> = { Origin: origin }) {
  return DELETE(context(new Request(`${origin}/api/sessions`, { method: 'DELETE', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })));
}

async function summaries() {
  const response = await GET(context(new Request(`${origin}/api/sessions?email=${client}`)));
  return (await response.json()).sessions as Array<{ id: string; deletable: boolean }>;
}

async function detail(id: string) {
  const response = await GET(context(new Request(`${origin}/api/sessions?email=${client}&id=${id}`)));
  return { status: response.status, body: await response.json() };
}

/** Row counts straight from the private databases, independent of the code under test. */
function counts(sessionId: string) {
  const sessions = new DatabaseSync(join(dataDir, 'sessions.sqlite'), { readOnly: true });
  const jobs = new DatabaseSync(join(dataDir, 'session-jobs.sqlite'), { readOnly: true });
  try {
    const count = (db: DatabaseSync, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(sessionId) as { n: number }).n;
    return {
      sessions: (sessions.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id = ?').get(sessionId) as { n: number }).n,
      versions: count(sessions, 'session_versions'),
      assets: count(sessions, 'session_assets'),
      attempts: count(sessions, 'session_publication_attempts'),
      jobs: count(jobs, 'session_jobs'),
    };
  } finally { sessions.close(); jobs.close(); }
}

function audioFiles() { return readdirSync(join(dataDir, 'audio')); }

/** A draft with two saved versions and attached session audio. */
function seedDraft(title: string) {
  const store = getSessionStore();
  const created = store.create(client, { date: '2026-10-20', title });
  const draft = emptySessionDraft('2026-10-20', title);
  draft.recap = { overview: 'An overview written to the client.', topics: [], takeaways: 'Stay tall.', feedback: '', nextSteps: '' };
  const saved = store.save(client, created.id, created.revision, draft);
  return store.attachAudio(client, created.id, 'session', 'session.m4a', Buffer.from(`audio for ${title}`), saved.revision);
}

function enqueue(sessionId: string, key: string, revision: number) {
  return getSessionProcessingStore().enqueue({ recordingRevision: 1, clientEmail: client, sessionId, kind: 'session', filename: 'recording.m4a', mimeType: 'audio/mp4', bytes: Buffer.from(`recording ${key}`), idempotencyKey: key, expectedRevision: revision });
}

test.after(async () => {
  getSessionStore().close();
  getSessionProcessingStore().close();
  await rm(dataDir, { recursive: true, force: true });
});

test('deleting an unpublished draft removes the session, versions, assets, audio and finished jobs', async () => {
  const session = seedDraft('Empty Monday draft');
  const jobs = getSessionProcessingStore();
  const completed = enqueue(session.id, 'delete-completed', session.revision);
  jobs.transition(completed.id, 'completed');
  jobs.writeCheckpoint(completed.id, 'generated-transcript.json', [{ text: 'private transcript' }]);
  const failed = enqueue(session.id, 'delete-failed', session.revision);
  jobs.transition(failed.id, 'failed', 'synthetic');
  const keep = seedDraft('Another client draft');
  const before = counts(session.id);
  assert.deepEqual(before, { sessions: 1, versions: 3, assets: 1, attempts: 0, jobs: 2 });
  assert.equal(existsSync(failed.sourcePath), true);
  assert.equal(existsSync(join(jobs.checkpointDir, completed.id)), true);
  const listed = await summaries();
  assert.equal(listed.find((item) => item.id === session.id)?.deletable, true);
  assert.equal((await detail(session.id)).body.deletable, true);
  const audioBefore = audioFiles().length;

  const response = await deleteRequest({ email: client, id: session.id, revision: session.revision });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: { id: session.id } });

  assert.deepEqual(counts(session.id), { sessions: 0, versions: 0, assets: 0, attempts: 0, jobs: 0 });
  assert.equal(audioFiles().length, audioBefore - 1, 'only the deleted session’s audio file is removed');
  assert.equal(existsSync(completed.sourcePath), false);
  assert.equal(existsSync(failed.sourcePath), false);
  assert.equal(existsSync(join(jobs.checkpointDir, completed.id)), false);
  assert.equal((await detail(session.id)).status, 404);
  assert.deepEqual((await summaries()).map((item) => item.id), [keep.id]);
  assert.equal(counts(keep.id).sessions, 1, 'other drafts are untouched');
});

test('a session with a publication attempt in any state is refused and left unchanged', async () => {
  const store = getSessionStore();
  for (const state of ['publishing', 'failed', 'unknown', 'published'] as const) {
    const session = seedDraft(`Published ${state}`);
    const approved = store.approve(client, session.id, session.revision, 'recap');
    const payload = store.preparePublication(client, session.id, approved.revision);
    if (state === 'failed' || state === 'unknown') store.markPublication(payload.publicationId, state, 'synthetic');
    if (state === 'published') store.confirmPublication(payload, { publicationId: payload.publicationId, sessionId: payload.sessionId, clientEmail: payload.clientEmail, revision: payload.revision, publishedAt: Date.now() });
    const before = counts(session.id);
    const audioBefore = audioFiles();
    assert.equal((await summaries()).find((item) => item.id === session.id)?.deletable, false, `${state} is not deletable`);
    assert.equal((await detail(session.id)).body.deletable, false);

    const response = await deleteRequest({ email: client, id: session.id, revision: approved.revision });
    assert.equal(response.status, 409, state);
    assert.match((await response.json()).error, /Only drafts that were never published can be deleted/);
    assert.deepEqual(counts(session.id), before, `${state} keeps every row`);
    assert.deepEqual(audioFiles(), audioBefore);
  }
});

test('a queued or running job, or a live upload, refuses the delete and changes nothing', async () => {
  const jobs = getSessionProcessingStore();
  const running = seedDraft('Running recording');
  const runningJob = enqueue(running.id, 'active-running', running.revision);
  assert.equal(jobs.claim()?.id, runningJob.id, 'a worker leases the running job');
  const queued = seedDraft('Queued recording');
  enqueue(queued.id, 'active-queued', queued.revision);
  const uploading = seedDraft('Upload in progress');
  jobs.reserveIntake({ clientEmail: client, idempotencyKey: 'live-upload', fingerprint: 'a'.repeat(64), sessionId: uploading.id });

  const listed = await summaries();
  for (const [session, message] of [[queued, /still processing/], [running, /still processing/], [uploading, /upload .* still in progress/]] as const) {
    assert.equal(listed.find((item) => item.id === session.id)?.deletable, false, session.title);
    const before = counts(session.id);
    const audioBefore = audioFiles();
    const response = await deleteRequest({ email: client, id: session.id, revision: session.revision });
    assert.equal(response.status, 409, session.title);
    assert.match((await response.json()).error, message);
    assert.deepEqual(counts(session.id), before, `${session.title} keeps every row`);
    assert.deepEqual(audioFiles(), audioBefore);
  }
});

test('an abandoned upload reservation or a finished upload does not block the delete', async () => {
  const jobs = getSessionProcessingStore();
  const abandoned = seedDraft('Abandoned upload');
  jobs.reserveIntake({ clientEmail: client, idempotencyKey: 'abandoned-upload', fingerprint: 'b'.repeat(64), sessionId: abandoned.id });
  const db = new DatabaseSync(join(dataDir, 'session-jobs.sqlite'));
  db.prepare('UPDATE session_intake_reservations SET created_at = ? WHERE idempotency_key = ?').run(Date.now() - LIVE_INTAKE_MS - 1000, 'abandoned-upload');
  db.close();
  const finished = seedDraft('Finished upload');
  jobs.reserveIntake({ clientEmail: client, idempotencyKey: 'finished-upload', fingerprint: 'c'.repeat(64), sessionId: finished.id });
  const finishedJob = enqueue(finished.id, 'finished-upload', finished.revision);
  jobs.transition(finishedJob.id, 'completed');

  for (const session of [abandoned, finished]) {
    assert.equal((await summaries()).find((item) => item.id === session.id)?.deletable, true, session.title);
    const response = await deleteRequest({ email: client, id: session.id, revision: session.revision });
    assert.equal(response.status, 200, session.title);
    assert.equal(counts(session.id).sessions, 0);
  }
});

test('a stale revision, another client, or a foreign origin is refused and changes nothing', async () => {
  const session = seedDraft('Edited in another tab');
  const before = counts(session.id);
  const stale = await deleteRequest({ email: client, id: session.id, revision: session.revision - 1 });
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /changed; reload/);
  const foreignClient = await deleteRequest({ email: 'other@example.com', id: session.id, revision: session.revision });
  assert.equal(foreignClient.status, 404);
  for (const headers of [{}, { Origin: 'https://evil.example' }] as Array<Record<string, string>>) {
    const forbidden = await deleteRequest({ email: client, id: session.id, revision: session.revision }, headers);
    assert.equal(forbidden.status, 403);
  }
  const missingRevision = await deleteRequest({ email: client, id: session.id });
  assert.equal(missingRevision.status, 400);
  assert.deepEqual(counts(session.id), before);
});
