import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import { appendErasureAudit, eraseLocalClient, erasureAuditRecord } from '../tools/coach-os/src/lib/clientErasure';
import { SessionProcessingStore } from '../tools/coach-os/src/lib/sessionProcessing';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';

/**
 * The Coach OS half of erasing a client (issue #384): coach.db, the session
 * stores and their files, the video archive, client files and follow-ups,
 * built with the real schemas and seeded for two clients.
 */

const CLIENT = 'gone@example.com';
const OTHER = 'stays@example.com';
const COACH_SCHEMA = readFileSync(new URL('../tools/coach-os/src/db/current-schema.sql', import.meta.url), 'utf8');

function columns(db: DatabaseSync, table: string) {
  return db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>;
}

function tables(db: DatabaseSync) {
  return (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((row) => row.name);
}

/** One row in every coach.db table with an email column, whatever tables exist today. */
function seedCoachDb(path: string, email: string, n: number) {
  const db = new DatabaseSync(path);
  db.prepare("INSERT OR IGNORE INTO exercises (id, name) VALUES (1, 'Split squat')").run();
  for (const table of tables(db)) {
    const cols = columns(db, table);
    if (!cols.some(({ name }) => name === 'email' || name.endsWith('_email'))) continue;
    // A lone INTEGER PRIMARY KEY is the rowid, which SQLite fills.
    const rowid = cols.filter((col) => col.pk).length === 1 ? cols.find((col) => col.pk && col.type === 'INTEGER') : undefined;
    const filled = cols.filter((col) => col !== rowid && (col.name === 'email' || col.name.endsWith('_email') || ((col.pk || col.notnull) && col.dflt_value === null)));
    const values = filled.map((col): SQLInputValue => {
      if (col.name === 'email' || col.name.endsWith('_email')) return email;
      if (col.name === 'exercise_id' || col.type === 'INTEGER' || col.type === 'REAL') return 1;
      return `${col.name}-${n}`;
    });
    db.prepare(`INSERT INTO "${table}" (${filled.map((col) => `"${col.name}"`).join(', ')}) VALUES (${filled.map(() => '?').join(', ')})`).run(...values);
  }
  db.close();
}

function seedSessions(data: string, email: string, n: number) {
  const sessions = new DatabaseSync(join(data, 'sessions.sqlite'));
  const session = `session-${n}`;
  sessions.prepare("INSERT INTO sessions (id, client_email, revision, content_json, created_at, updated_at) VALUES (?, ?, 1, '{}', 1, 1)").run(session, email);
  sessions.prepare("INSERT INTO session_versions (session_id, revision, content_json, created_at) VALUES (?, 2, '{\"transcript\":\"said things\"}', 1)").run(session);
  sessions.prepare("INSERT INTO session_assets (asset_id, session_id, client_email, kind, stored_name, original_name, byte_length, created_at) VALUES (?, ?, ?, 'session', ?, 'a.m4a', 3, 1)").run(`asset-${n}`, session, email, `audio-${n}.m4a`);
  sessions.prepare("INSERT INTO session_publication_attempts (publication_id, session_id, client_email, revision, payload_json, state, updated_at) VALUES (?, ?, ?, 1, '{}', 'published', 1)").run(`publication-${n}`, session, email);
  sessions.prepare('INSERT INTO session_recording_preferences (client_email, enabled, revision, updated_at) VALUES (?, 1, 1, 1)').run(email);
  sessions.close();
  writeFileSync(join(data, 'audio', `audio-${n}.m4a`), 'abc');
  mkdirSync(join(data, 'imports'), { recursive: true });
  writeFileSync(join(data, 'imports', `${session}.json`), '{}');

  const jobs = new DatabaseSync(join(data, 'session-jobs.sqlite'));
  jobs.prepare("INSERT INTO session_jobs (id, session_id, client_email, kind, state, source_path, original_name, mime_type, content_hash, idempotency_key, expected_revision, created_at, updated_at) VALUES (?, ?, ?, 'session', 'completed', ?, 'a.m4a', 'audio/mp4', ?, ?, 1, 1, 1)")
    .run(`job-${n}`, session, email, join(data, 'job-sources', `source-${n}.m4a`), `hash-${n}`, `key-${n}`);
  jobs.prepare("INSERT INTO session_intake_reservations (client_email, idempotency_key, fingerprint, session_id, asset_id, created_at) VALUES (?, ?, 'f', ?, ?, 1)").run(email, `key-${n}`, session, `asset-${n}`);
  jobs.close();
  writeFileSync(join(data, 'job-sources', `source-${n}.m4a`), 'abc');
  for (const dir of ['job-work', 'job-checkpoints']) {
    mkdirSync(join(data, dir, `job-${n}`), { recursive: true });
    writeFileSync(join(data, dir, `job-${n}`, 'chunk.txt'), 'transcript chunk');
  }
  mkdirSync(join(data, 'client-videos', email), { recursive: true });
  writeFileSync(join(data, 'client-videos', email, '00000000-0000-4000-8000-000000000001.mp4'), 'mp4');
}

/** Hashed like the ledger's own keys (`shortHash` in clientFollowUps.ts). */
const keyHash = (email: string) => createHash('sha256').update(email).digest('hex').slice(0, 10);

/** A follow-ups ledger and config in their real shapes: keys carry a session id or a hash, never the address. */
function writeFollowUps(dir: string, emails: string[]) {
  const items: Record<string, unknown> = { 'capture:123#1': { email: emails[0] } };
  const seen: Record<string, string> = {};
  emails.forEach((email, index) => {
    items[`thread:${keyHash(email)}:abc#1`] = { email };
    seen[`session:session-${index + 1}`] = 'rev1';
    seen[`check:${keyHash(email)}:def`] = 'f';
    seen[`quiet:${keyHash(email)}:2026-W45`] = 'f';
  });
  writeFileSync(join(dir, 'ledger.json'), JSON.stringify({ version: 1, items, seen }));
  // The triage queue (issue #431) holds the address and drafts in full.
  writeFileSync(join(dir, 'triage.json'), JSON.stringify({ version: 1, items: emails.map((email) => ({ key: `thread:${keyHash(email)}:abc#1`, email, client: 'Person', title: 'Send the plan' })) }));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    calendarNames: Object.fromEntries(emails.map((email, index) => [`Person ${index}`, email])),
    ignoreClients: emails,
  }));
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'client-erasure-'));
  const locations = {
    coachDbPath: join(root, 'coach.db'),
    sessionDataDir: join(root, '.session-data'),
    clientFilesDir: join(root, '.session-data', 'client-files'),
    followUpsDir: join(root, '.session-data', 'follow-ups'),
  };
  const coach = new DatabaseSync(locations.coachDbPath);
  // One transaction, so the ~100 statements share one sync to disk.
  coach.exec(`BEGIN; ${COACH_SCHEMA}; COMMIT;`);
  coach.close();
  new SessionStore(locations.sessionDataDir).close();
  new SessionProcessingStore(locations.sessionDataDir).close();
  mkdirSync(locations.clientFilesDir, { recursive: true });
  mkdirSync(locations.followUpsDir, { recursive: true });
  [CLIENT, OTHER].forEach((email, index) => {
    seedCoachDb(locations.coachDbPath, email, index + 1);
    seedSessions(locations.sessionDataDir, email, index + 1);
    writeFileSync(join(locations.clientFilesDir, `${email}.md`), '# Knee history');
    writeFileSync(join(locations.clientFilesDir, `${email}.workshop.md`), '# Workshop');
  });
  writeFileSync(join(locations.clientFilesDir, '.sync-state.json'), JSON.stringify({ [`${CLIENT}.md`]: 'h1', [`${OTHER}.md`]: 'h2' }));
  writeFollowUps(locations.followUpsDir, [CLIENT, OTHER]);
  return { root, locations };
}

/** Every database row and file under the fixture that mentions `email`. */
function traces(root: string, locations: { coachDbPath: string; sessionDataDir: string }, email: string) {
  const found: string[] = [];
  for (const path of [locations.coachDbPath, join(locations.sessionDataDir, 'sessions.sqlite'), join(locations.sessionDataDir, 'session-jobs.sqlite')]) {
    const db = new DatabaseSync(path, { readOnly: true });
    for (const table of tables(db)) {
      for (const { name } of columns(db, table)) {
        const row = db.prepare(`SELECT COUNT(*) AS count FROM "${table}" WHERE instr(lower(CAST("${name}" AS TEXT)), ?) > 0`).get(email) as { count: number };
        if (row.count) found.push(`${path}:${table}.${name}`);
      }
    }
    db.close();
  }
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (path.includes(email)) found.push(path);
    else if (entry.isFile() && !entry.name.endsWith('.sqlite') && !entry.name.includes('.sqlite-') && entry.name !== 'coach.db' && readFileSync(path, 'utf8').includes(email)) found.push(path);
  }
  return found;
}

test('a dry run lists the client\'s local data and removes nothing', () => {
  const { root, locations } = fixture();
  try {
    const items = eraseLocalClient({ ...locations, email: ' Gone@Example.com ', execute: false });
    const places = items.map((item) => item.place);
    for (const expected of ['session audio files', 'imported session review bundles', 'session job source files', 'session job work folders', 'session job checkpoints', 'client file and workshop notes', 'client files sync state entries', 'follow-ups ledger entries', 'follow-ups triage items', 'follow-ups config entries', 'sessions.sqlite sessions', 'sessions.sqlite session_versions', 'session-jobs.sqlite session_jobs', 'coach.db clients', 'coach.db history']) {
      assert.ok(places.includes(expected), `${expected} in ${places.join(', ')}`);
    }
    assert.ok(places.some((place) => place.startsWith('archived client videos folder (1 files)')));
    assert.equal(items.find((item) => item.place === 'follow-ups config entries')?.count, 2);
    assert.equal(items.find((item) => item.place === 'follow-ups ledger entries')?.count, 5);
    assert.ok(traces(root, locations, CLIENT).length > 10);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the real run leaves no trace of the client, keeps the other client, and repeats as a no-op', () => {
  const { root, locations } = fixture();
  try {
    const before = traces(root, locations, OTHER);
    eraseLocalClient({ ...locations, email: CLIENT, execute: true });
    assert.deepEqual(traces(root, locations, CLIENT), []);
    const ledger = JSON.parse(readFileSync(join(locations.followUpsDir, 'ledger.json'), 'utf8'));
    assert.deepEqual(Object.keys(ledger.items), [`thread:${keyHash(OTHER)}:abc#1`]);
    assert.deepEqual(Object.keys(ledger.seen), ['session:session-2', `check:${keyHash(OTHER)}:def`, `quiet:${keyHash(OTHER)}:2026-W45`]);
    const triage = JSON.parse(readFileSync(join(locations.followUpsDir, 'triage.json'), 'utf8'));
    assert.deepEqual(triage.items.map((item: { email: string }) => item.email), [OTHER]);
    assert.deepEqual(traces(root, locations, OTHER), before);
    assert.deepEqual(eraseLocalClient({ ...locations, email: CLIENT, execute: true }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('follow-ups entries match the client exactly, so an address containing theirs is kept', () => {
  const root = mkdtempSync(join(tmpdir(), 'client-erasure-lookalike-'));
  try {
    const lookalike = `jo${CLIENT}`;
    const locations = { coachDbPath: join(root, 'coach.db'), sessionDataDir: join(root, 'data'), clientFilesDir: join(root, 'files'), followUpsDir: join(root, 'follow-ups') };
    mkdirSync(locations.followUpsDir);
    writeFollowUps(locations.followUpsDir, [lookalike]);
    const before = readdirSync(locations.followUpsDir).map((file) => readFileSync(join(locations.followUpsDir, file), 'utf8'));
    assert.deepEqual(eraseLocalClient({ ...locations, email: CLIENT, execute: true }), []);
    assert.deepEqual(readdirSync(locations.followUpsDir).map((file) => readFileSync(join(locations.followUpsDir, file), 'utf8')), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing stores and files are skipped, never created', () => {
  const root = mkdtempSync(join(tmpdir(), 'client-erasure-empty-'));
  try {
    const locations = { coachDbPath: join(root, 'coach.db'), sessionDataDir: join(root, 'data'), clientFilesDir: join(root, 'files'), followUpsDir: join(root, 'follow-ups') };
    assert.deepEqual(eraseLocalClient({ ...locations, email: CLIENT, execute: true }), []);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the audit record says who, when and how much, but never the email or any content', () => {
  const root = mkdtempSync(join(tmpdir(), 'client-erasure-audit-'));
  try {
    const record = erasureAuditRecord({
      email: 'Gone@Example.com', by: 'coach', now: new Date('2026-11-11T12:00:00Z'),
      production: { executed: true, tables: { clients: 1, contacts: 0 }, streamVideos: ['uid-1'], images: ['image-1', 'image-2'] },
      local: [{ place: 'coach.db clients', count: 1 }],
    });
    assert.deepEqual(record, {
      at: '2026-11-11T12:00:00.000Z', by: 'coach',
      emailSha256: createHash('sha256').update(CLIENT).digest('hex'),
      outcome: 'erased',
      production: { tables: { clients: 1 }, streamVideos: 1, images: 2 },
      local: [{ place: 'coach.db clients', count: 1 }],
    });
    const path = appendErasureAudit(root, record);
    appendErasureAudit(root, erasureAuditRecord({ email: CLIENT, by: 'coach', production: null, local: [], failedAt: 'production' }));
    const lines = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[1].outcome, 'failed');
    assert.equal(lines[1].failedAt, 'production');
    assert.equal(lines[0].emailSha256, lines[1].emailSha256);
    assert.ok(!readFileSync(path, 'utf8').includes('example.com'));
    assert.ok(existsSync(path));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
