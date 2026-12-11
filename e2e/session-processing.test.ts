import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { SessionProcessingStore } from '../tools/coach-os/src/lib/sessionProcessing';
import { SessionJobProcessor, type MediaPreparer, type SessionProcessingProvider } from '../tools/coach-os/src/lib/sessionProcessingWorker';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';
import { POST, GET, getSessionProcessingStore } from '../tools/coach-os/src/pages/api/session-jobs';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';

const require = createRequire(import.meta.url);
const Database = require('../tools/coach-os/node_modules/better-sqlite3');

const directories: string[] = [];
async function setup(recordingEnabled = true) {
  const directory = await mkdtemp(join(tmpdir(), 'legacybrand-processing-'));
  directories.push(directory);
  const sessions = new SessionStore(directory);
  if (recordingEnabled) sessions.setRecordingPreference('client@example.com', true, 0);
  return { directory, sessions, jobs: new SessionProcessingStore(directory) };
}
test.after(async () => { await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true }))); });

const media: MediaPreparer = { async prepare(job) { return [{ path: job.sourcePath, offset: 0 }]; } };
function provider(): SessionProcessingProvider & { draftInputs: string[]; metadataInputs: string[] } {
  return {
    draftInputs: [],
    metadataInputs: [],
    async transcribe(path) { const text = path.includes('private') ? 'PRIVATE DICTATION' : 'client session'; return { raw: { provider: text }, segments: [{ start: 0, end: 2, speaker: 'A', text }] }; },
    async draft(input) { this.draftInputs.push(JSON.stringify(input.transcript)); return { notes: { subjective: 'Client report', objective: 'Observed setup', assessment: 'Review needed', plan: 'Repeat agreed work' }, recap: { overview: '', topics: [], takeaways: 'Setup reviewed', feedback: 'Client feedback', nextSteps: 'Repeat agreed work' } }; },
    async metadata(input) { this.metadataInputs.push(JSON.stringify(input)); return { overview: 'We reviewed setup and agreed practice.' }; },
    async draftDictation() { return 'PRIVATE DICTATION'; },
  };
}

test('deduplicates content and stable idempotency keys while preserving originals', async () => {
  const { directory, sessions, jobs } = await setup();
  try {
    const session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Intake' });
    const input = { clientEmail: 'client@example.com', sessionId: session.id, kind: 'session' as const, filename: 'recording.mp4', mimeType: 'video/mp4', bytes: Buffer.from('original bytes'), idempotencyKey: 'phone-upload-1', expectedRevision: session.revision };
    const first = jobs.enqueue(input);
    const repeated = jobs.enqueue(input);
    const sameContent = jobs.enqueue({ recordingRevision: 1, ...input, idempotencyKey: 'phone-upload-2' });
    assert.equal(repeated.id, first.id);
    assert.equal(sameContent.id, first.id);
    assert.equal(await readFile(first.sourcePath, 'utf8'), 'original bytes');
    assert.throws(() => jobs.enqueue({ recordingRevision: 1, ...input, bytes: Buffer.from('different'), idempotencyKey: 'phone-upload-1' }), /different content/i);
    const reopened = new SessionProcessingStore(directory);
    try { assert.equal(reopened.list('client@example.com').length, 1); } finally { reopened.close(); }
  } finally { jobs.close(); sessions.close(); }
});

test('reserved session and audio identities recover intake without another revision', async () => {
  const { sessions, jobs } = await setup();
  try {
    const fingerprint = 'a'.repeat(64);
    const reservation = jobs.reserveIntake({ clientEmail: 'client@example.com', idempotencyKey: 'crash-recovery', fingerprint });
    let session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Recovered intake' }, reservation.sessionId);
    const attachedRevision = jobs.planAttachment('client@example.com', 'crash-recovery', session.revision + 1);
    session = sessions.attachAudio('client@example.com', session.id, 'session', 'recording.m4a', Buffer.from('audio'), attachedRevision - 1, reservation.assetId);
    assert.equal(session.revision, attachedRevision);
    const repeated = jobs.reserveIntake({ clientEmail: 'client@example.com', idempotencyKey: 'crash-recovery', fingerprint });
    const recovered = sessions.create('client@example.com', { date: '2026-09-14', title: 'Recovered intake' }, repeated.sessionId);
    const unchanged = sessions.attachAudio('client@example.com', recovered.id, 'session', 'recording.m4a', Buffer.from('audio'), attachedRevision - 1, repeated.assetId);
    assert.equal(unchanged.revision, attachedRevision);
    assert.throws(() => jobs.reserveIntake({ clientEmail: 'client@example.com', idempotencyKey: 'crash-recovery', fingerprint: 'b'.repeat(64) }), /different content or metadata/i);
  } finally { jobs.close(); sessions.close(); }
});

test('retry resumes from transcription checkpoints after a worker failure', async () => {
  const { directory, sessions, jobs } = await setup();
  try {
    const session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Restart' });
    const job = jobs.enqueue({ recordingRevision: 1, clientEmail: 'client@example.com', sessionId: session.id, kind: 'session', filename: 'recording.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: 'restart', expectedRevision: 1 });
    const chunks = [join(directory, 'chunk-0.mp3'), join(directory, 'chunk-1.mp3')];
    await Promise.all(chunks.map((path) => writeFile(path, 'audio')));
    let calls = 0;
    const flaky = provider();
    flaky.transcribe = async () => { calls++; if (calls === 2) throw new Error('temporary provider failure'); return { raw: { call: calls }, segments: [{ start: 0, end: 1, speaker: 'A', text: `chunk ${calls}` }] }; };
    const processor = new SessionJobProcessor(jobs, sessions, flaky, { async prepare() { return chunks.map((path, index) => ({ path, offset: index * 1.25 })); } });
    assert.equal((await processor.processOne())?.state, 'failed');
    const reopened = new SessionProcessingStore(directory);
    try { assert.deepEqual(reopened.list('client@example.com')[0].progress, { completedChunks: 1, totalChunks: 2 }); }
    finally { reopened.close(); }
    assert.deepEqual(jobs.retry('client@example.com', job.id).progress, { completedChunks: 1, totalChunks: 2 });
    assert.equal((await processor.processOne())?.state, 'completed');
    assert.deepEqual(jobs.getById('client@example.com', job.id)?.progress, { completedChunks: 2, totalChunks: 2 });
    assert.equal(calls, 3, 'the completed first chunk was read from its checkpoint');
    assert.equal(sessions.get('client@example.com', session.id)?.segments.length, 2);
  } finally { jobs.close(); sessions.close(); }
});

test('a reclaimed job fences the stale worker from checkpoints and final state', async () => {
  const { directory, sessions, jobs } = await setup();
  try {
    const session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Lease fencing' });
    jobs.enqueue({ recordingRevision: 1, clientEmail: 'client@example.com', sessionId: session.id, kind: 'session', filename: 'recording.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: 'lease', expectedRevision: session.revision });
    const stale = jobs.claim()!;
    const database = new Database(join(directory, 'session-jobs.sqlite'));
    database.prepare('UPDATE session_jobs SET lease_until = 0 WHERE id = ?').run(stale.id);
    database.close();
    const current = jobs.claim()!;
    assert.equal(current.attempts, stale.attempts + 1);
    assert.throws(() => jobs.writeCheckpoint(stale.id, 'stale.json', {}, stale.attempts), /lease/i);
    assert.throws(() => jobs.transition(stale.id, 'completed', undefined, stale.attempts), /lease/i);
    assert.equal(jobs.transition(current.id, 'completed', undefined, current.attempts).state, 'completed');
  } finally { jobs.close(); sessions.close(); }
});

test('changed reviews produce recoverable conflicts without overwriting coach edits', async () => {
  const { sessions, jobs } = await setup();
  try {
    const session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Conflict' });
    const job = jobs.enqueue({ recordingRevision: 1, clientEmail: 'client@example.com', sessionId: session.id, kind: 'session', filename: 'recording.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: 'conflict', expectedRevision: session.revision });
    const edited = { date: session.date, title: session.title, notes: { ...session.notes, subjective: 'Coach edit survives' }, recap: session.recap, segments: session.segments, checklist: session.checklist, dictation: session.dictation };
    sessions.save('client@example.com', session.id, session.revision, edited);
    const result = await new SessionJobProcessor(jobs, sessions, provider(), media).processOne();
    assert.equal(result?.state, 'conflict');
    assert.equal(sessions.get('client@example.com', session.id)?.notes.subjective, 'Coach edit survives');
    assert.ok(jobs.readCheckpoint(job.id, 'generated-transcript.json'));
  } finally { jobs.close(); sessions.close(); }
});

test('regenerate redrafts from the reviewed transcript without preparing or transcribing audio again', async () => {
  const { sessions, jobs } = await setup();
  try {
    let session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Regenerate' });
    const job = jobs.enqueue({ recordingRevision: 1, clientEmail: 'client@example.com', sessionId: session.id, kind: 'session', filename: 'recording.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: 'regenerate', expectedRevision: session.revision });
    const fake = provider();
    const calls: string[] = [];
    const transcribe = fake.transcribe.bind(fake);
    fake.transcribe = async (path) => { calls.push('transcribe'); return transcribe(path); };
    const countedMedia: MediaPreparer = { async prepare(record, outputDir) { calls.push('prepare'); return media.prepare(record, outputDir); } };
    const processor = new SessionJobProcessor(jobs, sessions, fake, countedMedia);
    assert.equal((await processor.processOne())?.state, 'completed');
    session = sessions.get('client@example.com', session.id)!;
    const reviewed = session.segments.map((segment) => ({ ...segment, text: 'client session, corrected by the coach', reviewed: true }));
    const checklistKey = Object.keys(session.checklist)[0];
    session = sessions.save('client@example.com', session.id, session.revision, { date: session.date, title: session.title, notes: session.notes, recap: session.recap, segments: reviewed, checklist: { ...session.checklist, [checklistKey]: true }, dictation: session.dictation });
    sessions.approve('client@example.com', session.id, session.revision, 'recap');
    session = sessions.get('client@example.com', session.id)!;
    assert.ok(session.approvals.recap);
    fake.draft = async (input) => { fake.draftInputs.push(JSON.stringify(input.transcript)); return { notes: { subjective: 'Regenerated report', objective: 'Regenerated setup', assessment: 'Regenerated assessment', plan: 'Regenerated plan' }, recap: { overview: '', topics: [], takeaways: 'Regenerated takeaways', feedback: 'Regenerated feedback', nextSteps: 'Regenerated next steps' } }; };
    const queued = jobs.regenerate('client@example.com', job.id, session.revision, 1);
    assert.equal(queued.state, 'queued');
    assert.equal(queued.regenerate, true);
    assert.equal(queued.expectedRevision, session.revision);
    assert.equal(jobs.readCheckpoint(job.id, 'generated-draft.json'), null, 'draft checkpoints are cleared');
    assert.equal(jobs.readCheckpoint(job.id, 'generated-recap-metadata.json'), null);
    assert.equal(jobs.readCheckpoint(job.id, 'final-draft.json'), null);
    assert.ok(jobs.readCheckpoint(job.id, 'generated-transcript.json'), 'transcription checkpoints stay');
    assert.equal((await processor.processOne())?.state, 'completed');
    const regenerated = sessions.get('client@example.com', session.id)!;
    assert.deepEqual(calls, ['prepare', 'transcribe'], 'audio is neither prepared nor transcribed again');
    assert.match(fake.draftInputs.at(-1)!, /corrected by the coach/);
    assert.equal(regenerated.notes.subjective, 'Regenerated report');
    assert.equal(regenerated.recap.takeaways, 'Regenerated takeaways');
    assert.equal(regenerated.recap.overview, 'We reviewed setup and agreed practice.');
    assert.deepEqual(regenerated.segments, reviewed, 'the reviewed transcript is kept');
    assert.equal(regenerated.checklist[checklistKey], true, 'checklist progress is kept');
    assert.equal(regenerated.revision, session.revision + 1);
    assert.deepEqual(regenerated.approvals, { recap: null, transcript: null }, 'regenerated content needs approval again');
    assert.equal((jobs.readCheckpoint(job.id, 'generated-transcript.json') as { segments: Array<{ text: string }> }).segments[0].text, 'client session', 'the provider transcript record is untouched');
    assert.equal(jobs.list('client@example.com')[0].kind, 'session');
  } finally { jobs.close(); sessions.close(); }
});

test('regenerate resolves a conflicted job from its retained transcript and refuses other work', async () => {
  const { sessions, jobs } = await setup();
  try {
    let session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Regenerate after conflict' });
    const job = jobs.enqueue({ recordingRevision: 1, clientEmail: 'client@example.com', sessionId: session.id, kind: 'session', filename: 'recording.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: 'conflict-then-regenerate', expectedRevision: session.revision });
    sessions.save('client@example.com', session.id, session.revision, { date: session.date, title: session.title, notes: { ...session.notes, subjective: 'Coach edit before processing' }, recap: session.recap, segments: session.segments, checklist: session.checklist, dictation: session.dictation });
    const processor = new SessionJobProcessor(jobs, sessions, provider(), media);
    assert.equal((await processor.processOne())?.state, 'conflict');
    session = sessions.get('client@example.com', session.id)!;
    assert.equal(session.segments.length, 0, 'the conflicted job never reached the review');
    jobs.regenerate('client@example.com', job.id, session.revision, 1);
    assert.equal((await processor.processOne())?.state, 'completed');
    const regenerated = sessions.get('client@example.com', session.id)!;
    assert.equal(regenerated.segments.length, 1, 'the retained transcript fills the review');
    assert.equal(regenerated.notes.subjective, 'Client report', 'regenerate explicitly replaces the coach note');
    assert.equal(regenerated.revision, session.revision + 1);
    const dictation = jobs.enqueue({ recordingRevision: 1, clientEmail: 'client@example.com', sessionId: session.id, kind: 'dictation', filename: 'private.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('private'), idempotencyKey: 'regenerate-dictation', expectedRevision: regenerated.revision });
    assert.throws(() => jobs.regenerate('client@example.com', dictation.id, regenerated.revision, 1), /client session/i);
    const pending = jobs.enqueue({ recordingRevision: 1, clientEmail: 'client@example.com', sessionId: session.id, kind: 'session', filename: 'second.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('second recording'), idempotencyKey: 'regenerate-queued', expectedRevision: regenerated.revision });
    assert.throws(() => jobs.regenerate('client@example.com', pending.id, regenerated.revision, 1), /completed or conflicted/i);
    assert.throws(() => jobs.regenerate('client@example.com', job.id, 0, 1), /expectedRevision/i);
  } finally { jobs.close(); sessions.close(); }
});

test('private dictation uses a separate provider path and never enters recap generation', async () => {
  const { sessions, jobs } = await setup();
  try {
    let session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Privacy' });
    jobs.enqueue({ recordingRevision: 1, clientEmail: 'client@example.com', sessionId: session.id, kind: 'session', filename: 'session.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('session'), idempotencyKey: 'session', expectedRevision: session.revision });
    const fake = provider();
    await new SessionJobProcessor(jobs, sessions, fake, media).processOne();
    const metadataCallsAfterSession = fake.metadataInputs.length;
    session = sessions.get('client@example.com', session.id)!;
    jobs.enqueue({ recordingRevision: 1, clientEmail: 'client@example.com', sessionId: session.id, kind: 'dictation', filename: 'private.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('private'), idempotencyKey: 'private', expectedRevision: session.revision });
    await new SessionJobProcessor(jobs, sessions, fake, media).processOne();
    const completed = sessions.get('client@example.com', session.id)!;
    assert.equal(completed.dictation.note, 'PRIVATE DICTATION');
    assert.equal(completed.recap.takeaways, 'Setup reviewed');
    assert.equal(fake.draftInputs.some((input) => input.includes('PRIVATE DICTATION')), false);
    assert.equal(fake.metadataInputs.length, metadataCallsAfterSession, 'private dictation never invokes recap metadata generation');
    assert.equal(fake.metadataInputs.some((input) => input.includes('PRIVATE DICTATION')), false);
  } finally { jobs.close(); sessions.close(); }
});

test('job API accepts bearer intake, lists scoped jobs, and retries failures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'legacybrand-processing-route-'));
  directories.push(directory);
  process.env.COACH_OS_SESSION_DATA_DIR = directory;
  process.env.COACH_OS_DB_PATH = join(directory, 'coach.db');
  process.env.COACH_OS_SESSION_INGEST_TOKEN = 'test-ingest-token';
  const registry = new Database(process.env.COACH_OS_DB_PATH);
  registry.exec("CREATE TABLE clients (email TEXT PRIMARY KEY, status TEXT); INSERT INTO clients VALUES ('client@example.com', 'active')");
  registry.close();
  const form = new FormData();
  form.set('email', 'client@example.com'); form.set('date', '2026-09-14'); form.set('title', 'Route'); form.set('kind', 'session'); form.set('idempotencyKey', 'route-1');
  form.set('file', new File([Buffer.from('audio')], 'session.m4a', { type: 'audio/mp4' }));
  const request = new Request('https://coach.example/api/session-jobs', { method: 'POST', headers: { Authorization: 'Bearer test-ingest-token' }, body: form });
  const blocked = await POST({ request: request.clone() } as any);
  assert.equal(blocked.status, 403, 'bearer intake cannot bypass the default Off setting');
  assert.equal((await blocked.json()).code, 'recording_off', 'the Session Inbox keys its refused receipt on this code');
  assert.equal(getSessionStore().list('client@example.com').length, 0, 'blocked uploads do not create sessions');
  assert.equal(getSessionProcessingStore().list('client@example.com').length, 0);
  getSessionStore().setRecordingPreference('client@example.com', true, 0);
  const created = await POST({ request } as any);
  assert.equal(created.status, 201);
  const body = await created.json() as any;
  const revisionAfterUpload = getSessionStore().get('client@example.com', body.sessionId)!.revision;
  const duplicateForm = new FormData();
  duplicateForm.set('email', 'client@example.com'); duplicateForm.set('id', body.sessionId); duplicateForm.set('kind', 'session'); duplicateForm.set('idempotencyKey', 'route-2');
  duplicateForm.set('file', new File([Buffer.from('audio')], 'same-session.m4a', { type: 'audio/mp4' }));
  const duplicate = await POST({ request: new Request('https://coach.example/api/session-jobs', { method: 'POST', headers: { Authorization: 'Bearer test-ingest-token' }, body: duplicateForm }) } as any);
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json() as any).job.id, body.job.id);
  assert.equal(getSessionStore().get('client@example.com', body.sessionId)!.revision, revisionAfterUpload, 'content dedup does not reattach audio or invalidate review state');
  const listed = await GET({ request: new Request(`https://coach.example/api/session-jobs?email=client@example.com&id=${body.sessionId}`) } as any);
  assert.equal((await listed.json() as any).jobs.length, 1);
  getSessionProcessingStore().transition(body.job.id, 'failed', 'synthetic');
  getSessionStore().setRecordingPreference('client@example.com', false, 1);
  const blockedRetry = await POST({ request: new Request('https://coach.example/api/session-jobs', { method: 'POST', headers: { Authorization: 'Bearer test-ingest-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'client@example.com', jobId: body.job.id, action: 'retry' }) }) } as any);
  assert.equal(blockedRetry.status, 403);
  assert.equal(getSessionProcessingStore().getById('client@example.com', body.job.id)?.state, 'failed');
  getSessionStore().setRecordingPreference('client@example.com', true, 2);
  const retry = await POST({ request: new Request('https://coach.example/api/session-jobs', { method: 'POST', headers: { Authorization: 'Bearer test-ingest-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'client@example.com', jobId: body.job.id, action: 'retry' }) }) } as any);
  assert.equal((await retry.json() as any).job.state, 'queued');
  getSessionProcessingStore().transition(body.job.id, 'completed');
  const regenerateRequest = () => new Request('https://coach.example/api/session-jobs', { method: 'POST', headers: { Authorization: 'Bearer test-ingest-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'client@example.com', jobId: body.job.id, action: 'regenerate' }) });
  const noTranscript = await POST({ request: regenerateRequest() } as any);
  assert.equal(noTranscript.status, 400);
  assert.match((await noTranscript.json() as any).error, /no transcript/i);
  assert.equal(getSessionProcessingStore().getById('client@example.com', body.job.id)?.state, 'completed', 'a refused regenerate leaves the job alone');
  const reviewed = getSessionStore().get('client@example.com', body.sessionId)!;
  const withTranscript = getSessionStore().save('client@example.com', reviewed.id, reviewed.revision, { date: reviewed.date, title: reviewed.title, notes: reviewed.notes, recap: reviewed.recap, segments: [{ id: 'route-0-0', start: 0, end: 1, speaker: 'A', text: 'hello', reviewed: true }], checklist: reviewed.checklist, dictation: reviewed.dictation });
  const regenerate = await POST({ request: regenerateRequest() } as any);
  assert.equal(regenerate.status, 200);
  const regenerateBody = await regenerate.json() as any;
  assert.equal(regenerateBody.job.state, 'queued');
  assert.equal(regenerateBody.job.kind, 'session');
  const regenerating = getSessionProcessingStore().getById('client@example.com', body.job.id)!;
  assert.equal(regenerating.regenerate, true);
  assert.equal(regenerating.expectedRevision, withTranscript.revision);
  assert.equal(regenerating.recordingRevision, getSessionStore().getRecordingPreference('client@example.com').revision, 'the regenerate request records the current recording authorization');
  getSessionProcessingStore().close(); getSessionStore().close();
});

test('job API refuses a wrong upload token even when the Origin matches', async () => {
  const savedOrigin = process.env.COACH_OS_PUBLIC_ORIGIN;
  delete process.env.COACH_OS_PUBLIC_ORIGIN;
  process.env.COACH_OS_SESSION_INGEST_TOKEN = 'test-ingest-token';
  try {
    // An invalid action fails with 400 after auth and before any store access, so 400 means "auth passed".
    const post = (headers: Record<string, string>) => POST({ request: new Request('https://coach.example/api/session-jobs', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ email: 'client@example.com', action: 'none' }) }) } as any);
    const stale = await post({ Origin: 'https://coach.example', Authorization: 'Bearer stale-token' });
    assert.equal(stale.status, 401, 'a stale or mistyped token is refused, so a native app finds out at once');
    assert.match((await stale.json() as any).error, /upload token/i);
    assert.equal((await post({ Origin: 'https://coach.example', Authorization: 'Basic abc' })).status, 401, 'any other Authorization scheme is refused too');
    assert.equal((await post({ Origin: 'https://coach.example' })).status, 400, 'the browser path (matching Origin, no Authorization) is unchanged');
    assert.equal((await post({ Authorization: 'Bearer test-ingest-token' })).status, 400, 'a valid token passes without Origin');
    assert.equal((await post({})).status, 403);
  } finally {
    if (savedOrigin === undefined) delete process.env.COACH_OS_PUBLIC_ORIGIN; else process.env.COACH_OS_PUBLIC_ORIGIN = savedOrigin;
  }
});

for (const kind of ['session', 'dictation'] as const) {
  test(`queued ${kind} processing makes no media or provider calls while recording is off`, async () => {
    const { sessions, jobs } = await setup(false);
    try {
      const session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Recording off' });
      const job = jobs.enqueue({ recordingRevision: 1, clientEmail: session.clientEmail, sessionId: session.id, kind, filename: 'audio.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: 'off', expectedRevision: session.revision });
      let forbiddenCalls = 0;
      const noCalls = async (): Promise<never> => { forbiddenCalls++; assert.fail('Disabled clients must not be processed'); };
      const result = await new SessionJobProcessor(jobs, sessions, { transcribe: noCalls, draft: noCalls, metadata: noCalls, draftDictation: noCalls }, { prepare: noCalls }).processOne();
      assert.equal(result?.state, 'failed');
      assert.match(result!.error!, /recording.*(off|changed)/i);
      assert.equal(forbiddenCalls, 0);
      assert.equal(sessions.get(session.clientEmail, session.id)?.revision, session.revision);
      assert.equal(jobs.readCheckpoint(job.id, 'generated-transcript.json'), null);
    } finally { jobs.close(); sessions.close(); }
  });
}

for (const scenario of ['queued', 'interrupted', 'legacy'] as const) {
  test(`${scenario} work cannot resume after recording changes without an explicit retry`, async () => {
    const { directory, sessions, jobs } = await setup();
    const session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Restart guard' });
    const job = jobs.enqueue({ ...(scenario === 'legacy' ? {} : { recordingRevision: 1 }), clientEmail: session.clientEmail, sessionId: session.id, kind: 'session', filename: 'audio.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: scenario, expectedRevision: session.revision });
    if (scenario === 'interrupted') {
      jobs.claim();
      const database = new Database(join(directory, 'session-jobs.sqlite'));
      database.prepare('UPDATE session_jobs SET lease_until = 0 WHERE id = ?').run(job.id);
      database.close();
    }
    sessions.setRecordingPreference(session.clientEmail, false, 1);
    sessions.setRecordingPreference(session.clientEmail, true, 2);
    jobs.close(); sessions.close();

    const reopenedJobs = new SessionProcessingStore(directory);
    const reopenedSessions = new SessionStore(directory);
    try {
      let forbiddenCalls = 0;
      const noCalls = async (): Promise<never> => { forbiddenCalls++; assert.fail('Old work must require explicit retry'); };
      const blocked = await new SessionJobProcessor(reopenedJobs, reopenedSessions, { transcribe: noCalls, draft: noCalls, metadata: noCalls, draftDictation: noCalls }, { prepare: noCalls }).processOne();
      assert.equal(blocked?.state, 'failed');
      assert.equal(forbiddenCalls, 0);
      assert.equal(reopenedSessions.get(session.clientEmail, session.id)?.revision, session.revision);
      const recording = reopenedSessions.assertRecordingEnabled(session.clientEmail);
      reopenedJobs.retry(session.clientEmail, job.id, recording.revision);
      assert.equal((await new SessionJobProcessor(reopenedJobs, reopenedSessions, provider(), media).processOne())?.state, 'completed');
    } finally { reopenedJobs.close(); reopenedSessions.close(); }
  });
}

for (const phase of ['prepare', 'transcribe', 'draft', 'metadata', 'dictation'] as const) {
  test(`revoking recording during ${phase} prevents further processing even if re-enabled`, async () => {
    const { sessions, jobs } = await setup();
    try {
      const session = sessions.create('client@example.com', { date: '2026-09-14', title: 'Revoked in flight' });
      const job = jobs.enqueue({ recordingRevision: 1, clientEmail: session.clientEmail, sessionId: session.id, kind: phase === 'dictation' ? 'dictation' : 'session', filename: 'audio.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: phase, expectedRevision: session.revision });
      const revoke = () => {
        sessions.setRecordingPreference(session.clientEmail, false, 1);
        sessions.setRecordingPreference(session.clientEmail, true, 2);
      };
      const calls: string[] = [];
      const fake = provider();
      for (const name of ['transcribe', 'draft', 'metadata', 'draftDictation'] as const) {
        const original = fake[name].bind(fake) as (...args: any[]) => Promise<any>;
        (fake[name] as (...args: any[]) => Promise<any>) = async (...args) => {
          calls.push(name);
          const result = await original(...args);
          if (name === phase || (name === 'draftDictation' && phase === 'dictation')) revoke();
          return result;
        };
      }
      const guardedMedia: MediaPreparer = { async prepare(record) {
        calls.push('prepare');
        if (phase === 'prepare') revoke();
        return [{ path: record.sourcePath, offset: 0 }, { path: record.sourcePath, offset: 5 }];
      } };
      const result = await new SessionJobProcessor(jobs, sessions, fake, guardedMedia).processOne();
      assert.equal(result?.state, 'failed');
      assert.match(result!.error!, /recording.*changed/i);
      assert.equal(calls.at(-1), phase === 'dictation' ? 'draftDictation' : phase);
      if (phase === 'transcribe') assert.equal(calls.filter((call) => call === 'transcribe').length, 1);
      assert.equal(sessions.get(session.clientEmail, session.id)?.revision, session.revision);
      assert.equal(jobs.readCheckpoint(job.id, 'final-draft.json'), null);
    } finally { jobs.close(); sessions.close(); }
  });
}
