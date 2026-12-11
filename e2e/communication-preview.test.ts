import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { communicationGet } from '../src/lib/communicationRoute';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE feedback (id INTEGER PRIMARY KEY, user_email TEXT, message TEXT, workout_date TEXT, exercise_name TEXT, created_at INTEGER);
    CREATE TABLE client_plans (email TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE client_conversations (id TEXT PRIMARY KEY, client_email TEXT NOT NULL, title TEXT NOT NULL, workout_date TEXT, occurrence_id TEXT, exercise_name TEXT, coach_read_at INTEGER NOT NULL DEFAULT 0, client_read_at INTEGER NOT NULL DEFAULT 0, addressed_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE client_messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, notification_status TEXT NOT NULL DEFAULT 'not_requested', notification_started_at INTEGER, notification_attempt_at INTEGER, notification_error TEXT, send_intent TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS client_message_videos ( message_id TEXT PRIMARY KEY , stream_uid TEXT NOT NULL UNIQUE, client_email TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('uploading', 'processing', 'ready', 'error')), size_bytes INTEGER NOT NULL, duration_seconds REAL, width INTEGER, height INTEGER, upload_url TEXT, upload_expires_at INTEGER NOT NULL, preview_url TEXT, error_message TEXT, created_at INTEGER NOT NULL, ready_at INTEGER, scheduled_deletion_at INTEGER NOT NULL, coach_notified_at INTEGER, archived_at INTEGER, archive_size_bytes INTEGER );
    CREATE TABLE IF NOT EXISTS client_message_images ( message_id TEXT NOT NULL REFERENCES client_messages(id), position INTEGER NOT NULL CHECK (position >= 0 AND position < 4), image_id TEXT NOT NULL UNIQUE, client_email TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'error')), content_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, width INTEGER, height INTEGER, upload_url TEXT, upload_expires_at INTEGER NOT NULL, delivery_url TEXT, error_message TEXT, created_at INTEGER NOT NULL, ready_at INTEGER, announced_at INTEGER, source_video_message_id TEXT, source_time_ms INTEGER, PRIMARY KEY (message_id, position) );
    CREATE TABLE coach_client_briefs (client_email TEXT PRIMARY KEY, summary TEXT NOT NULL DEFAULT '', private_note TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
  `);
  const insert = sqlite.prepare('INSERT INTO feedback (id, user_email, message, workout_date, exercise_name, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (let id = 1; id <= 52; id += 1) insert.run(id, 'client@example.com', `Legacy feedback ${id}`, `2026-09-${String((id % 28) + 1).padStart(2, '0')}`, `Exercise ${id}`, 1_800_000_000 + id);
  sqlite.prepare('INSERT INTO coach_client_briefs (client_email, summary, private_note, updated_at) VALUES (?, ?, ?, ?)').run('client@example.com', 'Public summary', 'Private coach note', 123);
  const db = d1(sqlite);
  db.sqlite = sqlite;
  return db;
}

function d1(sqlite: DatabaseSync): any {
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => statement.get(...values) || null,
    all: async () => ({ results: statement.all(...values) }),
    run: async () => { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
  });
  return {
    prepare: (sql: string) => wrap(sqlite.prepare(sql)),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => Promise.all(statements.map((statement) => statement.run())),
  };
}

const listUrl = (query = '') => new URL(`https://coaching.example/api/communication${query}`);

test('read-only preview projects legacy feedback for list, unread, pagination, and detail without writes', async () => {
  const normalDb = fixture();
  const normalFirstPage = await communicationGet(normalDb, 'client@example.com', 'client', listUrl());
  assert.equal(normalDb.sqlite.prepare('SELECT COUNT(*) AS count FROM client_conversations').get().count, 52);
  const normalUnread = await communicationGet(normalDb, 'client@example.com', 'client', listUrl('?filter=unread'));
  assert.ok(normalFirstPage.nextCursor);
  const normalPageTwo = await communicationGet(normalDb, 'client@example.com', 'client', listUrl(`?cursor=${encodeURIComponent(normalFirstPage.nextCursor)}`));
  const normalDetail = await communicationGet(normalDb, 'client@example.com', 'client', listUrl('?conversationId=feedback%3A1'));

  const previewDb = fixture();
  previewDb.sqlite.exec('PRAGMA query_only = ON');
  const previewFirstPage = await communicationGet(previewDb, 'client@example.com', 'client', listUrl(), { readOnly: true });
  assert.deepEqual(previewFirstPage, normalFirstPage);
  assert.ok(previewFirstPage.nextCursor);
  assert.deepEqual(await communicationGet(previewDb, 'client@example.com', 'client', listUrl('?filter=unread'), { readOnly: true }), normalUnread);
  assert.deepEqual(await communicationGet(previewDb, 'client@example.com', 'client', listUrl(`?cursor=${encodeURIComponent(previewFirstPage.nextCursor)}`), { readOnly: true }), normalPageTwo);
  assert.deepEqual(await communicationGet(previewDb, 'client@example.com', 'client', listUrl('?conversationId=feedback%3A1'), { readOnly: true }), normalDetail);

  assert.equal(previewDb.sqlite.prepare('SELECT COUNT(*) AS count FROM client_conversations').get().count, 0);
  assert.equal(previewDb.sqlite.prepare('SELECT COUNT(*) AS count FROM client_messages').get().count, 0);
  const serialized = JSON.stringify(previewFirstPage) + JSON.stringify(normalDetail);
  assert.equal(serialized.includes('Private coach note'), false);
  assert.equal(serialized.includes('notification_status'), false);
  assert.equal(serialized.includes('send_intent'), false);
  normalDb.sqlite.close();
  previewDb.sqlite.close();
});

test('preview preserves stored conversations and unread replies without duplicating imported feedback', async () => {
  const db = fixture();
  await communicationGet(db, 'client@example.com', 'client', listUrl());
  db.sqlite.prepare(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at)
    VALUES ('coach-reply', 'feedback:1', 'coach', 'Client-visible reply', 1900000000000)`).run();
  db.sqlite.prepare(`UPDATE client_conversations SET coach_read_at = 1800000000000, addressed_at = 1800000000000 WHERE id = 'feedback:1'`).run();
  const normalList = await communicationGet(db, 'client@example.com', 'client', listUrl('?filter=unread'));
  const normalDetail = await communicationGet(db, 'client@example.com', 'client', listUrl('?conversationId=feedback%3A1'));
  db.sqlite.exec('PRAGMA query_only = ON');
  assert.deepEqual(await communicationGet(db, 'client@example.com', 'client', listUrl('?filter=unread'), { readOnly: true }), normalList);
  assert.deepEqual(await communicationGet(db, 'client@example.com', 'client', listUrl('?conversationId=feedback%3A1'), { readOnly: true }), normalDetail);
  assert.ok('conversations' in normalList);
  assert.equal(normalList.conversations.length, 1);
  assert.equal(normalDetail.messages?.length, 2);
  await assert.rejects(communicationGet(db, 'other@example.com', 'client', listUrl('?conversationId=feedback%3A1'), { readOnly: true }), /Conversation not found/);
  db.sqlite.close();
});

test('an ordinary read imports new feedback but writes nothing once it is all imported', async () => {
  const db = fixture();
  await communicationGet(db, 'client@example.com', 'client', listUrl());
  // Any write now throws, so a poll with nothing new must not attempt one.
  db.sqlite.exec('PRAGMA query_only = ON');
  await communicationGet(db, 'client@example.com', 'client', listUrl());
  db.sqlite.exec('PRAGMA query_only = OFF');
  db.sqlite.prepare('INSERT INTO feedback (id, user_email, message, workout_date, created_at) VALUES (53, ?, ?, ?, ?)').run('client@example.com', 'Sent after the import', '2026-10-01', 1_900_000_000);
  await communicationGet(db, 'client@example.com', 'client', listUrl());
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS count FROM client_messages WHERE id = 'feedback:53'").get().count, 1);
  db.sqlite.close();
});
