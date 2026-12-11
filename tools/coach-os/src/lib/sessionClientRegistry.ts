import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SessionValidationError, validateClientEmail } from './sessionReview';

export function requireActiveSessionClient(clientEmail: string): void {
  const email = validateClientEmail(clientEmail);
  const databasePath = process.env.COACH_OS_DB_PATH || join(process.cwd(), 'coach.db');
  if (!existsSync(databasePath)) throw new SessionValidationError('Client registry is unavailable');
  let database: Database.Database | undefined;
  try {
    database = new Database(databasePath, { readonly: true, fileMustExist: true });
    const row = database.prepare("SELECT email FROM clients WHERE lower(email) = ? AND coalesce(status, 'active') != 'archived'").get(email);
    if (!row) throw new SessionValidationError('Client is not active in the Coach OS registry');
  } catch (error) {
    if (error instanceof SessionValidationError) throw error;
    throw new SessionValidationError('Client registry is unavailable');
  } finally {
    database?.close();
  }
}

/** Display name from the local registry for prompts; null when the registry or client is unavailable. */
export function sessionClientDisplayName(clientEmail: string): string | null {
  let email: string;
  try { email = validateClientEmail(clientEmail); } catch { return null; }
  const databasePath = process.env.COACH_OS_DB_PATH || join(process.cwd(), 'coach.db');
  if (!existsSync(databasePath)) return null;
  let database: Database.Database | undefined;
  try {
    database = new Database(databasePath, { readonly: true, fileMustExist: true });
    const row = database.prepare('SELECT name FROM clients WHERE lower(email) = ?').get(email) as { name?: unknown } | undefined;
    return typeof row?.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 100) : null;
  } catch {
    return null;
  } finally {
    database?.close();
  }
}

export interface SessionClientListing { email: string; name: string }

/**
 * Active registry clients (same rule as requireActiveSessionClient), ordered like
 * the Today board: display order, then name. Emails are lower-cased to match
 * the session stores; rows with an invalid email are skipped.
 */
export function listActiveSessionClients(): SessionClientListing[] {
  const databasePath = process.env.COACH_OS_DB_PATH || join(process.cwd(), 'coach.db');
  const unavailable = () => { const error = new SessionValidationError('Client registry is unavailable'); error.status = 503; return error; };
  if (!existsSync(databasePath)) throw unavailable();
  let database: Database.Database | undefined;
  try {
    database = new Database(databasePath, { readonly: true, fileMustExist: true });
    const rows = database.prepare("SELECT email, name FROM clients WHERE coalesce(status, 'active') != 'archived' ORDER BY display_order, name")
      .all() as { email: unknown; name: unknown }[];
    const seen = new Set<string>();
    const clients: SessionClientListing[] = [];
    for (const row of rows) {
      let email: string;
      try { email = validateClientEmail(row.email); } catch { continue; }
      if (seen.has(email)) continue;
      seen.add(email);
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : email;
      clients.push({ email, name });
    }
    return clients;
  } catch {
    throw unavailable();
  } finally {
    database?.close();
  }
}

/** True when `email` appears as a non-archived client in the mirror at `mirrorPath`. */
export function mirrorHasActiveClient(mirrorPath: string, email: string): boolean {
  const normalized = validateClientEmail(email);
  const database = new Database(mirrorPath, { readonly: true, fileMustExist: true });
  try {
    return Boolean(
      database.prepare("SELECT 1 FROM clients WHERE lower(email) = ? AND coalesce(status, 'active') != 'archived'").get(normalized),
    );
  } finally {
    database.close();
  }
}
