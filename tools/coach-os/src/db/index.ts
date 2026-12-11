import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import * as schema from './schema';

const sqlite = new Database(process.env.COACH_OS_DB_PATH || 'coach.db');
export const db = drizzle(sqlite, { schema });
