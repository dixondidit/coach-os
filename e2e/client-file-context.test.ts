import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientFileContext, loadClientFileContext } from '../tools/coach-os/src/lib/clientFileContext';

// Client file excerpts for the Client Cockpit: what a file's sections turn
// into, and which directory the route reads them from.

const EMAIL = 'alex@example.test';
const EDITED = '2026-11-20T10:00:00.000Z';
const BLANK_BLOCK = '## Current block\n\n- Focus:\n- Why:\n- Runs: YYYY-MM-DD → YYYY-MM-DD\n- Progression:\n- Check-ins:\n';

const context = (markdown: string) => {
  const result = clientFileContext(EMAIL, markdown, EDITED);
  assert.ok(result.available);
  return result;
};

test('the blank Current block template has no current block', () => {
  assert.equal(context(`## Goals\n\n- Walk more\n\n${BLANK_BLOCK}`).currentBlock, null);
});

test('a partly filled Current block keeps only the filled lines', () => {
  const markdown = '## Current block\n\n- Focus: Hip strength\n- Why:\n- Runs: 2026-11-01 → 2026-12-01\n- Progression:\n- Check-ins: Fridays\n';
  assert.deepEqual(context(markdown).currentBlock, ['- Focus: Hip strength', '- Runs: 2026-11-01 → 2026-12-01', '- Check-ins: Fridays']);
});

test('a heading inside a code fence is ignored', () => {
  const markdown = '## Goals\n\n```\n## Open threads\n- Fake thread\n```\n\n## Open threads\n\n- Real thread [Coach 2026-11-01]\n';
  assert.deepEqual(context(markdown).openThreads, ['- Real thread [Coach 2026-11-01]']);
});

test('open thread placeholders are dropped', () => {
  assert.deepEqual(context('## Open threads\n\n- None\n- nothing yet\n').openThreads, []);
});

test('Guardrails is null when absent and the section lines when written', () => {
  assert.equal(context('## Goals\n\n- Walk more\n').guardrails, null);
  assert.deepEqual(context('## Guardrails\n\n- No overhead pressing [Coach 2026-11-02]\n').guardrails, ['- No overhead pressing [Coach 2026-11-02]']);
});

test('Body keeps sub-headings and citations as written', () => {
  const body = ['### Knee', '- Left knee surgery 2019 [intake 2026-01-05]', '- Aggravated by stairs [msg 2026-10-15]'];
  assert.deepEqual(context(`## Body\n\n${body.join('\n')}\n`).body, body);
  assert.equal(context('## Body\n\n## Goals\n\n- x\n').body, null);
});

// The route resolves its directory from the environment, so these set it and restore it.
const savedEnv = { ...process.env };
function withEnv<T>(env: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  return run().finally(() => {
    for (const key of Object.keys(env)) {
      if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
    }
  });
}

test('the route reads the client files directory from the environment', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'client-file-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.COACH_OS_DB_PATH ??= join(root, 'coach.db');
  const { GET } = await import('../tools/coach-os/src/pages/api/client-file-context');
  const call = async (email: string) => {
    const response = await GET({ url: new URL(`http://localhost/api/client-file-context?email=${encodeURIComponent(email)}`) } as Parameters<typeof GET>[0]);
    return { status: response.status, cache: response.headers.get('Cache-Control'), json: await response.json() as Record<string, unknown> };
  };

  const explicit = join(root, 'explicit');
  mkdirSync(explicit);
  writeFileSync(join(explicit, `${EMAIL}.md`), '## Guardrails\n\n- Explicit dir\n');
  const sessionData = join(root, 'session');
  mkdirSync(join(sessionData, 'client-files'), { recursive: true });
  writeFileSync(join(sessionData, 'client-files', `${EMAIL}.md`), '## Guardrails\n\n- Session dir\n');

  const fromExplicit = await withEnv({ COACH_OS_CLIENT_FILES_DIR: explicit, COACH_OS_SESSION_DATA_DIR: sessionData }, () => call(EMAIL));
  assert.equal(fromExplicit.status, 200);
  assert.equal(fromExplicit.cache, 'no-store');
  assert.equal(fromExplicit.json.email, EMAIL);
  assert.deepEqual(fromExplicit.json.guardrails, ['- Explicit dir']);

  const fromSession = await withEnv({ COACH_OS_CLIENT_FILES_DIR: undefined, COACH_OS_SESSION_DATA_DIR: sessionData }, () => call(EMAIL));
  assert.deepEqual(fromSession.json.guardrails, ['- Session dir']);

  const missing = await withEnv({ COACH_OS_CLIENT_FILES_DIR: explicit }, () => call('nobody@example.test'));
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.json, { email: 'nobody@example.test', available: false, reason: 'no client file' });
});

test('an address with a path in it never reaches the filesystem', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'client-file-context-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'inside'));
  writeFileSync(join(directory, 'alex@example.test.md'), '## Body\n- Secret\n');
  assert.deepEqual(loadClientFileContext('../alex@example.test', { clientFilesDir: join(directory, 'inside') }), { available: false, reason: 'client file unreadable' });
});

test('the route rejects a bad email', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'client-file-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.COACH_OS_DB_PATH ??= join(root, 'coach.db');
  const { GET } = await import('../tools/coach-os/src/pages/api/client-file-context');
  const response = await GET({ url: new URL('http://localhost/api/client-file-context?email=nope') } as Parameters<typeof GET>[0]);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'A valid client email is required.' });
});
