#!/usr/bin/env node
// Rewrites a `wrangler d1 export` file so `wrangler d1 execute --remote --file`
// can import it into an empty D1 database (issue #377):
//   node scripts/d1-import-sql.mjs coach-os-db.sql > import.sql
// D1 refuses any single SQL statement over 100 KB, but a row can hold a longer
// string (client_plans.data passes 700 KB), so a raw export fails with
// SQLITE_TOOBIG. Each long string literal in an oversized INSERT is staged in
// chunks in a helper table and read back with an ordered group_concat. Every
// other line passes through untouched. See docs/coach-os/offsite-backup.md.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const STATEMENT_LIMIT = 90_000; // bytes; D1's hard limit is 100 KB
const CHUNK_BYTES = 40_000;
const LONG_LITERAL = 1_000; // characters
const HELPER = '_d1_import_chunks';

/** Returns [start, end) for every single-quoted string literal in one SQL line, quotes included. */
function literals(line) {
  const spans = [];
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] !== "'") continue;
    const start = index;
    for (index += 1; index < line.length; index += 1) {
      if (line[index] !== "'") continue;
      if (line[index + 1] === "'") index += 1;
      else break;
    }
    if (index >= line.length) throw new Error('unterminated string literal');
    spans.push([start, index + 1]);
  }
  return spans;
}

/** Splits a string's SQL-escaped form into literals of at most `CHUNK_BYTES` each. */
function chunkLiteral(text) {
  const chunks = [];
  let current = '';
  let bytes = 0;
  for (const character of text) {
    const piece = character === "'" ? "''" : character;
    const size = Buffer.byteLength(piece);
    if (bytes + size > CHUNK_BYTES) {
      chunks.push(`'${current}'`);
      current = '';
      bytes = 0;
    }
    current += piece;
    bytes += size;
  }
  chunks.push(`'${current}'`);
  return chunks;
}

/** Converts export SQL into D1-importable SQL; throws on an oversized line it cannot split. */
export function toD1Import(sql) {
  const output = [];
  let nextId = 0;
  for (const line of sql.split('\n')) {
    if (Buffer.byteLength(line) <= STATEMENT_LIMIT) {
      output.push(line);
      continue;
    }
    if (!line.startsWith('INSERT INTO ')) {
      throw new Error(`oversized statement is not an INSERT: ${line.slice(0, 60)}`);
    }
    let rewritten = '';
    let last = 0;
    for (const [start, end] of literals(line)) {
      if (end - start < LONG_LITERAL) continue;
      const id = nextId++;
      const text = line.slice(start + 1, end - 1).replaceAll("''", "'");
      chunkLiteral(text).forEach((chunk, seq) => {
        output.push(`INSERT INTO ${HELPER} (id, seq, part) VALUES (${id}, ${seq}, ${chunk});`);
      });
      rewritten += `${line.slice(last, start)}(SELECT group_concat(part, '' ORDER BY seq) FROM ${HELPER} WHERE id = ${id})`;
      last = end;
    }
    rewritten += line.slice(last);
    if (Buffer.byteLength(rewritten) > STATEMENT_LIMIT) {
      throw new Error(`INSERT is still oversized after splitting: ${line.slice(0, 60)}`);
    }
    output.push(rewritten);
  }
  if (nextId === 0) return sql;
  return [
    `CREATE TABLE ${HELPER} (id INTEGER NOT NULL, seq INTEGER NOT NULL, part TEXT NOT NULL, PRIMARY KEY (id, seq));`,
    ...output,
    `DROP TABLE ${HELPER};`,
    '',
  ].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [file] = process.argv.slice(2);
  if (!file) {
    console.error('Usage: node scripts/d1-import-sql.mjs <wrangler-d1-export.sql> > import.sql');
    process.exit(2);
  }
  process.stdout.write(toD1Import(readFileSync(file, 'utf8')));
}
