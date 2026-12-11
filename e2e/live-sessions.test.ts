import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  acknowledgeLiveSessionTranscript,
  activeLiveSession,
  endLiveSession,
  fetchLiveSessionTranscript,
  handleRealtimeWebhook,
  joinLiveSession,
  listLiveSessions,
  LIVE_SESSION_MAX_AGE_SECONDS,
  startLiveSession,
} from '../src/lib/liveSessions';
import { REALTIME_WEBHOOK_PATH, requiresCloudflareAccess } from '../src/lib/accessPolicy';
import { LIVE_SESSION_KIND, isNotMediaAssetKind } from '../src/lib/clientSubmissionKind';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { LIVE_IMAGE_UPLOAD_WINDOW_SECONDS, reserveLiveSessionImage, signLiveSessionImage, type LiveSessionImages } from '../src/lib/liveSessionImages';
import { MediaWorkflowError } from '../src/lib/mediaImageWorkflow';
import { createRealtimeKit, realtimeKitFromEnv, type RealtimeKit, type RealtimeTranscriptFetchResult } from '../src/lib/realtimeKit';
import { callPayload, parseCallMessage, SIGNAL_COUNT_MAX, SIGNAL_TIMER_MAX_MS, signalBoardMessage } from '../src/lib/realtimeProtocol';
import { resetRealtimeWebhookKeyCache, verifyRealtimeWebhookSignature } from '../src/lib/realtimeWebhook';
import { migrationFiles } from './support/d1-migrations.mjs';

/** Live sessions (#580): synthetic clients only, RealtimeKit faked. */

const SERVICE = { sub: 'coach-os-service-sub' };
const SERVICE_SUB = SERVICE.sub;
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const ORIGIN = 'https://coaching.test';
const NOW = 1_800_000_000;

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  for (const file of migrationFiles(new URL('../db/migrations', import.meta.url).pathname)) {
    sqlite.exec(readFileSync(new URL(`../db/migrations/${file}`, import.meta.url).pathname, 'utf8'));
  }
  for (const [email, name] of [[ALICE, 'Alice Example'], [BOB, 'Bob Example']]) {
    sqlite.prepare("INSERT INTO clients (email, name, status) VALUES (?, ?, 'active')").run(email, name);
  }
  return sqlite;
}

function asD1(sqlite: DatabaseSync): any {
  const wrap = (sql: string, values: SQLInputValue[] = []) => {
    const run = () => {
      const statement = sqlite.prepare(sql);
      if (statement.columns().length) return { results: statement.all(...values).map((row) => ({ ...row })), meta: { changes: 0 } };
      return { results: [], meta: { changes: Number(statement.run(...values).changes) } };
    };
    return {
      bind: (...next: SQLInputValue[]) => wrap(sql, next),
      first: async () => run().results[0] ?? null,
      all: async () => run(),
      run: async () => run(),
      runSync: run,
    };
  };
  return {
    prepare: (sql: string) => wrap(sql),
    batch: async (statements: Array<{ runSync: () => unknown }>) => statements.map((statement) => statement.runSync()),
  };
}

function fakeKit(transcriptResult: RealtimeTranscriptFetchResult = { status: 'ok', csv: '"1000","p1","u1","coach","Coach","Nice squat"\n' }) {
  const calls: string[] = [];
  let meetings = 0;
  const kit: RealtimeKit = {
    createMeeting: async (_title, transcribe) => { calls.push(`create:${transcribe}`); return `meeting-${++meetings}`; },
    addCoach: async (meetingId, _name, expiresAt) => { calls.push(`coach:${meetingId}:${expiresAt}`); return `coach-token-${meetingId}`; },
    addClient: async (meetingId, name, participantId, expiresAt) => { calls.push(`client:${meetingId}:${name}:${participantId}:${expiresAt}`); return `client-token-${meetingId}`; },
    deactivateMeeting: async (meetingId) => { calls.push(`deactivate:${meetingId}`); },
    disableTranscription: async (meetingId) => { calls.push(`disableTranscription:${meetingId}`); },
    fetchTranscriptCsv: async (realtimeSessionId) => { calls.push(`transcript:${realtimeSessionId}`); return transcriptResult; },
  };
  return { kit, calls };
}

let ids = 0;
async function start(db: any, kit: RealtimeKit | null, email: string, options: { transcribeOnEnd?: boolean; now?: number; identity?: object } = {}) {
  const request = new Request(`${ORIGIN}/api/admin/live-sessions`, { method: 'POST', body: JSON.stringify({ email, transcribeOnEnd: options.transcribeOnEnd ?? false }) });
  return startLiveSession({ db, kit, identity: options.identity ?? SERVICE, serviceSub: SERVICE_SUB, request, now: () => options.now ?? NOW, newId: () => `session-${String(++ids).padStart(4, '0')}` });
}

function join(db: any, kit: RealtimeKit | null, email: string, id: string, options: { origin?: string; impersonating?: boolean; now?: number } = {}) {
  const url = new URL(`${ORIGIN}/api/communication/live-sessions/${id}/join`);
  const request = new Request(url, { method: 'POST', headers: { Origin: options.origin ?? ORIGIN } });
  return joinLiveSession({ db, kit, user: { email, impersonating: options.impersonating }, id, request, url, now: () => options.now ?? NOW });
}

const active = (db: any, kit: RealtimeKit | null, email: string, now = NOW) =>
  activeLiveSession({ db, kit, user: { email }, now: () => now }).then((response) => response.json());

test('a client sees and joins only their own active session', async () => {
  const db = asD1(database());
  const { kit, calls } = fakeKit();
  const started = await start(db, kit, ALICE);
  assert.equal(started.status, 201);
  const { session, token } = await started.json();
  assert.equal(token, 'coach-token-meeting-1');
  assert.equal(session.clientEmail, ALICE);

  assert.deepEqual(await active(db, kit, ALICE), { session: { id: session.id, startedAt: NOW }, configured: true });
  assert.deepEqual(await active(db, kit, BOB), { session: null, configured: true });

  const bobJoin = await join(db, kit, BOB, session.id);
  assert.equal(bobJoin.status, 404);
  assert.equal(calls.some((call) => call.startsWith('client:')), false);

  const aliceJoin = await join(db, kit, ALICE.toUpperCase(), session.id);
  assert.equal(aliceJoin.status, 200);
  assert.deepEqual(await aliceJoin.json(), { token: 'client-token-meeting-1' });
  // Both tokens expire when the session stops being joinable.
  assert.ok(calls.includes(`coach:meeting-1:${NOW + LIVE_SESSION_MAX_AGE_SECONDS}`));
  assert.ok(calls.includes(`client:meeting-1:Alice:client-${session.id}:${NOW + LIVE_SESSION_MAX_AGE_SECONDS}`));
});

test('join refuses another origin and impersonation before minting', async () => {
  const db = asD1(database());
  const { kit, calls } = fakeKit();
  const { session } = await (await start(db, kit, ALICE)).json();
  assert.equal((await join(db, kit, ALICE, session.id, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await join(db, kit, ALICE, session.id, { impersonating: true })).status, 403);
  assert.equal(calls.some((call) => call.startsWith('client:')), false);
});

/** Cloudflare Images faked: one reserved upload, whose details say what `image` holds. */
function fakeImages(image: { draft?: boolean; metadata?: Record<string, unknown>; missingVariant?: boolean } = {}) {
  const calls: unknown[] = [];
  const images: LiveSessionImages = {
    createDirectUpload: async (input) => { calls.push(input); return { providerAssetId: 'img-1', uploadUrl: 'https://upload.imagedelivery.net/hash/img-1' }; },
    inspectDetails: async (id) => {
      calls.push(`inspect:${id}`);
      if (image.missingVariant) throw new MediaProviderRequestError('Cloudflare Images did not return a delivery variant', 'failed', 422);
      return { providerAssetId: id, filename: null, uploadedAt: null, requireSignedUrls: true, draft: image.draft ?? false, metadata: image.metadata ?? {}, deliveryUrl: `https://imagedelivery.net/hash/${id}/public` };
    },
    signPreview: async (url, expiresAt) => { calls.push(`sign:${expiresAt}`); return { url: `${url}?exp=${expiresAt}&sig=s`, expiresAt }; },
  };
  return { images: () => images, calls };
}

test('an image for the call is reserved privately for an active session, tagged so discovery skips it, and signed for four hours', async () => {
  const db = asD1(database());
  const { kit } = fakeKit();
  const { session } = await (await start(db, kit, ALICE)).json();
  const ours = fakeImages({ metadata: { kind: LIVE_SESSION_KIND, sessionId: session.id } });
  const options = { db, images: ours.images, identity: SERVICE, serviceSub: SERVICE_SUB, id: session.id, now: () => NOW + 60 };

  const reserved = await reserveLiveSessionImage(options);
  assert.equal(reserved.status, 201);
  assert.equal(reserved.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await reserved.json(), { imageId: 'img-1', uploadUrl: 'https://upload.imagedelivery.net/hash/img-1' });
  assert.deepEqual(ours.calls[0], { expiresAt: new Date((NOW + 60 + LIVE_IMAGE_UPLOAD_WINDOW_SECONDS) * 1000).toISOString(), metadata: { kind: 'live_session', sessionId: session.id } });
  assert.equal(isNotMediaAssetKind(LIVE_SESSION_KIND), true);

  const signed = await signLiveSessionImage({ ...options, imageId: 'img-1' });
  assert.equal(signed.status, 200);
  const expiresAt = NOW + 60 + 4 * 60 * 60;
  assert.deepEqual(await signed.json(), { url: `https://imagedelivery.net/hash/img-1/public?exp=${expiresAt}&sig=s`, expiresAt });

  // Another session's image, or one that is not a live-session image, is not found.
  const theirs = fakeImages({ metadata: { kind: LIVE_SESSION_KIND, sessionId: 'session-other' } });
  assert.equal((await signLiveSessionImage({ ...options, images: theirs.images, imageId: 'img-1' })).status, 404);
  const reply = fakeImages({ metadata: { kind: 'coach_reply' } });
  assert.equal((await signLiveSessionImage({ ...options, images: reply.images, imageId: 'img-1' })).status, 404);
  assert.equal((await signLiveSessionImage({ ...options, imageId: '../x' })).status, 404);
  // Bytes not in yet: a draft, or no delivery variant, asks the caller to try again.
  for (const image of [{ draft: true }, { missingVariant: true }]) {
    const pending = fakeImages({ ...image, metadata: { kind: LIVE_SESSION_KIND, sessionId: session.id } });
    assert.equal((await signLiveSessionImage({ ...options, images: pending.images, imageId: 'img-1' })).status, 409);
  }
});

test('call images need the service identity and an active session, and say when Images is unavailable', async () => {
  const db = asD1(database());
  const { kit } = fakeKit();
  const { session } = await (await start(db, kit, ALICE)).json();
  const { images, calls } = fakeImages();
  const base = { db, images, serviceSub: SERVICE_SUB, now: () => NOW + 60 };

  assert.equal((await reserveLiveSessionImage({ ...base, identity: { sub: 'someone', email: ALICE }, id: session.id })).status, 401);
  assert.equal((await signLiveSessionImage({ ...base, identity: { sub: 'someone', email: ALICE }, id: session.id, imageId: 'img-1' })).status, 401);
  assert.equal((await reserveLiveSessionImage({ ...base, identity: SERVICE, id: 'session-missing' })).status, 404);
  assert.equal((await reserveLiveSessionImage({ ...base, identity: SERVICE, id: 'bad id' })).status, 404);
  // Past the freshness window, and once ended, a session takes no more images.
  assert.equal((await reserveLiveSessionImage({ ...base, identity: SERVICE, id: session.id, now: () => NOW + LIVE_SESSION_MAX_AGE_SECONDS + 1 })).status, 409);
  await endLiveSession({ db, kit, identity: SERVICE, serviceSub: SERVICE_SUB, id: session.id, now: () => NOW + 120 });
  assert.equal((await reserveLiveSessionImage({ ...base, identity: SERVICE, id: session.id })).status, 409);
  assert.equal((await signLiveSessionImage({ ...base, identity: SERVICE, id: session.id, imageId: 'img-1' })).status, 409);
  assert.deepEqual(calls, [], 'nothing reached Cloudflare');

  const { session: next } = await (await start(db, kit, ALICE, { now: NOW + 200 })).json();
  const unconfigured = () => { throw new MediaWorkflowError(503, 'Cloudflare Images management is not configured', false); };
  assert.equal((await reserveLiveSessionImage({ ...base, images: unconfigured, identity: SERVICE, id: next.id, now: () => NOW + 201 })).status, 503);
});

test('only the service identity can start or end a session', async () => {
  const db = asD1(database());
  const { kit } = fakeKit();
  assert.equal((await start(db, kit, ALICE, { identity: { sub: 'someone', email: ALICE } })).status, 401);
  const ended = await endLiveSession({ db, kit, identity: { sub: 'someone', email: ALICE }, serviceSub: SERVICE_SUB, id: 'session-0001' });
  assert.equal(ended.status, 401);
});

test('starting again ends the older session and closes its meeting', async () => {
  const db = asD1(database());
  const { kit, calls } = fakeKit();
  const first = (await (await start(db, kit, ALICE)).json()).session;
  const second = (await (await start(db, kit, ALICE, { now: NOW + 60 })).json()).session;
  assert.ok(calls.includes('deactivate:meeting-1'));
  assert.equal((await active(db, kit, ALICE, NOW + 61)).session.id, second.id);
  assert.equal((await join(db, kit, ALICE, first.id, { now: NOW + 61 })).status, 404);
});

test('ending marks the row ended, closes the meeting, and stops joins', async () => {
  const db = asD1(database());
  const { kit, calls } = fakeKit();
  const { session } = await (await start(db, kit, ALICE)).json();
  const response = await endLiveSession({ db, kit, identity: SERVICE, serviceSub: SERVICE_SUB, id: session.id, now: () => NOW + 900 });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.session.status, 'ended');
  assert.equal(body.session.endedAt, NOW + 900);
  assert.ok(calls.includes('deactivate:meeting-1'));
  assert.equal((await active(db, kit, ALICE)).session, null);
  assert.equal((await join(db, kit, ALICE, session.id)).status, 404);
  const unknown = await endLiveSession({ db, kit, identity: SERVICE, serviceSub: SERVICE_SUB, id: 'not-a-session' });
  assert.equal(unknown.status, 404);
});

test('a failed close answers 502 and ending again retries it', async () => {
  const db = asD1(database());
  const { kit, calls } = fakeKit();
  const { session } = await (await start(db, kit, ALICE)).json();
  let failures = 1;
  const flaky: RealtimeKit = { ...kit, deactivateMeeting: async (meetingId) => { if (failures-- > 0) throw new Error('timeout'); return kit.deactivateMeeting(meetingId); } };
  const end = () => endLiveSession({ db, kit: flaky, identity: SERVICE, serviceSub: SERVICE_SUB, id: session.id, now: () => NOW + 900 });
  const first = await end();
  assert.equal(first.status, 502);
  assert.equal((await active(db, kit, ALICE)).session, null, 'the row is ended even though the close failed');
  assert.equal((await end()).status, 200);
  assert.ok(calls.includes('deactivate:meeting-1'));
});

test('a forgotten session stops prompting after the freshness window', async () => {
  const db = asD1(database());
  const { kit } = fakeKit();
  const { session } = await (await start(db, kit, ALICE)).json();
  const later = NOW + LIVE_SESSION_MAX_AGE_SECONDS + 1;
  assert.equal((await active(db, kit, ALICE, later)).session, null);
  assert.equal((await join(db, kit, ALICE, session.id, { now: later })).status, 404);
});

test('transcription follows the consent flag Coach OS sends', async () => {
  const sqlite = database();
  const db = asD1(sqlite);
  const { kit, calls } = fakeKit();
  await start(db, kit, ALICE, { transcribeOnEnd: true });
  await start(db, kit, BOB);
  assert.deepEqual(calls.filter((call) => call.startsWith('create:')), ['create:true', 'create:false']);
  const rows = sqlite.prepare('SELECT client_email, transcribe_on_end, transcript_status FROM live_sessions ORDER BY client_email').all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [
    { client_email: ALICE, transcribe_on_end: 1, transcript_status: 'pending' },
    { client_email: BOB, transcribe_on_end: 0, transcript_status: null },
  ]);
});

test('without RealtimeKit secrets nothing prompts and writes answer 503', async () => {
  const db = asD1(database());
  assert.equal((await start(db, null, ALICE)).status, 503);
  assert.deepEqual(await active(db, null, ALICE), { session: null, configured: false });
  assert.equal((await join(db, null, ALICE, 'session-0001')).status, 503);
  assert.equal(realtimeKitFromEnv({ accountId: 'acct', appId: 'app' }), null);
});

test('starting for an archived or unknown client is refused before any meeting', async () => {
  const sqlite = database();
  sqlite.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(BOB);
  const db = asD1(sqlite);
  const { kit, calls } = fakeKit();
  assert.equal((await start(db, kit, BOB)).status, 404);
  assert.equal((await start(db, kit, 'nobody@example.com')).status, 404);
  assert.deepEqual(calls, []);
});

test('the RealtimeKit client sends the documented requests and keeps the token out of errors', async () => {
  const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const replies = [
    { success: true, data: { id: 'meeting-9' } },
    { success: true, data: { id: 'participant-1', token: 'jwt-client' } },
    { success: true, data: {} },
    { success: false, errors: [{ message: 'Preset not found' }] },
  ];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('Authorization'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const reply = replies.shift()!;
    return Response.json(reply, { status: reply.success ? 200 : 400 });
  }) as typeof fetch;
  const kit = createRealtimeKit({ accountId: 'acct', appId: 'app', apiToken: 'secret-token', hostPreset: 'host', clientPreset: 'guest' }, fetchFn);

  assert.equal(await kit.createMeeting('Coach OS session', false), 'meeting-9');
  assert.equal(await kit.addClient('meeting-9', 'Alice', 'client-s1', 1_800_000_000), 'jwt-client');
  await kit.deactivateMeeting('meeting-9');
  await assert.rejects(kit.addCoach('meeting-9', 'Coach', 1_800_000_000), (error: Error) => error.message === 'Preset not found' && !error.message.includes('secret-token'));

  const base = 'https://api.cloudflare.com/client/v4/accounts/acct/realtime/kit/app';
  assert.deepEqual(requests.map(({ url, method }) => `${method} ${url.replace(base, '')}`), [
    'POST /meetings',
    'POST /meetings/meeting-9/participants',
    'PATCH /meetings/meeting-9',
    'POST /meetings/meeting-9/participants',
  ]);
  assert.ok(requests.every(({ auth }) => auth === 'Bearer secret-token'));
  assert.deepEqual(requests[0].body, { title: 'Coach OS session', record_on_start: false, transcribe_on_end: false });
  assert.deepEqual(requests[1].body, { name: 'Alice', preset_name: 'guest', custom_participant_id: 'client-s1', token: { expires_on: '2027-01-15T08:00:00.000Z' } });
  assert.deepEqual(requests[2].body, { status: 'INACTIVE' });
  assert.equal((requests[3].body as { preset_name: string }).preset_name, 'host');
});

test('the signal board round-trips whole, clamped, and junk is ignored', () => {
  const now = new Date('2026-12-06T12:00:00Z');
  const overTheWire = (message: ReturnType<typeof signalBoardMessage>) => JSON.parse(JSON.stringify({ type: message.type, payload: callPayload(message), timestamp: 1 }));
  const running = signalBoardMessage({ count: 7, timer: { state: 'running', remainingMs: 29_500.4, id: 41 } }, now);
  assert.deepEqual(callPayload(running), { count: 7, timer: 'running', remainingMs: 29_500, timerId: 41, sentAt: '2026-12-06T12:00:00.000Z' });
  assert.deepEqual(parseCallMessage(overTheWire(running)), running);
  const off = signalBoardMessage({ count: 0, timer: null }, now);
  assert.deepEqual(callPayload(off), { count: 0, timer: 'off', remainingMs: 0, timerId: 0, sentAt: '2026-12-06T12:00:00.000Z' });
  assert.deepEqual(parseCallMessage(overTheWire(off)), off);
  const ended = signalBoardMessage({ count: 3, timer: { state: 'ended', id: 41 } }, now);
  assert.deepEqual(callPayload(ended), { count: 3, timer: 'ended', remainingMs: 0, timerId: 41, sentAt: '2026-12-06T12:00:00.000Z' });
  assert.deepEqual(parseCallMessage(overTheWire(ended)), ended);
  const paused = signalBoardMessage({ count: 5000, timer: { state: 'paused', remainingMs: 99 * 60_000, id: 41 } }, now);
  assert.deepEqual(paused.payload, { count: SIGNAL_COUNT_MAX, timer: { state: 'paused', remainingMs: SIGNAL_TIMER_MAX_MS, id: 41 }, sentAt: '2026-12-06T12:00:00.000Z' });
  assert.equal(signalBoardMessage({ count: -3, timer: null }).payload.count, 0);

  const sent = (fields: Record<string, unknown>) => parseCallMessage({ type: 'signal-board', payload: { count: 1, timer: 'running', remainingMs: 1000, timerId: 41, sentAt: 'now', ...fields } });
  assert.ok(sent({}));
  assert.equal(sent({ count: 1.5 }), null, 'not a whole count');
  assert.equal(sent({ count: -1 }), null, 'negative');
  assert.equal(sent({ count: SIGNAL_COUNT_MAX + 1 }), null, 'past the most the board shows');
  assert.equal(sent({ count: '3' }), null, 'not a number');
  assert.equal(sent({ remainingMs: SIGNAL_TIMER_MAX_MS + 1 }), null, 'over an hour');
  assert.equal(sent({ remainingMs: -1 }), null);
  assert.equal(sent({ timer: 'stopped' }), null, 'unknown state');
  assert.equal(sent({ timerId: undefined }), null, 'a running timer needs an id');
  assert.equal(sent({ timer: 'ended', timerId: 0 }), null, 'an ended timer needs an id');
  assert.equal(sent({ timerId: 1.5 }), null, 'not a whole id');
  assert.ok(sent({ timer: 'off', timerId: undefined }), 'off has no id');
  assert.equal(sent({ sentAt: undefined }), null);

  // Text cues are gone (#600): an old sender's cue is ignored.
  assert.equal(parseCallMessage({ type: 'live-cue', payload: { text: 'Step back', sentAt: 'now' } }), null);
  assert.equal(parseCallMessage(null), null);
});

async function generateWebhookKeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
  const b64 = Buffer.from(spki).toString('base64').match(/.{1,64}/g)!.join('\n');
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----`;
  const sign = async (body: string) => {
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(body));
    return Buffer.from(sig).toString('base64');
  };
  return { publicKeyPem, sign };
}

test('RealtimeKit webhook path is Access-exempt while admin transcript routes require Access', () => {
  assert.equal(REALTIME_WEBHOOK_PATH, '/api/realtime/webhook');
  assert.equal(requiresCloudflareAccess('/api/realtime/webhook'), false);
  assert.equal(requiresCloudflareAccess('/api/admin/live-sessions'), true);
  assert.equal(requiresCloudflareAccess('/api/admin/live-sessions/session-0001/transcript'), true);
});

test('webhook signature verification accepts valid RSA-SHA256 signatures, rejects tampered/missing ones, and refreshes rotated remote keys', async () => {
  const first = await generateWebhookKeyPair();
  const second = await generateWebhookKeyPair();
  const body = JSON.stringify({ event: 'meeting.transcript', meeting: { id: 'meeting-1', sessionId: 'rtk-sess-1' } });
  const validSig = await first.sign(body);

  assert.equal(await verifyRealtimeWebhookSignature({ rawBody: body, signatureHeader: validSig, publicKeyPem: first.publicKeyPem }), true);
  assert.equal(await verifyRealtimeWebhookSignature({ rawBody: `${body} `, signatureHeader: validSig, publicKeyPem: first.publicKeyPem }), false);
  assert.equal(await verifyRealtimeWebhookSignature({ rawBody: body, signatureHeader: null, publicKeyPem: first.publicKeyPem }), false);
  assert.equal(await verifyRealtimeWebhookSignature({ rawBody: body, signatureHeader: 'not-valid-b64!!!', publicKeyPem: first.publicKeyPem }), false);
  assert.equal(await verifyRealtimeWebhookSignature({ rawBody: body, signatureHeader: await second.sign(body), publicKeyPem: first.publicKeyPem }), false);

  // Remote key fetch + rotation refresh after cooldown.
  resetRealtimeWebhookKeyCache();
  let keyFetches = 0;
  let activePem = first.publicKeyPem;
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    // Cloudflare Workers rejects `redirect: 'error'` without the `fetch_redirect_error` compat flag.
    assert.equal(init?.redirect, 'manual');
    keyFetches++;
    return Response.json({ success: true, data: { publicKey: activePem } });
  }) as typeof fetch;
  let clockMs = 1_000_000;
  const keyUrl = 'https://keys.realtime.test/.well-known/webhooks.json';

  assert.equal(await verifyRealtimeWebhookSignature({ rawBody: body, signatureHeader: validSig, publicKeyUrl: keyUrl, fetchFn: fakeFetch, now: () => clockMs }), true);
  assert.equal(keyFetches, 1);
  // Cached within TTL.
  assert.equal(await verifyRealtimeWebhookSignature({ rawBody: body, signatureHeader: validSig, publicKeyUrl: keyUrl, fetchFn: fakeFetch, now: () => clockMs + 10_000 }), true);
  assert.equal(keyFetches, 1);
  // Rotate key after cooldown: triggers a single refresh and verifies.
  activePem = second.publicKeyPem;
  clockMs += 120_000;
  assert.equal(await verifyRealtimeWebhookSignature({ rawBody: body, signatureHeader: await second.sign(body), publicKeyUrl: keyUrl, fetchFn: fakeFetch, now: () => clockMs }), true);
  assert.equal(keyFetches, 2);

  // Redirect responses from the key endpoint are refused rather than followed.
  resetRealtimeWebhookKeyCache();
  const redirectFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/key.json' } });
  }) as typeof fetch;
  await assert.rejects(
    verifyRealtimeWebhookSignature({ rawBody: body, signatureHeader: validSig, publicKeyUrl: keyUrl, fetchFn: redirectFetch, now: () => clockMs }),
    /unexpectedly redirected/i,
  );
});

test('meeting.transcript webhook marks opted-in session ready, ignores opted-out sessions, and supports admin list/fetch/ack', async () => {
  const sqlite = database();
  const db = asD1(sqlite);
  const { kit, calls } = fakeKit({ status: 'ok', csv: '"1000","p1","u1","coach","Coach","Keep ribs stacked"\n"3500","p2","u2","client-1","Alice","Got it"\n' });
  const { publicKeyPem, sign } = await generateWebhookKeyPair();

  const aliceStarted = await (await start(db, kit, ALICE, { transcribeOnEnd: true })).json();
  const bobStarted = await (await start(db, kit, BOB, { transcribeOnEnd: false })).json();

  // Bad signature -> 401.
  const badRes = await handleRealtimeWebhook({
    db,
    request: new Request(`${ORIGIN}/api/realtime/webhook`, {
      method: 'POST',
      headers: { 'rtk-signature': 'AAAA' },
      body: JSON.stringify({ event: 'meeting.transcript', meeting: { id: 'meeting-1', sessionId: 'rtk-sess-1' } }),
    }),
    publicKeyPem,
  });
  assert.equal(badRes.status, 401);

  // Valid signature for Alice (opted-in, meeting-1) -> marks ready.
  const alicePayload = JSON.stringify({ event: 'meeting.transcript', meeting: { id: 'meeting-1', sessionId: 'rtk-sess-alice' } });
  const aliceWebhook = await handleRealtimeWebhook({
    db,
    request: new Request(`${ORIGIN}/api/realtime/webhook`, {
      method: 'POST',
      headers: { 'rtk-signature': await sign(alicePayload) },
      body: alicePayload,
    }),
    publicKeyPem,
  });
  assert.equal(aliceWebhook.status, 200);
  assert.deepEqual(await aliceWebhook.json(), { updated: true, liveSessionId: aliceStarted.session.id, realtimeSessionId: 'rtk-sess-alice' });

  // Valid signature for Bob (opted-out, meeting-2) -> ignored, never marked ready.
  const bobPayload = JSON.stringify({ event: 'meeting.transcript', meeting: { id: 'meeting-2', sessionId: 'rtk-sess-bob' } });
  const bobWebhook = await handleRealtimeWebhook({
    db,
    request: new Request(`${ORIGIN}/api/realtime/webhook`, {
      method: 'POST',
      headers: { 'rtk-signature': await sign(bobPayload) },
      body: bobPayload,
    }),
    publicKeyPem,
  });
  assert.equal(bobWebhook.status, 200);
  assert.equal((await bobWebhook.json()).reason, 'transcription_disabled');

  // Admin list returns only Alice's unconsumed ready session.
  const unauthorizedList = await listLiveSessions({ db, identity: { sub: 'stranger' }, serviceSub: SERVICE_SUB, url: new URL(`${ORIGIN}/api/admin/live-sessions?transcriptStatus=ready`) });
  assert.equal(unauthorizedList.status, 401);

  const listRes = await listLiveSessions({ db, identity: SERVICE, serviceSub: SERVICE_SUB, url: new URL(`${ORIGIN}/api/admin/live-sessions?transcriptStatus=ready`) });
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].id, aliceStarted.session.id);
  assert.equal(listed.sessions[0].realtimeSessionId, 'rtk-sess-alice');

  // Admin transcript proxy returns CSV for Alice and 403 for opted-out Bob.
  const bobTx = await fetchLiveSessionTranscript({ db, kit, identity: SERVICE, serviceSub: SERVICE_SUB, id: bobStarted.session.id });
  assert.equal(bobTx.status, 403);

  const aliceTx = await fetchLiveSessionTranscript({ db, kit, identity: SERVICE, serviceSub: SERVICE_SUB, id: aliceStarted.session.id });
  assert.equal(aliceTx.status, 200);
  assert.match(await aliceTx.text(), /Keep ribs stacked/);
  assert.ok(calls.includes('transcript:rtk-sess-alice'));

  // Acknowledge consumed -> no longer listed, and webhook replay does not reopen it.
  const ackRes = await acknowledgeLiveSessionTranscript({
    db,
    identity: SERVICE,
    serviceSub: SERVICE_SUB,
    id: aliceStarted.session.id,
    request: new Request(`${ORIGIN}/api/admin/live-sessions/${aliceStarted.session.id}/transcript`, {
      method: 'POST',
      body: JSON.stringify({ outcome: 'consumed' }),
    }),
    now: () => NOW + 120,
  });
  assert.equal(ackRes.status, 200);

  const afterAckList = await (await listLiveSessions({ db, identity: SERVICE, serviceSub: SERVICE_SUB, url: new URL(`${ORIGIN}/api/admin/live-sessions?transcriptStatus=ready`) })).json();
  assert.equal(afterAckList.sessions.length, 0);

  const replayRes = await handleRealtimeWebhook({
    db,
    request: new Request(`${ORIGIN}/api/realtime/webhook`, {
      method: 'POST',
      headers: { 'rtk-signature': await sign(alicePayload) },
      body: alicePayload,
    }),
    publicKeyPem,
  });
  assert.equal((await replayRes.json()).reason, 'already_resolved');
});

test('fetchTranscriptCsv distinguishes R2 404 NoSuchKey from missing transcripts, enforces host allowlist, and revoking disables meeting transcription', async () => {
  const responses: Array<() => Response> = [
    () => Response.json({ success: true, data: { transcript_download_url: 'https://bucket.r2.cloudflarestorage.com/transcript.csv?sig=1' } }),
    () => new Response('<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>', { status: 404 }),
    () => Response.json({ success: true, data: { transcript_download_url: 'https://pub-123.r2.dev/transcript.csv?sig=2' } }),
    () => new Response('"1000","p1","u1","coach","Coach","Ready now"\n', { status: 200, headers: { 'Content-Type': 'text/csv' } }),
    () => Response.json({ success: true, data: { transcript_download_url: 'http://insecure.example/transcript.csv' } }),
    () => Response.json({ success: true, data: { transcript_download_url: 'https://evil.example/transcript.csv' } }),
    () => Response.json({ success: true, data: { transcript_download_url: 'https://pub-123.r2.dev/redirect.csv?sig=3' } }),
    () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/transcript.csv' } }),
  ];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('.r2.')) assert.equal(init?.redirect, 'manual');
    return responses.shift()!();
  }) as typeof fetch;
  const kit = createRealtimeKit({ accountId: 'acct', appId: 'app', apiToken: 'tok', hostPreset: 'host', clientPreset: 'guest' }, fetchFn);

  assert.deepEqual(await kit.fetchTranscriptCsv('rtk-1'), { status: 'no_such_key' });
  assert.deepEqual(await kit.fetchTranscriptCsv('rtk-1'), { status: 'ok', csv: '"1000","p1","u1","coach","Coach","Ready now"\n' });
  await assert.rejects(kit.fetchTranscriptCsv('rtk-1'), /invalid transcript download URL/i);
  await assert.rejects(kit.fetchTranscriptCsv('rtk-1'), /invalid transcript download URL/i);
  await assert.rejects(kit.fetchTranscriptCsv('rtk-1'), /unexpectedly redirected/i);

  // Worker route translates no_such_key into 404 { code: 'NoSuchKey', retryable: true }.
  const sqlite = database();
  const db = asD1(sqlite);
  const { kit: noSuchKeyKit, calls } = fakeKit({ status: 'no_such_key' });
  const started = await (await start(db, noSuchKeyKit, ALICE, { transcribeOnEnd: true })).json();
  sqlite.prepare("UPDATE live_sessions SET realtime_session_id = 'rtk-2', transcript_status = 'ready' WHERE id = ?").run(started.session.id);
  const res = await fetchLiveSessionTranscript({ db, kit: noSuchKeyKit, identity: SERVICE, serviceSub: SERVICE_SUB, id: started.session.id });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'Transcript file is not in storage yet', code: 'NoSuchKey', retryable: true });

  // Mid-call revocation clears transcribe_on_end in D1, reports meetingUpdated:false when PATCH fails,
  // and still retries disableTranscription on a subsequent revoke call while the session is active.
  let failDisableOnce = true;
  const flakyRevokeKit: RealtimeKit = {
    ...noSuchKeyKit,
    disableTranscription: async (meetingId) => {
      if (failDisableOnce) { failDisableOnce = false; throw new Error('transient CF failure'); }
      return noSuchKeyKit.disableTranscription(meetingId);
    },
  };
  const firstRevokeRes = await acknowledgeLiveSessionTranscript({
    db,
    kit: flakyRevokeKit,
    identity: SERVICE,
    serviceSub: SERVICE_SUB,
    id: started.session.id,
    request: new Request(`${ORIGIN}/api/admin/live-sessions/${started.session.id}/transcript`, {
      method: 'POST',
      body: JSON.stringify({ outcome: 'revoked' }),
    }),
    now: () => NOW + 30,
  });
  assert.equal(firstRevokeRes.status, 200);
  assert.equal((await firstRevokeRes.json()).meetingUpdated, false);
  const rowAfterRevoke = sqlite.prepare('SELECT transcribe_on_end, transcript_status FROM live_sessions WHERE id = ?').get(started.session.id) as { transcribe_on_end: number; transcript_status: string };
  assert.deepEqual({ ...rowAfterRevoke }, { transcribe_on_end: 0, transcript_status: 'unavailable' });

  const retryRevokeRes = await acknowledgeLiveSessionTranscript({
    db,
    kit: flakyRevokeKit,
    identity: SERVICE,
    serviceSub: SERVICE_SUB,
    id: started.session.id,
    request: new Request(`${ORIGIN}/api/admin/live-sessions/${started.session.id}/transcript`, {
      method: 'POST',
      body: JSON.stringify({ outcome: 'revoked' }),
    }),
    now: () => NOW + 35,
  });
  assert.equal(retryRevokeRes.status, 200);
  assert.equal((await retryRevokeRes.json()).meetingUpdated, true);
  assert.ok(calls.includes('disableTranscription:meeting-1'));

  // Even when D1 row is already marked 'ended' (e.g. deactivateMeeting failed), revoke still patches RealtimeKit!
  sqlite.prepare("UPDATE live_sessions SET status = 'ended' WHERE id = ?").run(started.session.id);
  let endedDisableCalled = false;
  const endedRevokeKit: RealtimeKit = {
    ...noSuchKeyKit,
    disableTranscription: async () => { endedDisableCalled = true; },
  };
  const endedRevokeRes = await acknowledgeLiveSessionTranscript({
    db,
    kit: endedRevokeKit,
    identity: SERVICE,
    serviceSub: SERVICE_SUB,
    id: started.session.id,
    request: new Request(`${ORIGIN}/api/admin/live-sessions/${started.session.id}/transcript`, {
      method: 'POST',
      body: JSON.stringify({ outcome: 'revoked' }),
    }),
    now: () => NOW + 40,
  });
  assert.equal(endedRevokeRes.status, 200);
  assert.equal((await endedRevokeRes.json()).meetingUpdated, true);
  assert.equal(endedDisableCalled, true);

  // Oversized chunked webhook body (without Content-Length) is rejected with 413.
  const oversized = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(300 * 1024));
      controller.close();
    },
  });
  const bigRes = await handleRealtimeWebhook({
    db,
    request: new Request(`${ORIGIN}/api/realtime/webhook`, {
      method: 'POST',
      headers: { 'rtk-signature': 'AAAA' },
      body: oversized,
      duplex: 'half',
    } as RequestInit),
  });
  assert.equal(bigRes.status, 413);
});
