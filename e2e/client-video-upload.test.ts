import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TUS_CHUNK_BYTES,
  UploadCancelledError,
  UploadWindowClosedError,
  matchPendingUpload,
  tusUpload,
  type PendingUpload,
  type TusSend,
  type UploadState,
} from '../src/lib/clientVideoUpload';
import { CLIENT_VIDEO_MAX_DURATION_SECONDS, CLIENT_VIDEO_MAX_SIZE_BYTES, clientVideoProblem } from '../src/lib/clientVideoLimits';
import { NOT_A_VIDEO_PROBLEM, stageClientVideo } from '../src/lib/coachReplyUpload';

/**
 * The browser half of a client message video (issue #278): tus upload to
 * Stream that resumes from the server's offset, and the limits checked before
 * asking for an upload at all.
 */

const URL_ = 'https://upload.videodelivery.net/tus/client-upload';

type Logged = { method: 'HEAD' | 'PATCH'; offset: string | undefined; bytes: number };

/** A tus server holding the bytes it has accepted. `onPatch` can fail a request after accepting part of it. */
function tusServer(options: { onPatch?: (index: number, accept: (bytes: Uint8Array) => void, body: Uint8Array) => 'ok' | 'throw' | number; onHead?: (index: number) => number | undefined } = {}) {
  const received: number[] = [];
  const log: Logged[] = [];
  let patches = 0;
  let heads = 0;
  const response = (status: number) => ({ status, header: (name: string) => (name === 'Upload-Offset' ? String(received.length) : null) });
  const send: TusSend = async (request) => {
    assert.equal(request.url, URL_);
    assert.equal(request.headers['Tus-Resumable'], '1.0.0');
    if (request.method === 'HEAD') {
      log.push({ method: 'HEAD', offset: undefined, bytes: 0 });
      const status = options.onHead?.(heads++);
      return response(status ?? 200);
    }
    const body = new Uint8Array(await request.body!.arrayBuffer());
    log.push({ method: 'PATCH', offset: request.headers['Upload-Offset'], bytes: body.length });
    assert.equal(request.headers['Content-Type'], 'application/offset+octet-stream');
    // A real tus server refuses a PATCH whose offset is not where it is.
    if (Number(request.headers['Upload-Offset']) !== received.length) return response(409);
    const accept = (bytes: Uint8Array) => { received.push(...bytes); request.onUploadProgress?.(bytes.length); };
    const outcome = options.onPatch?.(patches++, accept, body) ?? 'ok';
    if (outcome === 'throw') throw new Error('Network error');
    if (typeof outcome === 'number') return response(outcome);
    accept(body);
    return response(204);
  };
  return { send, received, log };
}

function file(size: number) {
  return new Blob([Uint8Array.from({ length: size }, (_, index) => index % 251)]);
}

const expectedBytes = (size: number) => Array.from({ length: size }, (_, index) => index % 251);

test('uploads in chunks with each PATCH at the offset the server holds', async () => {
  const server = tusServer();
  const waits: number[] = [];
  await tusUpload({ url: URL_, file: file(10), chunkBytes: 4, send: server.send, wait: async (ms) => { waits.push(ms); } });
  assert.deepEqual(server.log, [
    { method: 'HEAD', offset: undefined, bytes: 0 },
    { method: 'PATCH', offset: '0', bytes: 4 },
    { method: 'PATCH', offset: '4', bytes: 4 },
    { method: 'PATCH', offset: '8', bytes: 2 },
  ]);
  assert.deepEqual(server.received, expectedBytes(10));
  assert.deepEqual(waits, []);
});

test('a dropped PATCH waits, asks the server where it is, and resumes without resending accepted bytes', async () => {
  const server = tusServer({
    onPatch: (index, accept, body) => {
      if (index !== 1) return 'ok';
      accept(body.slice(0, 2)); // The connection died after two bytes landed.
      return 'throw';
    },
  });
  const waits: number[] = [];
  const states: UploadState[] = [];
  await tusUpload({ url: URL_, file: file(10), chunkBytes: 4, send: server.send, wait: async (ms) => { waits.push(ms); }, onState: (state) => states.push(state) });

  assert.deepEqual(server.log, [
    { method: 'HEAD', offset: undefined, bytes: 0 },
    { method: 'PATCH', offset: '0', bytes: 4 },
    { method: 'PATCH', offset: '4', bytes: 4 },
    { method: 'HEAD', offset: undefined, bytes: 0 },
    { method: 'PATCH', offset: '6', bytes: 4 },
  ]);
  assert.deepEqual(server.received, expectedBytes(10), 'every byte exactly once, in order');
  assert.deepEqual(waits, [1_000]);
  assert.ok(states.some((state) => state.waiting), 'the client is told it is waiting to retry');
  assert.deepEqual(states.at(-1), { sent: 10, total: 10, waiting: false });
  assert.ok(states.every((state) => state.total === 10 && state.sent <= 10));
});

test('repeated failures back off, and a success resets the backoff', async () => {
  let failing = 0;
  const server = tusServer({
    onPatch: (index) => (index === 0 || index === 1 || index === 2 || index === 4 ? 'throw' : 'ok'),
  });
  const waits: number[] = [];
  await tusUpload({ url: URL_, file: file(8), chunkBytes: 4, send: server.send, wait: async (ms) => { waits.push(ms); failing += 1; } });
  assert.deepEqual(waits, [1_000, 2_000, 4_000, 1_000]);
  assert.equal(failing, 4);
  assert.deepEqual(server.received, expectedBytes(8));
});

test('a server error status on PATCH is retried like a network failure', async () => {
  const server = tusServer({ onPatch: (index) => (index === 0 ? 500 : 'ok') });
  const waits: number[] = [];
  await tusUpload({ url: URL_, file: file(4), chunkBytes: 4, send: server.send, wait: async (ms) => { waits.push(ms); } });
  assert.deepEqual(waits, [1_000]);
  assert.deepEqual(server.received, expectedBytes(4));
});

test('a closed upload window ends the upload without retrying', async () => {
  for (const status of [404, 410]) {
    const waits: number[] = [];
    const head = tusServer({ onHead: () => status });
    await assert.rejects(
      tusUpload({ url: URL_, file: file(4), chunkBytes: 4, send: head.send, wait: async (ms) => { waits.push(ms); } }),
      (error: unknown) => error instanceof UploadWindowClosedError && /upload window/.test(error.message),
    );
    assert.deepEqual(waits, []);
  }

  // The window can also close between a failure and the resume.
  const waits: number[] = [];
  const later = tusServer({ onPatch: () => 'throw', onHead: (index) => (index === 0 ? 200 : 404) });
  await assert.rejects(
    tusUpload({ url: URL_, file: file(4), chunkBytes: 4, send: later.send, wait: async (ms) => { waits.push(ms); } }),
    UploadWindowClosedError,
  );
  assert.deepEqual(waits, [1_000]);

  const patch = tusServer({ onPatch: () => 410 });
  await assert.rejects(tusUpload({ url: URL_, file: file(4), chunkBytes: 4, send: patch.send, wait: async () => {} }), UploadWindowClosedError);
});

test('progress is reported from zero, inside chunks, and reaches the total', async () => {
  const server = tusServer();
  const states: UploadState[] = [];
  await tusUpload({ url: URL_, file: file(10), chunkBytes: 4, send: server.send, wait: async () => {}, onState: (state) => states.push(state) });
  assert.deepEqual(states[0], { sent: 0, total: 10, waiting: false });
  assert.deepEqual(states.at(-1), { sent: 10, total: 10, waiting: false });
  const sent = states.map((state) => state.sent);
  assert.deepEqual(sent, [...sent].sort((a, b) => a - b), 'progress never goes backwards without a failure');
  assert.ok(sent.includes(4) && sent.includes(8));
});

test('an already-complete upload sends no PATCH', async () => {
  const server = tusServer();
  server.received.push(...expectedBytes(6));
  await tusUpload({ url: URL_, file: file(6), chunkBytes: 4, send: server.send, wait: async () => {} });
  assert.deepEqual(server.log.map((entry) => entry.method), ['HEAD']);
});

test('cancelling stops the upload, including while it waits to retry', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(tusUpload({ url: URL_, file: file(4), send: tusServer().send, wait: async () => {}, signal: controller.signal }), UploadCancelledError);

  const during = new AbortController();
  const server = tusServer({ onPatch: () => 'throw' });
  await assert.rejects(
    tusUpload({ url: URL_, file: file(4), chunkBytes: 4, send: server.send, signal: during.signal, wait: async () => { during.abort(); } }),
    UploadCancelledError,
  );
});

test('pausing aborts the request in flight and the wait before a retry, and a later upload resumes from the offset Stream holds (issue #519)', async () => {
  // A PATCH that accepts some bytes, then hangs on a dead connection until the request is aborted.
  const server = tusServer();
  let hung!: () => void;
  const patchHung = new Promise<void>((resolve) => { hung = resolve; });
  const hanging: TusSend = async (request) => {
    if (request.method === 'HEAD' || !request.signal) return server.send(request);
    const body = new Uint8Array(await request.body!.arrayBuffer());
    await server.send({ ...request, body: new Blob([body.slice(0, 3)]) });
    request.onUploadProgress?.(3);
    return new Promise((_resolve, reject) => { request.signal!.addEventListener('abort', () => reject(new Error('Upload aborted'))); hung(); });
  };
  const during = new AbortController();
  const states: UploadState[] = [];
  const paused = tusUpload({ url: URL_, file: file(8), chunkBytes: 8, send: hanging, signal: during.signal, onState: (state) => states.push(state), wait: async () => {} });
  await patchHung;
  during.abort();
  await assert.rejects(paused, UploadCancelledError);
  assert.deepEqual(states.at(-1), { sent: 3, total: 8, waiting: false });

  // A retry delay that only an abort cuts short: pausing there ends the upload at once.
  const waiting = new AbortController();
  const failing = tusServer({ onPatch: () => 'throw' });
  let waited!: () => void;
  const inWait = new Promise<void>((resolve) => { waited = resolve; });
  const stalled = tusUpload({ url: URL_, file: file(8), send: failing.send, signal: waiting.signal, wait: (_ms, signal) => new Promise((resolve) => { signal?.addEventListener('abort', () => resolve()); waited(); }) });
  await inWait;
  waiting.abort();
  await assert.rejects(stalled, UploadCancelledError);

  // Resume: a fresh upload of the same file asks where Stream is and sends only the rest.
  await tusUpload({ url: URL_, file: file(8), chunkBytes: 8, send: server.send, wait: async () => {} });
  assert.deepEqual(server.received, expectedBytes(8));
  assert.deepEqual(server.log.slice(-2).map((entry) => [entry.method, entry.offset, entry.bytes]), [['HEAD', undefined, 0], ['PATCH', '3', 5]]);
});

test('pausing cuts the built-in retry delay short (issue #519)', async (t) => {
  // waitForRetry listens on window and document, which Node lacks.
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); Reflect.deleteProperty(globalThis, 'document'); });
  Object.assign(globalThis, { window: new EventTarget(), document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) });
  // Paused just as the wait begins, and once it is under way: the first retry waits a second, and either pause ends it well before then.
  for (const pause of [(abort: () => void) => abort(), (abort: () => void) => setTimeout(abort, 50)]) {
    const controller = new AbortController();
    const failing = tusServer({ onPatch: () => 'throw' });
    const started = Date.now();
    const upload = tusUpload({ url: URL_, file: file(4), send: failing.send, signal: controller.signal, onState: (state) => { if (state.waiting) pause(() => controller.abort()); } });
    await assert.rejects(upload, UploadCancelledError);
    assert.ok(Date.now() - started < 500, 'the pause did not wait out the retry delay');
  }
});

test('the default chunk size suits Stream: at least 5 MiB and a multiple of 256 KiB', () => {
  assert.ok(TUS_CHUNK_BYTES >= 5 * 1024 * 1024);
  assert.equal(TUS_CHUNK_BYTES % (256 * 1024), 0);
});

test('clientVideoProblem allows up to exactly two minutes and one GiB', () => {
  assert.equal(CLIENT_VIDEO_MAX_DURATION_SECONDS, 120);
  assert.equal(CLIENT_VIDEO_MAX_SIZE_BYTES, 1024 ** 3);
  assert.equal(clientVideoProblem({ sizeBytes: 1, durationSeconds: 120 }), null);
  assert.equal(clientVideoProblem({ sizeBytes: 1, durationSeconds: 0 }), null);
  assert.equal(clientVideoProblem({ sizeBytes: 1, durationSeconds: null }), null);
  assert.equal(clientVideoProblem({ sizeBytes: 1024 ** 3, durationSeconds: 60 }), null);
  assert.match(clientVideoProblem({ sizeBytes: 1, durationSeconds: 120.5 }) || '', /up to 2 minutes/);
  assert.match(clientVideoProblem({ sizeBytes: 1, durationSeconds: 121 }) || '', /Try trimming it in Photos/);
  const oversize = clientVideoProblem({ sizeBytes: 1024 ** 3 + 1, durationSeconds: null }) || '';
  assert.match(oversize, /up to 1 GB/);
  assert.match(oversize, /1\.0 GB/);
  // Length is the clearer fix, so it is the message when both are over.
  assert.match(clientVideoProblem({ sizeBytes: 2 * 1024 ** 3, durationSeconds: 300 }) || '', /up to 2 minutes/);
});

function fakeFile(name: string, type: string, size: number) {
  const created = new File(['x'], name, { type });
  Object.defineProperty(created, 'size', { value: size });
  return created;
}

test('stageClientVideo validates type, duration, and size against CLIENT_VIDEO_LIMITS', async () => {
  let durationCalls = 0;
  const durationOf = (seconds: number | null) => async () => { durationCalls += 1; return seconds; };

  assert.deepEqual(await stageClientVideo(fakeFile('photo.png', 'image/png', 100), durationOf(10)), { problem: NOT_A_VIDEO_PROBLEM });
  assert.deepEqual(await stageClientVideo(fakeFile('doc.pdf', 'application/pdf', 100), durationOf(10)), { problem: NOT_A_VIDEO_PROBLEM });
  assert.deepEqual(await stageClientVideo(fakeFile('unknown.bin', '', 100), durationOf(10)), { problem: NOT_A_VIDEO_PROBLEM });
  assert.equal(durationCalls, 0, 'non-video files are rejected before reading metadata');

  const valid = fakeFile('set-1.mp4', 'video/mp4', 50 * 1024 ** 2);
  assert.deepEqual(await stageClientVideo(valid, durationOf(45.2)), {
    next: { kind: 'video', file: valid, durationSeconds: 45.2 },
  });

  const exactLimit = fakeFile('exact.mov', 'video/quicktime', CLIENT_VIDEO_MAX_SIZE_BYTES);
  assert.deepEqual(await stageClientVideo(exactLimit, durationOf(CLIENT_VIDEO_MAX_DURATION_SECONDS)), {
    next: { kind: 'video', file: exactLimit, durationSeconds: 120 },
  });

  const unreadableDuration = fakeFile('hevc.mov', 'video/quicktime', 10 * 1024 ** 2);
  assert.deepEqual(await stageClientVideo(unreadableDuration, durationOf(null)), {
    next: { kind: 'video', file: unreadableDuration, durationSeconds: null },
  });

  const tooLong = await stageClientVideo(fakeFile('long.mp4', 'video/mp4', 10 * 1024 ** 2), durationOf(120.5));
  assert.ok('problem' in tooLong);
  assert.match(tooLong.problem, /up to 2 minutes/);
  assert.match(tooLong.problem, /Try trimming it in Photos/);

  const tooLarge = await stageClientVideo(fakeFile('huge.mp4', 'video/mp4', CLIENT_VIDEO_MAX_SIZE_BYTES + 1), durationOf(30));
  assert.ok('problem' in tooLarge);
  assert.match(tooLarge.problem, /up to 1 GB/);

  const bothOver = await stageClientVideo(fakeFile('both.mp4', 'video/mp4', 2 * 1024 ** 3), durationOf(300));
  assert.ok('problem' in bothOver);
  assert.match(bothOver.problem, /up to 2 minutes/);
});

test('a picked file resumes its pending upload only from where it was sent and with no new note (issue #518)', () => {
  const owner = '/api/communication';
  const file = 'set.mov:1000:1:video/quicktime';
  const fromWorkout: PendingUpload = { owner, fingerprint: file, messageId: 'from-workout', intent: { body: 'Knee caving?', workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat' }, threadId: 'message:from-workout', savedAt: 0 };
  const fromThread: PendingUpload = { owner, fingerprint: file, messageId: 'from-thread', intent: { body: 'Hip shift?', conversationId: 'thread-b' }, savedAt: 0 };
  const entries = [fromWorkout, fromThread];
  const match = (intent: Parameters<typeof matchPendingUpload>[3], who = owner, fingerprint = file) => matchPendingUpload(entries, who, fingerprint, intent)?.messageId ?? null;

  // The same workout and exercise with no conversation open, or the conversation the first send opened.
  assert.equal(match({ body: '', workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat' }), 'from-workout');
  assert.equal(match({ body: 'Knee caving?', conversationId: 'message:from-workout' }), 'from-workout');
  assert.equal(match({ body: '', conversationId: 'thread-b' }), 'from-thread');
  // A first send whose answer was lost: the thread it opened is still known by its id.
  const answerLost = matchPendingUpload([{ ...fromWorkout, threadId: undefined }], owner, file, { body: '', conversationId: 'message:from-workout' });
  assert.equal(answerLost?.messageId, 'from-workout');
  // Two pending sends of one clip to one conversation: the newest resumes.
  const newer: PendingUpload = { ...fromThread, messageId: 'newer', intent: { body: 'Second try', conversationId: 'thread-b' } };
  assert.equal(matchPendingUpload([...entries, newer], owner, file, { body: '', conversationId: 'thread-b' })?.messageId, 'newer');

  // A different conversation, a new note, another exercise, owner or file: a fresh message.
  assert.equal(match({ body: 'A new question', conversationId: 'thread-c' }), null);
  assert.equal(match({ body: '', conversationId: 'thread-c' }), null);
  assert.equal(match({ body: 'A new question', conversationId: 'thread-b' }), null);
  assert.equal(match({ body: '', workoutDate: '2026-09-09' }), null);
  assert.equal(match({ body: '' }), null);
  assert.equal(match({ body: '', conversationId: 'thread-b' }, '/api/coach/communication?email=other'), null);
  assert.equal(match({ body: '', conversationId: 'thread-b' }, owner, 'other.mov:1000:1:video/quicktime'), null);
  // The stored message carries its email choice, so a different one is a new message.
  assert.equal(match({ body: '', conversationId: 'thread-b', notify: true }), null);
});
