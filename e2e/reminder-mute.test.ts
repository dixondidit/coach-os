import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { requiresCloudflareAccess } from '../src/lib/accessPolicy';
import { savePushSubscription, sendPushNotice } from '../src/lib/pushNotifications';
import { reminderMute, reminderMuteGet, reminderMutePost, setReminderMute } from '../src/lib/reminderMute';
import { reminderSettings, runWorkoutReminders } from '../src/lib/workoutReminders';
import { createPushDevice, createVapidKeys, fakePushService } from './support/fake-push-service';
import { migrationFiles } from './support/d1-migrations.mjs';

// The client's "Remind me" mute (#407), against production's whole D1 schema
// (db/schema.sql plus every migration). Muting stops the reminder cron and
// nothing else; the route is the signed-in client's own, never an impersonation.

// 13:00 UTC on Thursday 12 November 2026 is 07:00 in Chicago.
const CHICAGO_7AM = new Date('2026-11-12T13:00:00Z');
const CLIENT = 'client@example.com';

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  for (const file of migrationFiles(new URL('../db/migrations', import.meta.url).pathname)) {
    sqlite.exec(readFileSync(new URL(`../db/migrations/${file}`, import.meta.url), 'utf8'));
  }
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => { const row = statement.get(...values); return row ? { ...row } : null; },
    all: async () => ({ results: statement.all(...values).map((row) => ({ ...row })) }),
    run: async () => ({ success: true, meta: { changes: Number(statement.run(...values).changes) } }),
  });
  const db: any = { prepare: (sql: string) => wrap(sqlite.prepare(sql)) };
  return { sqlite, db };
}

/** A registered, active client in Chicago with Coach's reminders on and a workout dated 12 November. */
function addClient(sqlite: DatabaseSync, email = CLIENT, status = 'active') {
  sqlite.prepare("INSERT INTO clients (email, name, status, time_zone, workout_reminders) VALUES (?, 'Client', ?, 'America/Chicago', 1)").run(email, status);
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(email, JSON.stringify({
    name: 'Client', email,
    trainingPlan: [{ date: '2026-11-12', title: 'Lower body', nodes: [{ kind: 'prescription', name: 'Goblet Squat', occurrenceId: 'occ-1' }] }],
  }));
  return email;
}

test('a muted client gets no reminder, while message, plan and recap pushes still reach their phone', async () => {
  const { sqlite, db } = database();
  const vapid = await createVapidKeys();
  const phone = await createPushDevice('https://web.push.apple.com/phone');
  const email = addClient(sqlite);
  const unmuted = addClient(sqlite, 'unmuted@example.com');
  await savePushSubscription(db, email, phone.subscription, 'iPhone');
  sqlite.prepare("INSERT INTO push_subscriptions (endpoint, client_email, p256dh, auth, created_at, updated_at) VALUES ('https://push.example/other', ?, 'p', 'a', 0, 0)").run(unmuted);
  await setReminderMute(db, email, true);
  const service = fakePushService({ vapidPublicKey: vapid.publicKey, devices: [phone] });
  const sent: string[] = [];

  const outcomes = await runWorkoutReminders(db, CHICAGO_7AM, async (to) => { sent.push(to); return { sent: 1, pruned: 0, refused: 0, unknown: 0 }; });

  // The muted client is not even a candidate; the other client is reminded as usual.
  assert.deepEqual(Object.fromEntries(outcomes), { [unmuted]: 'sent' });
  assert.deepEqual(sent, [unmuted]);
  assert.deepEqual(sqlite.prepare('SELECT client_email FROM client_reminders').all().map((row) => row.client_email), [unmuted]);

  for (const kind of ['message', 'plan', 'recap'] as const) await sendPushNotice(db, email, kind, { vapid, coachName: 'Coach', send: service.fetch });
  assert.deepEqual(service.failures, []);
  assert.deepEqual(service.deliveries.map((delivery) => (delivery.payload as { title: string }).title), ['New message from Coach', 'Coach updated your plan', 'Your session recap is ready']);

  // Unmuting brings the reminder back that same morning.
  await setReminderMute(db, email, false);
  assert.equal((await runWorkoutReminders(db, CHICAGO_7AM, async () => ({ sent: 1, pruned: 0, refused: 0, unknown: 0 }))).get(email), 'sent');
});

test('the mute is the client\'s own: Coach\'s switch stays as it was, and Coach OS sees it', async () => {
  const { sqlite, db } = database();
  addClient(sqlite);
  sqlite.prepare("INSERT INTO clients (email, name, status) VALUES ('off@example.com', 'Off', 'active')").run();

  assert.deepEqual(await reminderMute(db, CLIENT), { offered: true, muted: false });
  assert.deepEqual(await setReminderMute(db, 'Client@Example.com', true), { offered: true, muted: true });
  assert.deepEqual(await reminderMute(db, 'off@example.com'), { offered: false, muted: false });
  assert.equal(await reminderMute(db, 'unregistered@example.com'), null);
  assert.equal(await setReminderMute(db, 'unregistered@example.com', true), null);

  const coach = await reminderSettings(db, CLIENT);
  assert.equal(coach?.workoutReminders, true);
  assert.equal(coach?.mutedByClient, true);
});

test('/api/push/reminders sits behind Access', () => {
  assert.equal(requiresCloudflareAccess('/api/push/reminders'), true);
});

// The route

const ORIGIN = 'https://coaching.example';
const URL_ = new URL(`${ORIGIN}/api/push/reminders`);
type User = { email?: string; impersonating?: boolean } | null;
type PostOptions = { user?: User; origin?: string | null; body?: unknown };

const post = (db: any, { user = { email: CLIENT }, origin = ORIGIN, body = { muted: true } }: PostOptions = {}) =>
  reminderMutePost({
    db,
    locals: { user: user ?? undefined },
    url: URL_,
    request: new Request(URL_, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
const get = (db: any, user: User = { email: CLIENT }) => reminderMuteGet({ db, locals: { user: user ?? undefined } });

async function expectResponse(response: Response, status: number, body: unknown) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), body);
}

const muted = (sqlite: DatabaseSync, email: string) => (sqlite.prepare('SELECT reminders_muted FROM clients WHERE email = ?').get(email) as { reminders_muted: number }).reminders_muted;

test('the route reads and saves the signed-in client\'s own mute, and only theirs', async () => {
  const { sqlite, db } = database();
  addClient(sqlite);
  const other = addClient(sqlite, 'other@example.com');

  await expectResponse(await get(db), 200, { offered: true, muted: false });
  // The body names no client: the mute lands on whoever is signed in.
  await expectResponse(await post(db, { body: { muted: true } }), 200, { offered: true, muted: true });
  await expectResponse(await get(db), 200, { offered: true, muted: true });
  assert.equal(muted(sqlite, other), 0);
  await expectResponse(await post(db, { body: { muted: false } }), 200, { offered: true, muted: false });
  await expectResponse(await post(db, { body: { muted: true, email: other } }), 400, { error: 'Invalid reminder setting' });
  assert.equal(muted(sqlite, other), 0);
});

test('the route refuses no identity, another origin, impersonation, an ex-client and bad bodies before writing', async () => {
  const { sqlite, db } = database();
  addClient(sqlite);
  const archived = addClient(sqlite, 'archived@example.com', 'archived');

  await expectResponse(await get(db, null), 401, { error: 'Unauthorized' });
  await expectResponse(await post(db, { user: null }), 401, { error: 'Unauthorized' });
  await expectResponse(await post(db, { user: { email: '  ' } }), 401, { error: 'Unauthorized' });
  await expectResponse(await post(db, { origin: null }), 403, { error: 'Forbidden: Origin mismatch' });
  await expectResponse(await post(db, { origin: 'https://evil.example' }), 403, { error: 'Forbidden: Origin mismatch' });
  await expectResponse(await post(db, { user: { email: CLIENT, impersonating: true } }), 403, { error: 'impersonating' });
  await expectResponse(await get(db, { email: archived }), 403, { error: 'Forbidden: not an active client' });
  await expectResponse(await post(db, { user: { email: archived } }), 403, { error: 'Forbidden: not an active client' });
  await expectResponse(await post(db, { user: { email: 'stranger@example.com' } }), 403, { error: 'Forbidden: not an active client' });
  await expectResponse(await post(db, { body: '{not json' }), 400, { error: 'Invalid reminder setting' });
  await expectResponse(await post(db, { body: { muted: 'yes' } }), 400, { error: 'Invalid reminder setting' });
  assert.equal(muted(sqlite, CLIENT), 0);
  assert.equal(muted(sqlite, archived), 0);
});

test('a client with a plan but no registry row is offered nothing and cannot save a mute', async () => {
  const { sqlite, db } = database();
  sqlite.prepare("INSERT INTO client_plans (email, data) VALUES ('plan-only@example.com', '{}')").run();
  await expectResponse(await get(db, { email: 'plan-only@example.com' }), 200, { offered: false, muted: false });
  await expectResponse(await post(db, { user: { email: 'plan-only@example.com' } }), 404, { error: 'No reminder settings for this client' });
});
