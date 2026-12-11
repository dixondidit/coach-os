import type { D1Database } from '@cloudflare/workers-types';
import { CommunicationError } from './clientCommunication';

/**
 * Always notify by email (issue #337): whether every coach reply composer for
 * this client opens with "Also notify by email" ticked. Only the composer's
 * starting state reads it; each message still carries its own `notify`.
 * A client with no registry row reads as off.
 */
export async function emailRepliesByDefault(db: D1Database, email: string) {
  const row = await db.prepare('SELECT email_replies_by_default AS on_by_default FROM clients WHERE lower(email) = ?')
    .bind(email.toLowerCase()).first<{ on_by_default: number }>();
  return Boolean(row?.on_by_default);
}

/** Turns the setting on or off. The client must be in the registry: the setting lives on their row. */
export async function setEmailRepliesByDefault(db: D1Database, email: string, on: boolean) {
  const result = await db.prepare('UPDATE clients SET email_replies_by_default = ?, updated_at = unixepoch() WHERE lower(email) = ?')
    .bind(on ? 1 : 0, email.toLowerCase()).run();
  if (!result.meta?.changes) throw new CommunicationError('Client is not in the client registry', 404);
  return on;
}
