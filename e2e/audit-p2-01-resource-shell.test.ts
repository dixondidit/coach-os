import assert from 'node:assert/strict';
import test, { after, afterEach, before } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { APIRoute } from 'astro';

/**
 * P2-01: resource title, URL, and description were placed inside a
 * double-quoted shell command. Everything here is synthetic: a fake `npx` on a
 * restricted PATH applies the SQL it receives to a temporary SQLite database,
 * and `fetch` is replaced so nothing can reach Cloudflare.
 */

const root = mkdtempSync(join(tmpdir(), 'audit-p2-01-'));
const fakeBin = join(root, 'bin');
const localPath = join(root, 'coach.db');
const remotePath = join(root, 'remote.db');
const logPath = join(root, 'npx.log');
const tables = `
  CREATE TABLE client_resources (
    id INTEGER PRIMARY KEY AUTOINCREMENT, client_email TEXT NOT NULL, title TEXT NOT NULL,
    type TEXT NOT NULL, url TEXT NOT NULL, description TEXT, created_at INTEGER DEFAULT (unixepoch()),
    stable_id TEXT UNIQUE
  );`;

const originalPath = process.env.PATH;
const originalDbName = process.env.PRODUCTION_D1_DATABASE_NAME;
const originalDbId = process.env.PRODUCTION_D1_DATABASE_ID;
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
let routes: typeof import('../tools/coach-os/src/pages/api/client-resources');

before(async () => {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(fakeBin);
  const fake = join(fakeBin, 'npx');
  writeFileSync(fake, `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_NPX_LOG, JSON.stringify(argv) + '\\n');
if (process.env.FAKE_NPX_FAIL) { console.error('simulated wrangler failure'); process.exit(1); }
const sql = argv.map((a) => a.startsWith('--file=') ? readFileSync(a.slice(7), 'utf8') : a.startsWith('--command=') ? a.slice(10) : null).find((s) => s !== null);
const db = new DatabaseSync(process.env.FAKE_REMOTE_DB);
const results = /^\\s*SELECT/i.test(sql) ? db.prepare(sql).all() : (db.exec(sql), []);
db.close();
console.log(JSON.stringify([{ results, success: true }]));
`);
  chmodSync(fake, 0o755);
  for (const file of [localPath, remotePath]) {
    const db = new DatabaseSync(file);
    db.exec(tables);
    db.close();
  }
  process.env.COACH_OS_DB_PATH = localPath;
  process.env.FAKE_REMOTE_DB = remotePath;
  process.env.FAKE_NPX_LOG = logPath;
  process.env.PATH = fakeBin;
  process.env.PRODUCTION_D1_DATABASE_NAME = 'synthetic-db';
  process.env.PRODUCTION_D1_DATABASE_ID = 'synthetic-db-id';
  routes = await import('../tools/coach-os/src/pages/api/client-resources');
});

afterEach(() => {
  process.env.PATH = fakeBin;
  delete process.env.FAKE_NPX_FAIL;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_API_TOKEN;
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
  for (const file of [localPath, remotePath]) {
    const db = new DatabaseSync(file);
    db.exec('DELETE FROM client_resources; DELETE FROM sqlite_sequence;');
    db.close();
  }
  rmSync(logPath, { force: true });
});

after(() => {
  process.env.PATH = originalPath;
  if (originalDbName === undefined) delete process.env.PRODUCTION_D1_DATABASE_NAME;
  else process.env.PRODUCTION_D1_DATABASE_NAME = originalDbName;
  if (originalDbId === undefined) delete process.env.PRODUCTION_D1_DATABASE_ID;
  else process.env.PRODUCTION_D1_DATABASE_ID = originalDbId;
  rmSync(root, { recursive: true, force: true });
});

const rows = (file: string) => {
  const db = new DatabaseSync(file);
  try {
    return db.prepare('SELECT id, client_email, title, type, url, description FROM client_resources ORDER BY id').all().map((row) => ({ ...row })) as Record<string, unknown>[];
  } finally {
    db.close();
  }
};
const call = (handler: APIRoute, method: string, body: unknown) =>
  handler({ request: new Request('http://coach-os.test/api/client-resources', { method, body: JSON.stringify(body) }) } as never);

const sentinel = (name: string) => join(root, name);
const hostile = () => [
  { name: 'dollar substitution', title: `$(touch ${sentinel('dollar')})`, url: 'https://example.test/$(printf AUDIT_SUBSTITUTION_EXECUTED)', description: '$(printf AUDIT_SUBSTITUTION_EXECUTED)' },
  { name: 'backticks', title: `\`touch ${sentinel('tick')}\``, url: `https://example.test/\`touch ${sentinel('tick-url')}\``, description: `\`touch ${sentinel('tick-desc')}\`` },
  { name: 'double quote breakout', title: `"; touch ${sentinel('dq')}; echo "`, url: `https://example.test/?q="$(touch ${sentinel('dq-url')})"`, description: `"; touch ${sentinel('dq-desc')} #` },
  { name: 'single quotes', title: `O'Brien's '; DROP TABLE client_resources; --`, url: "https://example.test/it's", description: "it''s a 'quote'" },
  { name: 'newlines', title: 'line one\nline two\r\nline three', url: 'https://example.test/a\nb', description: 'first\n\nsecond; DELETE FROM client_resources;\n' },
  { name: 'unicode and shell metacharacters', title: 'Squat – ünïcode 💪 日本語 ${HOME} \\ $$ | & > <', url: 'https://example.test/日本語?a=1&b=${HOME}', description: '🏋️ résumé !! ~ * ? [x] \\n' },
];

for (const sample of hostile()) {
  test(`resource text stays literal through insert, update, and delete: ${sample.name}`, async () => {
    const email = "client+o'brien@example.test";
    const created = await call(routes.POST, 'POST', { email, title: sample.title, type: 'link', url: sample.url, description: sample.description });
    assert.equal(created.status, 200);
    const createdBody = await created.json() as { id: number };
    const expected = [{ id: createdBody.id, client_email: email, title: sample.title, type: 'link', url: sample.url, description: sample.description }];
    assert.deepEqual(rows(localPath), expected);
    assert.deepEqual(rows(remotePath), expected, 'remote insert must hold the literal text');

    const edited = { title: `${sample.title} edited`, url: `${sample.url}#edited`, description: `${sample.description} edited` };
    const updated = await call(routes.POST, 'POST', { id: createdBody.id, email, type: 'video', ...edited });
    assert.equal(updated.status, 200);
    const afterUpdate = [{ id: createdBody.id, client_email: email, type: 'video', ...edited }];
    assert.deepEqual(rows(localPath), afterUpdate);
    assert.deepEqual(rows(remotePath), afterUpdate, 'remote update must hold the literal text');

    const deleted = await call(routes.DELETE, 'DELETE', { id: createdBody.id });
    assert.equal(deleted.status, 200);
    assert.deepEqual(rows(localPath), []);
    assert.deepEqual(rows(remotePath), []);

    for (const name of ['dollar', 'tick', 'tick-url', 'tick-desc', 'dq', 'dq-url', 'dq-desc']) {
      assert.equal(existsSync(sentinel(name)), false, `shell executed request text (${name})`);
    }
  });
}

test('the Wrangler fallback is launched through an argument vector with protected SQL input, not a shell command', async () => {
  const title = '$(printf AUDIT_SUBSTITUTION_EXECUTED)';
  await call(routes.POST, 'POST', { email: 'a@example.test', title, type: 'link', url: 'https://example.test', description: '' });
  const launches = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].slice(0, 4), ['wrangler', 'd1', 'execute', 'synthetic-db']);
  assert.ok(launches[0].some((argument) => argument.startsWith('--file=')));
  assert.equal(launches[0].some((argument) => argument.includes(title) || argument.startsWith('--command')), false, 'request text must not appear on the command line');
});

test('with Cloudflare credentials the production API receives fixed SQL and bound values', async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = 'account-test';
  process.env.CLOUDFLARE_API_TOKEN = 'token-test';
  const requests: { sql: string; params: unknown[] }[] = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    requests.push(JSON.parse(init?.body ?? '{}'));
    // Production holds the row being edited or deleted, so the probe finds it.
    const found = /^SELECT/.test(requests.at(-1)!.sql) ? [{ found: 1 }] : [];
    return new Response(JSON.stringify({ success: true, result: [{ results: found, success: true }] }), { status: 200 });
  }) as typeof fetch;
  const title = "$(printf X) `id` ' \" \n 日本語";
  const created = await call(routes.POST, 'POST', { email: 'a@example.test', title, type: 'article', url: 'https://example.test/$(id)', description: null });
  assert.equal(created.status, 200);
  const { id, stableId } = await created.json() as { id: number; stableId: string };
  await call(routes.POST, 'POST', { id, email: 'a@example.test', title: `${title}2`, type: 'link', url: 'https://example.test/u', description: 'd' });
  await call(routes.DELETE, 'DELETE', { id });
  // insert; probe + update; probe + delete
  assert.equal(requests.length, 5);
  for (const request of requests) assert.doesNotMatch(request.sql, /printf|\$\(|`|日本語|example\.test/, 'values must be bound, not interpolated');
  assert.deepEqual(requests[0].params, ['a@example.test', title, 'article', 'https://example.test/$(id)', '', stableId]);
  assert.deepEqual(requests[1].params, [stableId, 'a@example.test']);
  assert.deepEqual(requests[4].params, [stableId, 'a@example.test']);
  assert.equal(existsSync(logPath), false, 'Wrangler must not run when the API is configured');
});

test('remote synchronization failures stay non-fatal for resource save and delete, and are logged', async () => {
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => { errors.push(args); };
  process.env.FAKE_NPX_FAIL = '1';
  const created = await call(routes.POST, 'POST', { email: 'a@example.test', title: 'Kept locally', type: 'link', url: 'https://example.test', description: 'x' });
  assert.equal(created.status, 200);
  const { id } = await created.json() as { id: number };
  assert.equal(rows(localPath).length, 1);
  assert.equal(rows(remotePath).length, 0);
  const deleted = await call(routes.DELETE, 'DELETE', { id });
  assert.equal(deleted.status, 200);
  assert.deepEqual(rows(localPath), []);
  assert.ok(errors.length >= 2, 'both failures must be logged');
});
