import type { D1Database } from '@cloudflare/workers-types';
import { CommunicationError } from './clientCommunication';

/**
 * Auto-start rest timer (issue #485): whether tapping "Round N done" (or
 * finishing both sides of a sided round) automatically starts the rest
 * countdown when another round remains and the block has a parseable rest.
 * A client with no registry row reads as off.
 */
export async function autoRestTimer(db: D1Database, email: string) {
  const row = await db.prepare('SELECT auto_rest_timer AS auto_rest_timer FROM clients WHERE lower(email) = ?')
    .bind(email.toLowerCase()).first<{ auto_rest_timer: number }>();
  return Boolean(row?.auto_rest_timer);
}

/** Turns the setting on or off. The client must be in the registry: the setting lives on their row. */
export async function setAutoRestTimer(db: D1Database, email: string, on: boolean) {
  const result = await db.prepare('UPDATE clients SET auto_rest_timer = ?, updated_at = unixepoch() WHERE lower(email) = ?')
    .bind(on ? 1 : 0, email.toLowerCase()).run();
  if (!result.meta?.changes) throw new CommunicationError('Client is not in the client registry', 404);
  return on;
}
