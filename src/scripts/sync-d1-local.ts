import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildSyncSql, EXCLUDED_TABLES, isSyncedTable, type Trigger } from './d1-sync-sql';

/**
 * `npm run db:pull`: copies production D1 into local Wrangler D1. It only
 * reads production. Every table both databases have is replaced verbatim,
 * except EXCLUDED_TABLES. Run `npm run db:local` first (or `db:refresh`) so the
 * local schema has every column production has.
 */

function resolveDatabaseName(): string {
  const fromEnv = process.env.PRODUCTION_D1_DATABASE_NAME?.trim();
  if (fromEnv) return fromEnv;
  const tomlPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../wrangler.toml');
  if (fs.existsSync(tomlPath)) {
    const text = fs.readFileSync(tomlPath, 'utf-8');
    const section = /\[\[d1_databases\]\]([\s\S]*?)(?=\n\[|\s*$)/.exec(text)?.[1] ?? text;
    const match = /^\s*database_name\s*=\s*["']([^"']+)["']/m.exec(section);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  throw new Error('PRODUCTION_D1_DATABASE_NAME (or wrangler.toml d1_databases.database_name) is required.');
}

const DATABASE = resolveDatabaseName();

function d1(target: '--remote' | '--local', command: string): Record<string, unknown>[][] {
  const output = execFileSync('npx', ['wrangler', 'd1', 'execute', DATABASE, target, `--command=${command}`, '--json'], {
    encoding: 'utf-8',
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return (JSON.parse(output) as { results: Record<string, unknown>[] }[]).map((statement) => statement.results);
}

const tableNames = (target: '--remote' | '--local') =>
  new Set(d1(target, "SELECT name FROM sqlite_master WHERE type = 'table'")[0].map((row) => String(row.name)));

function sync() {
  console.log('🔄 Starting D1 Sync: Production -> Local...');

  const local = tableNames('--local');
  const remote = tableNames('--remote');
  const names = [...local].filter((name) => remote.has(name) && isSyncedTable(name)).sort();
  for (const name of [...remote].filter((name) => !local.has(name) && isSyncedTable(name))) {
    console.warn(`⚠️  Skipping ${name}: not in local D1. Run npm run db:local first.`);
  }
  for (const name of [...local].filter((name) => !remote.has(name) && isSyncedTable(name))) {
    console.warn(`⚠️  Skipping ${name}: not in production D1 yet.`);
  }
  console.log(`🚫 Not copied: ${Object.keys(EXCLUDED_TABLES).join(', ')}.`);

  console.log(`📥 Fetching ${names.length} tables from production D1...`);
  const results = d1('--remote', names.map((name) => `SELECT * FROM "${name}"`).join('; '));
  const tables = names.map((name, index) => ({ name, rows: results[index] }));
  console.log(`📦 ${tables.map((table) => `${table.name} ${table.rows.length}`).join(', ')}`);

  const triggers = d1('--local', "SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")[0] as Trigger[];
  const sql = buildSyncSql(tables, triggers);

  // Every client's data: private, outside the repository, and removed whether
  // or not the apply succeeds.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coach-os-d1-pull-'));
  try {
    const tempFile = path.join(tempDir, 'sync.sql');
    fs.writeFileSync(tempFile, sql, { mode: 0o600 });
    console.log('📤 Applying data to Local D1...');
    execFileSync('npx', ['wrangler', 'd1', 'execute', DATABASE, '--local', `--file=${tempFile}`], { stdio: 'inherit' });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  console.log('✅ Local D1 is now synced with Production!');
}

try {
  sync();
} catch (err) {
  console.error('❌ Sync failed:', err instanceof Error ? err.message : err);
  console.error('If a column is missing locally, run npm run db:refresh.');
  process.exit(1);
}
