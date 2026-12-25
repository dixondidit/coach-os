import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';

// Who may call the API. Every route file under src/pages/api is found on disk
// and its real handlers run, so a new route is covered as soon as it exists:
// 1. No identity, or the wrong kind, is refused before any database or provider call.
// 2. A client using another client's ids gets nothing. The owner's own request
//    is the control, so a refusal cannot pass because the request was malformed.

const cfEnv: Record<string, any> = {};
const astroEnv: Record<string, any> = {};
Object.assign(globalThis as any, { __accessTestEnv: cfEnv, __accessTestAstroEnv: astroEnv });
const config = readFileSync(new URL('../astro.config.mjs', import.meta.url), 'utf8');
const names = [...config.matchAll(/^\s+([A-Z][A-Z0-9_]+): envField/gm)].map((match) => match[1]);
const stubs: Record<string, string> = {
  'cloudflare:workers': 'export const env = globalThis.__accessTestEnv;',
  'astro:env/server': names.map((name) => `export const ${name} = globalThis.__accessTestAstroEnv.${name};`).join('\n'),
};
// Every optional feature is on, so no route is refused only because it is switched off.
const { privateKey } = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = Buffer.from(JSON.stringify({ ...(await crypto.subtle.exportKey('jwk', privateKey)), kid: 'k' })).toString('base64');
Object.assign(astroEnv, {
  MEDIA_CATALOGUE_READ_ENABLED: true, MEDIA_CATALOGUE_MANAGE_ENABLED: true, MEDIA_SIGNED_DELIVERY_ENABLED: true,
  CF_MEDIA_ACCOUNT_ID: 'account', CF_IMAGES_API_TOKEN: 'token', CF_IMAGES_SIGNING_KEY: 'signing', CF_STREAM_API_TOKEN: 'token',
  CF_STREAM_SIGNING_KEY_ID: 'k', CF_STREAM_SIGNING_KEY_JWK: jwk,
  CF_REALTIME_APP_ID: 'app', CF_REALTIME_API_TOKEN: 'token', CF_REALTIME_HOST_PRESET: 'host', CF_REALTIME_CLIENT_PRESET: 'client',
  MEDIA_STREAM_MAX_SIZE_BYTES: 1e9, MEDIA_STREAM_MAX_DURATION_SECONDS: 600,
});
registerHooks({
  resolve(specifier, context, next) {
    if (!(specifier in stubs)) return next(specifier, context);
    return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
  },
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes('/src/') || !loaded.source) return loaded;
    const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source as Uint8Array).toString();
    return source.includes('import.meta.env') ? { ...loaded, source: source.replaceAll('import.meta.env', '({})') } : loaded;
  },
});

const API = new URL('../src/pages/api/', import.meta.url);
const files = readdirSync(API, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts')).sort();
const route = (file: string) => import(new URL(file.replaceAll('[', '%5B').replaceAll(']', '%5D'), API).href);

const origin = 'https://coaching.example';
const A = 'owner@example.com';
const B = 'other@example.com';
const COACH = 'coach@example.com';
cfEnv.COACH_EMAIL = COACH;
const service = { sub: '', common_name: 'coach-os.access' };
const client = (email: string) => ({ sub: 'access-user', email });

let providerCalls: string[] = [];
globalThis.fetch = (async (input: any) => { providerCalls.push(String(input?.url ?? input)); return Response.json({ success: true, data: { token: 'participant-token', id: 'x' }, result: {} }); }) as any;
console.log = console.error = console.warn = () => {};

async function call(file: string, method: string, user: unknown, { params = {}, query = '', body = {} as unknown, headers = {} as Record<string, string> } = {}) {
  const module = await route(file);
  const url = new URL(`/api/${file.replace(/\.ts$/, '')}${query}`, origin);
  const bodied = !['GET', 'HEAD', 'ALL'].includes(method);
  const request = new Request(url, { method: method === 'ALL' ? 'GET' : method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: bodied ? JSON.stringify(body) : undefined });
  const locals = { user, cfContext: { waitUntil: (promise: Promise<unknown>) => { void Promise.resolve(promise).catch(() => {}); } } };
  return await module[method]({ request, url, params, locals, site: new URL(origin) }) as Response;
}

const params = { id: '11111111-1111-4111-8111-111111111111', messageId: '11111111-1111-4111-8111-111111111111', stableId: 'media-asset:x', imageId: 'x', language: 'en' };
const query = `?email=${encodeURIComponent(A)}&id=x&transcriptStatus=ready`;
const methodsOf = (module: any) => ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((method) => typeof module[method] === 'function');

test('no identity, a client, or the wrong kind of identity is refused by every route before any data access', async () => {
  let touched = 0;
  cfEnv.DB = new Proxy({}, { get() { touched += 1; throw new Error('database touched'); } });
  cfEnv.VIDEO_REPLAYS = new Proxy({}, { get() { touched += 1; throw new Error('bucket touched'); } });
  const open: string[] = [];
  const coachReaches: string[] = [];
  for (const file of files) {
    // Signature-checked webhooks and the token-bearing public intake form have no Access identity by design.
    if (/webhook\.ts$/.test(file) || file === 'intake.ts') continue;
    const admin = file.startsWith('admin/');
    for (const method of methodsOf(await route(file))) {
      const identities: Array<[string, unknown]> = admin
        ? [['none', undefined], ['empty', {}], ['client', client(A)], ['client with a service-like name', { ...client(A), common_name: 'x.access' }]]
        : [['none', undefined], ['empty', {}], ['service', service]];
      for (const [name, user] of identities) {
        touched = 0; providerCalls = [];
        const response = await call(file, method, user, { params, query }).catch((error) => error as Error);
        const status = response instanceof Response ? response.status : `threw ${response.message}`;
        if (![401, 403, 404].includes(status as number) || touched || providerCalls.length) open.push(`${method} ${file} as ${name}: ${status} db=${touched} fetch=${providerCalls.length}`);
      }
      if (admin) {
        touched = 0;
        const response = await call(file, method, client(COACH), { params, query }).catch(() => null);
        if (touched || !response || response.status !== 401) coachReaches.push(`${method} ${file}`);
      }
    }
  }
  assert.deepEqual(open, []);
  // The coach signs in to the Worker only for these; everything else under admin is Studio's service token.
  assert.deepEqual(coachReaches, ['GET admin/client-plan.ts', 'POST admin/save-plan.ts', 'PUT admin/save-plan.ts']);
});

const now = Date.now();
const seconds = Math.floor(now / 1000);
const DAY = 86_400_000;
const id = { video: '22222222-2222-4222-8222-222222222222', images: '33333333-3333-4333-8333-333333333333', old: '44444444-4444-4444-8444-444444444444', live: '55555555-5555-4555-8555-555555555555', slot: '66666666-6666-4666-8666-666666666666', recap: '77777777-7777-4777-8777-777777777777', upload: '88888888-8888-4888-8888-888888888888', wait: '99999999-9999-4999-8999-999999999999' };
const endpoint = 'https://web.push.apple.com/owner-phone';

function seed() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  for (const file of readdirSync(new URL('../db/migrations/', import.meta.url)).sort()) sqlite.exec(readFileSync(new URL(`../db/migrations/${file}`, import.meta.url), 'utf8'));
  const run = (sql: string, ...values: SQLInputValue[]) => sqlite.prepare(sql).run(...values);
  const image = (n: number) => { run("INSERT INTO media_assets (stable_id, provider, provider_asset_id, media_type, management_status, access_policy, title, provider_status, duration_seconds, provider_metadata_json) VALUES (?, ?, ?, ?, 'managed', 'private', 't', 'ready', 30, ?)", `media-asset:${n}`, n === 1 ? 'cloudflare-images' : 'cloudflare-stream', `asset-${n}`, n === 1 ? 'image' : 'video', JSON.stringify({ requireSignedURLs: true, deliveryUrl: 'https://imagedelivery.net/hash/asset-1/public', previewUrl: 'https://customer-x.cloudflarestream.com/asset-2/watch' })); };
  image(1); image(2);
  for (const email of [A, B]) {
    run("INSERT INTO clients (email, name, status) VALUES (?, 'Name', 'active')", email);
    run('INSERT INTO client_plans (email, data) VALUES (?, ?)', email, JSON.stringify({ trainingPlan: [{ date: '2026-12-25', title: email, nodes: email === A ? [{ mediaAssetStableId: 'media-asset:1' }, { mediaAssetStableId: 'media-asset:2' }] : [] }] }));
  }
  run("INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, updated_at) VALUES ('conv-a', ?, 'Squat', '2026-12-25', 'occ', 'Squat', 1)", A);
  const message = (key: string, sender: string) => run("INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, 'conv-a', ?, 'owner secret', 1)", key, sender);
  message(id.video, 'client'); message(id.images, 'coach'); message(id.old, 'client'); message(id.upload, 'client');
  const video = (key: string, status: string, created: number, archived: number | null) => run(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, upload_expires_at, preview_url, created_at, scheduled_deletion_at, archived_at, archive_size_bytes)
    VALUES (?, ?, ?, ?, 4, 5, ?, 'https://customer-x.cloudflarestream.com/u/watch', ?, ?, ?, 4)`, key, `uid-${key}`, A, status, now + DAY, created, created + 90 * DAY, archived);
  video(id.video, 'ready', now, null); video(id.old, 'ready', now - 120 * DAY, now - 110 * DAY); video(id.upload, 'uploading', now, null);
  run("INSERT INTO client_message_images (message_id, position, image_id, client_email, status, content_type, size_bytes, upload_expires_at, delivery_url, created_at) VALUES (?, 0, 'img', ?, 'ready', 'image/png', 1, 1, 'https://imagedelivery.net/hash/img/public', 1)", id.images, A);
  run("INSERT INTO client_video_replays (message_id, state, etag, attempted_at) VALUES (?, 'ready', 'etag', 1)", id.old);
  run("INSERT INTO live_sessions (id, client_email, meeting_id, status, started_at) VALUES (?, ?, 'meeting-a', 'active', ?)", id.live, A, seconds);
  run("INSERT INTO session_appointments (id, client_email, starts_at, ends_at, time_zone, status, series_index, series_length) VALUES (?, ?, ?, ?, 'UTC', 'scheduled', 0, 1)", id.slot, A, seconds - 60, seconds + 3000);
  run("INSERT INTO session_recap_sessions (session_id, client_email) VALUES ('s-a', ?)", A);
  run('INSERT INTO session_recap_publications (publication_id, revision, session_id, client_email, payload, published_at) VALUES (?, 1, ?, ?, ?, 1)', id.recap, 's-a', A, JSON.stringify({ publicationId: id.recap, sessionId: 's-a', clientEmail: A, revision: 1, date: '2026-12-25', overview: 'owner secret', topics: [], recap: { takeaways: 'owner secret', feedback: '', nextSteps: '' } }));
  run("INSERT INTO push_subscriptions (endpoint, client_email, p256dh, auth, created_at, updated_at) VALUES (?, ?, 'k', 'a', 1, 1)", endpoint, A);
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []): any => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => { const row = statement.get(...values); return row ? { ...row } : null; },
    all: async () => ({ results: statement.all(...values).map((row) => ({ ...row })), meta: {} }),
    run: async () => ({ success: true, results: [], meta: { changes: Number(statement.run(...values).changes) } }),
  });
  cfEnv.DB = { prepare: (sql: string) => wrap(sqlite.prepare(sql)), batch: async (list: any[]) => { const out = []; for (const item of list) out.push(await item.run()); return out; } };
  const object = { size: 4, etag: 'etag', body: new Blob(['clip']).stream() };
  cfEnv.VIDEO_REPLAYS = { get: async () => object, head: async () => object };
  return sqlite;
}

// [route, method, options, statuses the owner may get, statuses the other client must get]
const crossClient: Array<[string, string, Parameters<typeof call>[3], number[], number[]]> = [
  ['communication.ts', 'GET', { query: '?conversationId=conv-a' }, [200], [404]],
  ['communication.ts', 'POST', { body: { action: 'read', conversationId: 'conv-a', through: 5 } }, [200], [404]],
  ['communication.ts', 'POST', { body: { action: 'send', messageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversationId: 'conv-a', body: 'hello', notify: false } }, [200], [404]],
  ['communication/videos/index.ts', 'POST', { body: { messageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', conversationId: 'conv-a', body: '', sizeBytes: 10, durationSeconds: 5 } }, [200, 502], [404]],
  ['communication/videos/[messageId]/playback.ts', 'GET', { params: { messageId: id.video } }, [200], [403]],
  ['communication/videos/[messageId]/playback.ts', 'GET', { params: { messageId: id.old }, query: '?library=1' }, [200], [403]],
  ['communication/videos/[messageId]/replay.ts', 'GET', { params: { messageId: id.old } }, [200], [404]],
  ['communication/videos/[messageId]/replay.ts', 'HEAD', { params: { messageId: id.old } }, [200], [404]],
  ['communication/videos/[messageId]/uploaded.ts', 'POST', { params: { messageId: id.upload } }, [200], [403]],
  ['communication/images/[messageId]/delivery.ts', 'GET', { params: { messageId: id.images } }, [200], [403]],
  ['communication/live-sessions/[id]/join.ts', 'POST', { params: { id: id.live } }, [200], [404]],
  ['communication/live-sessions/wait.ts', 'POST', { body: { id: id.slot, revision: 1, waitId: id.wait, action: 'enter' } }, [200], [404]],
  ['communication/appointments.ts', 'GET', { query: `?id=${id.slot}` }, [200], [404]],
  ['media/delivery/[stableId].ts', 'GET', { params: { stableId: 'media-asset:1' } }, [200], [404]],
  ['media/playback/[stableId].ts', 'GET', { params: { stableId: 'media-asset:2' } }, [200], [404]],
  ['media/thumbnail/[stableId].ts', 'GET', { params: { stableId: 'media-asset:2' }, query: '?timeSeconds=1' }, [200], [404]],
];
for (const [file, method, options, ownerGets, otherGets] of crossClient) {
  test(`${method} ${file} ${options?.query ?? ''}${JSON.stringify((options?.body as any)?.action ?? '')} answers the owner and refuses another client`, async () => {
    seed();
    providerCalls = [];
    const other = await call(file, method, client(B), options);
    const text = await other.text();
    assert.ok(otherGets.includes(other.status), `other client got ${other.status} ${text}`);
    assert.doesNotMatch(text, /owner secret|cloudflarestream|imagedelivery|participant-token/);
    assert.deepEqual(providerCalls, []);
    seed();
    const owner = await call(file, method, client(A), options);
    assert.ok(ownerGets.includes(owner.status), `owner got ${owner.status} ${await owner.text()}`);
  });
}

test('routes with no refusal status still never show or change the owner\'s rows for another client', async () => {
  const sqlite = seed();
  const list = async (file: string, user: string, options = {}) => (await call(file, 'GET', client(user), options)).text();
  for (const file of ['communication.ts', 'session-recaps.ts', 'communication/live-sessions/active.ts', 'communication/appointments.ts']) {
    const own = await list(file, A);
    const other = await list(file, B);
    assert.match(own, /Squat|owner secret|55555555|66666666/, `${file} control`);
    assert.doesNotMatch(other, /Squat|owner secret|55555555|66666666|conv-a/, file);
  }
  const count = (table: string) => Number((sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  await call('push/unsubscribe.ts', 'POST', client(B), { body: { endpoint } });
  assert.equal(count('push_subscriptions'), 1);
  await call('session-recaps.ts', 'POST', client(B), { body: { publicationId: id.recap } });
  assert.equal(count('session_recap_reads'), 0);
  await call('session-recaps.ts', 'POST', client(A), { body: { publicationId: id.recap } });
  assert.equal(count('session_recap_reads'), 1);
  await call('push/unsubscribe.ts', 'POST', client(A), { body: { endpoint } });
  assert.equal(count('push_subscriptions'), 0);
});
