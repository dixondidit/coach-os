import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generateSessionRecapMetadata, validateSessionRecapMetadata, SessionRecapMetadataError } from '../tools/coach-os/src/lib/sessionRecapMetadata';
import { emptySessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';
import { SessionProcessingStore } from '../tools/coach-os/src/lib/sessionProcessing';
import { SessionJobProcessor, type MediaPreparer, type SessionProcessingProvider } from '../tools/coach-os/src/lib/sessionProcessingWorker';
import { handleSessionRecapMetadataPost } from '../tools/coach-os/src/pages/api/clients/[email]/sessions/[sessionId]/recap-metadata';

const origin = 'https://coach.example.test';
const directories: string[] = [];
test.after(async () => { await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true }))); });

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'session-recap-metadata-'));
  directories.push(directory);
  const sessions = new SessionStore(directory);
  for (const email of ['client@example.com', 'client+session@example.com', 'client%40tag@example.com']) sessions.setRecordingPreference(email, true, 0);
  return { directory, sessions, jobs: new SessionProcessingStore(directory) };
}

function request(expectedRevision: number, requestOrigin = origin) {
  return new Request(`${origin}/api/clients/client%40example.com/sessions/session_one/recap-metadata`, {
    method: 'POST', headers: { Origin: requestOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision }),
  });
}

test('metadata route decodes the client email path once, including plus and literal percent characters', async () => {
  const { sessions, jobs } = await setup();
  try {
    for (const email of ['client@example.com', 'client+session@example.com', 'client%40tag@example.com']) {
      const draft = emptySessionDraft('2026-09-16', 'Encoded client fixture');
      draft.recap.takeaways = 'Practice controlled repetitions.';
      const session = sessions.create(email, draft);
      const encoded = encodeURIComponent(email);
      const response = await handleSessionRecapMetadataPost({
        request: new Request(`${origin}/api/clients/${encoded}/sessions/${session.id}/recap-metadata`, {
          method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision: session.revision }),
        }),
        email: encoded, sessionId: session.id, store: sessions,
        generate: async () => ({ overview: 'A controlled practice session.' }),
      });
      assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
      assert.equal((await response.json()).sessionId, session.id);
    }
    for (const email of ['bad%ZZ', 'not-an-email', undefined]) {
      const response = await handleSessionRecapMetadataPost({
        request: request(1), email, sessionId: 'missing', store: sessions,
        generate: async () => { assert.fail('Invalid client links must not call the provider'); },
      });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /client email.*session link/i);
    }
  } finally { jobs.close(); sessions.close(); }
});

test('metadata generation is blocked while recording is off and discards a result after revocation', async () => {
  const { sessions, jobs } = await setup();
  try {
    const email = 'client@example.com';
    const draft = emptySessionDraft('2026-09-16', 'Preference guard');
    draft.recap.takeaways = 'Existing recap content';
    const session = sessions.create(email, draft);
    sessions.setRecordingPreference(email, false, 1);
    let calls = 0;
    const generate = async () => { calls++; return { overview: 'Suggested overview' }; };
    const invoke = (generator = generate) => handleSessionRecapMetadataPost({ request: request(session.revision), email, sessionId: session.id, store: sessions, generate: generator });
    assert.equal((await invoke()).status, 403);
    assert.equal(calls, 0);
    sessions.setRecordingPreference(email, true, 2);
    const revoked = await invoke(async () => {
      sessions.setRecordingPreference(email, false, 3);
      sessions.setRecordingPreference(email, true, 4);
      return generate();
    });
    assert.equal(revoked.status, 409);
    assert.match((await revoked.json()).error, /recording setting changed/i);
    assert.equal(calls, 1);
    assert.equal(sessions.get(email, session.id)?.revision, session.revision);
    assert.deepEqual(sessions.get(email, session.id)?.recap, draft.recap);
  } finally { jobs.close(); sessions.close(); }
});

test('metadata request sends only the explicit recap allowlist and validates structured output', async () => {
  let providerBody: Record<string, unknown> | undefined;
  const sourceWithPrivateCanaries = {
    takeaways: 'Controlled repetitions', feedback: 'Felt stable', nextSteps: 'Practice twice',
    title: 'PRIVATE TITLE', notes: { assessment: 'PRIVATE ASSESSMENT' }, dictation: 'PRIVATE DICTATION',
    segments: ['PRIVATE TRANSCRIPT'], audio: 'PRIVATE AUDIO', privateToken: 'PRIVATE TOKEN',
  };
  const metadata = await generateSessionRecapMetadata(
    sourceWithPrivateCanaries,
    {
      apiKey: 'test-key',
      send: async (_url, init) => {
        providerBody = JSON.parse(String(init?.body));
        return Response.json({ output: [{ content: [{ type: 'output_text', text: JSON.stringify({ overview: 'We reviewed controlled repetitions and agreed on practice.' }) }] }] });
      },
    },
  );
  assert.deepEqual(metadata, { overview: 'We reviewed controlled repetitions and agreed on practice.' });
  assert.equal(providerBody?.model, 'gpt-5.4-mini');
  assert.equal(providerBody?.store, false);
  assert.equal(providerBody?.max_output_tokens, 1200);
  assert.deepEqual(JSON.parse(String(providerBody?.input)), { takeaways: 'Controlled repetitions', feedback: 'Felt stable', nextSteps: 'Practice twice' });
  assert.equal(String(providerBody?.input).includes('title'), false);
  assert.equal(String(providerBody?.input).includes('dictation'), false);
  assert.equal(String(providerBody?.input).includes('transcript'), false);
  assert.equal(String(providerBody?.input).includes('PRIVATE'), false);
});

test('metadata provider failures and malformed output expose safe actionable messages', async () => {
  await assert.rejects(
    generateSessionRecapMetadata({ takeaways: 'T', feedback: '', nextSteps: '' }, {
      apiKey: 'test', send: async () => Response.json({ error: { code: 'model_not_found', message: 'raw provider detail' } }, { status: 403 }),
    }),
    (error: unknown) => error instanceof SessionRecapMetadataError && /model access/i.test(error.publicMessage) && !error.publicMessage.includes('raw provider detail'),
  );
  await assert.rejects(
    generateSessionRecapMetadata({ takeaways: 'T', feedback: '', nextSteps: '' }, {
      apiKey: 'test', send: async () => Response.json({ output: [{ content: [{ type: 'output_text', text: '{"overview":""}' }] }] }),
    }),
    (error: unknown) => error instanceof SessionRecapMetadataError && /invalid/i.test(error.publicMessage),
  );
  await assert.rejects(
    generateSessionRecapMetadata({ takeaways: '', feedback: '', nextSteps: '' }, { apiKey: 'test', send: async () => { throw new Error('must not call'); } }),
    (error: unknown) => error instanceof SessionRecapMetadataError && /Add client recap content/.test(error.publicMessage),
  );
  for (const response of [
    { status: 'incomplete', output: [{ content: [{ type: 'output_text', text: '{"overview":"Looks valid"}' }] }] },
    { status: 'completed', output: [{ content: [{ type: 'refusal', refusal: 'No' }] }] },
    { status: 'completed', output: [{ content: [{ type: 'output_text', text: '{"overview":"Valid","private":"leak"}' }] }] },
  ]) {
    await assert.rejects(
      generateSessionRecapMetadata({ takeaways: 'T', feedback: '', nextSteps: '' }, { apiKey: 'test', send: async () => Response.json(response) }),
      (error: unknown) => error instanceof SessionRecapMetadataError && !error.publicMessage.includes('No'),
    );
  }
});

test('manual route enforces origin, scope, recap content, and revisions without saving suggestions', async () => {
  process.env.COACH_OS_PUBLIC_ORIGIN = origin;
  const { sessions, jobs } = await setup();
  try {
    const empty = sessions.create('client@example.com', emptySessionDraft('2026-09-16', 'Existing draft'), 'session_empty');
    let calls = 0;
    const generate = async () => { calls++; return { overview: 'Suggested overview' }; };
    assert.equal((await handleSessionRecapMetadataPost({ request: request(empty.revision, 'https://evil.example'), email: empty.clientEmail, sessionId: empty.id, store: sessions, generate })).status, 403);
    assert.equal((await handleSessionRecapMetadataPost({ request: request(empty.revision), email: 'other@example.com', sessionId: empty.id, store: sessions, generate })).status, 404);
    assert.equal((await handleSessionRecapMetadataPost({ request: request(empty.revision), email: empty.clientEmail, sessionId: empty.id, store: sessions, generate })).status, 400);
    assert.equal(calls, 0);

    const draft = emptySessionDraft('2026-09-16', 'Existing draft');
    draft.recap.takeaways = 'Keep the setup controlled.';
    draft.notes.assessment = 'PRIVATE ROUTE ASSESSMENT';
    draft.dictation = { status: 'not_captured', note: 'PRIVATE ROUTE DICTATION', reason: 'Fixture' };
    let session = sessions.create('client@example.com', draft, 'session_one');
    session = sessions.approve(session.clientEmail, session.id, session.revision, 'recap');
    let generatedSource: unknown;
    const capturingGenerate = async (source: unknown) => { generatedSource = source; return generate(); };
    assert.equal((await handleSessionRecapMetadataPost({ request: request(session.revision + 1), email: session.clientEmail, sessionId: session.id, store: sessions, generate })).status, 409);
    const success = await handleSessionRecapMetadataPost({ request: request(session.revision), email: session.clientEmail, sessionId: session.id, store: sessions, generate: capturingGenerate });
    assert.equal(success.status, 200);
    assert.deepEqual(await success.json(), { sessionId: session.id, revision: session.revision, metadata: { overview: 'Suggested overview' } });
    assert.deepEqual(sessions.get(session.clientEmail, session.id)?.recap, draft.recap, 'suggestions remain unsaved');
    assert.equal(sessions.get(session.clientEmail, session.id)?.approvals.recap, session.revision);
    assert.deepEqual(generatedSource, { takeaways: draft.recap.takeaways, feedback: '', nextSteps: '' });
    assert.equal(JSON.stringify(generatedSource).includes('PRIVATE'), false);

    const staleDuringGeneration = await handleSessionRecapMetadataPost({
      request: request(session.revision), email: session.clientEmail, sessionId: session.id, store: sessions,
      generate: async () => {
        sessions.save(session.clientEmail, session.id, session.revision, { ...draft, notes: { ...draft.notes, assessment: 'Concurrent edit' } });
        return { overview: 'Stale suggestion' };
      },
    });
    assert.equal(staleDuringGeneration.status, 409);
  } finally { jobs.close(); sessions.close(); }
});

test('metadata validates field limits and reports configuration, network, and nonstandard provider failures safely', async () => {
  for (const value of [
    { overview: 'x'.repeat(501) },
    { overview: '   ' },
    { overview: 123 },
    { overview: 'Overview', topics: ['Topics are no longer generated'] },
    { overview: 'Overview', private: 'leak' },
  ]) assert.throws(() => validateSessionRecapMetadata(value), SessionRecapMetadataError);
  assert.deepEqual(validateSessionRecapMetadata({ overview: ' Overview ' }), { overview: 'Overview' });
  const source = { takeaways: 'A public takeaway.', feedback: '', nextSteps: '' };
  const mustNotSend = async () => { assert.fail('Invalid input must not call the provider'); };
  await assert.rejects(generateSessionRecapMetadata(source, { apiKey: '', send: mustNotSend }), /OPENAI_API_KEY is missing/);
  await assert.rejects(generateSessionRecapMetadata({ ...source, takeaways: 'x'.repeat(30_001) }, { apiKey: 'fixture', send: mustNotSend }), /field contract/);
  for (const status of [401, 429, 500]) {
    await assert.rejects(generateSessionRecapMetadata(source, { apiKey: 'fixture', send: async () => Response.json(null, { status }) }),
      (error: unknown) => error instanceof SessionRecapMetadataError && error.status === 502 && /retry/i.test(error.publicMessage));
  }
  await assert.rejects(generateSessionRecapMetadata(source, {
    apiKey: 'fixture', model: 'fixture-model', send: async (_url, init) => {
      assert.equal(JSON.parse(String(init?.body)).model, 'fixture-model');
      assert.ok(init?.signal);
      throw new DOMException('Synthetic private failure', 'TimeoutError');
    },
  }), (error: unknown) => error instanceof SessionRecapMetadataError && /connectivity/.test(error.publicMessage) && !error.publicMessage.includes('Synthetic'));
});

test('worker checkpoints the base draft before metadata and retries metadata without repeating earlier provider work', async () => {
  const { directory, sessions, jobs } = await setup();
  try {
    const session = sessions.create('client@example.com', { date: '2026-09-16', title: 'Automatic metadata' });
    const job = jobs.enqueue({ recordingRevision: 1, clientEmail: session.clientEmail, sessionId: session.id, kind: 'session', filename: 'session.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('audio'), idempotencyKey: 'metadata-retry', expectedRevision: session.revision });
    let transcriptions = 0; let drafts = 0; let metadataCalls = 0; let metadataInput: unknown;
    const provider: SessionProcessingProvider = {
      async transcribe() { transcriptions++; return { raw: {}, segments: [{ start: 0, end: 1, speaker: 'A', text: 'We discussed steady setup and practice.' }] }; },
      async draft() { drafts++; return { notes: { subjective: 'S', objective: 'O', assessment: 'A', plan: 'P' }, recap: { overview: '', topics: [], takeaways: 'Use a steady setup.', feedback: '', nextSteps: 'Practice twice.' } }; },
      async metadata(input) {
        metadataInput = input;
        metadataCalls++;
        if (metadataCalls === 1) throw new SessionRecapMetadataError('synthetic provider error', 'Metadata is temporarily unavailable; retry.');
        return { overview: 'We reviewed a steady setup and agreed on practice.' };
      },
      async draftDictation() { throw new Error('dictation path must not run'); },
    };
    const media: MediaPreparer = { async prepare(record) { return [{ path: record.sourcePath, offset: 0 }]; } };
    const processor = new SessionJobProcessor(jobs, sessions, provider, media);
    const first = await processor.processOne();
    assert.equal(first?.state, 'failed');
    assert.match(first?.error || '', /temporarily unavailable/);
    assert.ok(jobs.readCheckpoint(job.id, 'generated-draft.json'));
    assert.equal(jobs.readCheckpoint(job.id, 'generated-recap-metadata.json'), null);

    jobs.retry(session.clientEmail, job.id);
    assert.equal((await processor.processOne())?.state, 'completed');
    assert.equal(transcriptions, 1);
    assert.equal(drafts, 1);
    assert.equal(metadataCalls, 2);
    assert.deepEqual(metadataInput, { takeaways: 'Use a steady setup.', feedback: '', nextSteps: 'Practice twice.' });
    assert.equal(JSON.stringify(metadataInput).includes('A'), false, 'generated private notes are excluded from metadata input');
    assert.deepEqual(sessions.get(session.clientEmail, session.id)?.recap, {
      overview: 'We reviewed a steady setup and agreed on practice.', topics: [],
      takeaways: 'Use a steady setup.', feedback: '', nextSteps: 'Practice twice.',
    });
    assert.deepEqual(jobs.readCheckpoint(job.id, 'generated-recap-metadata.json'), {
      overview: 'We reviewed a steady setup and agreed on practice.',
    });
    assert.ok(jobs.readCheckpoint(job.id, 'final-draft.json'));
    assert.ok(directory);
  } finally { jobs.close(); sessions.close(); }
});
