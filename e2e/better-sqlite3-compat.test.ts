import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';
import { SessionProcessingStore } from '../tools/coach-os/src/lib/sessionProcessing';
import { SessionWorkerRuntime } from '../tools/coach-os/src/lib/sessionWorkerRuntime';
import { requireActiveSessionClient } from '../tools/coach-os/src/lib/sessionClientRegistry';

const coachRequire = createRequire(new URL('../tools/coach-os/package.json', import.meta.url));
const Database = coachRequire('better-sqlite3');
const { drizzle } = coachRequire('drizzle-orm/better-sqlite3');
const schema = await import('../tools/coach-os/src/db/schema');
const directories: string[] = [];
async function temp() {
  const path = await mkdtemp(join(tmpdir(), 'better-sqlite3-compat-'));
  directories.push(path);
  return path;
}
test.after(async () => Promise.all(directories.map(path => rm(path, { recursive: true, force: true }))));

test('native addon loads with expected SQLite capabilities and compile options', () => {
  const db = new Database(':memory:');
  try {
    const version = db.prepare('select sqlite_version() as version').get().version as string;
    assert.match(version, /^\d+\.\d+\.\d+$/);
    const options = (db.pragma('compile_options') as Array<{ compile_options: string }>).map(row => row.compile_options);
    assert.ok(options.some(option => option.includes('THREADSAFE=')), 'thread safety compile option is reported');
    assert.ok(options.some(option => option.includes('ENABLE_FTS5')), 'FTS5 is enabled for Coach OS search paths');
    assert.equal(db.prepare("select json_extract('{\"ok\":true}', '$.ok') as value").get().value, 1);
  } finally { db.close(); }
});

test('Drizzle bindings preserve values and immediate transactions roll back on constraints', () => {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema });
  try {
    sqlite.pragma('foreign_keys = ON');
    sqlite.exec('CREATE TABLE exercises (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, tags TEXT, modality TEXT, default_demo_url TEXT, is_active INTEGER)');
    const inserted = db.insert(schema.exercises).values({ name: "O'Brien's squat", tags: '["strength"]', modality: null, default_demo_url: null }).run();
    assert.equal(Number(inserted.lastInsertRowid), 1);
    const loaded = db.select().from(schema.exercises).all();
    assert.equal(loaded[0].name, "O'Brien's squat");
    assert.throws(() => sqlite.transaction(() => {
      db.insert(schema.exercises).values({ name: 'temporary', tags: null, modality: null, default_demo_url: null }).run();
      db.insert(schema.exercises).values({ name: "O'Brien's squat", tags: null, modality: null, default_demo_url: null }).run();
    }).immediate(), /UNIQUE constraint failed/);
    assert.deepEqual(db.select({ name: schema.exercises.name }).from(schema.exercises).all().map((row: { name: string }) => row.name), ["O'Brien's squat"]);
    sqlite.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (parent_id INTEGER NOT NULL REFERENCES parent(id))');
    assert.throws(() => sqlite.prepare('INSERT INTO child(parent_id) VALUES (?)').run(999), /FOREIGN KEY constraint failed/);
    assert.ok(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='exercises'").get());
  } finally { sqlite.close(); }
});

test('all four Coach OS SQLite files initialize, reopen, and retain sentinel rows', async () => {
  const directory = await temp();
  const mainPath = join(directory, 'coach.db');
  const main = new Database(mainPath);
  main.exec('CREATE TABLE clients (email TEXT PRIMARY KEY, status TEXT); INSERT INTO clients VALUES (\'active@example.com\', \'active\')');
  main.close();
  const previousDbPath = process.env.COACH_OS_DB_PATH;
  process.env.COACH_OS_DB_PATH = mainPath;
  const sessions = new SessionStore(directory);
  const session = sessions.create('active@example.com', { date: '2026-09-23', title: 'Persistence sentinel' });
  sessions.close();
  const jobs = new SessionProcessingStore(directory);
  const job = jobs.enqueue({ clientEmail: 'active@example.com', sessionId: session.id, kind: 'session', filename: 'sentinel.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('synthetic recording'), idempotencyKey: 'persist-sentinel', expectedRevision: 1 });
  jobs.close();
  const runtime = new SessionWorkerRuntime(directory);
  await runtime.start();
  await runtime.stop();
  requireActiveSessionClient('ACTIVE@example.com');
  const reopenedSessions = new SessionStore(directory);
  const reopenedJobs = new SessionProcessingStore(directory);
  try {
    assert.equal(reopenedSessions.get('active@example.com', session.id)?.title, 'Persistence sentinel');
    assert.equal(reopenedJobs.getById('active@example.com', job.id)?.id, job.id);
    const verifyMain = new Database(mainPath, { readonly: true, fileMustExist: true });
    try { assert.equal(verifyMain.prepare('SELECT status FROM clients').get().status, 'active'); } finally { verifyMain.close(); }
  } finally { reopenedSessions.close(); reopenedJobs.close(); }
  if (previousDbPath === undefined) delete process.env.COACH_OS_DB_PATH;
  else process.env.COACH_OS_DB_PATH = previousDbPath;
});

test('SQLite backup and restored session database retain draft and audio files', async () => {
  const directory = await temp();
  const sourceDir = join(directory, 'source');
  const backupDir = join(directory, 'backup');
  const store = new SessionStore(sourceDir);
  const session = store.create('backup@example.com', { date: '2026-09-23', title: 'Backup sentinel' });
  store.attachAudio('backup@example.com', session.id, 'session', 'synthetic.m4a', Buffer.from('private bytes'), session.revision);
  store.close();
  const source = new Database(join(sourceDir, 'sessions.sqlite'), { readonly: true });
  try { await source.backup(join(directory, 'sessions-backup.sqlite')); } finally { source.close(); }
  await (await import('node:fs/promises')).cp(sourceDir, backupDir, { recursive: true });
  await writeFile(join(backupDir, 'sessions.sqlite'), await readFile(join(directory, 'sessions-backup.sqlite')));
  const restored = new SessionStore(backupDir);
  try {
    assert.equal(restored.get('backup@example.com', session.id)?.title, 'Backup sentinel');
    const asset = restored.audio('backup@example.com', session.id, 'session');
    assert.equal(await readFile(asset!.path, 'utf8'), 'private bytes');
  } finally { restored.close(); }
});

test('WAL readers remain available during a writer transaction and the next writer waits', async () => {
  const directory = await temp();
  const databasePath = join(directory, 'concurrent.sqlite');
  const writer = new Database(databasePath);
  const peer = new Database(databasePath);
  try {
    writer.pragma('journal_mode = WAL');
    writer.pragma('busy_timeout = 50');
    peer.pragma('busy_timeout = 50');
    writer.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare('INSERT INTO events(value) VALUES (?)').run('first');
    assert.equal(peer.prepare('SELECT COUNT(*) AS count FROM events').get().count, 0);
    assert.throws(() => peer.prepare('INSERT INTO events(value) VALUES (?)').run('blocked'), /database is locked/);
    writer.exec('COMMIT');
    peer.prepare('INSERT INTO events(value) VALUES (?)').run('second');
    writer.pragma('wal_checkpoint(TRUNCATE)');
  } finally { writer.close(); peer.close(); }
  const reopened = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(reopened.prepare('SELECT value FROM events ORDER BY id').all().map((row: { value: string }) => row.value), ['first', 'second']);
    assert.equal(reopened.pragma('integrity_check', { simple: true }), 'ok');
  } finally { reopened.close(); }
});
