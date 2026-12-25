import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { createMemoryLiveAudioStore } from '../tools/coach-os/src/lib/liveSessionAudioStore';
import { recoverPendingLiveRecordings } from '../tools/coach-os/src/lib/liveSessionAudioUpload';
import { LiveSessionTranscriptPoller } from '../tools/coach-os/src/lib/liveSessionTranscript';
import { SessionJobProcessor, type SessionProcessingProvider } from '../tools/coach-os/src/lib/sessionProcessingWorker';

/** Call recordings that reach Coach OS after the draft was written, or on a retry, through the real upload route. */
const ALICE = 'alice@example.com';
const ORIGIN = 'https://coach.example.test';
const START = 1_800_000_000;
/** The coach's recorder started two seconds into the call; the first cue is three seconds after that. */
const RECORDER = START * 1000 + 2_000;

const dir = await mkdtemp(join(tmpdir(), 'coach-os-late-audio-'));
after(() => rm(dir, { recursive: true, force: true }));
const Database = createRequire(new URL('../tools/coach-os/package.json', import.meta.url))('better-sqlite3');
const registry = new Database(join(dir, 'registry.db'));
registry.exec(`CREATE TABLE clients (email TEXT PRIMARY KEY, name TEXT, status TEXT); INSERT INTO clients VALUES ('${ALICE}', 'Alice Example', 'active');`);
registry.close();
process.env.COACH_OS_SESSION_DATA_DIR = join(dir, 'sessions');
process.env.COACH_OS_DB_PATH = join(dir, 'registry.db');
process.env.COACH_OS_PUBLIC_ORIGIN = ORIGIN;
const { getSessionProcessingStore, getSessionStore } = await import('../tools/coach-os/src/lib/sessionRoute');
const { POST } = await import('../tools/coach-os/src/pages/api/session-jobs');
const sessions = getSessionStore();
const jobs = getSessionProcessingStore();
sessions.setRecordingPreference(ALICE, true, sessions.getRecordingPreference(ALICE).revision);
const revision = sessions.getRecordingPreference(ALICE).revision;
const call = (init: RequestInit) => POST({ request: new Request(`${ORIGIN}/api/session-jobs`, { ...init, headers: { ...init.headers, Origin: ORIGIN } }) } as Parameters<typeof POST>[0]);

async function pendingRecording(live: string) {
  const store = createMemoryLiveAudioStore();
  await store.createRecording({ liveSessionId: live, clientEmail: ALICE, date: '2027-01-15', title: 'Live session', mimeType: 'audio/webm', recordingRevision: revision, startedAt: RECORDER, updatedAt: RECORDER, status: 'pending-upload' });
  await store.appendChunk(live, 0, new Blob([Buffer.from(`audio of ${live}`)]));
  const fetchFn = (async (url: string, init?: RequestInit) => url.startsWith('/api/session-recording-settings')
    ? Response.json({ recording: sessions.getRecordingPreference(ALICE) })
    : call(init!)) as typeof fetch;
  return { store, recover: () => recoverPendingLiveRecordings({ email: ALICE, store, fetchFn }) };
}

const provider = (onDraft: () => void) => ({
  async draft() { onDraft(); return { notes: { subjective: 'AI', objective: '', assessment: '', plan: '' }, recap: { overview: '', topics: [], takeaways: 'AI', feedback: '', nextSteps: '' } }; },
  async metadata() { return { overview: 'AI overview.', topics: [] }; },
} as unknown as SessionProcessingProvider);

/** A transcript-only draft whose job ended in `state`. */
async function transcriptOnly(live: string, state: 'conflict' | 'failed') {
  jobs.recordLiveSessionConsent(live, ALICE, revision);
  const poller = new LiveSessionTranscriptPoller({
    libraryApiUrl: 'https://worker.example.test', jobs, sessions, headers: () => ({}), clientName: () => 'Alice Example', now: () => (START + 1_920) * 1000,
    fetchFn: (async (url: URL, init?: RequestInit) => {
      if (init?.method === 'POST') return Response.json({ ok: true });
      if (url.search) return Response.json({ sessions: [{ id: live, clientEmail: ALICE, startedAt: START, endedAt: START + 1_800 }] });
      return new Response(`${(START + 5) * 1000},p1,u1,coach,Coach,"Welcome back"\n${(START + 9) * 1000},p2,u2,client-x,Alice,"Hello"\n`);
    }) as typeof fetch,
  });
  assert.equal((await poller.pollOnce()).ingested, 1);
  const job = jobs.findByLiveSessionId(ALICE, live)!;
  const done = await new SessionJobProcessor(jobs, sessions, provider(() => {
    if (state === 'failed') throw new Error('provider down');
    const now = sessions.get(ALICE, job.sessionId)!;
    sessions.save(ALICE, now.id, now.revision, { date: now.date, title: now.title, notes: { ...now.notes, subjective: 'Coach typed this' }, recap: { ...now.recap, overview: 'Coach overview', takeaways: 'Coach takeaways' }, segments: now.segments, checklist: now.checklist, dictation: now.dictation });
  })).processOne();
  assert.equal(done?.state, state);
  return job;
}

test('a late recording joins a conflicted draft, keeps the edits, queues nothing, and lines up after a regeneration', async () => {
  const job = await transcriptOnly('live-late-conflict', 'conflict');
  const before = sessions.get(ALICE, job.sessionId)!;
  const pending = await pendingRecording('live-late-conflict');
  const result = await pending.recover();
  assert.deepEqual(result.failed.map(({ message }) => message), []);
  const session = sessions.get(ALICE, job.sessionId)!;
  assert.equal(session.audio.session, true);
  assert.deepEqual([session.notes, session.recap, session.approvals], [before.notes, before.recap, before.approvals]);
  assert.equal(jobs.getById(ALICE, job.id)!.state, 'conflict');
  assert.equal(jobs.claim(), null, 'attaching audio must not start processing');
  assert.equal((await pending.store.listForClient(ALICE)).length, 0);

  const response = await call({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: ALICE, action: 'regenerate', jobId: job.id }) });
  assert.equal(response.status, 200);
  assert.equal((await new SessionJobProcessor(jobs, sessions, provider(() => {})).processOne())?.state, 'completed');
  assert.deepEqual(sessions.get(ALICE, job.sessionId)!.segments.map(({ start }) => start), [3, 7]);
});

test('a late recording for a conflicted draft the coach already approved stays in the browser and leaves the approval alone', async () => {
  const job = await transcriptOnly('live-late-approved', 'conflict');
  const draft = sessions.get(ALICE, job.sessionId)!;
  sessions.approve(ALICE, job.sessionId, draft.revision, 'recap');
  const approved = sessions.get(ALICE, job.sessionId)!;
  const pending = await pendingRecording('live-late-approved');
  const result = await pending.recover();
  assert.equal((await pending.store.listForClient(ALICE)).length, 1, 'the only copy of the audio is kept');
  assert.deepEqual(sessions.get(ALICE, job.sessionId), approved);
  assert.match(result.failed[0].message, /already approved or published/);
});

test('a late recording for a failed draft says to retry processing instead of claiming it is still running', async () => {
  await transcriptOnly('live-late-failed', 'failed');
  const pending = await pendingRecording('live-late-failed');
  const result = await pending.recover();
  assert.equal((await pending.store.listForClient(ALICE)).length, 1);
  assert.doesNotMatch(result.failed[0].message, /still processing/);
  assert.match(result.failed[0].message, /Retry processing/);
});

test('an upload whose audio could not be written can be retried after the coach edits its draft', async () => {
  const live = 'live-late-write-failure';
  jobs.recordLiveSessionConsent(live, ALICE, revision);
  const pending = await pendingRecording(live);
  const attach = sessions.attachAudio;
  // A full disk: the draft and the planned revision are stored, the audio is not.
  sessions.attachAudio = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
  try { assert.equal((await pending.recover()).failed.length, 1); } finally { sessions.attachAudio = attach; }
  const draft = sessions.list(ALICE).map(({ id }) => sessions.get(ALICE, id)!).find((session) => !session.audio.session && session.revision === 1)!;
  sessions.save(ALICE, draft.id, draft.revision, { date: draft.date, title: draft.title, notes: { ...draft.notes, subjective: 'Typed meanwhile' }, recap: draft.recap, segments: draft.segments, checklist: draft.checklist, dictation: draft.dictation });
  assert.deepEqual((await pending.recover()).failed.map(({ message }) => message), []);
  assert.equal(sessions.get(ALICE, draft.id)!.audio.session, true);
  assert.equal(sessions.get(ALICE, draft.id)!.notes.subjective, 'Typed meanwhile');
});
