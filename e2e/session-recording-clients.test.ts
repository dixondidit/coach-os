import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { GET } from '../tools/coach-os/src/pages/api/session-recording-clients';
import { PUT } from '../tools/coach-os/src/pages/api/session-recording-settings';

const origin = 'https://coach.example.test';
const token = 'meeting-notes-token';
const coachRequire = createRequire(new URL('../tools/coach-os/package.json', import.meta.url));
const Database = coachRequire('better-sqlite3');
const directory = await mkdtemp(join(tmpdir(), 'session-recording-clients-'));
const registryPath = join(directory, 'coach.db');
process.env.COACH_OS_SESSION_DATA_DIR = join(directory, 'session-data');
process.env.COACH_OS_DB_PATH = registryPath;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;
process.env.COACH_OS_SESSION_INGEST_TOKEN = token;

const registry = new Database(registryPath);
registry.exec(`CREATE TABLE clients (email TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT, display_order INTEGER NOT NULL DEFAULT 0, phone TEXT);
  INSERT INTO clients (email, name, status, display_order, phone) VALUES
    ('zoe@example.com', 'Zoe', 'active', 0, '555-0100'),
    ('Amy@Example.com', 'Amy', 'active', 1, '555-0101'),
    ('ben@example.com', 'Ben', NULL, 1, NULL),
    ('off@example.com', 'Off', 'active', 0, NULL),
    ('missing@example.com', 'Missing row', 'active', 0, NULL),
    ('archived@example.com', 'Archived', 'archived', 0, NULL);`);
registry.close();

// On: zoe, amy, ben. Off (row exists): off. Missing row: missing. Archived but On: archived.
const store = getSessionStore();
for (const email of ['zoe@example.com', 'amy@example.com', 'ben@example.com', 'archived@example.com']) store.setRecordingPreference(email, true, 0);
store.setRecordingPreference('off@example.com', true, 0);
store.setRecordingPreference('off@example.com', false, 1);

function context(request: Request) { return { request } as Parameters<typeof GET>[0]; }
async function list(headers: Record<string, string> = {}) {
  return GET(context(new Request(`${origin}/api/session-recording-clients`, { headers })));
}
async function names(headers: Record<string, string> = {}) {
  const response = await list(headers);
  assert.equal(response.status, 200);
  return ((await response.json()).clients as { name: string }[]).map((client) => client.name);
}

test.after(async () => {
  getSessionStore().close();
  await rm(directory, { recursive: true, force: true });
});

test('lists only active clients with recording On, ordered like the Today board, with only email and name', async () => {
  const response = await list();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await response.json(), {
    clients: [
      { email: 'zoe@example.com', name: 'Zoe' },
      { email: 'amy@example.com', name: 'Amy' },
      { email: 'ben@example.com', name: 'Ben' },
    ],
  });
});

test('toggling a client in Sessions changes the next response', async () => {
  const put = (body: unknown) => PUT(context(new Request(`${origin}/api/session-recording-settings`, {
    method: 'PUT', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })));
  assert.equal((await put({ email: 'missing@example.com', enabled: true, expectedRevision: 0 })).status, 200);
  assert.deepEqual(await names(), ['Missing row', 'Zoe', 'Amy', 'Ben']);
  assert.equal((await put({ email: 'zoe@example.com', enabled: false, expectedRevision: 1 })).status, 200);
  assert.deepEqual(await names(), ['Missing row', 'Amy', 'Ben']);
  assert.equal((await put({ email: 'zoe@example.com', enabled: true, expectedRevision: 2 })).status, 200);
  assert.deepEqual(await names(), ['Missing row', 'Zoe', 'Amy', 'Ben']);
});

test('accepts the ingest bearer or no Authorization header, and refuses a wrong or unconfigured bearer', async () => {
  assert.equal((await list({ Authorization: `Bearer ${token}` })).status, 200);
  assert.equal((await list({ Authorization: 'Bearer wrong-token' })).status, 401);
  assert.equal((await list({ Authorization: token })).status, 401);
  delete process.env.COACH_OS_SESSION_INGEST_TOKEN;
  try {
    assert.equal((await list({ Authorization: `Bearer ${token}` })).status, 401);
    assert.equal((await list()).status, 200);
  } finally { process.env.COACH_OS_SESSION_INGEST_TOKEN = token; }
});

test('reports an unavailable registry as 503', async () => {
  process.env.COACH_OS_DB_PATH = join(directory, 'missing.db');
  try {
    const response = await list();
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'Client registry is unavailable' });
  } finally { process.env.COACH_OS_DB_PATH = registryPath; }
});
