import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';

// Client routes must refuse an archived or unknown client, not just an
// unsigned-in one (#379, finding A10). The guard is tested against SQLite with
// the real schema, then every guarded route handler runs for real: the
// Cloudflare and Astro virtual modules are swapped for test values, and
// `fetch` is caught so a refused request provably never reaches Stream,
// Images or Resend.

const cfEnv: Record<string, unknown> = {};
const astroEnv: Record<string, unknown> = {};
Object.assign(globalThis as any, {
  __activeClientEnv: cfEnv,
  __activeClientAstroEnv: astroEnv,
});
const astroEnvNames = [
  'CF_ACCESS_AUDIENCE_TAG', 'CF_ACCESS_LIBRARY_AUDIENCE_TAG', 'CF_ACCESS_MOCK_MODE', 'CF_ACCESS_MOCK_SERVICE_SUB', 'CF_ACCESS_TEAM_DOMAIN',
  'CF_ACCESS_LIBRARY_SERVICE_SUB', 'CF_IMAGES_API_TOKEN', 'CF_IMAGES_SIGNING_KEY', 'CF_MEDIA_ACCOUNT_ID', 'CF_MEDIA_API_BASE_URL',
  'CF_STREAM_API_TOKEN', 'CF_STREAM_SIGNING_KEY_ID', 'CF_STREAM_SIGNING_KEY_JWK', 'CF_STREAM_WEBHOOK_SECRET', 'MEDIA_CATALOGUE_MANAGE_ENABLED', 'MEDIA_CATALOGUE_READ_ENABLED',
  'MEDIA_SIGNED_DELIVERY_ENABLED', 'MEDIA_STILL_TRANSFORM_ORIGIN', 'MEDIA_STREAM_MAX_DURATION_SECONDS', 'MEDIA_STREAM_MAX_SIZE_BYTES',
];
const stubs: Record<string, string> = {
  'cloudflare:workers': 'export const env = globalThis.__activeClientEnv;',
  'astro:env/server': astroEnvNames.map((name) => `export const ${name} = globalThis.__activeClientAstroEnv.${name};`).join('\n'),
};
registerHooks({
  resolve(specifier, context, next) {
    if (!(specifier in stubs)) return next(specifier, context);
    return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
  },
});

const { requireActiveClient } = await import('../src/lib/activeClient');
const { unreadClientMessageCount } = await import('../src/lib/clientCommunication');

const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');

function d1(sqlite: DatabaseSync): any {
  const plain = (row: unknown) => (row ? { ...(row as Record<string, unknown>) } : null);
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => plain(statement.get(...values)),
    all: async () => ({ results: statement.all(...values).map(plain) }),
    run: async () => { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
  });
  return {
    prepare: (sql: string) => wrap(sqlite.prepare(sql)),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => { const results = []; for (const statement of statements) results.push(await statement.run()); return results; },
  };
}

const plan = (email: string) => JSON.stringify({ name: 'Client', email, trainingPlan: [{ date: '2026-09-09', title: 'Day', nodes: [] }] });

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  sqlite.prepare("INSERT INTO clients (email, name, status) VALUES ('active@example.com', 'Active', 'active'), ('Archived@Example.com', 'Archived', 'archived'), ('registered@example.com', 'Registered', 'active')").run();
  for (const email of ['active@example.com', 'archived@example.com', 'planonly@example.com']) sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(email, plan(email));
  return { sqlite, db: d1(sqlite) };
}

async function refusal(response: Response | null) {
  assert.ok(response, 'the guard refused');
  return { status: response.status, cache: response.headers.get('Cache-Control'), body: await response.json() };
}

test('an active client with a plan, a plan-only client and a registry-only client may go ahead', async () => {
  const { db } = fixture();
  assert.equal(await requireActiveClient(db, 'active@example.com'), null);
  // client_plans alone is a client, as on the dashboard page.
  assert.equal(await requireActiveClient(db, 'planonly@example.com'), null);
  // An active registry row with no plan yet is a client the dashboard shows as "no plan", so it is allowed.
  assert.equal(await requireActiveClient(db, 'registered@example.com'), null);
});

test('an archived client is refused even though their plan is still stored', async () => {
  const { db } = fixture();
  assert.deepEqual(await refusal(await requireActiveClient(db, 'archived@example.com')), {
    status: 403, cache: 'private, no-store', body: { error: 'Forbidden: not an active client' },
  });
});

test('an archived registry row wins over an active case variant of the same address', async () => {
  const { sqlite, db } = fixture();
  sqlite.prepare("INSERT INTO clients (email, name, status) VALUES ('ARCHIVED@example.com', 'Variant', 'active')").run();
  assert.equal((await refusal(await requireActiveClient(db, 'archived@example.com'))).status, 403);
});

test('an unknown email is refused', async () => {
  const { db } = fixture();
  assert.equal((await refusal(await requireActiveClient(db, 'stranger@example.com'))).status, 403);
});

test('the lookup ignores case and surrounding space in either the request or the registry', async () => {
  const { db } = fixture();
  assert.equal(await requireActiveClient(db, '  ACTIVE@example.COM '), null);
  assert.equal((await refusal(await requireActiveClient(db, 'archived@EXAMPLE.com'))).status, 403);
});

test('a D1 failure answers 503, never a guess either way', async () => {
  const broken = { prepare: () => { throw new Error('D1_ERROR: database unavailable'); } };
  const errors: unknown[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const { status, cache, body } = await refusal(await requireActiveClient(broken as any, 'active@example.com'));
    assert.equal(status, 503);
    assert.equal(cache, 'private, no-store');
    assert.equal(body.retryable, true);
    assert.doesNotMatch(JSON.stringify(body), /D1_ERROR/, 'no internals in the response');
  } finally { console.error = realError; }
  assert.equal(errors.length, 1);
});

// ---- Every guarded route handler, for real ----

const origin = 'https://coaching.example';
type Call = { name: string; load: () => Promise<any>; method: 'GET' | 'POST'; path: string; params?: Record<string, string>; body?: unknown };
const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/device-1', keys: { p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) } };
const routes: Call[] = [
  { name: 'GET /api/communication', load: () => import('../src/pages/api/communication'), method: 'GET', path: '/api/communication' },
  { name: 'POST /api/communication', load: () => import('../src/pages/api/communication'), method: 'POST', path: '/api/communication', body: { action: 'send', messageId: '6f1c3d64-8d8e-4c4b-9a43-1d2f0e5b7a10', body: 'My knee hurts', workoutDate: '2026-09-09' } },
  { name: 'POST /api/communication/videos', load: () => import('../src/pages/api/communication/videos/index'), method: 'POST', path: '/api/communication/videos', body: { messageId: '6f1c3d64-8d8e-4c4b-9a43-1d2f0e5b7a11', body: 'Form check', workoutDate: '2026-09-09', sizeBytes: 1_000_000, durationSeconds: 20 } },
  { name: 'POST /api/communication/videos/[messageId]/uploaded', load: () => import('../src/pages/api/communication/videos/[messageId]/uploaded'), method: 'POST', path: '/api/communication/videos/m1/uploaded', params: { messageId: 'm1' }, body: {} },
  { name: 'GET /api/communication/videos/[messageId]/playback', load: () => import('../src/pages/api/communication/videos/[messageId]/playback'), method: 'GET', path: '/api/communication/videos/m1/playback', params: { messageId: 'm1' } },
  { name: 'GET /api/communication/images/[messageId]/delivery', load: () => import('../src/pages/api/communication/images/[messageId]/delivery'), method: 'GET', path: '/api/communication/images/m1/delivery', params: { messageId: 'm1' } },
  { name: 'GET /api/media/delivery/[stableId]', load: () => import('../src/pages/api/media/delivery/[stableId]'), method: 'GET', path: '/api/media/delivery/media-asset%3Ademo', params: { stableId: 'media-asset%3Ademo' } },
  { name: 'GET /api/media/playback/[stableId]', load: () => import('../src/pages/api/media/playback/[stableId]'), method: 'GET', path: '/api/media/playback/media-asset%3Ademo', params: { stableId: 'media-asset%3Ademo' } },
  { name: 'GET /api/media/thumbnail/[stableId]', load: () => import('../src/pages/api/media/thumbnail/[stableId]'), method: 'GET', path: '/api/media/thumbnail/media-asset%3Ademo?timeSeconds=1', params: { stableId: 'media-asset%3Ademo' } },
  { name: 'GET /api/push/subscribe', load: () => import('../src/pages/api/push/subscribe'), method: 'GET', path: '/api/push/subscribe' },
  { name: 'POST /api/push/subscribe', load: () => import('../src/pages/api/push/subscribe'), method: 'POST', path: '/api/push/subscribe', body: subscription },
  { name: 'POST /api/feedback', load: () => import('../src/pages/api/feedback'), method: 'POST', path: '/api/feedback', body: { message: 'Felt good', workout_date: '2026-09-09' } },
  { name: 'GET /api/session-recaps', load: () => import('../src/pages/api/session-recaps'), method: 'GET', path: '/api/session-recaps' },
];

function rowCounts(sqlite: DatabaseSync) {
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  return Object.fromEntries(tables.map(({ name }) => [name, Number((sqlite.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n)]));
}

async function call(route: Call, email: string) {
  const url = new URL(route.path, origin);
  const request = new Request(url, {
    method: route.method,
    headers: { Origin: origin, ...(route.body ? { 'Content-Type': 'application/json' } : {}) },
    ...(route.body ? { body: JSON.stringify(route.body) } : {}),
  });
  const handler = (await route.load())[route.method];
  return handler({ request, url, params: route.params ?? {}, locals: { user: { email }, cfContext: { waitUntil: () => {} } } } as any) as Promise<Response>;
}

async function withRecordedFetch<T>(run: (calls: string[]) => Promise<T>) {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input instanceof Request ? input.url : input));
    return Response.json({ success: false }, { status: 503 });
  }) as typeof fetch;
  try { return await run(calls); } finally { globalThis.fetch = realFetch; }
}

function useEnv(db: unknown) {
  for (const key of Object.keys(cfEnv)) delete cfEnv[key];
  Object.assign(cfEnv, { DB: db, RESEND_API_KEY: 're_test', VAPID_PUBLIC_KEY: undefined, VAPID_PRIVATE_KEY: undefined });
  Object.assign(astroEnv, {
    CF_IMAGES_SIGNING_KEY: 'signing-key', CF_STREAM_API_TOKEN: 'stream-token', CF_MEDIA_ACCOUNT_ID: 'account',
    CF_MEDIA_API_BASE_URL: 'https://api.cloudflare.example', MEDIA_SIGNED_DELIVERY_ENABLED: true,
    MEDIA_STILL_TRANSFORM_ORIGIN: origin, MEDIA_STREAM_MAX_SIZE_BYTES: 1_073_741_824, MEDIA_STREAM_MAX_DURATION_SECONDS: 600,
  });
}

for (const email of ['archived@example.com', 'stranger@example.com']) {
  test(`every guarded client route refuses ${email} before doing any work`, async () => {
    const { db, sqlite } = fixture();
    useEnv(db);
    const before = rowCounts(sqlite);
    await withRecordedFetch(async (calls) => {
      for (const route of routes) {
        const response = await call(route, email);
        assert.equal(response.status, 403, route.name);
        assert.equal(response.headers.get('Cache-Control'), 'private, no-store', route.name);
        assert.deepEqual(await response.json(), { error: 'Forbidden: not an active client' }, route.name);
      }
      assert.deepEqual(calls, [], 'no Stream, Images or email request was made');
    });
    assert.deepEqual(rowCounts(sqlite), before, 'nothing was written');
  });
}

test('the dashboard unread badge counts only for a client the guard lets in (#524 L1)', async () => {
  const { sqlite, db } = fixture();
  // Each client has one unread coach reply and one read one; the client's own message never counts.
  for (const email of ['active@example.com', 'archived@example.com', 'planonly@example.com', 'stranger@example.com']) {
    sqlite.prepare("INSERT INTO client_conversations (id, client_email, title, client_read_at, updated_at) VALUES (?, ?, 'Squat', 200, 300)").run(email, email);
    const insert = sqlite.prepare('INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, ?, ?, ?)');
    insert.run(`${email}:read`, email, 'coach', 'Old reply', 100);
    insert.run(`${email}:mine`, email, 'client', 'Question', 250);
    insert.run(`${email}:new`, email, 'coach', 'New reply', 300);
  }
  assert.equal(await unreadClientMessageCount(db, ' Active@Example.com '), 1);
  assert.equal(await unreadClientMessageCount(db, 'planonly@example.com'), 1);
  // Archived keeps its stored plan and messages, and still sees no count.
  assert.equal(await unreadClientMessageCount(db, 'archived@example.com'), 0);
  assert.equal(await unreadClientMessageCount(db, 'stranger@example.com'), 0);
});

test('every guarded client route lets an active client past the guard', async () => {
  const { db } = fixture();
  useEnv(db);
  const errors = console.error;
  console.error = () => {};
  try {
    await withRecordedFetch(async () => {
      for (const route of routes) {
        const response = await call(route, 'active@example.com');
        const body = await response.clone().json().catch(() => null);
        assert.notEqual(body?.error, 'Forbidden: not an active client', route.name);
      }
    });
  } finally { console.error = errors; }
});

test('archived clients may still forget their own push device', async () => {
  const { db, sqlite } = fixture();
  useEnv(db);
  sqlite.prepare("INSERT INTO push_subscriptions (endpoint, client_email, p256dh, auth, created_at, updated_at) VALUES (?, 'archived@example.com', 'p', 'a', 1, 1)").run(subscription.endpoint);
  const unsubscribe: Call = { name: 'POST /api/push/unsubscribe', load: () => import('../src/pages/api/push/unsubscribe'), method: 'POST', path: '/api/push/unsubscribe', body: { endpoint: subscription.endpoint } };
  assert.equal((await call(unsubscribe, 'archived@example.com')).status, 200);
  assert.equal(rowCounts(sqlite).push_subscriptions, 0);
});
