import type { D1Database } from '@cloudflare/workers-types';
import { CommunicationError } from './clientCommunication';

/**
 * Write workouts out round by round (issue #419): whether this client's
 * dashboard, and the coach's Coach OS preview of it, draws each superset and
 * circuit one round at a time (`writesOutRounds`). A client with no registry
 * row reads as off.
 */
export async function roundsWrittenOut(db: D1Database, email: string) {
  const row = await db.prepare('SELECT rounds_written_out AS on_for_client FROM clients WHERE lower(email) = ?')
    .bind(email.toLowerCase()).first<{ on_for_client: number }>();
  return Boolean(row?.on_for_client);
}

/** Turns the setting on or off. The client must be in the registry: the setting lives on their row. */
export async function setRoundsWrittenOut(db: D1Database, email: string, on: boolean) {
  const result = await db.prepare('UPDATE clients SET rounds_written_out = ?, updated_at = unixepoch() WHERE lower(email) = ?')
    .bind(on ? 1 : 0, email.toLowerCase()).run();
  if (!result.meta?.changes) throw new CommunicationError('Client is not in the client registry', 404);
  return on;
}
