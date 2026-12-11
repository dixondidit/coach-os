import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionInbox } from '../tools/coach-os/src/lib/sessionInbox';

async function fixture(manifest: Record<string, unknown>, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'session-inbox-'));
  const inbox = join(root, 'Session Inbox'); const folder = join(inbox, 'explicit-fixture'); const state = join(root, '.session-data', 'inbox-state.json');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'session.json'), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) await writeFile(join(folder, name), content);
  return { root, inbox, folder, state };
}

function mockServer() {
  const calls: Array<{ method: string; kind?: string; email?: string; date?: string; title?: string; id?: string; key?: string; url: string }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input); const method = init?.method ?? 'GET';
    if (method === 'POST') {
      const form = init?.body as FormData; const kind = String(form.get('kind'));
      calls.push({ method, kind, email: String(form.get('email')), date: String(form.get('date')), title: String(form.get('title')), id: form.get('id') ? String(form.get('id')) : undefined, key: String(form.get('idempotencyKey')), url });
      return Response.json({ job: { id: `job-${kind}`, state: kind === 'session' ? 'transcribing' : 'completed' }, sessionId: 'session-uuid' }, { status: 201 });
    }
    const sessionId = new URL(url).searchParams.get('id')!;
    calls.push({ method, id: sessionId, url });
    return Response.json({ jobs: [{ id: 'job-session', state: 'completed' }] });
  };
  return { calls, fetch };
}

const quiet = { info() {}, warn() {}, error() {} };

test('uses explicit metadata and waits for session completion before linked dictation', async () => {
  const item = await fixture({ email: 'Client@Example.com', date: '2026-09-14', title: 'Explicit title', sessionFile: 'session.m4a', dictationFile: 'private.m4a' }, { 'session.m4a': 'session-bytes', 'private.m4a': 'private-bytes' });
  const server = mockServer();
  try {
    const runner = new SessionInbox({ inboxPath: item.inbox, statePath: item.state, endpoint: 'http://127.0.0.1:4322/api/session-jobs', fetch: server.fetch, wait: async () => {}, stabilityMs: 0, jobPollMs: 0, logger: quiet });
    assert.deepEqual(await runner.scanOnce(), { processed: 1, skipped: 0, failed: 0 });
    assert.deepEqual(server.calls.map((call) => `${call.method}:${call.kind ?? call.id}`), ['POST:session', 'GET:session-uuid', 'POST:dictation']);
    assert.equal(server.calls[0].email, 'client@example.com'); assert.equal(server.calls[0].date, '2026-09-14'); assert.equal(server.calls[0].title, 'Explicit title');
    assert.equal(server.calls[2].id, 'session-uuid');
    assert.equal(new URL(server.calls[1].url).searchParams.get('email'), 'client@example.com');
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

test('persistent completed receipts deduplicate the same manifest identity and file hashes after restart', async () => {
  const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Receipt fixture', sessionFile: 'session.wav' }, { 'session.wav': 'unchanged' });
  const server = mockServer();
  try {
    const options = { inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost:4322/api/session-jobs', fetch: server.fetch, wait: async () => {}, stabilityMs: 0, jobPollMs: 0, logger: quiet };
    assert.equal((await new SessionInbox(options).scanOnce()).processed, 1);
    const firstKey = server.calls[0].key;
    assert.equal((await new SessionInbox(options).scanOnce()).skipped, 1);
    assert.equal(server.calls.filter((call) => call.method === 'POST').length, 1);
    const saved = JSON.parse(await readFile(item.state, 'utf8'));
    assert.equal(saved.receipts[firstKey!].sessionId, 'session-uuid');
    assert.equal(saved.receipts[firstKey!].status, 'completed');
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

test('adding dictation to an existing manifest does not enqueue the session recording again', async () => {
  const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Later dictation', sessionFile: 'session.m4a' }, { 'session.m4a': 'session', 'private.m4a': 'private' });
  const server = mockServer();
  try {
    const options = { inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost/api/session-jobs', fetch: server.fetch, wait: async () => {}, stabilityMs: 0, jobPollMs: 0, logger: quiet };
    await new SessionInbox(options).scanOnce();
    await writeFile(join(item.folder, 'session.json'), JSON.stringify({ email: 'client@example.com', date: '2026-09-14', title: 'Edited title', sessionFile: 'session.m4a', dictationFile: 'private.m4a' }));
    await new SessionInbox(options).scanOnce();
    assert.deepEqual(server.calls.filter((call) => call.method === 'POST').map((call) => call.kind), ['session', 'dictation']);
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

test('a rescan skips files that are unchanged since their receipt without waiting on or reading them', async () => {
  const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Rescan', sessionFile: 'session.m4a', dictationFile: 'private.m4a' }, { 'session.m4a': 'session', 'private.m4a': 'private' });
  const server = mockServer(); const waits: number[] = [];
  try {
    const options = { inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost/api/session-jobs', fetch: server.fetch, stabilityMs: 5_000, jobPollMs: 0, logger: quiet, wait: async (ms: number) => { waits.push(ms); } };
    assert.equal((await new SessionInbox(options).scanOnce()).processed, 1);
    waits.length = 0;
    assert.deepEqual(await new SessionInbox(options).scanOnce(), { processed: 0, skipped: 1, failed: 0 });
    assert.deepEqual(waits, [], 'no stability wait for files already ingested');
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

test('a session file replaced after upload never becomes a second session, and the dictation goes to the first', async () => {
  const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Truncated copy', sessionFile: 'session.m4a', dictationFile: 'private.m4a' }, { 'session.m4a': 'trunc', 'private.m4a': 'private' });
  const server = mockServer(); const errors: string[] = [];
  let polls = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => (init?.method ?? 'GET') === 'GET' && polls++ === 0 ? Response.json({ jobs: [{ id: 'job-session', state: 'transcribing' }] }) : server.fetch(input, init);
  try {
    const runner = new SessionInbox({ inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost/api/session-jobs', fetch, wait: async () => {}, stabilityMs: 0, jobPollMs: 0, logger: { ...quiet, error: (line: string) => { errors.push(line); } } });
    assert.equal((await runner.scanOnce()).processed, 1);
    await writeFile(join(item.folder, 'session.m4a'), 'the whole recording');
    assert.equal((await runner.scanOnce()).processed, 1);
    assert.deepEqual(await runner.scanOnce(), { processed: 0, skipped: 1, failed: 0 });
    const posts = server.calls.filter((call) => call.method === 'POST');
    assert.deepEqual(posts.map((call) => `${call.kind}:${call.id ?? ''}`), ['session:', 'dictation:session-uuid']);
    assert.equal(errors.length, 1); assert.match(errors[0], /changed after it was uploaded/);
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

test('does not upload a file that changes between stability observations', async () => {
  const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Copy gate', sessionFile: 'session.wav' }, { 'session.wav': 'partial' });
  const server = mockServer(); let waits = 0;
  try {
    const runner = new SessionInbox({ inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost:4322/api/session-jobs', fetch: server.fetch, stabilityMs: 5_000, logger: quiet, wait: async (ms) => { if (ms === 5_000 && waits++ === 0) await writeFile(join(item.folder, 'session.wav'), 'completed-copy'); } });
    assert.deepEqual(await runner.scanOnce(), { processed: 0, skipped: 0, failed: 1 });
    assert.equal(server.calls.length, 0);
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

test('missing inbox and missing manifest assets are handled without crashing the scan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-inbox-missing-')); const messages: string[] = [];
  try {
    const missing = new SessionInbox({ inboxPath: join(root, 'gone'), statePath: join(root, 'state.json'), endpoint: 'http://localhost/api/session-jobs', stabilityMs: 0, logger: { info() {}, warn: (message) => messages.push(String(message)), error: (message) => messages.push(String(message)) } });
    assert.deepEqual(await missing.scanOnce(), { processed: 0, skipped: 0, failed: 0 });
    const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Missing file', sessionFile: 'absent.wav' }, {});
    try {
      const result = await new SessionInbox({ inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost/api/session-jobs', stabilityMs: 0, logger: { info() {}, warn() {}, error: (message) => messages.push(String(message)) } }).scanOnce();
      assert.deepEqual(result, { processed: 0, skipped: 0, failed: 1 }); assert.match(messages.join('\n'), /absent\.wav|ENOENT/);
    } finally { await rm(item.root, { recursive: true, force: true }); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rejects guessed or unsafe file metadata and remote endpoints without a token', async () => {
  assert.throws(() => new SessionInbox({ inboxPath: '/tmp/inbox-a', statePath: '/tmp/state-a.json', endpoint: 'https://coach.example.com/api/session-jobs' }), /TOKEN/);
  const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Unsafe', sessionFile: '../outside.wav' }, {});
  try {
    const messages: string[] = [];
    const result = await new SessionInbox({ inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost/api/session-jobs', stabilityMs: 0, logger: { info() {}, warn() {}, error: (message) => messages.push(String(message)) } }).scanOnce();
    assert.equal(result.failed, 1); assert.match(messages[0], /basename/);
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

test('fails closed for invalid receipts and ambiguous private-file manifests', async () => {
  const item = await fixture({ email: 'client@example.com', date: '2026-02-30', title: 'Invalid', sessionFile: 'same.m4a', dictationFile: 'same.m4a' }, { 'same.m4a': 'private-or-session' });
  const messages: string[] = [];
  try {
    await mkdir(join(item.root, '.session-data'), { recursive: true }); await writeFile(item.state, JSON.stringify({ version: 9, receipts: {} }));
    const runner = new SessionInbox({ inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost/api/session-jobs', stabilityMs: 0, logger: { info() {}, warn() {}, error: (message) => messages.push(String(message)) } });
    assert.equal((await runner.scanOnce()).failed, 1); assert.match(messages[0], /calendar date/);
    await writeFile(join(item.folder, 'session.json'), JSON.stringify({ email: 'client@example.com', date: '2026-02-28', title: 'Invalid', sessionFile: 'same.m4a', dictationFile: 'same.m4a' }));
    assert.equal((await runner.scanOnce()).failed, 1); assert.match(messages.join('\n'), /different files/);
    await writeFile(join(item.folder, 'session.json'), JSON.stringify({ email: 'client@example.com', date: '2026-02-28', title: 'Valid manifest', sessionFile: 'same.m4a' }));
    assert.equal((await runner.scanOnce()).failed, 1); assert.match(messages.join('\n'), /invalid schema/);
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

/** Refuses every upload with the server's recording-Off 403 until `recordingOn` is set. */
function recordingOffServer(refusal: { status: number; body: Record<string, unknown> }) {
  const server = mockServer(); const posts: string[] = [];
  const state = { recordingOn: false };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if ((init?.method ?? 'GET') === 'POST') {
      posts.push(String((init?.body as FormData).get('kind')));
      if (!state.recordingOn) return Response.json(refusal.body, { status: refusal.status });
    }
    return server.fetch(input, init);
  };
  return { fetch, posts, state };
}

test('a recording refused while recording is Off is not uploaded after it is turned On, until re-queued', async () => {
  const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Refused', sessionFile: 'session.m4a' }, { 'session.m4a': 'session' });
  const server = recordingOffServer({ status: 403, body: { error: 'Session recording & recaps is off for this client. Enable it after the client agrees to recording and transcription.', code: 'recording_off' } });
  const warnings: string[] = [];
  try {
    const options = { inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost/api/session-jobs', fetch: server.fetch, wait: async () => {}, stabilityMs: 0, jobPollMs: 0, logger: { ...quiet, warn: (line: string) => { warnings.push(line); } } };
    assert.deepEqual(await new SessionInbox(options).scanOnce(), { processed: 1, skipped: 0, failed: 0 });
    assert.deepEqual(server.posts, ['session'], 'a refusal is not retried within the scan');
    assert.match(warnings[0], /--requeue "explicit-fixture"/);
    const saved = JSON.parse(await readFile(item.state, 'utf8'));
    assert.deepEqual(Object.values(saved.receipts).map((receipt: any) => [receipt.status, receipt.folder]), [['refused', 'explicit-fixture']]);

    server.state.recordingOn = true;
    assert.deepEqual(await new SessionInbox(options).scanOnce(), { processed: 0, skipped: 1, failed: 0 });
    assert.deepEqual(server.posts, ['session'], 'turning recording On does not upload the refused recording');

    assert.equal(await new SessionInbox(options).requeue('another-folder'), 0);
    assert.equal(await new SessionInbox(options).requeue('explicit-fixture'), 1);
    assert.deepEqual(await new SessionInbox(options).scanOnce(), { processed: 1, skipped: 0, failed: 0 });
    assert.deepEqual(server.posts, ['session', 'session'], 'a re-queued recording is uploaded');
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

test('other 4xx refusals write no receipt and are reported again on the next scan', async () => {
  const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Forbidden', sessionFile: 'session.m4a' }, { 'session.m4a': 'session' });
  const server = recordingOffServer({ status: 403, body: { error: 'Forbidden' } });
  try {
    const options = { inboxPath: item.inbox, statePath: item.state, endpoint: 'http://localhost/api/session-jobs', fetch: server.fetch, wait: async () => {}, stabilityMs: 0, jobPollMs: 0, logger: quiet };
    assert.equal((await new SessionInbox(options).scanOnce()).failed, 1);
    assert.equal((await new SessionInbox(options).scanOnce()).failed, 1);
    assert.equal(server.posts.length, 2);
  } finally { await rm(item.root, { recursive: true, force: true }); }
});

test('validateEndpoint permits insecure private/configured hosts only with allowInsecureRemote and rejects arbitrary HTTP remotes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-inbox-hosts-'));
  try {
    const inboxPath = join(root, 'inbox');
    const statePath = join(root, 'state.json');
    assert.throws(
      () => new SessionInbox({ inboxPath, statePath, endpoint: `http://${['10', '0', '0', '5'].join('.')}:4322/api/session-jobs`, token: 't' }),
      /HTTPS/,
    );
    assert.doesNotThrow(() => new SessionInbox({ inboxPath, statePath, endpoint: `http://${['10', '0', '0', '5'].join('.')}:4322/api/session-jobs`, token: 't', allowInsecureRemote: true }));
    assert.throws(
      () => new SessionInbox({ inboxPath, statePath, endpoint: 'http://coach.overlay.invalid/api/session-jobs', token: 't', allowInsecureRemote: true }),
      /HTTPS/,
    );
    assert.doesNotThrow(() => new SessionInbox({
      inboxPath, statePath, endpoint: 'http://coach.overlay.invalid/api/session-jobs', token: 't', allowInsecureRemote: true,
      privateHostSuffixes: ['.overlay.invalid'],
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('SessionInbox disables redirects on all outbound upload and poll requests', async () => {
  const item = await fixture({ email: 'client@example.com', date: '2026-09-14', title: 'Redirect check', sessionFile: 'session.m4a' }, { 'session.m4a': 'bytes' });
  const server = mockServer();
  const redirects: Array<RequestRedirect | undefined> = [];
  const wrappedFetch: typeof globalThis.fetch = async (input, init) => {
    redirects.push(init?.redirect);
    return server.fetch(input, init);
  };
  try {
    const runner = new SessionInbox({
      inboxPath: item.inbox,
      statePath: item.state,
      endpoint: 'https://coach.example.test/api/session-jobs',
      token: 'ingest-token',
      fetch: wrappedFetch,
      wait: async () => {},
      stabilityMs: 0,
      jobPollMs: 0,
      logger: quiet,
    });
    assert.deepEqual(await runner.scanOnce(), { processed: 1, skipped: 0, failed: 0 });
    assert.ok(redirects.length >= 2);
    assert.equal(redirects.every((mode) => mode === 'error'), true);
  } finally {
    await rm(item.root, { recursive: true, force: true });
  }
});
