/**
 * The Coach OS half of erasing a client (issue #384). `npm run client:erase`
 * asks the Worker to erase production (D1, Stream, Images), then calls
 * `eraseLocalClient` for everything on this machine, then `appendErasureAudit`.
 *
 * `eraseLocalClient` lists what it finds for one email and, with `execute`,
 * removes it: the client's rows in coach.db, sessions.sqlite (sessions,
 * agendas and closeout promises among them) and session-jobs.sqlite (by every
 * `email` or `*_email` column, so a new table is covered without a change here), session audio, imported review bundles, job
 * files, the video archive, the client file and workshop notes, and the
 * client's entries in the follow-ups ledger and config. A file that does not
 * exist is skipped, never created, so a repeated run finds nothing.
 *
 * node:sqlite rather than better-sqlite3, so it opens the stores without
 * running their schema setup.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { shortHash } from './clientFilesPaths';

const EMAIL = /^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/;
export const ERASURE_AUDIT_FILENAME = 'erasure-audit.jsonl';

export type ErasureLocations = {
  coachDbPath: string;
  sessionDataDir: string;
  clientFilesDir: string;
  followUpsDir: string;
};

/** One thing found for the client: where, and how many rows or files. */
export type ErasureItem = { place: string; count: number };

/** Lowercased email that is safe as a file and directory name, or an error. */
export function erasureEmail(value: string) {
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email) || email.includes('..')) throw new Error(`"${value}" is not a client email address`);
  return email;
}

function emailColumns(db: DatabaseSync) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  return tables.flatMap(({ name: table }) => (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>)
    .filter(({ name }) => name === 'email' || name.endsWith('_email'))
    .map(({ name }) => ({ table, column: name })));
}

/**
 * Every row with the email in an email column, as items; with `execute`, also
 * deletes them in one transaction. `before` runs first inside it, for rows
 * keyed some other way.
 */
function eraseRows(path: string, label: string, email: string, execute: boolean, before: Array<[table: string, where: string]> = []) {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    const has = (table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table));
    const targets = [
      ...before.filter(([table]) => has(table)),
      ...emailColumns(db).map(({ table, column }): [string, string] => [table, `lower("${column}") = ?`]),
    ];
    const items = targets.map(([table, where]) => ({
      place: `${label} ${table}`,
      count: Number((db.prepare(`SELECT COUNT(*) AS count FROM "${table}" WHERE ${where}`).get(email) as { count: number }).count),
    }));
    if (execute) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // Every row for this client goes, so references between them are checked once, at commit.
        db.exec('PRAGMA defer_foreign_keys = ON');
        for (const [table, where] of targets) db.prepare(`DELETE FROM "${table}" WHERE ${where}`).run(email);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    return items.filter((item) => item.count > 0);
  } finally {
    db.close();
  }
}

/** `SELECT <columns> FROM <table>` for the client, or nothing when the file or table is missing. */
function readRows<T>(path: string, table: string, columns: string, email: string): T[] {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) return [];
    return db.prepare(`SELECT ${columns} FROM "${table}" WHERE lower(client_email) = ?`).all(email) as T[];
  } finally {
    db.close();
  }
}

function fileItem(place: string, paths: string[], execute: boolean): ErasureItem[] {
  const present = paths.filter((path) => existsSync(path));
  if (execute) for (const path of present) rmSync(path, { recursive: true, force: true });
  return present.length ? [{ place, count: present.length }] : [];
}

/** Apply `edit` (which returns how many entries it removed) to a JSON file; written back only with `execute`. */
function editJson(path: string, place: string, edit: (value: Record<string, unknown>) => number, execute: boolean): ErasureItem[] {
  if (!existsSync(path)) return [];
  const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const count = edit(value);
  if (execute && count) {
    writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
  return count ? [{ place, count }] : [];
}

/** Delete the keys of `record` that `match` picks; returns how many went. */
function dropKeys(record: unknown, match: (key: string, entry: unknown) => boolean) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return 0;
  const object = record as Record<string, unknown>;
  const keys = Object.keys(object).filter((key) => match(key, object[key]));
  for (const key of keys) delete object[key];
  return keys.length;
}

/**
 * Whether a follow-ups source key (`<kind>:…`, optionally `#n`) is this
 * client's: `session:`, `agenda:` or `promise:` with one of their ids, or a
 * thread, check, prep or quiet key carrying `shortHash(email)`.
 */
function followUpKeyIsClients(key: string, emailHash: string, ids: Record<'session' | 'agenda' | 'promise', Set<string>>) {
  const [kind, second] = key.split('#')[0].split(':');
  if (kind === 'session' || kind === 'agenda' || kind === 'promise') return ids[kind].has(second);
  return ['thread', 'check', 'prep', 'quiet'].includes(kind) && second === emailHash;
}

/**
 * List, and with `execute` remove, everything this machine holds for one
 * client. Files are found from the database rows before those rows go.
 */
export function eraseLocalClient(options: ErasureLocations & { email: string; execute: boolean }): ErasureItem[] {
  const email = erasureEmail(options.email);
  const { execute, sessionDataDir: data } = options;
  const sessionsPath = join(data, 'sessions.sqlite');
  const jobsPath = join(data, 'session-jobs.sqlite');

  const sessionIds = readRows<{ id: string }>(sessionsPath, 'sessions', 'id', email).map((row) => basename(row.id));
  // Agenda and closeout promise ids name the client's ledger keys (issue #465).
  const agendaIds = readRows<{ agenda_id: string }>(sessionsPath, 'session_agendas', 'agenda_id', email).map((row) => row.agenda_id);
  const promiseIds = readRows<{ promise_id: string }>(sessionsPath, 'session_promises', 'promise_id', email).map((row) => row.promise_id);
  const audio = readRows<{ stored_name: string }>(sessionsPath, 'session_assets', 'stored_name', email).map((row) => join(data, 'audio', basename(row.stored_name)));
  const jobs = readRows<{ id: string; source_path: string }>(jobsPath, 'session_jobs', 'id, source_path', email);
  const videosDir = join(data, 'client-videos', email);
  const videoCount = existsSync(videosDir) ? readdirSync(videosDir).length : 0;

  const items: ErasureItem[] = [
    // Files first: a failure part-way leaves the rows that find them for the retry.
    ...fileItem('session audio files', audio, execute),
    ...fileItem('imported session review bundles', sessionIds.map((id) => join(data, 'imports', `${id}.json`)), execute),
    ...fileItem('session job source files', jobs.map((job) => join(data, 'job-sources', basename(job.source_path))), execute),
    ...fileItem('session job work folders', jobs.map((job) => join(data, 'job-work', basename(job.id))), execute),
    ...fileItem('session job checkpoints', jobs.map((job) => join(data, 'job-checkpoints', basename(job.id))), execute),
    ...fileItem('archived client videos folder', [videosDir], execute).map((item) => ({ ...item, place: `archived client videos folder (${videoCount} files)` })),
    ...fileItem('client file and workshop notes', [join(options.clientFilesDir, `${email}.md`), join(options.clientFilesDir, `${email}.workshop.md`)], execute),
    ...editJson(join(options.clientFilesDir, '.sync-state.json'), 'client files sync state entries', (state) => dropKeys(state, (key) => key === `${email}.md` || key === `${email}.workshop.md`), execute),
    ...editJson(join(options.followUpsDir, 'ledger.json'), 'follow-ups ledger entries', (ledger) => {
      const emailHash = shortHash(email);
      const ids = { session: new Set(sessionIds), agenda: new Set(agendaIds), promise: new Set(promiseIds) };
      return dropKeys(ledger.items, (key, item) => (item as { email?: unknown })?.email === email || followUpKeyIsClients(key, emailHash, ids))
        + dropKeys(ledger.seen, (key) => followUpKeyIsClients(key, emailHash, ids));
    }, execute),
    ...editJson(join(options.followUpsDir, 'triage.json'), 'follow-ups triage items', (queue) => {
      const items = Array.isArray(queue.items) ? queue.items : [];
      const kept = items.filter((item) => (item as { email?: unknown })?.email !== email);
      if (Array.isArray(queue.items)) queue.items = kept;
      return items.length - kept.length;
    }, execute),
    ...editJson(join(options.followUpsDir, 'config.json'), 'follow-ups config entries', (config) => {
      const ignored = Array.isArray(config.ignoreClients) ? config.ignoreClients : [];
      const kept = ignored.filter((entry) => String(entry).trim().toLowerCase() !== email);
      if (Array.isArray(config.ignoreClients)) config.ignoreClients = kept;
      return dropKeys(config.calendarNames, (_, value) => String(value).trim().toLowerCase() === email) + ignored.length - kept.length;
    }, execute),
    ...eraseRows(sessionsPath, 'sessions.sqlite', email, execute, [['session_versions', 'session_id IN (SELECT id FROM sessions WHERE lower(client_email) = ?)']]),
    ...eraseRows(jobsPath, 'session-jobs.sqlite', email, execute),
    ...eraseRows(options.coachDbPath, 'coach.db', email, execute),
  ];
  return items;
}

/** What production reported, without content: table counts and how many provider assets. */
export type ProductionErasure = { tables: Record<string, number>; streamVideos: string[]; images: string[]; executed: boolean };

export type ErasureAuditRecord = {
  at: string;
  by: string;
  /** SHA-256 of the lowercased email: proves which client without keeping the address. */
  emailSha256: string;
  outcome: 'erased' | 'failed';
  /** Which step failed, never the error text, which can name the client. */
  failedAt?: 'production' | 'this machine';
  production: { tables: Record<string, number>; streamVideos: number; images: number } | null;
  local: ErasureItem[];
};

export function erasureAuditRecord(options: { email: string; by: string; now?: Date; production: ProductionErasure | null; local: ErasureItem[]; failedAt?: 'production' | 'this machine' }): ErasureAuditRecord {
  const production = options.production && {
    tables: Object.fromEntries(Object.entries(options.production.tables).filter(([, count]) => count > 0)),
    streamVideos: options.production.streamVideos.length,
    images: options.production.images.length,
  };
  return {
    at: (options.now ?? new Date()).toISOString(),
    by: options.by,
    emailSha256: createHash('sha256').update(erasureEmail(options.email)).digest('hex'),
    outcome: options.failedAt ? 'failed' : 'erased',
    ...(options.failedAt ? { failedAt: options.failedAt } : {}),
    production,
    local: options.local,
  };
}

/** One JSON line per real run in `<session data dir>/erasure-audit.jsonl`, which the offsite backup keeps. */
export function appendErasureAudit(sessionDataDir: string, record: ErasureAuditRecord) {
  const path = join(sessionDataDir, ERASURE_AUDIT_FILENAME);
  appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return path;
}
