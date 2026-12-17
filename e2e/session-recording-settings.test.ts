import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { SessionRecordingDisabledError } from '../tools/coach-os/src/lib/sessionRecordingPreference';
import { requireActiveSessionClient } from '../tools/coach-os/src/lib/sessionClientRegistry';
import { SessionConflictError, SessionStore } from '../tools/coach-os/src/lib/sessionStore';
import { SessionProcessingStore } from '../tools/coach-os/src/lib/sessionProcessing';
import { emptySessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { GET, PUT } from '../tools/coach-os/src/pages/api/session-recording-settings';

const origin = 'https://coach.example.test';
const coachRequire = createRequire(new URL('../tools/coach-os/package.json', import.meta.url));
const Database = coachRequire('better-sqlite3');
const directory = await mkdtemp(join(tmpdir(), 'session-recording-settings-'));
const sessionDirectory = join(directory, 'session-data');
const registryPath = join(directory, 'coach.db');
const alice = 'alice@example.com';
const bob = 'bob@example.com';
const archived = 'archived@example.com';
process.env.COACH_OS_SESSION_DATA_DIR = sessionDirectory;
process.env.COACH_OS_DB_PATH = registryPath;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;

const registry = new Database(registryPath);
registry.exec(`CREATE TABLE clients (email TEXT PRIMARY KEY, status TEXT);
  INSERT INTO clients (email, status) VALUES
    ('alice@example.com', 'active'),
    ('bob@example.com', 'active'),
    ('archived@example.com', 'archived');`);
registry.close();

function context(request: Request) { return { request } as Parameters<typeof GET>[0]; }
function get(email: string) {
  return GET(context(new Request(`${origin}/api/session-recording-settings?email=${encodeURIComponent(email)}`)));
}
function put(body: unknown, requestOrigin: string | null = origin) {
  return PUT(context(new Request(`${origin}/api/session-recording-settings`, {
    method: 'PUT',
    headers: { ...(requestOrigin === null ? {} : { Origin: requestOrigin }), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })));
}

test.after(async () => {
  getSessionStore().close();
  await rm(directory, { recursive: true, force: true });
});

test('preferences default off independently of existing sessions and persist across reopened stores', () => {
  let store = new SessionStore(sessionDirectory);
  store.create(alice, { date: '2026-09-22', title: 'Historical session' });
  assert.deepEqual(store.getRecordingPreference(alice), { enabled: false, revision: 0, updatedAt: null });
  assert.deepEqual(store.getRecordingPreference(bob), { enabled: false, revision: 0, updatedAt: null });
  assert.throws(() => store.assertRecordingEnabled(alice), SessionRecordingDisabledError);
  const enabled = store.setRecordingPreference(alice, true, 0);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.revision, 1);
  assert.equal(typeof enabled.updatedAt, 'number');
  assert.deepEqual(store.assertRecordingEnabled(alice), enabled);
  assert.deepEqual(store.getRecordingPreference(bob), { enabled: false, revision: 0, updatedAt: null });
  store.close();

  store = new SessionStore(sessionDirectory);
  assert.deepEqual(store.getRecordingPreference(alice), enabled);
  assert.deepEqual(store.getRecordingPreference(bob), { enabled: false, revision: 0, updatedAt: null });
  const disabled = store.setRecordingPreference(alice, false, 1);
  assert.equal(disabled.revision, 2);
  assert.throws(() => store.assertRecordingEnabled(alice), SessionRecordingDisabledError);
  const reenabled = store.setRecordingPreference(alice, true, 2);
  assert.throws(() => store.assertRecordingEnabled(alice, 1), SessionConflictError);
  assert.deepEqual(store.assertRecordingEnabled(alice, 3), reenabled);
  assert.deepEqual(store.recordingHistory(alice), [reenabled, disabled, enabled].map(pref => ({ ...pref, source: 'settings' })));
  assert.deepEqual(store.recordingHistory(bob), []);
  store.close();
});

test('compare-and-set rejects stale writes across two stores and validates inputs', () => {
  const first = new SessionStore(sessionDirectory);
  const second = new SessionStore(sessionDirectory);
  const current = first.getRecordingPreference(alice);
  const changed = second.setRecordingPreference(alice, false, current.revision);
  assert.throws(() => first.setRecordingPreference(alice, true, current.revision), SessionConflictError);
  assert.deepEqual(first.getRecordingPreference(alice), changed);
  assert.throws(() => first.setRecordingPreference(alice, 'yes' as any, changed.revision), /enabled must be a boolean/);
  assert.throws(() => first.setRecordingPreference(alice, true, 1.5), /expectedRevision must be a nonnegative integer/);
  first.close();
  second.close();
});

test('guarded writes refuse stale or disabled recording without mutating sessions or files', () => {
  const dataDir = join(directory, 'guarded-session-data');
  const store = new SessionStore(dataDir);
  const email = 'guard@example.com';
  const session = store.create(email, { date: '2026-09-22', title: 'Typed notes remain available' });
  store.setRecordingPreference(email, true, 0);
  store.setRecordingPreference(email, false, 1);
  const draft = emptySessionDraft(session.date, session.title);
  assert.throws(() => store.save(email, session.id, session.revision, draft, 1), SessionConflictError);
  assert.throws(() => store.attachAudio(email, session.id, 'dictation', 'private.m4a', Buffer.from('audio'), session.revision, undefined, 1), SessionConflictError);
  assert.throws(() => store.attachAudio(email, session.id, 'dictation', 'private.m4a', Buffer.from('audio'), session.revision, undefined, 2), SessionRecordingDisabledError);
  assert.equal(store.get(email, session.id)?.revision, session.revision);
  assert.deepEqual(readdirSync(join(dataDir, 'audio')), []);
  const typed = store.save(email, session.id, session.revision, draft);
  assert.equal(typed.revision, session.revision + 1);
  store.close();
});

test('job authorization revision survives reopening and changes only on explicit retry', () => {
  const dataDir = join(directory, 'durable-job-data');
  const sessions = new SessionStore(dataDir);
  const email = 'queued@example.com';
  const session = sessions.create(email, { date: '2026-09-22', title: 'Queued recording' });
  sessions.setRecordingPreference(email, true, 0);
  let jobs = new SessionProcessingStore(dataDir);
  const job = jobs.enqueue({ clientEmail: email, sessionId: session.id, kind: 'session', filename: 'audio.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: 'queue-one', expectedRevision: session.revision, recordingRevision: 1 });
  assert.equal(job.recordingRevision, 1);
  jobs.transition(job.id, 'failed', 'test');
  jobs.close();
  sessions.setRecordingPreference(email, false, 1);
  sessions.setRecordingPreference(email, true, 2);
  jobs = new SessionProcessingStore(dataDir);
  assert.equal(jobs.getById(email, job.id)?.recordingRevision, 1);
  assert.throws(() => sessions.assertRecordingEnabled(email, jobs.getById(email, job.id)!.recordingRevision!), SessionConflictError);
  assert.equal(jobs.retry(email, job.id, 3).recordingRevision, 3);
  jobs.close();
  sessions.close();
});

test('API validates origin and payload, and refuses unknown or archived clients', async () => {
  assert.deepEqual((await (await get(bob)).json()).recording, { enabled: false, revision: 0, updatedAt: null });
  assert.equal((await get(archived)).status, 400);
  assert.equal((await get('missing@example.com')).status, 400);
  assert.equal((await get('invalid')).status, 400);
  assert.equal((await put({ email: bob, enabled: true, expectedRevision: 0 }, null)).status, 403);
  assert.equal((await put({ email: bob, enabled: true, expectedRevision: 0 }, 'https://other.example.test')).status, 403);
  const malformed = await PUT(context(new Request(`${origin}/api/session-recording-settings`, {
    method: 'PUT', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{bad-json',
  })));
  assert.equal(malformed.status, 400);
  for (const body of [
    { email: bob, enabled: 'true', expectedRevision: 0 },
    { email: bob, enabled: true, expectedRevision: -1 },
    { email: bob, enabled: true, expectedRevision: 0.5 },
    { email: bob, enabled: true, expectedRevision: '0' },
    { email: bob, enabled: true, expectedRevision: 0, ignored: true },
  ]) assert.equal((await put(body)).status, 400);
  assert.equal((await put({ email: archived, enabled: true, expectedRevision: 0 })).status, 400);
  assert.equal((await put({ email: 'missing@example.com', enabled: true, expectedRevision: 0 })).status, 400);
  const first = await put({ email: bob, enabled: true, expectedRevision: 0 });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).recording.revision, 1);
  assert.equal((await put({ email: bob, enabled: false, expectedRevision: 0 })).status, 409);
  assert.equal((await (await get(bob)).json()).recording.enabled, true);
  assert.equal((await get(bob)).headers.get('Cache-Control'), 'private, no-store');
});

test('client registry is read only and refuses missing registry', () => {
  requireActiveSessionClient(alice.toUpperCase());
  const previous = process.env.COACH_OS_DB_PATH;
  process.env.COACH_OS_DB_PATH = join(directory, 'missing.db');
  try {
    assert.throws(() => requireActiveSessionClient(alice), /Client registry is unavailable/);
  } finally { process.env.COACH_OS_DB_PATH = previous; }
});
