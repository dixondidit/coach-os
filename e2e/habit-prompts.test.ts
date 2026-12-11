import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { HABITS, habitChangeSchema, habitSettings, setHabit, type Habit } from '../src/lib/habitPrompts';
import { savePushSubscription, sendPushNotice } from '../src/lib/pushNotifications';
import { reminderMute, setReminderMute } from '../src/lib/reminderMute';
import { chooseReminder, runWorkoutReminders, type ReminderKind } from '../src/lib/workoutReminders';
import { createPushDevice, createVapidKeys, fakePushService } from './support/fake-push-service';
import { migrationFiles } from './support/d1-migrations.mjs';

// Habit prompts (#409) through the reminder cron (#406), against production's
// whole D1 schema: db/schema.sql plus every migration. The push sender is a
// stub that records each call, except where a test sends for real through
// the fake push service.

// 13:00 UTC is 07:00 in Chicago (CST, UTC-6). 12 November 2026 is a Thursday.
const at = (iso: string) => new Date(iso);
const THURSDAY_7AM = at('2026-11-12T13:00:00Z');
const SUNDAY_7AM = at('2026-11-15T13:00:00Z');
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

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

type ClientSetup = { email?: string; workoutReminders?: boolean; zone?: string; days?: object[]; habits?: Partial<Record<Habit, number[]>> };

/** An active client in Chicago with one push device, workout reminders off and no plan days, unless set up otherwise. */
async function addClient(sqlite: DatabaseSync, db: any, setup: ClientSetup = {}) {
  const email = setup.email ?? 'client@example.com';
  sqlite.prepare("INSERT INTO clients (email, name, status, time_zone, workout_reminders) VALUES (?, 'Client', 'active', ?, ?)")
    .run(email, setup.zone ?? 'America/Chicago', setup.workoutReminders ? 1 : 0);
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)')
    .run(email, JSON.stringify({ name: 'Client', email, trainingPlan: setup.days ?? [] }));
  sqlite.prepare("INSERT INTO push_subscriptions (endpoint, client_email, p256dh, auth, created_at, updated_at) VALUES (?, ?, 'p', 'a', 0, 0)")
    .run(`https://push.example/${email}`, email);
  for (const [habit, weekdays] of Object.entries(setup.habits ?? {})) await setHabit(db, email, { habit: habit as Habit, weekdays });
  return email;
}

/** A sender that records each call; every device accepts. */
function stubSender() {
  const calls: Array<{ email: string; kind: ReminderKind }> = [];
  const send = async (email: string, _ttlSeconds: number, kind: ReminderKind) => {
    calls.push({ email, kind });
    return { sent: 1, pruned: 0, refused: 0, unknown: 0 };
  };
  return { calls, send };
}

const reminderRows = (sqlite: DatabaseSync) => sqlite.prepare('SELECT client_email, local_date, kind, outcome FROM client_reminders ORDER BY client_email, local_date').all().map((row) => ({ ...row }));

test('priority: a due workout beats a habit, a habit beats the quiet nudge, and a started workout day sends nothing', () => {
  assert.deepEqual(chooseReminder({ workout: 'due', habit: 'cars', quiet: true }), { send: 'workout' });
  assert.deepEqual(chooseReminder({ workout: 'started', habit: 'cars', quiet: true }), { skip: 'done' });
  assert.deepEqual(chooseReminder({ workout: 'none', habit: 'cars', quiet: true }), { send: 'cars' });
  assert.deepEqual(chooseReminder({ workout: 'off', habit: 'check-in', quiet: false }), { send: 'check-in' });
  assert.deepEqual(chooseReminder({ workout: 'none', habit: null, quiet: true }), { send: 'quiet' });
  assert.deepEqual(chooseReminder({ workout: 'off', habit: null, quiet: true }), { send: 'quiet' });
  assert.deepEqual(chooseReminder({ workout: 'none', habit: null, quiet: false }), { skip: 'nothing-due' });
  assert.deepEqual(chooseReminder({ workout: 'off', habit: null, quiet: false }), { skip: 'nothing-due' });
});

test('cadence: a habit goes out only on its weekdays, read in the client\'s own zone', async () => {
  const { sqlite, db } = database();
  const thursdays = await addClient(sqlite, db, { email: 'thursday@example.com', habits: { squat: [4] } });
  const fridays = await addClient(sqlite, db, { email: 'friday@example.com', habits: { 'pails-rails': [5] } });
  // 22:00 UTC on Thursday the 12th is 07:00 on Friday the 13th in Tokyo.
  const tokyo = await addClient(sqlite, db, { email: 'tokyo@example.com', zone: 'Asia/Tokyo', habits: { 'pails-rails': [5] } });
  const sender = stubSender();

  assert.deepEqual(Object.fromEntries(await runWorkoutReminders(db, THURSDAY_7AM, sender.send)),
    { [thursdays]: 'sent', [fridays]: 'nothing-due', [tokyo]: 'outside-window' });
  assert.deepEqual(Object.fromEntries(await runWorkoutReminders(db, at('2026-11-12T22:00:00Z'), sender.send)),
    { [thursdays]: 'outside-window', [fridays]: 'outside-window', [tokyo]: 'sent' });

  assert.deepEqual(sender.calls, [{ email: thursdays, kind: 'squat' }, { email: tokyo, kind: 'pails-rails' }]);
  assert.deepEqual(reminderRows(sqlite).map((row) => [row.client_email, row.local_date, row.kind]),
    [[thursdays, '2026-11-12', 'squat'], [tokyo, '2026-11-13', 'pails-rails']]);
});

test('a daily habit goes out once a day, every day: the shared cap holds across runs', async () => {
  const { sqlite, db } = database();
  const email = await addClient(sqlite, db, { habits: { cars: EVERY_DAY } });
  const sender = stubSender();

  for (const iso of ['2026-11-12T13:00:00Z', '2026-11-12T14:00:00Z', '2026-11-13T13:00:00Z', '2026-11-13T16:00:00Z']) {
    await runWorkoutReminders(db, at(iso), sender.send);
  }

  assert.deepEqual(sender.calls, [{ email, kind: 'cars' }, { email, kind: 'cars' }]);
  assert.deepEqual(reminderRows(sqlite).map((row) => [row.local_date, row.kind, row.outcome]), [['2026-11-12', 'cars', 'sent'], ['2026-11-13', 'cars', 'sent']]);
});

test('on a day with a dated workout, only the workout reminder goes out; the habit waits for a day without one', async () => {
  const { sqlite, db } = database();
  const email = await addClient(sqlite, db, { workoutReminders: true, days: [workoutDay('2026-11-12')], habits: { cars: EVERY_DAY } });
  const sender = stubSender();

  // Thursday has a workout: the workout reminder takes the day, and later runs that morning send nothing.
  await runWorkoutReminders(db, THURSDAY_7AM, sender.send);
  assert.deepEqual(Object.fromEntries(await runWorkoutReminders(db, at('2026-11-12T14:00:00Z'), sender.send)), { [email]: 'already-reminded' });
  // Friday has none: the habit goes out.
  await runWorkoutReminders(db, at('2026-11-13T13:00:00Z'), sender.send);

  assert.deepEqual(sender.calls, [{ email, kind: 'workout' }, { email, kind: 'cars' }]);
  assert.deepEqual(reminderRows(sqlite).map((row) => [row.local_date, row.kind]), [['2026-11-12', 'workout'], ['2026-11-13', 'cars']]);
});

test('a workout already started that morning still owns the day: no habit goes out instead', async () => {
  const { sqlite, db } = database();
  const email = await addClient(sqlite, db, { workoutReminders: true, days: [workoutDay('2026-11-12')], habits: { cars: EVERY_DAY } });
  sqlite.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, checked, exercise_name, changed_at) VALUES (?, '2026-11-12', 'occ-1', 1, 1, 'Goblet Squat', '2026-11-12T12:00:00Z')").run(email);
  const sender = stubSender();

  assert.deepEqual(Object.fromEntries(await runWorkoutReminders(db, THURSDAY_7AM, sender.send)), { [email]: 'done' });
  assert.deepEqual(sender.calls, []);
  assert.deepEqual(reminderRows(sqlite), []);
});

test('with workout reminders off, a dated workout does not hold back the habit', async () => {
  const { sqlite, db } = database();
  const email = await addClient(sqlite, db, { workoutReminders: false, days: [workoutDay('2026-11-12')], habits: { cars: EVERY_DAY } });
  const sender = stubSender();

  await runWorkoutReminders(db, THURSDAY_7AM, sender.send);

  assert.deepEqual(sender.calls, [{ email, kind: 'cars' }]);
});

test('two habits due the same day send one: the rarer cadence wins, so the Sunday check-in beats daily CARs', async () => {
  const { sqlite, db } = database();
  const both = await addClient(sqlite, db, { email: 'both@example.com', habits: { cars: EVERY_DAY, 'check-in': [0] } });
  const tie = await addClient(sqlite, db, { email: 'tie@example.com', habits: { squat: [0, 4], 'pails-rails': [0, 4] } });
  const sender = stubSender();

  await runWorkoutReminders(db, SUNDAY_7AM, sender.send);
  await runWorkoutReminders(db, at('2026-11-15T15:00:00Z'), sender.send);

  // A tie goes to the menu order: PAILs/RAILs before squat.
  assert.deepEqual(sender.calls, [{ email: both, kind: 'check-in' }, { email: tie, kind: 'pails-rails' }]);
});

test('a client with neither workout reminders nor a habit is not a candidate', async () => {
  const { sqlite, db } = database();
  await addClient(sqlite, db, { email: 'nothing@example.com', days: [workoutDay('2026-11-12')] });
  const turnedOff = await addClient(sqlite, db, { email: 'turned-off@example.com', habits: { cars: EVERY_DAY } });
  await setHabit(db, turnedOff, { habit: 'cars', weekdays: [] });

  assert.deepEqual([...await runWorkoutReminders(db, THURSDAY_7AM, stubSender().send)], []);
});

test('a client who muted reminders gets no habit either, and a habit alone offers them the mute (#407)', async () => {
  const { sqlite, db } = database();
  const email = await addClient(sqlite, db, { habits: { cars: EVERY_DAY } });
  assert.deepEqual(await reminderMute(db, email), { offered: true, muted: false });
  await setReminderMute(db, email, true);

  assert.deepEqual([...await runWorkoutReminders(db, THURSDAY_7AM, stubSender().send)], []);
  await setHabit(db, email, { habit: 'cars', weekdays: [] });
  assert.deepEqual(await reminderMute(db, email), { offered: false, muted: true });
});

test('habit prompts go by push only: a flagged client with no device gets the workout reminder by email, never a habit (#408)', async () => {
  const { sqlite, db } = database();
  const email = await addClient(sqlite, db, { workoutReminders: true, days: [workoutDay('2026-11-12')], habits: { cars: EVERY_DAY } });
  sqlite.prepare('DELETE FROM push_subscriptions WHERE client_email = ?').run(email);
  sqlite.prepare('UPDATE clients SET reminder_email_fallback = 1 WHERE email = ?').run(email);
  const pushes = stubSender();
  const emails: string[] = [];
  const sendEmail = async (to: string, localDate: string) => { emails.push(`${to} ${localDate}`); return { sent: 1, pruned: 0, refused: 0, unknown: 0 }; };

  // Thursday's workout goes by email; Friday's CARs has no channel.
  assert.deepEqual(Object.fromEntries(await runWorkoutReminders(db, THURSDAY_7AM, pushes.send, sendEmail)), { [email]: 'sent' });
  assert.deepEqual(Object.fromEntries(await runWorkoutReminders(db, at('2026-11-13T13:00:00Z'), pushes.send, sendEmail)), { [email]: 'nothing-due' });

  assert.deepEqual(emails, [`${email} 2026-11-12`]);
  assert.deepEqual(pushes.calls, []);
  assert.deepEqual(sqlite.prepare('SELECT local_date, kind, channel FROM client_reminders').all().map((row) => ({ ...row })), [{ local_date: '2026-11-12', kind: 'workout', channel: 'email' }]);

  // With workout reminders off, a flagged client with no device is not a candidate at all.
  sqlite.prepare('UPDATE clients SET workout_reminders = 0 WHERE email = ?').run(email);
  assert.deepEqual([...await runWorkoutReminders(db, at('2026-11-14T13:00:00Z'), pushes.send, sendEmail)], []);
});

test('each prompt reaches the phone with its preset text and page, its own Topic, and the check-in opens a new message to Coach', async () => {
  const { sqlite, db } = database();
  const vapid = await createVapidKeys();
  const phone = await createPushDevice('https://web.push.apple.com/phone');
  const email = await addClient(sqlite, db, { habits: { 'check-in': [0] } });
  sqlite.prepare('DELETE FROM push_subscriptions WHERE client_email = ?').run(email);
  await savePushSubscription(db, email, phone.subscription, 'iPhone');
  const service = fakePushService({ vapidPublicKey: vapid.publicKey, devices: [phone] });

  await runWorkoutReminders(db, SUNDAY_7AM, (to, ttlSeconds, kind) => sendPushNotice(db, to, kind, { vapid, ttlSeconds, send: service.fetch }));

  assert.deepEqual(service.failures, []);
  assert.deepEqual(service.deliveries, [{
    endpoint: phone.subscription.endpoint,
    payload: { title: 'How did this week go?', url: '/dashboard/messages?compose=1' },
    ttl: String(17 * 3600),
    topic: 'check-in',
    urgency: 'high',
  }]);

  // The other prompts' fixed text and pages.
  assert.deepEqual(Object.fromEntries(Object.entries(HABITS).map(([habit, { title, url }]) => [habit, [title, url]])), {
    cars: ['Time for your CARs', '/dashboard/guides/cars'],
    'check-in': ['How did this week go?', '/dashboard/messages?compose=1'],
    'pails-rails': ['Mobility time', '/dashboard/guides/pails-rails'],
    squat: ['Squat practice today', '/dashboard/guides/squat'],
  });
});

test('Coach OS settings: every habit off by default, one habit saved at a time, no days turns it off', async () => {
  const { sqlite, db } = database();
  sqlite.prepare("INSERT INTO clients (email, name) VALUES ('New@Example.com', 'New')").run();
  const off = { cars: [], 'check-in': [], 'pails-rails': [], squat: [] };
  assert.deepEqual(await habitSettings(db, 'new@example.com'), off);
  assert.equal(await habitSettings(db, 'unregistered@example.com'), null);
  assert.equal(await setHabit(db, 'unregistered@example.com', { habit: 'cars', weekdays: [1] }), null);

  assert.deepEqual(await setHabit(db, 'New@Example.com', { habit: 'check-in', weekdays: [0] }), { ...off, 'check-in': [0] });
  assert.deepEqual(await setHabit(db, 'new@example.com', { habit: 'squat', weekdays: [5, 1, 1, 3] }), { ...off, 'check-in': [0], squat: [1, 3, 5] });
  assert.deepEqual(await setHabit(db, 'new@example.com', { habit: 'check-in', weekdays: [] }), { ...off, squat: [1, 3, 5] });
  assert.deepEqual(sqlite.prepare('SELECT client_email, habit, weekdays FROM client_habits').all().map((row) => ({ ...row })),
    [{ client_email: 'new@example.com', habit: 'squat', weekdays: 0b0101010 }]);

  // Only menu habits and real weekdays get through, and the table refuses the rest too.
  assert.equal(habitChangeSchema.safeParse({ habit: 'journal', weekdays: [1] }).success, false);
  assert.equal(habitChangeSchema.safeParse({ habit: 'cars', weekdays: [7] }).success, false);
  assert.throws(() => sqlite.prepare("INSERT INTO client_habits (client_email, habit, weekdays, updated_at) VALUES ('new@example.com', 'journal', 1, 0)").run(), /CHECK constraint/);
  assert.throws(() => sqlite.prepare("INSERT INTO client_habits (client_email, habit, weekdays, updated_at) VALUES ('new@example.com', 'cars', 0, 0)").run(), /CHECK constraint/);
});
