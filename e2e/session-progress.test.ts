import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { SessionProcessingStore } from '../tools/coach-os/src/lib/sessionProcessing';
import {
  SessionJobProcessor,
  type MediaPreparer,
  type SessionProcessingProvider,
  type TranscriptChunk,
} from '../tools/coach-os/src/lib/sessionProcessingWorker';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';

const require = createRequire(import.meta.url);
const Database = require('../tools/coach-os/node_modules/better-sqlite3');

const directories: string[] = [];

async function temporaryDirectory(prefix = 'legacybrand-session-progress-'): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

test.after(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

function enqueue(jobs: SessionProcessingStore, sessionId: string, clientEmail = 'client@example.com') {
  return jobs.enqueue({ recordingRevision: 1,
    clientEmail,
    sessionId,
    kind: 'session',
    filename: 'recording.m4a',
    mimeType: 'audio/mp4',
    bytes: Buffer.from(`${clientEmail}:${sessionId}`),
    idempotencyKey: randomUUID(),
    expectedRevision: 1,
  });
}

function draftProvider(transcribe: SessionProcessingProvider['transcribe']): SessionProcessingProvider {
  return {
    transcribe,
    async draft() {
      return {
        notes: { subjective: 'S', objective: 'O', assessment: 'A', plan: 'P' },
        recap: { overview: '', topics: [], takeaways: 'T', feedback: 'F', nextSteps: 'N' },
      };
    },
    async metadata() { return { overview: 'Generated overview', topics: ['Practice'] }; },
    async draftDictation() { return 'Private note'; },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test('publishes chunk totals and completed progress while transcription is still running', async () => {
  const directory = await temporaryDirectory();
  const sessions = new SessionStore(directory);
  sessions.setRecordingPreference('client@example.com', true, 0);
  const jobs = new SessionProcessingStore(directory);
  try {
    const session = sessions.create('client@example.com', { date: '2026-09-15', title: 'Live progress' });
    const job = enqueue(jobs, session.id);
    const chunks = [join(directory, 'chunk-0.m4a'), join(directory, 'chunk-1.m4a')];
    await Promise.all(chunks.map((path) => writeFile(path, 'audio')));

    const first = deferred<TranscriptChunk>();
    const second = deferred<TranscriptChunk>();
    let calls = 0;
    const provider = draftProvider(async () => (++calls === 1 ? first.promise : second.promise));
    const media: MediaPreparer = { async prepare() { return chunks.map((path, index) => ({ path, offset: index })); } };
    const processing = new SessionJobProcessor(jobs, sessions, provider, media).processOne();

    await new Promise<void>((resolve) => setImmediate(resolve));
    let current = jobs.getById('client@example.com', job.id)!;
    assert.equal(current.state, 'transcribing');
    assert.deepEqual(current.progress, { completedChunks: 0, totalChunks: 2 });
    assert.equal(current.attempts, 1);
    assert.ok(current.startedAt && current.startedAt >= current.queuedAt);

    first.resolve({ raw: {}, segments: [{ start: 0, end: 1, speaker: 'A', text: 'first' }] });
    while (calls < 2) await new Promise<void>((resolve) => setImmediate(resolve));
    current = jobs.getById('client@example.com', job.id)!;
    assert.deepEqual(current.progress, { completedChunks: 1, totalChunks: 2 });
    assert.equal(current.finishedAt, null);

    second.resolve({ raw: {}, segments: [{ start: 0, end: 1, speaker: 'B', text: 'second' }] });
    const completed = await processing;
    assert.equal(completed?.state, 'completed');
    assert.deepEqual(completed?.progress, { completedChunks: 2, totalChunks: 2 });
    assert.ok(completed?.finishedAt && completed.finishedAt >= completed.startedAt!);
  } finally {
    jobs.close();
    sessions.close();
  }
});

test('processing time accumulates across renewals and retries and survives reopening', async () => {
  const directory = await temporaryDirectory();
  const jobs = new SessionProcessingStore(directory);
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  try {
    const job = enqueue(jobs, randomUUID());
    assert.equal(job.queuedAt, 1_000);
    const first = jobs.claim()!;
    assert.equal(first.startedAt, 1_000);
    now = 1_250;
    jobs.renew(first.id, first.attempts);
    now = 1_500;
    const failed = jobs.transition(first.id, 'failed', 'synthetic failure', first.attempts);
    assert.equal(failed.processingMs, 500);
    assert.equal(failed.finishedAt, 1_500);

    now = 2_000;
    const queued = jobs.retry('client@example.com', first.id);
    assert.equal(queued.processingMs, 500);
    assert.equal(queued.queuedAt, 2_000);
    assert.equal(queued.startedAt, null);
    assert.equal(queued.finishedAt, null);
    assert.equal(queued.attempts, 1);

    now = 2_100;
    const second = jobs.claim()!;
    assert.equal(second.attempts, 2);
    now = 2_400;
    jobs.transition(second.id, 'completed', undefined, second.attempts);
  } finally {
    Date.now = originalNow;
    jobs.close();
  }

  const reopened = new SessionProcessingStore(directory);
  try {
    const persisted = reopened.getById('client@example.com', (reopened.list('client@example.com')[0]).id)!;
    assert.equal(persisted.processingMs, 800);
    assert.equal(persisted.attempts, 2);
    assert.equal(persisted.queuedAt, 2_000);
    assert.equal(persisted.startedAt, 2_100);
    assert.equal(persisted.finishedAt, 2_400);
  } finally { reopened.close(); }
});

test('reconciles checkpoint count after a crash between checkpoint and progress writes', async () => {
  const directory = await temporaryDirectory();
  const sessions = new SessionStore(directory);
  sessions.setRecordingPreference('client@example.com', true, 0);
  let jobs = new SessionProcessingStore(directory);
  try {
    const session = sessions.create('client@example.com', { date: '2026-09-15', title: 'Checkpoint recovery' });
    const job = enqueue(jobs, session.id);
    const chunks = [join(directory, 'chunk-0.m4a'), join(directory, 'chunk-1.m4a')];
    await Promise.all(chunks.map((path) => writeFile(path, 'audio')));

    const crashed = jobs.claim()!;
    jobs.writeCheckpoint(crashed.id, 'transcript-00000.json', {
      raw: { recovered: true },
      segments: [{ start: 0, end: 1, speaker: 'A', text: 'checkpointed' }],
    }, crashed.attempts);
    jobs.transition(crashed.id, 'failed', 'worker exited', crashed.attempts);
    jobs.close();

    jobs = new SessionProcessingStore(directory);
    assert.deepEqual(jobs.retry('client@example.com', job.id).progress, { completedChunks: 0, totalChunks: null });
    let calls = 0;
    const provider = draftProvider(async () => {
      calls++;
      return { raw: {}, segments: [{ start: 0, end: 1, speaker: 'B', text: 'new' }] };
    });
    const media: MediaPreparer = { async prepare() { return chunks.map((path, index) => ({ path, offset: index })); } };
    const completed = await new SessionJobProcessor(jobs, sessions, provider, media).processOne();
    assert.equal(calls, 1, 'the checkpointed first chunk must not be sent to the provider again');
    assert.deepEqual(completed?.progress, { completedChunks: 2, totalChunks: 2 });
  } finally {
    jobs.close();
    sessions.close();
  }
});

test('progress updates are fenced to the current claim attempt', async () => {
  const directory = await temporaryDirectory();
  const jobs = new SessionProcessingStore(directory);
  try {
    const job = enqueue(jobs, randomUUID());
    const stale = jobs.claim()!;
    const database = new Database(join(directory, 'session-jobs.sqlite'));
    database.prepare('UPDATE session_jobs SET lease_until = 0 WHERE id = ?').run(job.id);
    database.close();
    const current = jobs.claim()!;
    assert.equal(current.attempts, stale.attempts + 1);
    assert.throws(() => jobs.updateProgress(job.id, 1, 2, stale.attempts), /lease was lost/i);
    assert.deepEqual(jobs.getById('client@example.com', job.id)?.progress, { completedChunks: 0, totalChunks: null });
    jobs.updateProgress(job.id, 1, 2, current.attempts);
    assert.deepEqual(jobs.getById('client@example.com', job.id)?.progress, { completedChunks: 1, totalChunks: 2 });
  } finally { jobs.close(); }
});

test('migrates legacy job databases with safe progress and timing defaults', async () => {
  const directory = await temporaryDirectory();
  const id = randomUUID();
  const sessionId = randomUUID();
  const database = new Database(join(directory, 'session-jobs.sqlite'));
  database.exec(`
    CREATE TABLE session_jobs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, client_email TEXT NOT NULL,
      kind TEXT NOT NULL, state TEXT NOT NULL, source_path TEXT NOT NULL,
      original_name TEXT NOT NULL, mime_type TEXT NOT NULL, content_hash TEXT NOT NULL,
      idempotency_key TEXT NOT NULL, expected_revision INTEGER NOT NULL, error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, lease_until INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(client_email, idempotency_key), UNIQUE(client_email, session_id, kind, content_hash)
    );
    CREATE TABLE session_intake_reservations (
      client_email TEXT NOT NULL, idempotency_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
      session_id TEXT NOT NULL, asset_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(client_email, idempotency_key)
    );
  `);
  database.prepare(`INSERT INTO session_jobs
    (id, session_id, client_email, kind, state, source_path, original_name, mime_type,
     content_hash, idempotency_key, expected_revision, attempts, created_at, updated_at)
    VALUES (?, ?, 'client@example.com', 'session', 'queued', '/legacy/private/source.m4a',
      'source.m4a', 'audio/mp4', 'hash', 'legacy', 1, 0, 1234, 1234)`)
    .run(id, sessionId);
  database.close();

  const migrated = new SessionProcessingStore(directory);
  try {
    assert.deepEqual(migrated.list('client@example.com'), [{
      id,
      sessionId,
      kind: 'session',
      state: 'queued',
      createdAt: 1234,
      updatedAt: 1234,
      queuedAt: 1234,
      startedAt: null,
      finishedAt: null,
      processingMs: 0,
      attempts: 0,
      progress: { completedChunks: 0, totalChunks: null },
    }]);
  } finally { migrated.close(); }
});

test('session jobs API scopes by client and session and returns only public job data', async () => {
  const directory = await temporaryDirectory('legacybrand-session-progress-api-');
  process.env.COACH_OS_SESSION_DATA_DIR = directory;
  const { GET, getSessionProcessingStore } = await import('../tools/coach-os/src/pages/api/session-jobs');
  const jobs = getSessionProcessingStore();
  try {
    const selectedSession = randomUUID();
    const selected = enqueue(jobs, selectedSession, 'client@example.com');
    enqueue(jobs, randomUUID(), 'client@example.com');
    enqueue(jobs, randomUUID(), 'other@example.com');
    const claimed = jobs.claim()!;
    assert.equal(claimed.id, selected.id);
    jobs.updateProgress(claimed.id, 1, 3, claimed.attempts);

    const response = await GET({ request: new Request(`https://coach.example/api/session-jobs?email=client@example.com&id=${selectedSession}`) } as any);
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.jobs.length, 1);
    assert.equal(body.jobs[0].id, selected.id);
    assert.deepEqual(body.jobs[0].progress, { completedChunks: 1, totalChunks: 3 });
    assert.deepEqual(Object.keys(body.worker).sort(), ['lastSeenAt', 'status']);
    for (const privateKey of ['clientEmail', 'sourcePath', 'originalName', 'mimeType', 'contentHash', 'expectedRevision', 'transcript']) {
      assert.equal(privateKey in body.jobs[0], false, `${privateKey} must not be returned by the list API`);
    }
    assert.doesNotMatch(JSON.stringify(body), /job-sources|private\/source|transcript-/i);
  } finally {
    jobs.close();
    delete process.env.COACH_OS_SESSION_DATA_DIR;
  }
});
