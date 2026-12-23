import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMemoryLiveAudioStore, stitchLiveAudioFile } from '../tools/coach-os/src/lib/liveSessionAudioStore';
import { recoverPendingLiveRecordings, uploadLiveSessionAudio } from '../tools/coach-os/src/lib/liveSessionAudioUpload';
import {
  createDualChannelRecorder,
  LIVE_AUDIO_TIMESLICE_MS,
  type AudioContextLike,
  type AudioNodeLike,
  type ConstantSourceLike,
  type GainNodeLike,
  type RecorderLike,
} from '../tools/coach-os/src/lib/liveSessionRecorder';
import {
  fetchTranscriptCsvWithRetry,
  LiveSessionTranscriptPoller,
  parseRealtimeTranscriptCsv,
  TranscriptSegmentLimitError,
} from '../tools/coach-os/src/lib/liveSessionTranscript';
import { SessionProcessingStore } from '../tools/coach-os/src/lib/sessionProcessing';
import {
  FfmpegMediaPreparer,
  SessionJobProcessor,
  type SessionProcessingProvider,
} from '../tools/coach-os/src/lib/sessionProcessingWorker';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';

/**
 * Live sessions Phase 2 (#581):
 * - Local dual-channel stereo Web Audio capture & IndexedDB chunk durability
 * - Mid-call consent revocation (stops capture & clears IndexedDB chunks)
 * - Reload crash recovery & upload to POST /api/session-jobs
 * - Workers AI transcript.csv parsing & NoSuchKey retry handling
 * - Poller consent re-verification & Option A vs. Option B (FFmpeg channelsplit)
 */

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function createFakeAudioEnv() {
  const events: string[] = [];
  let activeRecorder: (RecorderLike & { emitChunk(data: Blob): void; finishStop(): void }) | null = null;

  class FakeNode implements AudioNodeLike {
    channelCount?: number;
    channelCountMode?: ChannelCountMode;
    channelInterpretation?: ChannelInterpretation;
    constructor(readonly label: string) {}
    connect(destination: AudioNodeLike, _output?: number, input?: number) {
      const target = (destination as FakeNode).label ?? 'dest';
      events.push(`connect:${this.label}->${target}${input !== undefined ? `[in=${input}]` : ''}`);
      return destination;
    }
    disconnect() {
      events.push(`disconnect:${this.label}`);
    }
  }

  let gainCount = 0;
  let sourceCount = 0;
  const ctx: AudioContextLike = {
    state: 'running',
    async close() { events.push('audioCtx:close'); },
    createChannelMerger(n) {
      events.push(`merger:${n}`);
      return new FakeNode(`merger(${n})`);
    },
    createGain() {
      const node = new FakeNode(`gain-${++gainCount}`) as FakeNode & GainNodeLike;
      node.gain = { value: 1 };
      return node;
    },
    createConstantSource() {
      const node = new FakeNode('keepalive') as FakeNode & ConstantSourceLike;
      node.offset = { value: 1 };
      node.start = () => events.push('keepalive:start');
      node.stop = () => events.push('keepalive:stop');
      return node;
    },
    createMediaStreamDestination() {
      const node = new FakeNode('dest') as FakeNode & { stream: MediaStream };
      node.stream = { id: 'merged-stereo-stream' } as unknown as MediaStream;
      return node;
    },
    createMediaStreamSource(stream) {
      const id = (stream as unknown as { trackId?: string }).trackId ?? `src-${++sourceCount}`;
      events.push(`source:${id}`);
      return new FakeNode(`source(${id})`);
    },
  };

  const createMediaStream = (tracks: MediaStreamTrack[]) => ({ trackId: (tracks[0] as unknown as { id: string }).id } as unknown as MediaStream);

  const createMediaRecorder = (_stream: MediaStream, init: MediaRecorderOptions): RecorderLike => {
    events.push(`recorder:new:${init.mimeType}:${init.audioBitsPerSecond}`);
    let state = 'inactive';
    const rec: RecorderLike & { emitChunk(data: Blob): void; finishStop(): void } = {
      get state() { return state; },
      mimeType: init.mimeType ?? 'audio/webm',
      ondataavailable: null,
      onstop: null,
      onerror: null,
      start(timeslice?: number) {
        state = 'recording';
        events.push(`recorder:start:${timeslice}`);
      },
      stop() {
        if (state === 'inactive') return;
        state = 'inactive';
        events.push('recorder:stop');
        queueMicrotask(() => rec.onstop?.());
      },
      emitChunk(data: Blob) {
        rec.ondataavailable?.({ data });
      },
      finishStop() {
        rec.onstop?.();
      },
    };
    activeRecorder = rec;
    return rec;
  };

  return {
    events,
    getRecorder: () => activeRecorder!,
    deps: {
      createAudioContext: () => ctx,
      createMediaStream,
      createMediaRecorder,
      isTypeSupported: (mime: string) => mime === 'audio/webm;codecs=opus',
    },
  };
}

test('dual-channel recorder routes Coach to Left (0) and Client to Right (1), flushes 10s chunks, and stitches on end', async () => {
  const store = createMemoryLiveAudioStore();
  const fake = createFakeAudioEnv();
  const createRecording = store.createRecording;
  store.createRecording = meta => createRecording({ ...meta, startedAt: 1 }); // Simulate slow initial storage.
  const coachTrack = { id: 'coach-track-1' } as unknown as MediaStreamTrack;
  const clientTrack = { id: 'client-track-1' } as unknown as MediaStreamTrack;
  const clientTrack2 = { id: 'client-track-2' } as unknown as MediaStreamTrack;

  const recorder = createDualChannelRecorder({
    liveSessionId: 'live-session-0001',
    clientEmail: ALICE,
    date: '2026-12-06',
    title: 'Live session',
    recordingRevision: 3,
    store,
    ...fake.deps,
  });

  const beforeStart = Date.now();
  recorder.setCoachTrack(coachTrack);
  await recorder.start();
  recorder.setClientTrack(clientTrack);

  assert.ok(fake.events.includes('merger:2'));
  assert.ok(fake.events.includes('connect:gain-1->merger(2)[in=0]'), 'Coach gain connects to Left channel 0');
  assert.ok(fake.events.includes('connect:gain-2->merger(2)[in=1]'), 'Client gain connects to Right channel 1');
  assert.ok(fake.events.includes('keepalive:start'));
  assert.ok(fake.events.includes(`recorder:start:${LIVE_AUDIO_TIMESLICE_MS}`));

  // Client reconnects with a new audio track mid-call without stopping MediaRecorder.
  recorder.setClientTrack(clientTrack2);
  assert.ok(fake.events.includes('disconnect:source(client-track-1)'));
  assert.ok(fake.events.includes('source:client-track-2'));

  fake.getRecorder().emitChunk(new Blob(['chunk-one-'], { type: 'audio/webm' }));
  fake.getRecorder().emitChunk(new Blob(['chunk-two'], { type: 'audio/webm' }));

  const finalized = await recorder.stopAndFinalize();
  assert.ok(finalized);
  assert.ok(finalized.meta.startedAt >= beforeStart, 'use capture time instead of the initial storage timestamp');
  assert.equal(finalized.meta.status, 'pending-upload');
  assert.equal(finalized.file.type, 'audio/webm');
  assert.equal(finalized.file.name, 'live-session-2026-12-06-live-ses.webm');
  assert.equal(await finalized.file.text(), 'chunk-one-chunk-two');
  assert.ok(fake.events.includes('audioCtx:close'));
});

test('mid-call consent revocation immediately stops capture and clears every IndexedDB chunk', async () => {
  const store = createMemoryLiveAudioStore();
  const fake = createFakeAudioEnv();

  const recorder = createDualChannelRecorder({
    liveSessionId: 'live-session-revoke',
    clientEmail: ALICE,
    date: '2026-12-06',
    title: 'Live session',
    recordingRevision: 2,
    store,
    ...fake.deps,
  });

  await recorder.start();
  fake.getRecorder().emitChunk(new Blob(['sensitive-audio-chunk-1'], { type: 'audio/webm' }));
  fake.getRecorder().emitChunk(new Blob(['sensitive-audio-chunk-2'], { type: 'audio/webm' }));

  // Revoke consent mid-call.
  await recorder.discard();
  // Even a late chunk emitted after discard must never reappear in storage.
  fake.getRecorder().emitChunk(new Blob(['late-chunk'], { type: 'audio/webm' }));

  assert.ok(fake.events.includes('recorder:stop'));
  assert.ok(fake.events.includes('audioCtx:close'));
  // Late stop while recorder.start() is awaiting IndexedDB never starts MediaRecorder.
  const slowFake = createFakeAudioEnv();
  let releaseCreate!: () => void;
  const slowStore = createMemoryLiveAudioStore();
  const origCreate = slowStore.createRecording.bind(slowStore);
  slowStore.createRecording = async (m) => {
    await new Promise<void>((resolve) => { releaseCreate = resolve; });
    return origCreate(m);
  };
  const slowRec = createDualChannelRecorder({
    liveSessionId: 'live-early-stop',
    clientEmail: ALICE,
    date: '2026-12-06',
    title: 'Live session',
    recordingRevision: 2,
    store: slowStore,
    ...slowFake.deps,
  });
  const startPromise = slowRec.start();
  const stopResult = await slowRec.stopAndFinalize();
  assert.equal(stopResult, null);
  releaseCreate();
  await startPromise;
  assert.equal(slowFake.events.some((e) => e.startsWith('recorder:start:')), false, 'MediaRecorder never starts after stopAndFinalize');
  assert.equal(await slowStore.loadRecording('live-early-stop'), null);
});

test('upload and crash/reload recovery verify consent revision, preserve audio on generic errors, and skip active recorders', async () => {
  const store = createMemoryLiveAudioStore();
  const baseNow = 1_800_000_000_000;
  const meta = {
    liveSessionId: 'live-recover-1',
    clientEmail: ALICE,
    date: '2026-12-06',
    title: 'Live session',
    mimeType: 'audio/webm;codecs=opus',
    recordingRevision: 1,
    startedAt: baseNow - 120_000,
    updatedAt: baseNow - 60_000,
    status: 'recording' as const,
  };
  await store.createRecording(meta);
  await store.appendChunk(meta.liveSessionId, 0, new Blob(['part-a-'], { type: 'audio/webm' }));
  await store.appendChunk(meta.liveSessionId, 1, new Blob(['part-b'], { type: 'audio/webm' }));

  // Fresh active recording in another tab (updatedAt < 45s ago) is NOT touched by recovery,
  // and returns nextRetryInMs so an immediate post-crash reload retries automatically once stale.
  const freshActive = await recoverPendingLiveRecordings({
    email: ALICE,
    store,
    now: () => Date.now(),
    fetchFn: (async () => { throw new Error('should not fetch for active recording'); }) as typeof fetch,
  });
  assert.equal(freshActive.uploaded.length, 0);
  assert.equal(freshActive.discarded, 0);
  assert.equal(freshActive.failed.length, 0);
  assert.ok(freshActive.nextRetryInMs !== null && freshActive.nextRetryInMs > 0);
  assert.ok(await store.loadRecording(meta.liveSessionId));

  // Stale recording (> 45s since last chunk): first attempt fails with generic 403 -> chunks are preserved!
  const failingFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/session-recording-settings')) return Response.json({ recording: { enabled: true, revision: 1 } });
    return Response.json({ error: 'Forbidden: Origin mismatch' }, { status: 403 });
  }) as typeof fetch;

  const firstRecovery = await recoverPendingLiveRecordings({ email: ALICE, store, fetchFn: failingFetch, now: () => Date.now() + 60_000 });
  assert.equal(firstRecovery.uploaded.length, 0);
  assert.equal(firstRecovery.failed.length, 1);
  assert.ok(await store.loadRecording(meta.liveSessionId), 'generic 403 preserves IndexedDB chunks');

  // Second attempt succeeds -> uploads stereo FormData with expectedRecordingRevision & clears IndexedDB.
  const uploadedForms: FormData[] = [];
  const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/session-recording-settings')) return Response.json({ recording: { enabled: true, revision: 1 } });
    uploadedForms.push(init!.body as FormData);
    return Response.json({ sessionId: 'sess-recovered-1', job: { id: 'job-1' } }, { status: 201 });
  }) as typeof fetch;

  const secondRecovery = await recoverPendingLiveRecordings({ email: ALICE, store, fetchFn: okFetch, now: () => Date.now() + 60_000 });
  assert.deepEqual(secondRecovery.uploaded, [{ liveSessionId: 'live-recover-1', sessionId: 'sess-recovered-1' }]);
  assert.equal(await store.loadRecording(meta.liveSessionId), null);
  assert.equal(uploadedForms.length, 1);
  assert.equal(uploadedForms[0].get('idempotencyKey'), 'live-session:live-recover-1');
  assert.equal(uploadedForms[0].get('liveSessionId'), 'live-recover-1');
  assert.equal(uploadedForms[0].get('recordingStartedAtMs'), String(meta.startedAt));
  assert.equal(uploadedForms[0].get('audioLayout'), 'stereo-coach-client');
  assert.equal(uploadedForms[0].get('expectedRecordingRevision'), '1');

  // If consent was toggled Off -> On (revision bumped from 1 to 3), old revision-1 audio is discarded and NEVER uploaded!
  const toggledMeta = { ...meta, liveSessionId: 'live-recover-toggled', status: 'pending-upload' as const };
  await store.createRecording(toggledMeta);
  await store.appendChunk(toggledMeta.liveSessionId, 0, new Blob(['from-rev-1'], { type: 'audio/webm' }));
  let postCalled = false;
  const toggledFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/session-recording-settings')) return Response.json({ recording: { enabled: true, revision: 3 } });
    postCalled = true;
    throw new Error('should never upload audio from a superseded consent revision');
  }) as typeof fetch;

  const toggledRecovery = await recoverPendingLiveRecordings({ email: ALICE, store, fetchFn: toggledFetch });
  assert.equal(toggledRecovery.discarded, 1);
  assert.equal(postCalled, false);
  assert.equal(await store.loadRecording('live-recover-toggled'), null);

  // Direct uploadLiveSessionAudio fails closed if consent settings fetch fails, and discards when revision changed.
  await store.createRecording(toggledMeta);
  await store.appendChunk(toggledMeta.liveSessionId, 0, new Blob(['nope'], { type: 'audio/webm' }));
  const file = stitchLiveAudioFile(toggledMeta, [new Blob(['nope'], { type: 'audio/webm' })])!;
  const networkFail = await uploadLiveSessionAudio({
    meta: toggledMeta,
    file,
    store,
    fetchFn: (async () => new Response('down', { status: 503 })) as typeof fetch,
  });
  assert.equal(networkFail.status, 'failed');
  assert.ok(await store.loadRecording('live-recover-toggled'), 'failed consent lookup keeps chunks for retry');

  const directOutcome = await uploadLiveSessionAudio({ meta: toggledMeta, file, store, fetchFn: toggledFetch });
  assert.equal(directOutcome.status, 'discarded-revoked');
  assert.equal(await store.loadRecording('live-recover-toggled'), null);

  // Server returning audioArchived:false reports 'skipped' (not 'uploaded') and clears stale copy.
  const purgedMeta = { ...meta, liveSessionId: 'live-purged-client', status: 'pending-upload' as const };
  await store.createRecording(purgedMeta);
  await store.appendChunk(purgedMeta.liveSessionId, 0, new Blob(['stale'], { type: 'audio/webm' }));
  const purgedFile = stitchLiveAudioFile(purgedMeta, [new Blob(['stale'], { type: 'audio/webm' })])!;
  const skippedOutcome = await uploadLiveSessionAudio({
    meta: purgedMeta,
    file: purgedFile,
    store,
    fetchFn: (async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/session-recording-settings')) return Response.json({ recording: { enabled: true, revision: 1 } });
      return Response.json({ sessionId: null, audioArchived: false, reason: 'purged' }, { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(skippedOutcome.status, 'skipped');
  assert.match(skippedOutcome.message, /previously deleted/i);
  assert.equal(await store.loadRecording('live-purged-client'), null);
});

test('parseRealtimeTranscriptCsv parses RealtimeKit CSV with custom_participant_id speaker attribution and quotes', () => {
  const csv = [
    '\uFEFF"3500","peer-2","user-2","client-live-1","Alice Example","My left hamstring felt tight, ""especially"" at the bottom."',
    '"1000","peer-1","user-1","coach","Coach","Let\'s check your hip hinge, nice and slow."',
    '"8200","peer-1","user-1","coach","Coach","Good — pause two seconds there."',
  ].join('\r\n');

  const segments = parseRealtimeTranscriptCsv(csv, { clientName: 'Alice Example', idPrefix: 'rtk-abc' });
  assert.equal(segments.length, 3);
  assert.deepEqual(
    segments.map(({ id, start, end, speaker, text, reviewed }) => ({ id, start, end, speaker, text, reviewed })),
    [
      { id: 'rtk-abc-0', start: 1, end: 3.5, speaker: 'Coach', text: "Let's check your hip hinge, nice and slow.", reviewed: false },
      { id: 'rtk-abc-1', start: 3.5, end: 8.2, speaker: 'Alice', text: 'My left hamstring felt tight, "especially" at the bottom.', reviewed: false },
      { id: 'rtk-abc-2', start: 8.2, end: 8.2, speaker: 'Coach', text: 'Good — pause two seconds there.', reviewed: false },
    ],
  );

  // Headered CSV with HH:MM:SS timestamps works too.
  const headered = [
    'start_time,peer_id,user_id,custom_participant_id,display_name,transcript_text',
    '00:00:00.500,p1,u1,coach,Coach,"Warm up set"',
    '00:00:04.000,p2,u2,client-live-2,Bob,"Feels solid"',
  ].join('\n');
  const parsedHeadered = parseRealtimeTranscriptCsv(headered, { clientName: 'Bob Test' });
  assert.deepEqual(parsedHeadered.map((s) => `${s.start}s:${s.speaker}:${s.text}`), ['0.5s:Coach:Warm up set', '4s:Bob:Feels solid']);

  // Oversized same-speaker CSV (> 5,000 rows) coalesces losslessly within the 5,000-segment limit.
  const manyRows = Array.from({ length: 5_200 }, (_, i) => `"${i * 100}","p1","u1","coach","Coach","Cue ${i}"`).join('\n');
  const bounded = parseRealtimeTranscriptCsv(manyRows, { clientName: 'Alice' });
  assert.ok(bounded.length > 0 && bounded.length <= 5_000);

  // Over 5,000 alternating turns throws TranscriptSegmentLimitError instead of silently dropping speech.
  const alternating = Array.from({ length: 5_002 }, (_, i) =>
    i % 2 === 0
      ? `"${i * 100}","p1","u1","coach","Coach","Coach ${i}"`
      : `"${i * 100}","p2","u2","client-1","Alice","Alice ${i}"`,
  ).join('\n');
  assert.throws(() => parseRealtimeTranscriptCsv(alternating, { clientName: 'Alice' }), TranscriptSegmentLimitError);
});

test('Unix seconds and milliseconds preserve an hour between cues without a recording origin', () => {
  const csv = [
    'start_time,peer_id,user_id,custom_participant_id,display_name,transcript_text',
    '1700000000,p1,u1,coach,Coach,First',
    '1700003600,p2,u2,client-x,Example,Second',
  ].join('\n');
  const segments = parseRealtimeTranscriptCsv(csv);
  assert.deepEqual(segments.map(({ start, end, speaker, text }) => [start, end, speaker, text]), [
    [0, 3600, 'Coach', 'First'],
    [3600, 3600, 'Example', 'Second'],
  ]);
  assert.deepEqual(parseRealtimeTranscriptCsv(csv.replace(/^\d+/gm, seconds => String(Number(seconds) * 1000))), segments);
});

test('recording origin preserves silence and fractional ends across absolute timestamp formats', () => {
  const options = { recordingStartedAtMs: 1_700_000_000_250 };
  const csv = [
    'start_time,end_time,custom_participant_id,display_name,transcript_text',
    '1700000008750,1700000009.375,client-x,Example,Second',
    '1700000003.5,1700000004750,coach,Coach,First',
    '2023-11-14T22:13:26.000Z,,coach,Coach,Middle',
  ].join('\n');
  assert.deepEqual(parseRealtimeTranscriptCsv(csv, options).map(s => [s.text, s.start, s.end]), [
    ['First', 3.25, 4.5], ['Middle', 5.75, 8.5], ['Second', 8.5, 9.125],
  ]);
  const late = parseRealtimeTranscriptCsv(csv, { recordingStartedAtMs: 1_700_000_005_000 });
  assert.deepEqual(late.map(s => s.start), [0, 1, 3.75], 'speech before capture must not shift later cues');
  const reversed = '1700000008,p1,u1,coach,Coach,Second\n1700000002,p1,u1,coach,Coach,First';
  const clipped = parseRealtimeTranscriptCsv(reversed, { recordingStartedAtMs: 1_700_000_010_000 });
  assert.deepEqual(clipped.map(s => [s.text, s.start, s.end]), [['First', 0, 0], ['Second', 0, 0]]);
  const relative = 'start_ms,end_ms,text\n1000,3500,First\n00:00:03.500,00:00:05.250,Second';
  assert.deepEqual(parseRealtimeTranscriptCsv(relative, options).map(s => [s.start, s.end]), [[1, 3.5], [3.5, 5.25]]);
});

test('fetchTranscriptCsvWithRetry retries 404 NoSuchKey with exponential backoff and stops immediately on non-retryable 404', async () => {
  const delays: number[] = [];
  let attempts = 0;
  const okAfterRetries = await fetchTranscriptCsvWithRetry({
    fetchResponse: async () => {
      attempts++;
      if (attempts < 3) {
        return Response.json({ error: 'Not in storage yet', code: 'NoSuchKey', retryable: true }, { status: 404 });
      }
      return new Response('"1000","p1","u1","coach","Coach","Arrived"\n', { status: 200 });
    },
    maxAttempts: 4,
    baseDelayMs: 500,
    sleep: async (ms) => { delays.push(ms); },
  });
  assert.equal(okAfterRetries.status, 'ok');
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [500, 1000]);

  // Exhausted NoSuchKey returns retry_later.
  const exhausted = await fetchTranscriptCsvWithRetry({
    fetchResponse: async () => Response.json({ code: 'NoSuchKey', retryable: true }, { status: 404 }),
    maxAttempts: 2,
    baseDelayMs: 100,
    sleep: async () => {},
  });
  assert.equal(exhausted.status, 'retry_later');

  // Non-retryable 404 stops immediately.
  let nonRetryCalls = 0;
  const unavailable = await fetchTranscriptCsvWithRetry({
    fetchResponse: async () => {
      nonRetryCalls++;
      return Response.json({ code: 'NotFound', retryable: false }, { status: 404 });
    },
    maxAttempts: 4,
    sleep: async () => { throw new Error('should not sleep on non-retryable 404'); },
  });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(nonRetryCalls, 1);
});

test('LiveSessionTranscriptPoller re-verifies consent, retries NoSuchKey, attaches CSV to archived stereo job, and skips OpenAI transcription', async () => {
  const dir = await makeTempDir('coach-live-poller-');
  const sessions = new SessionStore(dir);
  const jobs = new SessionProcessingStore(dir);
  try {
    const pref = sessions.setRecordingPreference(ALICE, true, 0);
    jobs.recordLiveSessionConsent('live-alice-1', ALICE, pref.revision);
    // Bob is opted out (default Off).
    const aliceSession = sessions.create(ALICE, { date: '2026-12-06', title: 'Live session' });
    const attached = sessions.attachAudio(ALICE, aliceSession.id, 'session', 'live-stereo.webm', Buffer.from('webm-bytes'), aliceSession.revision, undefined, pref.revision);
    const waitingJob = jobs.enqueue({
      clientEmail: ALICE,
      sessionId: attached.id,
      kind: 'session',
      filename: 'live-stereo.webm',
      mimeType: 'audio/webm',
      bytes: Buffer.from('webm-bytes'),
      idempotencyKey: 'live-session:live-alice-1',
      expectedRevision: attached.revision,
      recordingRevision: pref.revision,
      audioLayout: 'stereo-coach-client',
      liveSessionId: 'live-alice-1',
      recordingStartedAtMs: 1_800_004_000_000, // Invalid browser clock, later than the ready event.
      transcriptSource: 'workers-ai',
      readyAfter: Date.now() + 600_000,
    });

    // While waiting for Workers AI transcript, claim() skips the job.
    assert.equal(jobs.claim(), null);

    let aliceFetchCount = 0;
    let bobTranscriptFetched = false;
    const acks: Array<{ id: string; outcome: string }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/admin/live-sessions?transcriptStatus=ready')) {
        return Response.json({
          sessions: [
            { id: 'live-alice-1', clientEmail: ALICE, meetingId: 'm1', realtimeSessionId: 'rtk-1', status: 'ended', transcribeOnEnd: true, transcriptStatus: 'ready', startedAt: 1_800_000_000, endedAt: null },
            { id: 'live-bob-1', clientEmail: BOB, meetingId: 'm2', realtimeSessionId: 'rtk-2', status: 'ended', transcribeOnEnd: true, transcriptStatus: 'ready', startedAt: 1_800_000_000, endedAt: 1_800_001_800 },
          ],
        });
      }
      if (url.endsWith('/live-alice-1/transcript') && init?.method === 'GET') {
        aliceFetchCount++;
        if (aliceFetchCount === 1) {
          return Response.json({ code: 'NoSuchKey', retryable: true }, { status: 404 });
        }
        return new Response('"1800000001","p1","u1","coach","Coach","Brace before you hinge"\n"1800000005","p2","u2","client-live-alice-1","Alice","Felt way more stable"\n', { status: 200 });
      }
      if (url.endsWith('/live-bob-1/transcript') && init?.method === 'GET') {
        bobTranscriptFetched = true;
        throw new Error('must never fetch transcript for opted-out client');
      }
      if (url.endsWith('/transcript') && init?.method === 'POST') {
        const id = url.split('/').slice(-2)[0];
        const body = JSON.parse(String(init.body));
        acks.push({ id, outcome: body.outcome });
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${init?.method} ${url}`);
    }) as typeof fetch;

    const poller = new LiveSessionTranscriptPoller({
      libraryApiUrl: 'https://worker.example.test',
      jobs,
      sessions,
      headers: () => ({ 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 'sec' }),
      fetchFn: fakeFetch,
      clientName: (email) => (email === ALICE ? 'Alice Example' : 'Bob Example'),
      sleep: async () => {},
      now: () => 1_800_003_000 * 1000,
    });

    const summary = await poller.pollOnce();
    assert.deepEqual(summary, { polled: 2, ingested: 1, revoked: 1, deferred: 0, unavailable: 0, errors: 0 });
    assert.equal(aliceFetchCount, 2, 'retried NoSuchKey once');
    assert.equal(bobTranscriptFetched, false, 'opted-out client never fetched transcript');
    assert.deepEqual(acks, [
      { id: 'live-alice-1', outcome: 'consumed' },
      { id: 'live-bob-1', outcome: 'revoked' },
    ]);
    assert.equal(jobs.list(BOB).length, 0, 'opted-out client never creates a session job');

    // Now SessionJobProcessor drafts directly from Workers AI CSV without calling transcribe() or FFmpeg!
    let transcribeCalled = false;
    const provider: SessionProcessingProvider = {
      async transcribe() { transcribeCalled = true; throw new Error('should not call OpenAI transcribe when Workers AI CSV is attached'); },
      async draft(input) {
        assert.deepEqual(input.transcript.map((s) => `${s.speaker}:${s.text}`), [
          'Coach:Brace before you hinge',
          'Alice:Felt way more stable',
        ]);
        return {
          notes: { subjective: '- Alice felt more stable', objective: '- Practiced hip hinge bracing', assessment: '- Cue helped', plan: '- Repeat 3x5' },
          recap: { overview: '', topics: [], takeaways: '- Brace before you hinge.', feedback: '- You noted it felt more stable.', nextSteps: '- Practice 3x5 this week.' },
        };
      },
      async metadata() { return { overview: 'We worked on hip hinge bracing.', topics: ['Hip hinge'] }; },
      async draftDictation() { return ''; },
    };

    const processor = new SessionJobProcessor(
      jobs,
      sessions,
      provider,
      { async prepare() { throw new Error('should not run FFmpeg when Workers AI CSV is attached'); } },
      () => 'Alice Example',
    );
    const completed = await processor.processOne();
    assert.equal(completed?.id, waitingJob.id);
    assert.equal(completed?.state, 'completed');
    assert.equal(transcribeCalled, false);

    const saved = sessions.get(ALICE, attached.id)!;
    assert.equal(saved.audio.session, true, 'archived stereo audio stays attached for 30-day retention');
    assert.deepEqual(saved.segments.map((s) => s.speaker), ['Coach', 'Alice']);
    assert.deepEqual(saved.segments.map(s => s.start), [0, 4], 'fall back to first speech when no end and origin is in the future');
    assert.equal(saved.recap.overview, 'We worked on hip hinge bracing.');
  } finally {
    jobs.close();
    sessions.close();
  }
});

test('poller blocks Off->On revoked transcripts, isolates per-session errors, and attaches CSV if audio arrives mid-fetch', async () => {
  const dir = await makeTempDir('coach-live-poller-races-');
  const sessions = new SessionStore(dir);
  const jobs = new SessionProcessingStore(dir);
  try {
    // Alice starts a live session at revision 1, toggles Off (rev 2), then back On (rev 3).
    const rev1 = sessions.setRecordingPreference(ALICE, true, 0);
    jobs.recordLiveSessionConsent('live-toggled', ALICE, rev1.revision);
    const rev2 = sessions.setRecordingPreference(ALICE, false, rev1.revision);
    const rev3 = sessions.setRecordingPreference(ALICE, true, rev2.revision);

    // Bob is opted in for a clean session whose audio uploads WHILE CSV is downloading,
    // plus an error row (pinned) and an unpinned session (missing consent row -> must fail closed!).
    const bobRev = sessions.setRecordingPreference(BOB, true, 0);
    jobs.recordLiveSessionConsent('live-error-row', BOB, bobRev.revision);
    jobs.recordLiveSessionConsent('live-race-bob', BOB, bobRev.revision);

    let toggledFetched = false;
    let unpinnedFetched = false;
    const acks: Array<{ id: string; outcome: string }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/admin/live-sessions?transcriptStatus=ready')) {
        return Response.json({
          sessions: [
            { id: 'live-toggled', clientEmail: ALICE, meetingId: 'm1', realtimeSessionId: 'rtk-toggled', status: 'ended', transcribeOnEnd: true, transcriptStatus: 'ready', startedAt: 1_800_000_000, endedAt: 1_800_000_100 },
            { id: 'live-unpinned', clientEmail: BOB, meetingId: 'm-unp', realtimeSessionId: 'rtk-unp', status: 'ended', transcribeOnEnd: true, transcriptStatus: 'ready', startedAt: 1_800_000_000, endedAt: 1_800_000_100 },
            { id: 'live-error-row', clientEmail: BOB, meetingId: 'm2', realtimeSessionId: 'rtk-err', status: 'ended', transcribeOnEnd: true, transcriptStatus: 'ready', startedAt: 1_800_000_000, endedAt: 1_800_000_100 },
            { id: 'live-race-bob', clientEmail: BOB, meetingId: 'm3', realtimeSessionId: 'rtk-bob', status: 'ended', transcribeOnEnd: true, transcriptStatus: 'ready', startedAt: 1_800_000_000, endedAt: 1_800_000_100 },
          ],
        });
      }
      if (url.endsWith('/live-toggled/transcript') && init?.method === 'GET') {
        toggledFetched = true;
        throw new Error('must never fetch transcript after Off->On consent toggle');
      }
      if (url.endsWith('/live-unpinned/transcript') && init?.method === 'GET') {
        unpinnedFetched = true;
        throw new Error('must never fetch transcript when consent row is missing');
      }
      if (url.endsWith('/live-error-row/transcript') && init?.method === 'GET') {
        return Response.json({ error: 'Upstream 502' }, { status: 502 });
      }
      if (url.endsWith('/live-race-bob/transcript') && init?.method === 'GET') {
        // Simulate browser upload arriving while CSV download is in flight!
        const bobSession = sessions.create(BOB, { date: '2026-12-06', title: 'Live session' });
        const attached = sessions.attachAudio(BOB, bobSession.id, 'session', 'bob.webm', Buffer.from('bob-audio'), bobSession.revision, undefined, bobRev.revision);
        jobs.enqueue({
          clientEmail: BOB,
          sessionId: attached.id,
          kind: 'session',
          filename: 'bob.webm',
          mimeType: 'audio/webm',
          bytes: Buffer.from('bob-audio'),
          idempotencyKey: 'live-session:live-race-bob',
          expectedRevision: attached.revision,
          recordingRevision: bobRev.revision,
          audioLayout: 'stereo-coach-client',
          liveSessionId: 'live-race-bob',
          recordingStartedAtMs: 1_800_000_010_250,
          transcriptSource: 'workers-ai',
          readyAfter: Date.now() + 600_000,
        });
        return new Response('"1800000013.5","p1","u1","coach","Coach","Great hinge"\n', { status: 200 });
      }
      if (url.endsWith('/transcript') && init?.method === 'POST') {
        const id = url.split('/').slice(-2)[0];
        acks.push({ id, outcome: JSON.parse(String(init.body)).outcome });
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const poller = new LiveSessionTranscriptPoller({
      libraryApiUrl: 'https://worker.example.test',
      jobs,
      sessions,
      headers: () => ({}),
      fetchFn: fakeFetch,
      clientName: () => 'Bob Example',
      sleep: async () => {},
      now: () => 1_800_001_000 * 1000,
    });

    const summary = await poller.pollOnce();
    assert.deepEqual(summary, { polled: 4, ingested: 1, revoked: 2, deferred: 0, unavailable: 0, errors: 1 });
    assert.equal(toggledFetched, false, 'Off->On toggled session never fetched CSV');
    assert.equal(unpinnedFetched, false, 'missing consent row fails closed and never backdates');
    assert.equal(rev3.revision, 3);
    assert.deepEqual(acks, [
      { id: 'live-toggled', outcome: 'revoked' },
      { id: 'live-unpinned', outcome: 'revoked' },
      { id: 'live-race-bob', outcome: 'consumed' },
    ]);
    assert.equal(sessions.list(BOB).length, 1, 'no orphan duplicate session created when audio arrived mid-fetch');
    const bobJob = jobs.findByLiveSessionId(BOB, 'live-race-bob')!;
    assert.equal(bobJob.readyAfter, null, 'CSV attached and unlocked the waiting audio job');
    const checkpoint = jobs.readCheckpoint(bobJob.id, 'live-transcript.json') as { segments: { start: number }[] };
    assert.equal(checkpoint.segments[0].start, 3.25, 'use the recorder start even when upload finishes during fetch');

    // Reverse race: when a live audio upload holds an active reservation, ingestLiveTranscript defers instead of creating a duplicate draft.
    // Even if a reservation aged past LIVE_INTAKE_MS, reusing it refreshes created_at so the poller still defers!
    jobs.recordLiveSessionConsent('live-upload-in-flight', BOB, bobRev.revision);
    const reserved = jobs.coordinateLiveAudioIntake({
      clientEmail: BOB,
      liveSessionId: 'live-upload-in-flight',
      idempotencyKey: 'live-session:live-upload-in-flight',
      fingerprint: 'f'.repeat(64),
      recordingRevision: bobRev.revision,
      attachLate: () => 'skipped_resolved',
    });
    assert.equal(reserved.outcome, 'reserved');
    // Actually backdate the stored reservation timestamp past LIVE_INTAKE_MS, then retry coordinateLiveAudioIntake to refresh it.
    const { createRequire: makeReq } = await import('node:module');
    const jobsDb = new (makeReq(new URL('../tools/coach-os/package.json', import.meta.url))('better-sqlite3'))(join(dir, 'session-jobs.sqlite'));
    jobsDb.prepare('UPDATE session_intake_reservations SET created_at = 1 WHERE live_session_id = ?').run('live-upload-in-flight');
    jobsDb.close();
    const retriedRes = jobs.coordinateLiveAudioIntake({
      clientEmail: BOB,
      liveSessionId: 'live-upload-in-flight',
      idempotencyKey: 'live-session:live-upload-in-flight',
      fingerprint: 'f'.repeat(64),
      recordingRevision: bobRev.revision,
      attachLate: () => 'skipped_resolved',
    });
    assert.equal(retriedRes.outcome, 'reserved');
    const deferredIngest = jobs.ingestLiveTranscript({
      clientEmail: BOB,
      liveSessionId: 'live-upload-in-flight',
      segments: [{ id: 'rtk-0', start: 0, end: 1, speaker: 'Coach', text: 'Wait for upload', reviewed: false }],
      idempotencyKey: 'live-transcript:live-upload-in-flight',
      recordingRevision: bobRev.revision,
      now: Date.now() + 1000,
      createSession: () => { throw new Error('must not create a duplicate session while upload is reserved'); },
    });
    assert.equal(deferredIngest.outcome, 'deferred_upload_in_flight');

    // Revoking inside coordinateLiveAudioIntake's write lock (simulating revocation while file.arrayBuffer() awaited) refuses archival!
    jobs.recordLiveSessionConsent('live-mid-upload-revoke', BOB, bobRev.revision);
    jobs.markLiveSessionRevoked('live-mid-upload-revoke', BOB);
    const revokedIntake = jobs.coordinateLiveAudioIntake({
      clientEmail: BOB,
      liveSessionId: 'live-mid-upload-revoke',
      idempotencyKey: 'live-session:live-mid-upload-revoke',
      fingerprint: 'a'.repeat(64),
      recordingRevision: bobRev.revision,
      attachLate: () => 'skipped_resolved',
    });
    assert.deepEqual(revokedIntake, { outcome: 'revoked' });
  } finally {
    jobs.close();
    sessions.close();
  }
});

test('real FFmpeg splits dual-channel stereo audio (Coach=Left, Client=Right) into separate channels with deterministic speaker labels', async () => {
  const dir = await makeTempDir('coach-stereo-ffmpeg-');
  const sessions = new SessionStore(dir);
  const jobs = new SessionProcessingStore(dir);
  try {
    // Generate a real 2-channel 16kHz 16-bit PCM WAV (1 second: Left = 440Hz Coach, Right = 880Hz Client).
    const sampleRate = 16_000;
    const frames = sampleRate;
    const channels = 2;
    const bytesPerSample = 2;
    const dataBytes = frames * channels * bytesPerSample;
    const wav = Buffer.alloc(44 + dataBytes);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(channels, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
    wav.writeUInt16LE(channels * bytesPerSample, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(dataBytes, 40);
    for (let i = 0; i < frames; i++) {
      const left = Math.round(Math.sin((i * 2 * Math.PI * 440) / sampleRate) * 4000);
      const right = Math.round(Math.sin((i * 2 * Math.PI * 880) / sampleRate) * 4000);
      wav.writeInt16LE(left, 44 + i * 4);
      wav.writeInt16LE(right, 44 + i * 4 + 2);
    }

    const pref = sessions.setRecordingPreference(ALICE, true, 0);
    const session = sessions.create(ALICE, { date: '2026-12-06', title: 'Stereo live session' });
    const attached = sessions.attachAudio(ALICE, session.id, 'session', 'live-stereo.wav', wav, session.revision, undefined, pref.revision);
    const job = jobs.enqueue({
      clientEmail: ALICE,
      sessionId: attached.id,
      kind: 'session',
      filename: 'live-stereo.wav',
      mimeType: 'audio/wav',
      bytes: wav,
      idempotencyKey: 'live-session:stereo-1',
      expectedRevision: attached.revision,
      recordingRevision: pref.revision,
      audioLayout: 'stereo-coach-client',
      liveSessionId: 'stereo-1',
      transcriptSource: 'openai',
    });

    const preparer = new FfmpegMediaPreparer();
    const outDir = join(dir, 'work-check');
    const splitChunks = await preparer.prepare(job, outDir);
    assert.equal(splitChunks.length, 2);
    assert.equal(splitChunks[0].channel, 'coach');
    assert.equal(splitChunks[1].channel, 'client');
    assert.match(splitChunks[0].path, /left-chunk-00000\.mp3$/);
    assert.match(splitChunks[1].path, /right-chunk-00000\.mp3$/);
    assert.ok((await stat(splitChunks[0].path)).size > 0);
    assert.ok((await stat(splitChunks[1].path)).size > 0);
    // Re-running prepare reuses complete.json manifest.
    assert.deepEqual(await preparer.prepare(job, outDir), splitChunks);

    // Run full SessionJobProcessor with Option B stereo split: speakers are deterministic and chronologically merged.
    const seenOptions: Array<{ path: string; singleSpeaker?: boolean }> = [];
    const provider: SessionProcessingProvider = {
      async transcribe(path, options) {
        seenOptions.push({ path, singleSpeaker: options?.singleSpeaker });
        if (path.includes('left-chunk-')) {
          return {
            raw: { side: 'left' },
            segments: [
              { start: 0.2, end: 1.5, speaker: 'speaker_99', text: 'Set your feet shoulder width.' },
              { start: 4.0, end: 5.5, speaker: 'speaker_42', text: 'Nice rep, control the eccentric.' },
            ],
          };
        }
        return {
          raw: { side: 'right' },
          segments: [
            { start: 2.0, end: 3.4, speaker: 'speaker_0', text: 'Okay, knees feel good here.' },
          ],
        };
      },
      async draft() {
        return {
          notes: { subjective: '- Knees felt good', objective: '- Squat stance check', assessment: '- Solid control', plan: '- Continue next week' },
          recap: { overview: '', topics: [], takeaways: '- Keep feet shoulder width.', feedback: '- You said your knees felt good.', nextSteps: '- Keep controlling the lowering phase.' },
        };
      },
      async metadata() { return { overview: 'We checked your squat stance and tempo.', topics: ['Squat'] }; },
      async draftDictation() { return ''; },
    };

    const processor = new SessionJobProcessor(jobs, sessions, provider, preparer, () => 'Alice Example');
    const result = await processor.processOne();
    assert.equal(result?.state, 'completed');
    assert.equal(seenOptions.length, 2);
    assert.ok(seenOptions.every((entry) => entry.singleSpeaker === true));

    const saved = sessions.get(ALICE, attached.id)!;
    // Merged chronologically with deterministic Coach / Alice labels (zero chunk-0:speaker drift!).
    assert.deepEqual(
      saved.segments.map((s) => `${s.start}s ${s.speaker}: ${s.text}`),
      [
        '0.2s Coach: Set your feet shoulder width.',
        '2s Alice: Okay, knees feel good here.',
        '4s Coach: Nice rep, control the eccentric.',
      ],
    );
  } finally {
    jobs.close();
    sessions.close();
  }
});

test('Coach OS /api/live-sessions and /api/session-jobs enforce opt-out, engine selection, and stereo live audio archival', async () => {
  const { createRequire } = await import('node:module');
  const coachRequire = createRequire(new URL('../tools/coach-os/package.json', import.meta.url));
  const Database = coachRequire('better-sqlite3');

  const dir = await makeTempDir('coach-live-route-');
  const sessionDir = join(dir, 'session-data');
  const registryPath = join(dir, 'coach.db');
  const registry = new Database(registryPath);
  registry.exec(`CREATE TABLE clients (email TEXT PRIMARY KEY, name TEXT, status TEXT);
    INSERT INTO clients (email, name, status) VALUES
      ('${ALICE}', 'Alice Example', 'active'),
      ('${BOB}', 'Bob Example', 'active');`);
  registry.close();

  const prevDataDir = process.env.COACH_OS_SESSION_DATA_DIR;
  const prevDbPath = process.env.COACH_OS_DB_PATH;
  const prevOrigin = process.env.COACH_OS_PUBLIC_ORIGIN;
  const prevApiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  const prevEngine = process.env.COACH_OS_LIVE_TRANSCRIPTION_ENGINE;
  const origFetch = globalThis.fetch;

  const forwardedBodies: Array<Record<string, unknown>> = [];
  try {
    process.env.COACH_OS_SESSION_DATA_DIR = sessionDir;
    process.env.COACH_OS_DB_PATH = registryPath;
    process.env.COACH_OS_PUBLIC_ORIGIN = 'https://coach.example.test';
    process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.example.test';

    const { getSessionProcessingStore, getSessionStore } = await import('../tools/coach-os/src/lib/sessionRoute');
    getSessionStore().setRecordingPreference(ALICE, true, 0);
    // Bob remains opted out (default Off).

    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      forwardedBodies.push(body);
      return Response.json({
        session: {
          id: `live-0000-${forwardedBodies.length}`,
          clientEmail: body.email,
          status: 'active',
          transcribeOnEnd: Boolean(body.transcribeOnEnd),
          startedAt: 1_800_000_000,
          endedAt: null,
        },
        token: 'coach-jwt',
      }, { status: 201 });
    }) as typeof fetch;

    const { POST: startLive } = await import('../tools/coach-os/src/pages/api/live-sessions');
    const { POST: createJob } = await import('../tools/coach-os/src/pages/api/session-jobs');

    const callStart = (email: string, appointment?: object) =>
      startLive({
        request: new Request('https://coach.example.test/api/live-sessions', {
          method: 'POST',
          headers: { Origin: 'https://coach.example.test', 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, appointment }),
        }),
      } as Parameters<typeof startLive>[0]);

    // Default engine (workers-ai): opted-out Bob sends transcribeOnEnd:false and recording.enabled:false.
    delete process.env.COACH_OS_LIVE_TRANSCRIPTION_ENGINE;
    const bobRes = await callStart(BOB);
    assert.equal(bobRes.status, 201);
    const bobJson = await bobRes.json();
    assert.equal(forwardedBodies[0].transcribeOnEnd, false);
    assert.deepEqual(bobJson.recording, { enabled: false, revision: 0, engine: 'workers-ai' });

    // Default engine (workers-ai): opted-in Alice sends transcribeOnEnd:true and recording.enabled:true.
    const appointment = { id: crypto.randomUUID(), revision: 2 };
    const aliceWorkersRes = await callStart(ALICE, appointment);
    assert.deepEqual(forwardedBodies[1].appointment, appointment);
    assert.equal(aliceWorkersRes.status, 201);
    const aliceWorkersJson = await aliceWorkersRes.json();
    assert.equal(forwardedBodies[1].transcribeOnEnd, true);
    assert.deepEqual(aliceWorkersJson.recording, { enabled: true, revision: 1, engine: 'workers-ai' });

    // Option B (openai-stereo): opted-in Alice keeps local capture On while skipping Workers AI transcribe_on_end.
    process.env.COACH_OS_LIVE_TRANSCRIPTION_ENGINE = 'openai-stereo';
    const aliceStereoRes = await callStart(ALICE);
    assert.equal(aliceStereoRes.status, 201);
    const aliceStereoJson = await aliceStereoRes.json();
    assert.equal(forwardedBodies[2].transcribeOnEnd, false);
    assert.deepEqual(aliceStereoJson.recording, { enabled: true, revision: 1, engine: 'openai-stereo' });

    // Opted-out Bob cannot create a session job via POST /api/session-jobs.
    const bobForm = new FormData();
    bobForm.set('email', BOB);
    bobForm.set('kind', 'session');
    bobForm.set('date', '2026-12-06');
    bobForm.set('title', 'Live session');
    bobForm.set('idempotencyKey', 'live-session:live-bob-blocked');
    bobForm.set('liveSessionId', 'live-bob-blocked');
    bobForm.set('audioLayout', 'stereo-coach-client');
    bobForm.set('file', new File([Buffer.from('webm')], 'bob.webm', { type: 'audio/webm' }));
    const bobJobRes = await createJob({
      request: new Request('https://coach.example.test/api/session-jobs', {
        method: 'POST',
        headers: { Origin: 'https://coach.example.test' },
        body: bobForm,
      }),
    } as Parameters<typeof createJob>[0]);
    assert.equal(bobJobRes.status, 403);

    // Opted-in Alice uploads stereo live audio with workers-ai engine -> archived immediately and waits for CSV.
    delete process.env.COACH_OS_LIVE_TRANSCRIPTION_ENGINE;
    const aliceForm = new FormData();
    aliceForm.set('email', ALICE);
    aliceForm.set('kind', 'session');
    aliceForm.set('date', '2026-12-06');
    aliceForm.set('title', 'Live session');
    aliceForm.set('idempotencyKey', 'live-session:live-alice-archive');
    aliceForm.set('liveSessionId', 'live-alice-archive');
    aliceForm.set('recordingStartedAtMs', '1800000010250');
    aliceForm.set('audioLayout', 'stereo-coach-client');
    aliceForm.set('file', new File([Buffer.from('stereo-webm-bytes')], 'live.webm', { type: 'audio/webm' }));
    const aliceJobRes = await createJob({
      request: new Request('https://coach.example.test/api/session-jobs', {
        method: 'POST',
        headers: { Origin: 'https://coach.example.test' },
        body: aliceForm,
      }),
    } as Parameters<typeof createJob>[0]);
    assert.equal(aliceJobRes.status, 201);
    const created = await aliceJobRes.json();
    const storedJob = getSessionProcessingStore().getById(ALICE, created.job.id)!;
    assert.equal(storedJob.recordingStartedAtMs, 1_800_000_010_250);
    assert.equal(storedJob.audioLayout, 'stereo-coach-client');
    assert.equal(storedJob.liveSessionId, 'live-alice-archive');
    assert.equal(storedJob.transcriptSource, 'workers-ai');
    const stale = getSessionProcessingStore().ingestLiveTranscript({
      clientEmail: ALICE,
      liveSessionId: 'live-alice-archive',
      idempotencyKey: 'live-transcript:live-alice-archive',
      segments: [{ id: 'rtk-0', start: 0, end: 1, speaker: 'Coach', text: 'First', reviewed: false }],
      recordingRevision: 1,
      createSession: () => assert.fail('cannot duplicate an existing job'),
    });
    assert.equal(stale.outcome, 'deferred_upload_in_flight', 'retry if the origin appeared after parsing');
    assert.equal(getSessionProcessingStore().readCheckpoint(storedJob.id, 'live-transcript.json'), null);
    assert.ok(storedJob.readyAfter && storedJob.readyAfter > Date.now());
    assert.equal(getSessionStore().get(ALICE, created.sessionId)?.audio.session, true);

    // Late recovered stereo audio arriving after a completed transcript-only session attaches without duplicating the session.
    const jobs = getSessionProcessingStore();
    jobs.recordLiveSessionConsent('live-late-recovery', ALICE, 1);
    const poller = new LiveSessionTranscriptPoller({
      libraryApiUrl: 'https://worker.example.test', jobs, sessions: getSessionStore(),
      now: () => 1_800_000_500_000, headers: () => ({}), clientName: () => 'Alice',
      fetchFn: async (url, init) => {
        if (init?.method === 'POST') return Response.json({ ok: true });
        if (String(url).endsWith('/transcript')) return new Response('start_time,end_time,custom_participant_id,text\n1800000013.5,1800000015.5,coach,Hi Alice');
        return Response.json({ sessions: [{
          id: 'live-late-recovery', clientEmail: ALICE, startedAt: 1_800_000_000, endedAt: 1_800_000_100,
        }] });
      },
    });
    assert.equal((await poller.pollOnce()).ingested, 1);
    const txJob = jobs.findByLiveSessionId(ALICE, 'live-late-recovery')!;
    const txSession = getSessionStore().get(ALICE, txJob.sessionId)!;
    const { segments } = jobs.readCheckpoint(txJob.id, 'live-transcript.json') as Pick<typeof txSession, 'segments'>;
    assert.equal(segments[0].start, 0);
    assert.equal(jobs.lateAudioOffsetMs(txJob.id, [{ ...segments[0], text: 'Edited' }], 1_800_000_010_250), undefined);
    assert.equal(jobs.lateAudioOffsetMs(txJob.id, segments, 1_800_000_123_000), undefined);
    getSessionStore().save(ALICE, txSession.id, txSession.revision, { ...txSession, segments });
    const claimed = getSessionProcessingStore().claim()!;
    assert.equal(claimed.id, txJob.id);
    getSessionProcessingStore().transition(txJob.id, 'completed', undefined, claimed.attempts);

    const lateForm = new FormData();
    lateForm.set('email', ALICE);
    lateForm.set('kind', 'session');
    lateForm.set('date', '2026-12-06');
    lateForm.set('title', 'Live session');
    lateForm.set('idempotencyKey', 'live-session:live-late-recovery');
    lateForm.set('liveSessionId', 'live-late-recovery');
    lateForm.set('recordingStartedAtMs', '1800000010250');
    lateForm.set('audioLayout', 'stereo-coach-client');
    lateForm.set('file', new File([Buffer.from('late-recovered-webm')], 'late.webm', { type: 'audio/webm' }));
    const lateRes = await createJob({
      request: new Request('https://coach.example.test/api/session-jobs', {
        method: 'POST',
        headers: { Origin: 'https://coach.example.test' },
        body: lateForm,
      }),
    } as Parameters<typeof createJob>[0]);
    assert.equal(lateRes.status, 200);
    const lateJson = await lateRes.json();
    assert.equal(lateJson.sessionId, txSession.id, 'attaches to the existing session instead of duplicating');
    assert.equal(lateJson.audioArchived, true);
    assert.equal(getSessionStore().get(ALICE, txSession.id)?.audio.session, true);

    // Deleting the recording marks audio_purged_at so BOTH a new key AND a same-key replay report audioArchived:false (never 'uploaded')!
    const { deleteSessionRecording } = await import('../tools/coach-os/src/lib/sessionRoute');
    const currentTx = getSessionStore().get(ALICE, txSession.id)!;
    assert.deepEqual(currentTx.segments, [{ ...segments[0], start: 3.25, end: 5.25 }]);
    deleteSessionRecording(ALICE, txSession.id, currentTx.revision);
    assert.equal(getSessionStore().get(ALICE, txSession.id)?.audio.session, false);

    // Same-key replay of the deleted recording (via aliceForm's job) also reports audioArchived:false!
    const aliceCompletedJob = getSessionProcessingStore().getById(ALICE, created.job.id)!;
    getSessionProcessingStore().transition(aliceCompletedJob.id, 'completed');
    const aliceSessBeforeDel = getSessionStore().get(ALICE, created.sessionId)!;
    deleteSessionRecording(ALICE, created.sessionId, aliceSessBeforeDel.revision);
    const replaySameKeyForm = new FormData();
    replaySameKeyForm.set('email', ALICE);
    replaySameKeyForm.set('kind', 'session');
    replaySameKeyForm.set('date', '2026-12-06');
    replaySameKeyForm.set('title', 'Live session');
    replaySameKeyForm.set('idempotencyKey', 'live-session:live-alice-archive');
    replaySameKeyForm.set('liveSessionId', 'live-alice-archive');
    replaySameKeyForm.set('audioLayout', 'stereo-coach-client');
    replaySameKeyForm.set('file', new File([Buffer.from('stereo-webm-bytes')], 'live.webm', { type: 'audio/webm' }));
    const replaySameKeyRes = await createJob({
      request: new Request('https://coach.example.test/api/session-jobs', {
        method: 'POST',
        headers: { Origin: 'https://coach.example.test' },
        body: replaySameKeyForm,
      }),
    } as Parameters<typeof createJob>[0]);
    assert.equal(replaySameKeyRes.status, 200);
    const replaySameKeyJson = await replaySameKeyRes.json();
    assert.equal(replaySameKeyJson.audioArchived, false);
    assert.equal(replaySameKeyJson.reason, 'purged');

    const resurrectForm = new FormData();
    resurrectForm.set('email', ALICE);
    resurrectForm.set('kind', 'session');
    resurrectForm.set('date', '2026-12-06');
    resurrectForm.set('title', 'Live session');
    resurrectForm.set('idempotencyKey', 'live-session:live-late-recovery-2');
    resurrectForm.set('liveSessionId', 'live-late-recovery');
    resurrectForm.set('audioLayout', 'stereo-coach-client');
    resurrectForm.set('file', new File([Buffer.from('resurrected-webm')], 'late.webm', { type: 'audio/webm' }));
    const resurrectRes = await createJob({
      request: new Request('https://coach.example.test/api/session-jobs', {
        method: 'POST',
        headers: { Origin: 'https://coach.example.test' },
        body: resurrectForm,
      }),
    } as Parameters<typeof createJob>[0]);
    assert.equal(resurrectRes.status, 200);
    assert.equal((await resurrectRes.json()).audioArchived, false);
    assert.equal(getSessionStore().get(ALICE, txSession.id)?.audio.session, false, 'deleted recording is never resurrected');

    // Deleting the entire draft (which removes session_jobs rows) ALSO prevents delayed upload from recreating it!
    const { deleteSessionDraft } = await import('../tools/coach-os/src/lib/sessionRoute');
    const afterDeleteRec = getSessionStore().get(ALICE, txSession.id)!;
    deleteSessionDraft(ALICE, txSession.id, afterDeleteRec.revision);
    assert.equal(getSessionStore().get(ALICE, txSession.id), null);

    const recreateForm = new FormData();
    recreateForm.set('email', ALICE);
    recreateForm.set('kind', 'session');
    recreateForm.set('date', '2026-12-06');
    recreateForm.set('title', 'Live session');
    recreateForm.set('idempotencyKey', 'live-session:live-late-recovery-3');
    recreateForm.set('liveSessionId', 'live-late-recovery');
    recreateForm.set('audioLayout', 'stereo-coach-client');
    recreateForm.set('file', new File([Buffer.from('recreate-webm')], 'late.webm', { type: 'audio/webm' }));
    const recreateRes = await createJob({
      request: new Request('https://coach.example.test/api/session-jobs', {
        method: 'POST',
        headers: { Origin: 'https://coach.example.test' },
        body: recreateForm,
      }),
    } as Parameters<typeof createJob>[0]);
    assert.equal(recreateRes.status, 200);
    assert.deepEqual(await recreateRes.json(), { sessionId: null, audioArchived: false, reason: 'purged' });

    // Mid-call revoke route marks live session revoked, turns preference Off, and notifies Worker.
    // Even if a preference conflict happens (stale expectedRevision), it STILL revokes Cloudflare remotely!
    const { POST: revokeLive } = await import('../tools/coach-os/src/pages/api/live-sessions/[id]/revoke');
    const revokeCalls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      revokeCalls.push(`${init?.method} ${String(url)} ${String(init?.body)}`);
      return Response.json({ ok: true, meetingUpdated: false });
    }) as typeof fetch;
    const conflictRevokeRes = await revokeLive({
      params: { id: 'live-0000-2' },
      request: new Request('https://coach.example.test/api/live-sessions/live-0000-2/revoke', {
        method: 'POST',
        headers: { Origin: 'https://coach.example.test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: ALICE, expectedRevision: 99 }),
      }),
    } as unknown as Parameters<typeof revokeLive>[0]);
    assert.equal(conflictRevokeRes.status, 409);
    const conflictRevokeJson = await conflictRevokeRes.json();
    assert.equal(conflictRevokeJson.remoteRevoked, false, 'surfaces meetingUpdated:false accurately');
    assert.equal(revokeCalls.length, 1, 'Cloudflare revoke still ran despite 409 preference conflict');

    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      revokeCalls.push(`${init?.method} ${String(url)} ${String(init?.body)}`);
      return Response.json({ ok: true, meetingUpdated: true });
    }) as typeof fetch;
    // Discarding one session must never switch off future calls, even on a retry.
    for (let attempt = 0; attempt < 2; attempt++) {
      const discard = await revokeLive({
        params: { id: 'live-discard-only' },
        request: new Request('https://coach.example.test/api/live-sessions/live-discard-only/revoke', {
          method: 'POST',
          headers: { Origin: 'https://coach.example.test', 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: ALICE, expectedRevision: 1, sessionOnly: true }),
        }),
      } as unknown as Parameters<typeof revokeLive>[0]);
      assert.equal(discard.status, 200);
      assert.equal((await discard.json()).recording.enabled, true);
      assert.ok(getSessionProcessingStore().getLiveSessionConsent('live-discard-only')?.revokedAt);
      assert.equal(getSessionStore().getRecordingPreference(ALICE).revision, 1);
    }
    const revokeRes = await revokeLive({
      params: { id: 'live-0000-2' },
      request: new Request('https://coach.example.test/api/live-sessions/live-0000-2/revoke', {
        method: 'POST',
        headers: { Origin: 'https://coach.example.test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: ALICE, expectedRevision: 1 }),
      }),
    } as unknown as Parameters<typeof revokeLive>[0]);
    assert.equal(revokeRes.status, 200);
    const revokeJson = await revokeRes.json();
    assert.equal(revokeJson.recording.enabled, false);
    assert.deepEqual(getSessionStore().recordingHistory(ALICE).map(row => [row.enabled, row.source]), [
      [false, 'live'], [true, 'settings'],
    ]);
    assert.equal(revokeJson.remoteRevoked, true);
    assert.ok(revokeCalls.some((c) => c.includes('/api/admin/live-sessions/live-0000-2/transcript') && c.includes('"revoked"')));
    assert.ok(getSessionProcessingStore().getLiveSessionConsent('live-0000-2')?.revokedAt != null);

    // Even if consent is re-enabled later, uploading with stale expectedRecordingRevision=1 is rejected with recording_changed.
    getSessionStore().setRecordingPreference(ALICE, true, revokeJson.recording.revision);
    const staleRevForm = new FormData();
    staleRevForm.set('email', ALICE);
    staleRevForm.set('kind', 'session');
    staleRevForm.set('date', '2026-12-06');
    staleRevForm.set('title', 'Live session');
    staleRevForm.set('idempotencyKey', 'live-session:live-0000-2');
    staleRevForm.set('liveSessionId', 'live-0000-2');
    staleRevForm.set('audioLayout', 'stereo-coach-client');
    staleRevForm.set('expectedRecordingRevision', '1');
    staleRevForm.set('file', new File([Buffer.from('revoked-webm')], 'revoked.webm', { type: 'audio/webm' }));
    const staleRevRes = await createJob({
      request: new Request('https://coach.example.test/api/session-jobs', {
        method: 'POST',
        headers: { Origin: 'https://coach.example.test' },
        body: staleRevForm,
      }),
    } as Parameters<typeof createJob>[0]);
    assert.equal(staleRevRes.status, 409);
    assert.equal((await staleRevRes.json()).code, 'recording_changed');

    getSessionProcessingStore().close();
    getSessionStore().close();
  } finally {
    globalThis.fetch = origFetch;
    if (prevDataDir === undefined) delete process.env.COACH_OS_SESSION_DATA_DIR; else process.env.COACH_OS_SESSION_DATA_DIR = prevDataDir;
    if (prevDbPath === undefined) delete process.env.COACH_OS_DB_PATH; else process.env.COACH_OS_DB_PATH = prevDbPath;
    if (prevOrigin === undefined) delete process.env.COACH_OS_PUBLIC_ORIGIN; else process.env.COACH_OS_PUBLIC_ORIGIN = prevOrigin;
    if (prevApiUrl === undefined) delete process.env.COACH_OS_LIBRARY_API_URL; else process.env.COACH_OS_LIBRARY_API_URL = prevApiUrl;
    if (prevEngine === undefined) delete process.env.COACH_OS_LIVE_TRANSCRIPTION_ENGINE; else process.env.COACH_OS_LIVE_TRANSCRIPTION_ENGINE = prevEngine;
  }
});
