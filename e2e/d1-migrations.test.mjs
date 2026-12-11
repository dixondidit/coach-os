import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { migrationFiles } from './support/d1-migrations.mjs';

// e2e/run.mjs builds the browser-test D1 from this list (#380).
function folderWith(files) {
  const directory = mkdtempSync(path.join(tmpdir(), 'd1-migrations-'));
  for (const file of files) writeFileSync(path.join(directory, file), '');
  return directory;
}

function withFolder(files, check) {
  const directory = folderWith(files);
  try { check(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

test('every SQL file is listed in name order, unnumbered ones included', () => {
  withFolder(['0002_b.sql', '20260909-extra.sql', '0001_a.sql', 'README.md'], (directory) => {
    assert.deepEqual(migrationFiles(directory), ['0001_a.sql', '0002_b.sql', '20260909-extra.sql']);
  });
});

test('a gap in the numbering fails loudly', () => {
  withFolder(['0001_a.sql', '0003_c.sql'], (directory) => {
    assert.throws(() => migrationFiles(directory), /no single migration 0002: found 0003_c\.sql/);
  });
});

test('a repeated number fails loudly', () => {
  withFolder(['0001_a.sql', '0002_b.sql', '0002_c.sql'], (directory) => {
    assert.throws(() => migrationFiles(directory), /no single migration 0003: found 0002_c\.sql/);
  });
});

test('the checked-in migrations have no gap', () => {
  const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db/migrations');
  const files = migrationFiles(directory);
  assert.ok(files.length >= 1, 'expected at least one migration file');
  assert.ok(files[0].startsWith('0001_'), `expected 0001_ initial migration, got ${files[0]}`);
});
