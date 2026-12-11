import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { clientTimeZone, localClock } from '../src/lib/clientTime';
import { clientRef } from '../src/lib/logEvent';
import { savePushSubscription, sendPushNotice, type PushOutcome } from '../src/lib/pushNotifications';
import {
  recordClientTimeZone,
  reminderEmailsInLastDay,
  reminderSettings,
  reminderSettingsSchema,
  runScheduledReminders,
  runWorkoutReminders,
  sendReminderEmail,
  setReminderSettings,
  type ReminderKind,
} from '../src/lib/workoutReminders';
import { createPushDevice, createVapidKeys, fakePushService } from './support/fake-push-service';
import { migrationFiles } from './support/d1-migrations.mjs';

// Workout-day reminders (#406), against production's whole D1 schema:
// db/schema.sql plus every migration, as e2e/run.mjs builds it. The push
// sender is a stub that counts calls, except where a test sends for real
// through the fake push service.

// 13:00 UTC on Thursday 12 November 2026 is 07:00 in Chicago (CST, UTC-6).
const at = (iso: string) => new Date(iso);
const CHICAGO_7AM = at('2026-11-12T13:00:00Z');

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

const workoutDay = (date: string) => ({
  date, title: 'Lower body',
  nodes: [{ kind: 'group', rounds: 3, children: [{ kind: 'prescription', name: 'Goblet Squat', occurrenceId: 'occ-1' }] }],
});

type ClientSetup = {
  email?: string; on?: boolean; ticker?: boolean; quietDays?: number; emailFallback?: boolean;
  status?: string; zone?: string | null; hour?: number; days?: object[]; devices?: number;
};

/**
 * A registered client with a plan and push devices; workout reminders on, not
 * a habitual ticker, active, in Chicago, with a workout on 12 November by default.
 */
function addClient(sqlite: DatabaseSync, setup: ClientSetup = {}) {
  const email = setup.email ?? 'client@example.com';
  sqlite.prepare('INSERT INTO clients (email, name, status, time_zone, workout_reminders, reminder_hour, reminder_email_fallback, habitual_ticker, quiet_days) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(email, 'Client', setup.status ?? 'active', setup.zone === undefined ? 'America/Chicago' : setup.zone,
      setup.on === false ? 0 : 1, setup.hour ?? 7, setup.emailFallback ? 1 : 0, setup.ticker ? 1 : 0, setup.quietDays ?? 4);
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)')
    .run(email, JSON.stringify({ name: 'Client', email, trainingPlan: setup.days ?? [workoutDay('2026-11-12')] }));
  for (let device = 0; device < (setup.devices ?? 1); device += 1) {
    sqlite.prepare("INSERT INTO push_subscriptions (endpoint, client_email, p256dh, auth, created_at, updated_at) VALUES (?, ?, 'p', 'a', 0, 0)")
      .run(`https://push.example/${email}/${device}`, email);
  }
  return email;
}

/** A sender that records each call and answers with `outcome` (all devices accept, by default). */
function stubSender(outcome: Partial<PushOutcome> | (() => Promise<PushOutcome>) = {}) {
  const calls: Array<{ email: string; kind: ReminderKind; ttlSeconds: number }> = [];
  const send = async (email: string, ttlSeconds: number, kind: ReminderKind) => {
    calls.push({ email, kind, ttlSeconds });
    return typeof outcome === 'function' ? outcome() : { sent: 1, pruned: 0, refused: 0, unknown: 0, ...outcome };
  };
  return { calls, send };
}

const reminderRows = (sqlite: DatabaseSync) => sqlite.prepare('SELECT client_email, local_date, kind, outcome, sent, refused, unknown FROM client_reminders ORDER BY client_email').all().map((row) => ({ ...row }));

test('the local clock: a client ahead of UTC is already on tomorrow, with the seconds left to their midnight', () => {
  // 22:30 UTC on the 12th is 07:30 on the 13th in Tokyo (UTC+9) and 16:30 on the 12th in Chicago.
  const now = at('2026-11-12T22:30:00Z');
  assert.deepEqual(localClock(now, 'Asia/Tokyo'), { date: '2026-11-13', hour: 7, secondsToMidnight: 16.5 * 3600 });
  assert.deepEqual(localClock(now, 'America/Chicago'), { date: '2026-11-12', hour: 16, secondsToMidnight: 7.5 * 3600 });
  // Midnight is hour 0, never 24.
  assert.equal(localClock(at('2026-11-12T06:00:00Z'), 'America/Chicago').hour, 0);
});

test('a zone the dashboard has not reported, or one Intl does not know, defaults to UTC and honors explicit fallback zones', () => {
  assert.equal(clientTimeZone(null), 'UTC');
  assert.equal(clientTimeZone('Mars/Olympus_Mons'), 'UTC');
  assert.equal(clientTimeZone(null, 'America/Chicago'), 'America/Chicago');
  assert.equal(clientTimeZone('Mars/Olympus_Mons', 'America/Chicago'), 'America/Chicago');
  assert.equal(clientTimeZone('Europe/London', 'America/Chicago'), 'Europe/London');
});

test('one reminder per client per local day: the second run that morning sends nothing', async () => {
  const { sqlite, db } = database();
  const email = addClient(sqlite);
  const sender = stubSender();

  assert.deepEqual([...await runWorkoutReminders(db, CHICAGO_7AM, sender.send)], [[email, 'sent']]);
  assert.deepEqual([...await runWorkoutReminders(db, at('2026-11-12T14:00:00Z'), sender.send)], [[email, 'already-reminded']]);

  // The TTL ends at the client's midnight: 17 hours after 07:00.
  assert.deepEqual(sender.calls, [{ email, kind: 'workout', ttlSeconds: 17 * 3600 }]);
  assert.deepEqual(reminderRows(sqlite), [{ client_email: email, local_date: '2026-11-12', kind: 'workout', outcome: 'sent', sent: 1, refused: 0, unknown: 0 }]);
});

test('a client ahead of UTC is reminded on their own date, across the UTC midnight', async () => {
  const { sqlite, db } = database();
  const tomorrowInTokyo = addClient(sqlite, { email: 'tokyo@example.com', zone: 'Asia/Tokyo', days: [workoutDay('2026-11-13')] });
  const todayInUtc = addClient(sqlite, { email: 'tokyo-utc-date@example.com', zone: 'Asia/Tokyo', days: [workoutDay('2026-11-12')] });
  const sender = stubSender();

  // 22:00 UTC on the 12th is 07:00 on the 13th in Tokyo.
  const outcomes = await runWorkoutReminders(db, at('2026-11-12T22:00:00Z'), sender.send);

  assert.equal(outcomes.get(tomorrowInTokyo), 'sent');
  assert.equal(outcomes.get(todayInUtc), 'nothing-due');
  assert.deepEqual(reminderRows(sqlite).map((row) => [row.client_email, row.local_date]), [[tomorrowInTokyo, '2026-11-13']]);
});

test('the window runs four hours from the send hour, local, morning or evening', async () => {
  const { sqlite, db } = database();
  const morning = addClient(sqlite, { email: 'seven@example.com' });
  const evening = addClient(sqlite, { email: 'five-pm@example.com', hour: 17 });
  const run = async (iso: string) => Object.fromEntries(await runWorkoutReminders(db, at(iso), stubSender({ refused: 1, sent: 0 }).send));

  // Every device refuses, so each send leaves the day open for the next hour.
  assert.deepEqual(await run('2026-11-12T12:00:00Z'), { [morning]: 'outside-window', [evening]: 'outside-window' }); // 06:00
  assert.deepEqual(await run('2026-11-12T13:00:00Z'), { [morning]: 'refused', [evening]: 'outside-window' }); // 07:00
  assert.deepEqual(await run('2026-11-12T16:00:00Z'), { [morning]: 'refused', [evening]: 'outside-window' }); // 10:00
  assert.deepEqual(await run('2026-11-12T17:00:00Z'), { [morning]: 'outside-window', [evening]: 'outside-window' }); // 11:00
  assert.deepEqual(await run('2026-11-12T23:00:00Z'), { [morning]: 'outside-window', [evening]: 'refused' }); // 17:00
  assert.deepEqual(await run('2026-11-13T02:00:00Z'), { [morning]: 'outside-window', [evening]: 'refused' }); // 20:00
  assert.deepEqual(await run('2026-11-13T03:00:00Z'), { [morning]: 'outside-window', [evening]: 'outside-window' }); // 21:00
});

test('a client who is off, inactive, without a device or without a workout today gets nothing', async () => {
  const { sqlite, db } = database();
  addClient(sqlite, { email: 'off@example.com', on: false });
  addClient(sqlite, { email: 'archived@example.com', status: 'archived' });
  addClient(sqlite, { email: 'paused@example.com', status: 'paused' });
  addClient(sqlite, { email: 'no-device@example.com', devices: 0 });
  const tomorrow = addClient(sqlite, { email: 'tomorrow@example.com', days: [workoutDay('2026-11-13')] });
  const empty = addClient(sqlite, { email: 'empty-day@example.com', days: [{ date: '2026-11-12', title: 'Rest', nodes: [] }] });
  const sender = stubSender();

  const outcomes = await runWorkoutReminders(db, CHICAGO_7AM, sender.send);

  // Off, inactive and deviceless clients are not even candidates.
  assert.deepEqual(Object.fromEntries(outcomes), { [tomorrow]: 'nothing-due', [empty]: 'nothing-due' });
  assert.deepEqual(sender.calls, []);
  assert.deepEqual(reminderRows(sqlite), []);
});

test('a tick or a logged value that day means already started; an untick or a cleared set does not', async () => {
  const { sqlite, db } = database();
  const ticked = addClient(sqlite, { email: 'ticked@example.com' });
  const logged = addClient(sqlite, { email: 'logged@example.com' });
  const unticked = addClient(sqlite, { email: 'unticked@example.com' });
  const cleared = addClient(sqlite, { email: 'cleared@example.com' });
  const yesterday = addClient(sqlite, { email: 'yesterday@example.com' });
  const check = sqlite.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, checked, exercise_name, changed_at) VALUES (?, ?, 'occ-1', 1, ?, 'Goblet Squat', '2026-11-12T12:00:00Z')");
  const set = sqlite.prepare("INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, reps, exercise_name, changed_at) VALUES (?, ?, 'occ-1', 1, ?, 'Goblet Squat', '2026-11-12T12:00:00Z')");
  check.run(ticked, '2026-11-12', 1);
  set.run(logged, '2026-11-12', 8);
  check.run(unticked, '2026-11-12', 0);
  set.run(cleared, '2026-11-12', null);
  check.run(yesterday, '2026-11-11', 1);

  const outcomes = Object.fromEntries(await runWorkoutReminders(db, CHICAGO_7AM, stubSender().send));

  assert.deepEqual(outcomes, { [ticked]: 'done', [logged]: 'done', [unticked]: 'sent', [cleared]: 'sent', [yesterday]: 'sent' });
});

test('only a definite refusal from every device frees the day for a retry; an unknown keeps it', async () => {
  const { sqlite, db } = database();
  const refused = addClient(sqlite, { email: 'refused@example.com' });
  const unknown = addClient(sqlite, { email: 'unknown@example.com' });
  const crashed = addClient(sqlite, { email: 'crashed@example.com' });
  const answers: Record<string, () => Promise<PushOutcome>> = {
    [refused]: async () => ({ sent: 0, pruned: 1, refused: 1, unknown: 0 }),
    [unknown]: async () => ({ sent: 0, pruned: 0, refused: 1, unknown: 1 }),
    [crashed]: async () => { throw new Error('Worker ran out of time'); },
  };
  const firstRun: string[] = [];
  const first = await runWorkoutReminders(db, CHICAGO_7AM, async (email) => { firstRun.push(email); return answers[email](); });

  assert.deepEqual(Object.fromEntries(first), { [refused]: 'refused', [unknown]: 'unknown', [crashed]: 'error' });
  assert.deepEqual(reminderRows(sqlite), [
    { client_email: crashed, local_date: '2026-11-12', kind: 'workout', outcome: null, sent: 0, refused: 0, unknown: 0 },
    { client_email: refused, local_date: '2026-11-12', kind: 'workout', outcome: 'refused', sent: 0, refused: 2, unknown: 0 },
    { client_email: unknown, local_date: '2026-11-12', kind: 'workout', outcome: 'unknown', sent: 0, refused: 1, unknown: 1 },
  ]);

  // An hour later only the client every device refused is tried again.
  const sender = stubSender();
  const second = await runWorkoutReminders(db, at('2026-11-12T14:00:00Z'), sender.send);
  assert.deepEqual(Object.fromEntries(second), { [refused]: 'sent', [unknown]: 'already-reminded', [crashed]: 'already-reminded' });
  assert.deepEqual(sender.calls.map((call) => call.email), [refused]);
  assert.equal(reminderRows(sqlite).find((row) => row.client_email === refused)?.outcome, 'sent');
});

test('a failed client is logged as a structured event with an opaque client ref, never the address (#417)', async () => {
  const { sqlite, db } = database();
  const crashed = addClient(sqlite, { email: 'crashed@example.com' });
  const logged: unknown[][] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    await runWorkoutReminders(db, CHICAGO_7AM, async () => { throw new Error(`no device answered for ${crashed}`); });
  } finally { console.error = realError; }
  assert.deepEqual(logged.map((args) => ({ ...(args[0] as object), errorStack: undefined })), [{
    event: 'reminders.client-failed', level: 'error', client: await clientRef(crashed),
    errorName: 'Error', errorMessage: 'no device answered for [email]', errorStack: undefined,
  }]);
  assert.doesNotMatch(JSON.stringify(logged), /crashed@/);
});

test('the reminder reaches the phone as the fixed workout notice, its own Topic, expiring at local midnight', async () => {
  const { sqlite, db } = database();
  const vapid = await createVapidKeys();
  const phone = await createPushDevice('https://web.push.apple.com/phone');
  const email = addClient(sqlite, { devices: 0 });
  await savePushSubscription(db, email, phone.subscription, 'iPhone');
  const service = fakePushService({ vapidPublicKey: vapid.publicKey, devices: [phone] });

  await runWorkoutReminders(db, at('2026-11-12T15:30:00Z'), (to, ttlSeconds, kind) => sendPushNotice(db, to, kind, { vapid, ttlSeconds, send: service.fetch }));

  assert.deepEqual(service.failures, []);
  // 09:30 in Chicago leaves 14.5 hours of the day.
  assert.deepEqual(service.deliveries, [{
    endpoint: phone.subscription.endpoint,
    payload: { title: 'Your workout for today is up', url: '/dashboard' },
    ttl: String(14.5 * 3600),
    topic: 'workout',
    urgency: 'high',
  }]);
});

test('email fallback: a flagged client with no device is emailed, one with a device gets push only, an unflagged one gets nothing', async () => {
  const { sqlite, db } = database();
  const emailOnly = addClient(sqlite, { email: 'email-only@example.com', devices: 0, emailFallback: true });
  const flaggedWithPhone = addClient(sqlite, { email: 'flagged-phone@example.com', emailFallback: true });
  addClient(sqlite, { email: 'unflagged@example.com', devices: 0 });
  const push = stubSender();
  const emailed: string[][] = [];
  const sendEmail = async (to: string, localDate: string) => { emailed.push([to, localDate]); return { sent: 1, pruned: 0, refused: 0, unknown: 0 }; };

  const outcomes = await runWorkoutReminders(db, CHICAGO_7AM, push.send, sendEmail);

  assert.deepEqual(Object.fromEntries(outcomes), { [emailOnly]: 'sent', [flaggedWithPhone]: 'sent' });
  assert.deepEqual(push.calls.map((call) => call.email), [flaggedWithPhone]);
  assert.deepEqual(emailed, [[emailOnly, '2026-11-12']]);
  const channels = sqlite.prepare('SELECT client_email, channel, outcome FROM client_reminders ORDER BY client_email').all().map((row) => ({ ...row }));
  assert.deepEqual(channels, [
    { client_email: emailOnly, channel: 'email', outcome: 'sent' },
    { client_email: flaggedWithPhone, channel: 'push', outcome: 'sent' },
  ]);

  // Without a Resend key the flagged client is not a candidate at all.
  assert.equal((await runWorkoutReminders(db, at('2026-11-12T14:00:00Z'), push.send)).has(emailOnly), false);
});

test('email and push share the day: once emailed, a device added later that morning gets nothing', async () => {
  const { sqlite, db } = database();
  const email = addClient(sqlite, { devices: 0, emailFallback: true });
  const push = stubSender();
  const mail = stubSender();
  const sendEmail = async (to: string) => mail.send(to, 0, 'workout');

  assert.equal((await runWorkoutReminders(db, CHICAGO_7AM, push.send, sendEmail)).get(email), 'sent');
  sqlite.prepare("INSERT INTO push_subscriptions (endpoint, client_email, p256dh, auth, created_at, updated_at) VALUES ('https://push.example/late', ?, 'p', 'a', 0, 0)").run(email);
  assert.equal((await runWorkoutReminders(db, at('2026-11-12T14:00:00Z'), push.send, sendEmail)).get(email), 'already-reminded');

  assert.equal(mail.calls.length, 1);
  assert.deepEqual(push.calls, []);
  assert.equal(await reminderEmailsInLastDay(db, at('2026-11-12T14:00:00Z')), 1);
  assert.equal(await reminderEmailsInLastDay(db, at('2026-11-13T13:01:00Z')), 0);
});

test('the reminder email: the push wording as subject, one idempotency key per local day, Resend answers mapped like a push', async () => {
  const requests: Array<{ url: string; headers: Record<string, string>; body: { from: string; to: string[]; subject: string; text: string } }> = [];
  const answer = (status: number): typeof fetch => async (url, init) => {
    requests.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return new Response('{}', { status });
  };

  const tenantMail = { from: 'notifications@coaching.example', publicOrigin: 'https://coaching.example', coachName: 'Coach' };
  assert.deepEqual(await sendReminderEmail('re_key', 'client@example.com', '2026-11-12', answer(200), tenantMail), { sent: 1, pruned: 0, refused: 0, unknown: 0 });
  assert.deepEqual(await sendReminderEmail('re_key', 'client@example.com', '2026-11-12', answer(429), tenantMail), { sent: 0, pruned: 0, refused: 1, unknown: 0 });
  assert.deepEqual(await sendReminderEmail('re_key', 'client@example.com', '2026-11-12', answer(200)), { sent: 0, pruned: 0, refused: 1, unknown: 0 });
  const offline: typeof fetch = async () => { throw new TypeError('network down'); };
  assert.deepEqual(await sendReminderEmail('re_key', 'client@example.com', '2026-11-12', offline, tenantMail), { sent: 0, pruned: 0, refused: 0, unknown: 1 });

  const [first] = requests;
  assert.equal(first.url, 'https://api.resend.com/emails');
  assert.equal(first.headers.Authorization, 'Bearer re_key');
  assert.equal(first.headers['Idempotency-Key'], 'workout-reminder/client@example.com/2026-11-12');
  assert.equal(first.body.subject, 'Your workout for today is up');
  assert.deepEqual(first.body.to, ['client@example.com']);
  assert.match(first.body.text, /https:\/\/coaching\.example\/dashboard\n/);
  assert.match(first.body.text, /stop workout reminders: https:\/\/coaching\.example\/dashboard\/guides\/install$/);
});

test('the kill switch stops a run before it reads anything', async () => {
  const untouchable: any = { prepare: () => { throw new Error('the database was read'); } };
  const keys = { VAPID_PUBLIC_KEY: 'public', VAPID_PRIVATE_KEY: 'private' };
  await runScheduledReminders({ DB: untouchable, ...keys }, CHICAGO_7AM);
  await runScheduledReminders({ DB: untouchable, REMINDERS_ENABLED: 'false', ...keys }, CHICAGO_7AM);
  await runScheduledReminders({ DB: untouchable, REMINDERS_ENABLED: 'true' }, CHICAGO_7AM);
});

test('Coach OS settings: off at 07:00 by default, saved per client, with the last five reminders newest first', async () => {
  const { sqlite, db } = database();
  sqlite.prepare("INSERT INTO clients (email, name) VALUES ('New@Example.com', 'New')").run();
  assert.deepEqual(await reminderSettings(db, 'new@example.com'), {
    workoutReminders: false, reminderHour: 7, mutedByClient: false, emailFallback: false, habitualTicker: false, quietDays: 4,
    timeZone: null, devices: 0, recent: [],
  });
  assert.equal(await reminderSettings(db, 'unregistered@example.com'), null);
  assert.equal(await setReminderSettings(db, 'unregistered@example.com', { workoutReminders: true, reminderHour: 8 }), null);

  const saved = await setReminderSettings(db, 'new@example.com', { workoutReminders: true, reminderHour: 9 });
  assert.equal(saved?.workoutReminders, true);
  assert.equal(saved?.reminderHour, 9);
  // The email fallback flag saves when given and is kept when an older Coach OS leaves it out.
  assert.equal((await setReminderSettings(db, 'new@example.com', { workoutReminders: true, reminderHour: 9, emailFallback: true }))?.emailFallback, true);
  assert.equal((await setReminderSettings(db, 'new@example.com', { workoutReminders: true, reminderHour: 9 }))?.emailFallback, true);
  assert.throws(() => sqlite.prepare("UPDATE clients SET reminder_hour = 21 WHERE email = 'New@Example.com'").run(), /CHECK constraint/);

  const log = sqlite.prepare("INSERT INTO client_reminders (client_email, local_date, kind, claimed_at, outcome, sent) VALUES ('new@example.com', ?, 'workout', 0, 'sent', 1)");
  for (const day of ['01', '02', '03', '04', '05', '06']) log.run(`2026-11-${day}`);
  const recent = (await reminderSettings(db, 'new@example.com'))?.recent.map((entry) => entry.localDate);
  assert.deepEqual(recent, ['2026-11-06', '2026-11-05', '2026-11-04', '2026-11-03', '2026-11-02']);
});

test('the dashboard-reported zone is stored on the client row', async () => {
  const { sqlite, db } = database();
  sqlite.prepare("INSERT INTO clients (email, name) VALUES ('Traveller@Example.com', 'Traveller')").run();
  await recordClientTimeZone(db, 'traveller@example.com', 'Europe/London');
  assert.equal((await reminderSettings(db, 'traveller@example.com'))?.timeZone, 'Europe/London');
});

// The quiet nudge (#410). 07:00 in Chicago on Thursday 12 November; a client
// with 3 quiet days who last ticked on Monday the 9th is due today.
const tick = (sqlite: DatabaseSync, email: string, changedAt: string, checked = 1) => sqlite
  .prepare("INSERT OR REPLACE INTO workout_checks (client_email, workout_date, occurrence_key, round, checked, exercise_name, changed_at) VALUES (?, ?, 'occ-1', 1, ?, 'Goblet Squat', ?)")
  .run(email, changedAt.slice(0, 10), checked, changedAt);
const logSet = (sqlite: DatabaseSync, email: string, changedAt: string, reps: number | null) => sqlite
  .prepare("INSERT OR REPLACE INTO logged_sets (client_email, workout_date, occurrence_key, round, reps, exercise_name, changed_at) VALUES (?, ?, 'occ-1', 1, ?, 'Goblet Squat', ?)")
  .run(email, changedAt.slice(0, 10), reps, changedAt);
const ticker = (sqlite: DatabaseSync, email: string, setup: ClientSetup = {}) =>
  addClient(sqlite, { email, on: false, ticker: true, quietDays: 3, days: [], ...setup });

test('a habitual ticker is nudged once their quiet days have passed, counted in their own days; nobody else is', async () => {
  const { sqlite, db } = database();
  // Monday 18:00 in Chicago (Tuesday 00:00 UTC) still counts as Monday.
  const due = ticker(sqlite, 'due@example.com');
  tick(sqlite, due, '2026-11-10T00:00:00.000Z');
  const tooSoon = ticker(sqlite, 'too-soon@example.com');
  tick(sqlite, tooSoon, '2026-11-10T15:00:00.000Z');
  const unmarked = addClient(sqlite, { email: 'unmarked@example.com', ticker: false, quietDays: 3, days: [] });
  tick(sqlite, unmarked, '2026-11-01T15:00:00.000Z');
  const neverTicked = ticker(sqlite, 'never@example.com');
  const sender = stubSender();

  const outcomes = Object.fromEntries(await runWorkoutReminders(db, CHICAGO_7AM, sender.send));

  assert.deepEqual(outcomes, { [due]: 'sent', [tooSoon]: 'nothing-due', [unmarked]: 'nothing-due', [neverTicked]: 'nothing-due' });
  assert.deepEqual(sender.calls, [{ email: due, kind: 'quiet', ttlSeconds: 17 * 3600 }]);
  assert.deepEqual(reminderRows(sqlite).map((row) => [row.client_email, row.kind, row.outcome]), [[due, 'quiet', 'sent']]);
});

test('the nudge goes by push only: an email-fallback ticker with no device and no workout today gets nothing', async () => {
  const { sqlite, db } = database();
  const emailOnly = ticker(sqlite, 'email-only@example.com', { on: true, emailFallback: true, devices: 0 });
  tick(sqlite, emailOnly, '2026-11-08T15:00:00.000Z');
  const emailed: string[] = [];
  const sendEmail = async (to: string) => { emailed.push(to); return { sent: 1, pruned: 0, refused: 0, unknown: 0 }; };
  const sender = stubSender();

  assert.equal((await runWorkoutReminders(db, CHICAGO_7AM, sender.send, sendEmail)).get(emailOnly), 'nothing-due');
  assert.deepEqual([emailed, sender.calls], [[], []]);
});

test('one nudge per quiet stretch, until a new tick or logged value starts another', async () => {
  const { sqlite, db } = database();
  const email = ticker(sqlite, 'stretch@example.com');
  tick(sqlite, email, '2026-11-09T15:00:00.000Z');
  const sender = stubSender();
  const run = async (iso: string) => (await runWorkoutReminders(db, at(iso), sender.send)).get(email);

  assert.equal(await run('2026-11-12T13:00:00Z'), 'sent');
  // An hour later, Friday, and the Monday after: still the same stretch.
  assert.equal(await run('2026-11-12T14:00:00Z'), 'nothing-due');
  assert.equal(await run('2026-11-13T13:00:00Z'), 'nothing-due');
  assert.equal(await run('2026-11-16T13:00:00Z'), 'nothing-due');

  // A logged set on Saturday the 14th starts a new stretch: quiet again from Tuesday the 17th.
  logSet(sqlite, email, '2026-11-14T16:00:00.000Z', 10);
  assert.equal(await run('2026-11-16T13:00:00Z'), 'nothing-due');
  assert.equal(await run('2026-11-17T13:00:00Z'), 'sent');
  assert.deepEqual(sender.calls.map((call) => call.kind), ['quiet', 'quiet']);
});

test('an untick or a cleared set is not activity, so it neither delays nor resets the nudge', async () => {
  const { sqlite, db } = database();
  const unticked = ticker(sqlite, 'unticked@example.com');
  tick(sqlite, unticked, '2026-11-09T15:00:00.000Z');
  sqlite.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, checked, exercise_name, changed_at) VALUES (?, '2026-11-11', 'occ-2', 1, 0, 'Goblet Squat', '2026-11-11T15:00:00.000Z')").run(unticked);
  const cleared = ticker(sqlite, 'cleared@example.com');
  tick(sqlite, cleared, '2026-11-09T15:00:00.000Z');
  sqlite.prepare("INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, exercise_name, changed_at) VALUES (?, '2026-11-11', 'occ-2', 1, 'Goblet Squat', '2026-11-11T15:00:00.000Z')").run(cleared);

  const outcomes = Object.fromEntries(await runWorkoutReminders(db, CHICAGO_7AM, stubSender().send));

  assert.deepEqual(outcomes, { [unticked]: 'sent', [cleared]: 'sent' });
});

test('a nudge every device refused did not arrive: the next morning tries again', async () => {
  const { sqlite, db } = database();
  const email = ticker(sqlite, 'refused-nudge@example.com');
  tick(sqlite, email, '2026-11-09T15:00:00.000Z');

  assert.equal((await runWorkoutReminders(db, CHICAGO_7AM, stubSender({ sent: 0, refused: 1 }).send)).get(email), 'refused');
  assert.equal((await runWorkoutReminders(db, at('2026-11-13T13:00:00Z'), stubSender().send)).get(email), 'sent');
  assert.equal((await runWorkoutReminders(db, at('2026-11-14T13:00:00Z'), stubSender().send)).get(email), 'nothing-due');
});

test('the nudge is lowest priority: a workout reminder takes the day, and the nudge waits for a day without one', async () => {
  const { sqlite, db } = database();
  // Quiet since Monday, with reminders on and a workout dated Thursday the 12th.
  const both = addClient(sqlite, { email: 'both@example.com', ticker: true, quietDays: 3 });
  tick(sqlite, both, '2026-11-09T15:00:00.000Z');
  // The same, but the workout was already claimed by an earlier run today.
  const claimed = addClient(sqlite, { email: 'claimed@example.com', ticker: true, quietDays: 3 });
  tick(sqlite, claimed, '2026-11-09T15:00:00.000Z');
  sqlite.prepare("INSERT INTO client_reminders (client_email, local_date, kind, claimed_at, outcome, sent) VALUES (?, '2026-11-12', 'workout', 0, 'sent', 1)").run(claimed);
  // Workout reminders off: a dated workout does not hold back the nudge.
  const offWithWorkout = addClient(sqlite, { email: 'off@example.com', on: false, ticker: true, quietDays: 3 });
  tick(sqlite, offWithWorkout, '2026-11-09T15:00:00.000Z');
  const sender = stubSender();

  const thursday = Object.fromEntries(await runWorkoutReminders(db, CHICAGO_7AM, sender.send));
  assert.deepEqual(thursday, { [both]: 'sent', [claimed]: 'already-reminded', [offWithWorkout]: 'sent' });
  assert.deepEqual(sender.calls.map((call) => [call.email, call.kind]), [[both, 'workout'], [offWithWorkout, 'quiet']]);

  // Friday has no dated workout, and both are still quiet: each gets its one nudge.
  const friday = Object.fromEntries(await runWorkoutReminders(db, at('2026-11-13T13:00:00Z'), sender.send));
  assert.deepEqual(friday, { [both]: 'sent', [claimed]: 'sent', [offWithWorkout]: 'nothing-due' });
  assert.deepEqual(sender.calls.slice(2).map((call) => [call.email, call.kind]), [[both, 'quiet'], [claimed, 'quiet']]);
});

test('the nudge reaches the phone as "Your next workout is up", with no count of days', async () => {
  const { sqlite, db } = database();
  const vapid = await createVapidKeys();
  const phone = await createPushDevice('https://web.push.apple.com/phone');
  const email = ticker(sqlite, 'nudged@example.com', { devices: 0 });
  tick(sqlite, email, '2026-11-09T15:00:00.000Z');
  await savePushSubscription(db, email, phone.subscription, 'iPhone');
  const service = fakePushService({ vapidPublicKey: vapid.publicKey, devices: [phone] });

  await runWorkoutReminders(db, CHICAGO_7AM, (to, ttlSeconds, kind) => sendPushNotice(db, to, kind, { vapid, ttlSeconds, send: service.fetch }));

  assert.deepEqual(service.failures, []);
  assert.deepEqual(service.deliveries.map(({ payload, topic, urgency }) => ({ payload, topic, urgency })), [
    { payload: { title: 'Your next workout is up', url: '/dashboard' }, topic: 'quiet', urgency: 'high' },
  ]);
});

test('Coach OS marks a habitual ticker with quiet days from 2 to 14, and an older Coach OS save leaves them alone', async () => {
  const { sqlite, db } = database();
  sqlite.prepare("INSERT INTO clients (email, name) VALUES ('ticker@example.com', 'Ticker')").run();

  const marked = await setReminderSettings(db, 'ticker@example.com', { workoutReminders: false, reminderHour: 7, habitualTicker: true, quietDays: 5 });
  assert.deepEqual([marked?.habitualTicker, marked?.quietDays], [true, 5]);
  const older = await setReminderSettings(db, 'ticker@example.com', { workoutReminders: true, reminderHour: 8 });
  assert.deepEqual([older?.workoutReminders, older?.habitualTicker, older?.quietDays], [true, true, 5]);

  assert.equal(reminderSettingsSchema.safeParse({ workoutReminders: false, reminderHour: 7, quietDays: 1 }).success, false);
  assert.equal(reminderSettingsSchema.safeParse({ workoutReminders: false, reminderHour: 7, quietDays: 15 }).success, false);
  assert.throws(() => sqlite.prepare("UPDATE clients SET quiet_days = 1 WHERE email = 'ticker@example.com'").run(), /CHECK constraint/);
});
