import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

/**
 * Every .sql file in a D1 migrations folder, in the order Wrangler applies
 * them (by name). The numbered files must run 0001, 0002, … with no gap or
 * repeat, so a missing or renumbered migration fails the run instead of
 * silently leaving the browser-test database behind production (#380).
 */
export function migrationFiles(directory) {
  const files = readdirSync(directory).filter((file) => file.endsWith('.sql')).sort();
  const numbered = files.filter((file) => /^\d{4}_/.test(file));
  numbered.forEach((file, index) => {
    const expected = String(index + 1).padStart(4, '0');
    if (!file.startsWith(`${expected}_`)) {
      throw new Error(`${directory} has no single migration ${expected}: found ${file} in its place. Number migrations 0001, 0002, … with no gap or repeat.`);
    }
  });
  return files;
}

/** Whether a historical incremental migration file exists in `directory`. */
export function hasMigrationFile(directory, filename) {
  return existsSync(path.join(directory, filename));
}

/**
 * Reads an incremental D1 migration when present (`legacybrand`), or falls
 * back to the squashed idempotent `0001_initial.sql` in clean-room OSS exports.
 */
export function readMigrationOrInitial(directory, filename) {
  const target = path.join(directory, filename);
  if (existsSync(target)) return readFileSync(target, 'utf8');
  const initial = path.join(directory, '0001_initial.sql');
  if (existsSync(initial)) return readFileSync(initial, 'utf8');
  throw new Error(`Neither ${filename} nor 0001_initial.sql found in ${directory}`);
}

/**
 * Applies incremental migrations (plus optional stub table setup) when all
 * requested files exist, or executes squashed `0001_initial.sql` once without
 * running partial stub DDL that would omit columns referenced by full-schema
 * indexes or triggers.
 */
export function applySchemaOrMigrations(sqlite, directory, filenames, setupBeforeLegacy) {
  if (filenames.every((file) => existsSync(path.join(directory, file)))) {
    setupBeforeLegacy?.();
    for (const file of filenames) {
      sqlite.exec(readFileSync(path.join(directory, file), 'utf8'));
    }
    return;
  }
  const initial = path.join(directory, '0001_initial.sql');
  if (!existsSync(initial)) {
    throw new Error(`Missing squashed initial migration 0001_initial.sql in ${directory}`);
  }
  sqlite.exec(readFileSync(initial, 'utf8'));
}

/** The one SQLite file a local D1 keeps under its --persist-to folder. */
export function localD1File(persistDirectory) {
  const directory = path.join(persistDirectory, 'v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter((file) => /^[a-f0-9]{64}\.sqlite$/.test(file));
  if (files.length !== 1) throw new Error(`Expected one local D1 database in ${directory}, found ${files.length}`);
  return path.join(directory, files[0]);
}

/**
 * The schema a database holds, as sorted "type name: sql" lines, leaving out
 * SQLite's, Cloudflare's and Wrangler's own bookkeeping tables.
 */
export function schemaOf(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`
      SELECT type, name, sql FROM sqlite_schema
      WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'
      ORDER BY type, name
    `).all().map((row) => `${row.type} ${row.name}: ${row.sql ?? ''}`);
  } finally {
    db.close();
  }
}
