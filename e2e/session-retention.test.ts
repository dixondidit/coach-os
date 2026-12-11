import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { emptySessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { POST } from '../tools/coach-os/src/pages/api/sessions';
import { getSessionProcessingStore, getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { sweepSessionAudio } from '../tools/coach-os/src/lib/sessionRetention';

const origin = 'https://coachos.example.ts.net';
const client = 'client@example.com';
const DAY = 24 * 60 * 60 * 1000;
const dataDir = await mkdtemp(join(tmpdir(), 'legacybrand-session-retention-test-'));
process.env.COACH_OS_SESSION_DATA_DIR = dataDir;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;

test.after(async () => {
  getSessionStore().close();
  getSessionProcessingStore().close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Read straight from the private database, independent of the code under test. */
function rows(sessionId: string) {
  const db = new DatabaseSync(join(dataDir, 'sessions.sqlite'), { readOnly: true });
  try {
    const assets = db.prepare('SELECT stored_name FROM session_assets WHERE session_id = ?').all(sessionId) as Array<{ stored_name: string }>;
    const versions = db.prepare("SELECT json_array_length(content_json, '$.segments') AS n FROM session_versions WHERE session_id = ?").all(sessionId) as Array<{ n: number }>;
    const session = db.prepare('SELECT revision, recap_approval, transcript_approval FROM sessions WHERE id = ?').get(sessionId) as { revision: number; recap_approval: number | null; transcript_approval: number | null };
    const published = (db.prepare("SELECT COUNT(*) AS n FROM session_publication_attempts WHERE session_id = ? AND state = 'published'").get(sessionId) as { n: number }).n;
    return { assets: assets.map(({ stored_name }) => stored_name), segmentsPerVersion: versions.map(({ n }) => n), ...session, published };
  } finally { db.close(); }
}

function audioExists(names: string[]) { return names.map((name) => existsSync(join(dataDir, 'audio', name))); }

/** A finished job with its copy of the recording, prepared chunks, and a transcript checkpoint. */
function seedJob(sessionId: string, key: string, revision: number, state: 'failed' | 'completed' | 'queued') {
  const jobs = getSessionProcessingStore();
  const job = jobs.enqueue({ recordingRevision: 1, clientEmail: client, sessionId, kind: 'session', filename: 'recording.m4a', mimeType: 'audio/mp4', bytes: Buffer.from(`recording ${key}`), idempotencyKey: key, expectedRevision: revision });
  mkdirSync(join(jobs.workDir, job.id), { recursive: true });
  writeFileSync(join(jobs.workDir, job.id, 'chunk-00000.mp3'), 'chunk');
  jobs.writeCheckpoint(job.id, 'generated-transcript.json', { segments: [{ text: 'provider transcript' }] });
  if (state !== 'queued') jobs.transition(job.id, state, state === 'failed' ? 'synthetic' : undefined);
  return job;
}

function jobFiles(job: { id: string; sourcePath: string }) {
  const jobs = getSessionProcessingStore();
  return { source: existsSync(job.sourcePath), work: existsSync(join(jobs.workDir, job.id)), checkpoints: existsSync(join(jobs.checkpointDir, job.id)) };
}

/** A session with an approved transcript, session and dictation audio, and optionally a recap published at `publishedAt`. */
function seedSession(title: string, publishedAt?: number) {
  const store = getSessionStore();
  const created = store.create(client, { date: '2026-09-01', title });
  const draft = emptySessionDraft('2026-09-01', title);
  draft.recap = { overview: 'An overview written to the client.', topics: [], takeaways: 'Stay tall.', feedback: '', nextSteps: '' };
  draft.segments = [{ id: 's1', start: 0, end: 2, speaker: 'coach', text: 'A private transcript line.', reviewed: true }];
  let session = store.save(client, created.id, created.revision, draft);
  session = store.attachAudio(client, session.id, 'session', 'session.m4a', Buffer.from(`session audio ${title}`), session.revision);
  session = store.attachAudio(client, session.id, 'dictation', 'dictation.m4a', Buffer.from(`dictation audio ${title}`), session.revision);
  session = store.approve(client, session.id, session.revision, 'transcript');
  session = store.approve(client, session.id, session.revision, 'recap');
  if (publishedAt !== undefined) {
    const payload = store.preparePublication(client, session.id, session.revision);
    store.confirmPublication(payload, { publicationId: payload.publicationId, sessionId: payload.sessionId, clientEmail: payload.clientEmail, revision: payload.revision, publishedAt });
  }
  return session;
}

test('a completed job keeps no copy of the recording; a failed job keeps its copy for retry', () => {
  const session = seedSession('Processing');
  const completed = seedJob(session.id, 'completes', session.revision, 'completed');
  const failed = seedJob(session.id, 'fails', session.revision, 'failed');
  assert.deepEqual(jobFiles(completed), { source: false, work: false, checkpoints: true }, 'transcript checkpoints stay');
  assert.deepEqual(jobFiles(failed), { source: true, work: true, checkpoints: true });
});

test('the sweep deletes raw audio 30 days after publication and keeps the transcript and recap', () => {
  const now = Date.now();
  const expired = seedSession('Published 31 days ago', now - 31 * DAY);
  const expiredJob = seedJob(expired.id, 'expired-failed', expired.revision, 'failed');
  const recent = seedSession('Published 29 days ago', now - 29 * DAY);
  const draft = seedSession('Never published');
  const busy = seedSession('Published long ago, job queued', now - 60 * DAY);
  seedJob(busy.id, 'busy-queued', busy.revision, 'queued');
  // A job that completed before completion cleanup existed still holds its copies.
  const legacy = seedJob(recent.id, 'legacy-completed', recent.revision, 'completed');
  writeFileSync(legacy.sourcePath, 'legacy copy');
  mkdirSync(join(getSessionProcessingStore().workDir, legacy.id));
  const before = { expired: rows(expired.id), recent: rows(recent.id), draft: rows(draft.id), busy: rows(busy.id) };
  assert.equal(before.expired.assets.length, 2);

  const result = sweepSessionAudio(getSessionStore(), getSessionProcessingStore(), now);

  assert.deepEqual({ sessions: result.sessions, files: result.files, skipped: result.skipped.map(({ id }) => id) }, { sessions: 1, files: 2, skipped: [busy.id] });
  assert.match(result.skipped[0].reason, /still processing/);
  const after = rows(expired.id);
  assert.deepEqual(after.assets, []);
  assert.deepEqual(audioExists(before.expired.assets), [false, false], 'session and dictation audio files are gone');
  assert.deepEqual(jobFiles(expiredJob), { source: false, work: false, checkpoints: true });
  assert.deepEqual({ ...after, assets: undefined }, { ...before.expired, assets: undefined }, 'transcript, approvals, revision and publication are unchanged');
  const kept = getSessionStore().get(client, expired.id)!;
  assert.equal(kept.segments[0].text, 'A private transcript line.');
  assert.equal(kept.recap.takeaways, 'Stay tall.');
  assert.equal(getSessionStore().clientPreview(client, expired.id)!.transcript!.length, 1);

  for (const name of ['recent', 'draft', 'busy'] as const) {
    assert.deepEqual(audioExists(before[name].assets), [true, true], `${name} keeps its audio`);
  }
  assert.deepEqual(jobFiles(legacy), { source: false, work: false, checkpoints: true }, 'legacy completed job copies are removed');
  assert.deepEqual(sweepSessionAudio(getSessionStore(), getSessionProcessingStore(), now).sessions, 0, 'a second run finds nothing new');
});

function deleteRecording(body: Record<string, unknown>, headers: Record<string, string> = { Origin: origin }) {
  const request = new Request(`${origin}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action: 'delete-recording', ...body }) });
  return POST({ request, url: new URL(request.url) } as any);
}

test('deleting the recording of a published session removes audio, transcript and job copies, keeping notes, recap and publication', async () => {
  const session = seedSession('Consent withdrawn', Date.now() - DAY);
  const job = seedJob(session.id, 'withdrawn-failed', session.revision, 'failed');
  const before = rows(session.id);

  const response = await deleteRecording({ email: client, id: session.id, revision: session.revision });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.session.audio, { session: false, dictation: false });
  assert.deepEqual(body.session.segments, []);
  assert.equal(body.session.recap.takeaways, 'Stay tall.');
  assert.equal(body.preview.transcript, null);

  const after = rows(session.id);
  assert.deepEqual(after.assets, []);
  assert.deepEqual(audioExists(before.assets), [false, false]);
  assert.ok(after.segmentsPerVersion.every((count) => count === 0), 'no saved version keeps the transcript');
  assert.deepEqual({ revision: after.revision, recap: after.recap_approval, transcript: after.transcript_approval, published: after.published },
    { revision: before.revision + 1, recap: before.recap_approval, transcript: null, published: 1 });
  assert.equal(getSessionStore().publicationStatus(client, session.id).lastPublishedRevision, before.revision);
  assert.deepEqual(jobFiles(job), { source: false, work: false, checkpoints: false });
  assert.throws(() => getSessionProcessingStore().retry(client, job.id, 1), /recording for this job was deleted/);
});

test('deleting a recording is refused for a stale revision, a live job, or a foreign origin, and changes nothing', async () => {
  const session = seedSession('Refused delete', Date.now() - DAY);
  const before = rows(session.id);
  const stale = await deleteRecording({ email: client, id: session.id, revision: session.revision - 1 });
  assert.equal(stale.status, 409);
  for (const headers of [{}, { Origin: 'https://evil.example' }] as Array<Record<string, string>>) {
    assert.equal((await deleteRecording({ email: client, id: session.id, revision: session.revision }, headers)).status, 403);
  }
  const queued = seedJob(session.id, 'refused-queued', session.revision, 'queued');
  const active = await deleteRecording({ email: client, id: session.id, revision: session.revision });
  assert.equal(active.status, 409);
  assert.match((await active.json()).error, /still processing/);
  assert.deepEqual(rows(session.id), before);
  assert.deepEqual(audioExists(before.assets), [true, true]);
  assert.equal(jobFiles(queued).source, true);
  assert.ok(readdirSync(join(dataDir, 'audio')).length > 0);
});
