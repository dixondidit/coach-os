import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const databasePath = process.env.COACH_OS_DB_PATH || 'coach.db';
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const migrationPaths = [
  path.resolve(scriptDir, '../db/backfill/0001_expand_exercise_library.sql'),
  path.resolve(scriptDir, '../db/backfill/0002_govern_exercise_vocabulary.sql'),
  path.resolve(scriptDir, '../db/backfill/0004_expand_media_catalogue.sql'),
];
const mediaAdoptionMigrationPath = path.resolve(scriptDir, '../db/backfill/0008_migrate_and_adopt_media.sql');

const database = new Database(databasePath);

try {
  for (const migrationPath of migrationPaths) database.exec(readFileSync(migrationPath, 'utf8'));
  const mediaAssetColumns = database.prepare(`PRAGMA table_info(media_assets)`).all() as Array<{ name: string }>;
  if (!mediaAssetColumns.some((column) => column.name === 'adoption_review_status')) {
    database.exec(readFileSync(mediaAdoptionMigrationPath, 'utf8'));
  }
  console.log(`Expanded and backfilled Exercise Library data in ${databasePath}`);
} finally {
  database.close();
}
