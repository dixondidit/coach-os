import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { applyRetention, retentionCutoff } from '../src/lib/clientDataRetention';
import { eraseClient } from '../src/lib/clientErasure';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { resolveTenantConfig } from '../src/lib/tenantConfig';
import { migrationFiles } from './support/d1-migrations.mjs';

/**
 * Client erasure and 24-month retention (issue #384), against the active D1
 * schema plus optional custom extension tables configured via TenantConfig.
 */

const CLIENT = 'Gone@Example.com';
const KEY = CLIENT.toLowerCase();
const OTHER = 'stays@example.com';
const NOW = Date.UTC(2026, 10, 11, 12);

const CUSTOM_TENANT = resolveTenantConfig({
  EXTRA_EMAIL_ERASURE_TABLES: 'custom_leads:email',
  EXTRA_RETENTION_TABLES: 'custom_leads:created_at',
});

function database(withCustomLeads = false) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  for (const file of migrationFiles(new URL('../db/migrations', import.meta.url).pathname)) {
    sqlite.exec(readFileSync(new URL(`../db/migrations/${file}`, import.meta.url), 'utf8'));
  }
  if (withCustomLeads) {
    sqlite.exec('CREATE TABLE IF NOT EXISTS custom_leads (name TEXT NOT NULL, email TEXT NOT NULL, created_at INTEGER);');
  }
  return sqlite;
}

/** Enough of D1 for these modules: numbered parameters and batches as one transaction. */
function d1(sqlite: DatabaseSync): any {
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
    batch: async (statements: Array<{ runSync: () => unknown }>) => {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.runSync());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

/** One client's rows in every table that names a client, with their videos and images. */
function seed(sqlite: DatabaseSync, email: string, n: number, options: { includeContacts?: boolean; includeCustomLeads?: boolean } = {}) {
  const run = (sql: string, ...values: SQLInputValue[]) => sqlite.prepare(sql).run(...values);
  const conversation = `conversation-${n}`;
  const message = (i: number) => `00000000-0000-4000-8000-${String(n * 10 + i).padStart(12, '0')}`;
  run('INSERT INTO clients (email, name) VALUES (?, ?)', email, `Client ${n}`);
  run('INSERT INTO client_plans (email, data) VALUES (?, ?)', email, JSON.stringify({ name: `Client ${n}`, email }));
  run('INSERT INTO plan_migration_evidence (email, data, migration) VALUES (?, ?, ?)', email, '{}', 'grouping');
  run('INSERT INTO feedback (user_email, message) VALUES (?, ?)', email, 'Felt good');
  if (options.includeContacts) {
    run('INSERT INTO contacts (name, email, message, ip, user_agent) VALUES (?, ?, ?, ?, ?)', 'Name', email, 'Hello', '203.0.113.1', 'Safari');
  }
  if (options.includeCustomLeads) {
    run('INSERT INTO custom_leads (name, email, created_at) VALUES (?, ?, ?)', 'Name', email, 1);
  }
  run('INSERT INTO intake_links (token, prospect_email, prospect_name) VALUES (?, ?, ?)', `token-${n}`, email, 'Name');
  run('INSERT INTO intake_submissions (token, name, email, data, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)', `token-${n}`, 'Name', email, '{}', '203.0.113.1', 'Safari');
  run('INSERT INTO session_recap_sessions (session_id, client_email) VALUES (?, ?)', `session-${n}`, email);
  run('INSERT INTO session_recap_publications (publication_id, revision, session_id, client_email, payload, published_at) VALUES (?, 1, ?, ?, ?, 1)', `publication-${n}`, `session-${n}`, email, '{"date":"2026-11-01"}');
  run('INSERT OR IGNORE INTO exercises (id, name) VALUES (1, ?)', 'Split squat');
  run('INSERT INTO client_exercises (client_email, exercise_id) VALUES (?, 1)', email);
  run("INSERT INTO client_notes (client_email, note_type, content) VALUES (?, 'static', 'Knee')", email);
  run("INSERT INTO client_activity (client_email, path) VALUES (?, '/dashboard')", email);
  run("INSERT INTO client_resources (client_email, title, type, url) VALUES (?, 'Band', 'equipment', 'https://example.com')", email);
  run('INSERT INTO client_conversations (id, client_email, title, updated_at) VALUES (?, ?, ?, 1)', conversation, email, 'Form check');
  for (const [i, sender] of [[1, 'client'], [2, 'coach'], [3, 'coach']] as const) {
    run('INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, ?, ?, 1)', message(i), conversation, sender, 'Look at this');
  }
  run("INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, upload_expires_at, created_at, scheduled_deletion_at) VALUES (?, ?, ?, 'ready', 1, 1, 1, 1)", message(1), `video-${n}`, email);
  for (const position of [0, 1]) {
    run("INSERT INTO client_message_images (message_id, position, image_id, client_email, status, content_type, size_bytes, upload_expires_at, created_at) VALUES (?, ?, ?, ?, 'ready', 'image/png', 1, 1, 1)", message(2), position, `image-${n}-${position}`, email);
  }
  run('INSERT INTO client_file_notes (message_id, client_email, note, marked_at) VALUES (?, ?, ?, 1)', message(3), email, 'Keep the knee cue');
  run('INSERT INTO coach_client_briefs (client_email, summary, updated_at) VALUES (?, ?, 1)', email, 'Summary');
  run('INSERT INTO push_subscriptions (endpoint, client_email, p256dh, auth, user_agent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)', `https://push.example/${n}`, email, 'k', 'a', 'Safari');
  run("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, checked, exercise_name, changed_at) VALUES (?, '2026-11-01', 'occ', 1, 1, 'Split squat', 'now')", email);
  run("INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, reps, exercise_name, changed_at) VALUES (?, '2026-11-01', 'occ', 1, 8, 'Split squat', 'now')", email);
  run("INSERT INTO client_runs (id, client_email, run_date, distance_meters, duration_seconds, avg_hr, avg_cadence, client_note, source, created_at, updated_at) VALUES (?, ?, '2026-11-01', 5000, 1500, 150, 172, 'Easy run', 'manual', 1, 1)", `run-${n}`, email);
  run("INSERT INTO live_sessions (id, client_email, meeting_id, started_at) VALUES (?, ?, 'meeting', 1)", `live-${n}`, email);
  run("INSERT INTO client_reminders (client_email, local_date, kind, claimed_at, outcome, sent) VALUES (?, '2026-11-01', 'workout', 1, 'sent', 1)", email);
  run("INSERT INTO client_habits (client_email, habit, weekdays, updated_at) VALUES (?, 'cars', 127, 1)", email);
}

function userTables(sqlite: DatabaseSync) {
  return (sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((row) => row.name);
}

/** Every row anywhere whose text mentions `email`, as "table.column". */
function mentions(sqlite: DatabaseSync, email: string) {
  const found: string[] = [];
  for (const table of userTables(sqlite)) {
    for (const { name } of sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>) {
      const row = sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE instr(lower(CAST(${name} AS TEXT)), ?) > 0`).get(email.toLowerCase()) as { count: number };
      if (row.count) found.push(`${table}.${name}`);
    }
  }
  return found;
}

function providers(failWith?: MediaProviderRequestError) {
  const deleted: string[] = [];
  const adapter = (kind: string) => ({
    deleteAsset: async (id: string) => {
      if (failWith) throw failWith;
      deleted.push(`${kind}:${id}`);
      // The provider already lost one image; that counts as deleted.
      if (id === 'image-1-1') throw new MediaProviderRequestError('Not found', 'failed', 404);
    },
  });
  return { deleted, stream: adapter('stream'), images: adapter('images') };
}

test('every table that holds an email column is seeded, so the erase test covers it', () => {
  const sqlite = database();
  seed(sqlite, KEY, 1, { includeContacts: userTables(sqlite).includes('contacts') });
  const emailTables = userTables(sqlite).filter((table) => (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(({ name }) => name.includes('email')));
  const unseeded = emailTables.filter((table) => !mentions(sqlite, KEY).some((place) => place.startsWith(`${table}.`)));
  assert.deepEqual(unseeded, [], 'a new per-client table needs a seed row here and a line in ERASED_TABLES');
});

test('a dry run lists the client\'s rows and provider assets and deletes nothing', async () => {
  const sqlite = database(true);
  seed(sqlite, CLIENT, 1, { includeCustomLeads: true });
  seed(sqlite, OTHER, 2, { includeCustomLeads: true });
  const fake = providers();
  const plan = await eraseClient({ db: d1(sqlite), ...fake, email: ` ${CLIENT} `, execute: false, extraTables: CUSTOM_TENANT.extraEmailErasureTables });
  assert.equal(plan.executed, false);
  assert.equal(plan.email, KEY);
  assert.deepEqual(plan.streamVideos, ['video-1']);
  assert.deepEqual(plan.images, ['image-1-0', 'image-1-1']);
  assert.equal(plan.tables.client_messages, 3);
  assert.equal(plan.tables.client_message_images, 2);
  assert.equal(plan.tables.custom_leads, 1);
  assert.ok(Object.entries(plan.tables).every(([, count]) => count >= 1), JSON.stringify(plan.tables));
  assert.deepEqual(fake.deleted, []);
  assert.notDeepEqual(mentions(sqlite, KEY), []);
});

test('the real run removes every trace of the client, keeps everyone else, and repeats as a no-op', async () => {
  const sqlite = database(true);
  seed(sqlite, CLIENT, 1, { includeCustomLeads: true });
  seed(sqlite, OTHER, 2, { includeCustomLeads: true });
  const before = mentions(sqlite, OTHER);
  const fake = providers();
  const result = await eraseClient({ db: d1(sqlite), ...fake, email: CLIENT, execute: true, extraTables: CUSTOM_TENANT.extraEmailErasureTables });
  assert.equal(result.executed, true);
  assert.deepEqual(fake.deleted, ['stream:video-1', 'images:image-1-0', 'images:image-1-1']);
  assert.deepEqual(mentions(sqlite, KEY), []);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM client_messages WHERE conversation_id = 'conversation-1'").get() as { count: number }).count, 0);
  assert.deepEqual(mentions(sqlite, OTHER), before);

  const again = providers();
  const repeat = await eraseClient({ db: d1(sqlite), ...again, email: CLIENT, execute: true });
  assert.deepEqual(again.deleted, []);
  assert.deepEqual(repeat.streamVideos, []);
  assert.ok(Object.values(repeat.tables).every((count) => count === 0));
});

test('a provider failure stops the erase before any row is deleted, so a retry still finds the assets', async () => {
  const sqlite = database(true);
  seed(sqlite, CLIENT, 1, { includeCustomLeads: true });
  const fake = providers(new MediaProviderRequestError('Cloudflare Stream is unavailable', 'indeterminate'));
  await assert.rejects(eraseClient({ db: d1(sqlite), ...fake, email: CLIENT, execute: true, extraTables: CUSTOM_TENANT.extraEmailErasureTables }), /unavailable/);
  const plan = await eraseClient({ db: d1(sqlite), ...providers(), email: CLIENT, execute: false, extraTables: CUSTOM_TENANT.extraEmailErasureTables });
  assert.deepEqual(plan.streamVideos, ['video-1']);
  assert.equal(plan.tables.clients, 1);
});

test('an intake link another person submitted through keeps its token but loses the client\'s name and email', async () => {
  const sqlite = database(true);
  seed(sqlite, CLIENT, 1, { includeCustomLeads: true });
  sqlite.prepare("INSERT INTO intake_submissions (token, name, email, data) VALUES ('token-1', 'Partner', ?, '{}')").run(OTHER);
  await eraseClient({ db: d1(sqlite), ...providers(), email: CLIENT, execute: true, extraTables: CUSTOM_TENANT.extraEmailErasureTables });
  assert.deepEqual(mentions(sqlite, KEY), []);
  assert.deepEqual({ ...sqlite.prepare("SELECT prospect_email, prospect_name FROM intake_links WHERE token = 'token-1'").get() }, { prospect_email: null, prospect_name: null });
});

test('Core erasure and retention omit extension tables unless extraTables are supplied', async () => {
  const sqlite = database(true);
  seed(sqlite, CLIENT, 1, { includeCustomLeads: true });
  const coreErase = await eraseClient({ db: d1(sqlite), ...providers(), email: CLIENT, execute: true });
  assert.equal('custom_leads' in coreErase.tables, false);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS count FROM custom_leads').get() as { count: number }).count, 1);
  const coreRetention = await applyRetention({ db: d1(sqlite), execute: true, now: new Date(NOW) });
  assert.equal('custom_leads' in coreRetention.tables, false);
});

test('retention deletes only extension, intake and activity rows older than 24 months', async () => {
  const sqlite = database(true);
  const cutoff = retentionCutoff(new Date(NOW));
  assert.equal(new Date(cutoff * 1000).toISOString(), '2024-11-11T12:00:00.000Z');
  const ages = { old: cutoff - 1, edge: cutoff, recent: cutoff + 86_400 };
  for (const [label, at] of Object.entries(ages)) {
    sqlite.prepare('INSERT INTO custom_leads (name, email, created_at) VALUES (?, ?, ?)').run(label, `${label}@example.com`, at);
    sqlite.prepare("INSERT INTO client_activity (client_email, path, created_at) VALUES (?, '/dashboard', ?)").run(`${label}@example.com`, at);
    sqlite.prepare('INSERT INTO intake_links (token, prospect_email, created_at) VALUES (?, ?, ?)').run(label, `${label}@example.com`, at);
    sqlite.prepare("INSERT INTO intake_submissions (token, name, email, data, created_at) VALUES (?, ?, ?, '{}', ?)").run(label, label, `${label}@example.com`, at);
  }
  // An old link a recent submission used stays for that submission's sake.
  sqlite.prepare('INSERT INTO intake_links (token, created_at) VALUES (?, ?)').run('old-link-recent-use', ages.old);
  sqlite.prepare("INSERT INTO intake_submissions (token, name, email, data, created_at) VALUES ('old-link-recent-use', 'Late', 'late@example.com', '{}', ?)").run(ages.recent);
  // No created_at: age unknown, so kept. Other tables are not retention's business.
  sqlite.prepare("INSERT INTO client_activity (client_email, path, created_at) VALUES ('undated@example.com', '/dashboard', NULL)").run();
  sqlite.prepare("INSERT INTO client_notes (client_email, note_type, content, created_at) VALUES ('old@example.com', 'static', 'Knee', ?)").run(ages.old);

  const preview = await applyRetention({ db: d1(sqlite), execute: false, now: new Date(NOW), extraTables: CUSTOM_TENANT.extraRetentionTables });
  assert.deepEqual(preview.tables, { custom_leads: 1, intake_submissions: 1, intake_links: 1, client_activity: 1 });
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS count FROM custom_leads').get() as { count: number }).count, 3);

  const result = await applyRetention({ db: d1(sqlite), execute: true, now: new Date(NOW), extraTables: CUSTOM_TENANT.extraRetentionTables });
  assert.deepEqual(result.tables, { custom_leads: 1, intake_submissions: 1, intake_links: 1, client_activity: 1 });
  const names = (sql: string) => (sqlite.prepare(sql).all() as Array<{ v: string }>).map((row) => row.v).sort();
  assert.deepEqual(names('SELECT name AS v FROM custom_leads'), ['edge', 'recent']);
  assert.deepEqual(names('SELECT client_email AS v FROM client_activity'), ['edge@example.com', 'recent@example.com', 'undated@example.com']);
  assert.deepEqual(names('SELECT token AS v FROM intake_links'), ['edge', 'old-link-recent-use', 'recent']);
  assert.deepEqual(names('SELECT token AS v FROM intake_submissions'), ['edge', 'old-link-recent-use', 'recent']);
  assert.deepEqual(names('SELECT client_email AS v FROM client_notes'), ['old@example.com']);

  const repeat = await applyRetention({ db: d1(sqlite), execute: true, now: new Date(NOW) });
  assert.ok(Object.values(repeat.tables).every((count) => count === 0));
});
