import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// P2-03: a reader on its own connection during a refresh must see either the old
// or the new complete mirror, never an empty or half-written one.
const coachDir = fileURLToPath(new URL('../tools/coach-os/', import.meta.url));
const Database = createRequire(join(coachDir, 'package.json'))('better-sqlite3');
const directory = mkdtempSync(join(tmpdir(), 'audit-p2-03-readers-'));
const dbPath = join(directory, 'coach.db');
execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/upgrade-database.ts'], {
  cwd: coachDir, env: { ...process.env, COACH_OS_DB_PATH: dbPath }, stdio: 'ignore',
});
process.env.COACH_OS_DB_PATH = dbPath;
const { fetchWorkoutFeedbackMessages, ingestFromProduction } = await import('../tools/coach-os/src/lib/productionIngest');
const { db } = await import('../tools/coach-os/src/db');

test.after(() => {
  db.$client.close();
  rmSync(directory, { recursive: true, force: true });
});

function seed() {
  db.$client.exec(`
    DELETE FROM history; DELETE FROM exercise_identities; DELETE FROM exercises; DELETE FROM clients;
    INSERT INTO clients (email, name, status, display_order, created_at, updated_at) VALUES ('old@example.com', 'Old', 'active', 0, 1, 1);
    INSERT INTO exercises (id, name, tags, is_active) VALUES (1, 'Old Squat', '[]', 1);
    INSERT INTO exercise_identities (exercise_id, stable_id) VALUES (1, 'old-1');
  `);
}

const tables: Record<string, any[]> = {
  clients: [{ email: 'new@example.com', name: 'New', status: 'active', display_order: 0, created_at: 1, updated_at: 1 }],
  exercises: [{ id: 5, name: 'New Squat', is_active: 1 }, { id: 6, name: 'New Row', is_active: 1 }],
  exercise_identities: [{ exercise_id: 5, stable_id: 'new-5' }],
};
const remote = (sql: string) => tables[sql.match(/\bFROM (\w+)/)?.[1] ?? ''] ?? [];

function readerView() {
  const reader = new Database(dbPath, { readonly: true });
  try {
    return {
      clients: reader.prepare('SELECT email FROM clients').all().map((row: any) => row.email),
      exercises: reader.prepare('SELECT name FROM exercises ORDER BY id').all().map((row: any) => row.name),
    };
  } finally { reader.close(); }
}

test('a reader mid-refresh sees the complete old mirror, then the complete new one', async () => {
  seed();
  const oldView = { clients: ['old@example.com'], exercises: ['Old Squat'] };
  const newView = { clients: ['new@example.com'], exercises: ['New Squat', 'New Row'] };
  assert.deepEqual(readerView(), oldView);
  let duringRefresh: unknown;
  await ingestFromProduction(remote, { beforeCommit: () => { duringRefresh = readerView(); } });
  assert.deepEqual(duringRefresh, oldView, 'uncommitted replacement is invisible to other connections');
  assert.deepEqual(readerView(), newView);
  assert.equal((db.$client.pragma('foreign_key_check') as unknown[]).length, 0);
});

test('a failing refresh is invisible to readers and leaves the local connection usable', async () => {
  seed();
  const oldView = { clients: ['old@example.com'], exercises: ['Old Squat'] };
  await assert.rejects(ingestFromProduction(remote, { beforeCommit: () => { throw new Error('boom'); } }), /boom/);
  assert.deepEqual(readerView(), oldView);
  assert.equal(db.$client.inTransaction, false);
  await assert.rejects(ingestFromProduction(() => { throw new Error('network'); }), /network/);
  assert.deepEqual(readerView(), oldView);
});

test('fetchWorkoutFeedbackMessages SQL selects only whole-workout client feedback, excluding replies, video captions, exercise questions, coach messages, and legacy imports (#489)', () => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec(`
      CREATE TABLE client_conversations (id TEXT PRIMARY KEY, client_email TEXT NOT NULL, title TEXT NOT NULL, workout_date TEXT, occurrence_id TEXT, exercise_name TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE client_messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, send_intent TEXT NOT NULL DEFAULT '{}');
    `);
    sqlite.prepare(`INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, updated_at) VALUES
      ('w1', 'fresh@example.com', 'Legs', '2026-09-20', NULL, NULL, 1000),
      ('ex1', 'fresh@example.com', 'Goblet Squat', '2026-09-20', 'occ:1', 'Goblet Squat', 1000),
      ('gen1', 'fresh@example.com', 'General', NULL, NULL, NULL, 1000)`).run();
    sqlite.prepare(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at, send_intent) VALUES
      ('fb-1', 'w1', 'client', 'Felt strong today', 1760000100500, '{"conversationId":null,"workoutDate":"2026-09-20","occurrenceId":null,"notify":false}'),
      ('fb-2', 'w1', 'client', 'Follow-up workout feedback', 1760000200000, '{"conversationId":"w1","workoutDate":"2026-09-20","occurrenceId":null,"notify":false}'),
      ('reply-1', 'w1', 'client', 'Thanks Coach!', 1760000300000, '{"conversationId":"w1","workoutDate":null,"occurrenceId":null,"notify":false}'),
      ('video-cap', 'w1', 'client', 'Whole workout video caption', 1760000350000, '{"conversationId":null,"workoutDate":"2026-09-20","occurrenceId":null,"notify":false,"video":true}'),
      ('coach-1', 'w1', 'coach', 'Nice work!', 1760000400000, '{"conversationId":"w1","workoutDate":"2026-09-20","occurrenceId":null,"notify":false}'),
      ('feedback:1', 'w1', 'client', 'Legacy imported row', 1760000500000, '{"conversationId":null,"workoutDate":"2026-09-20","occurrenceId":null,"notify":false}'),
      ('ex-q', 'ex1', 'client', 'How deep on squats?', 1760000600000, '{"conversationId":null,"workoutDate":"2026-09-20","occurrenceId":"occ:1","notify":false}'),
      ('gen-m', 'gen1', 'client', 'Schedule question', 1760000700000, '{"conversationId":null,"workoutDate":null,"occurrenceId":null,"notify":false}')`).run();
    const rows = fetchWorkoutFeedbackMessages((sql) => sqlite.prepare(sql).all());
    assert.deepEqual(rows.map((row: any) => ({ ...row })).sort((a: any, b: any) => a.id.localeCompare(b.id)), [
      { id: 'fb-1', user_email: 'fresh@example.com', message: 'Felt strong today', workout_date: '2026-09-20', exercise_name: null, created_at: 1760000100 },
      { id: 'fb-2', user_email: 'fresh@example.com', message: 'Follow-up workout feedback', workout_date: '2026-09-20', exercise_name: null, created_at: 1760000200 },
    ]);
  } finally { sqlite.close(); }
});
