import type { SessionPublicationPayload } from '../../../../src/lib/sessionPublication';
import { SessionValidationError, validateClientEmail, validateDate, validateRevision, validateSessionId } from './sessionReview';
import type { SessionStore } from './sessionStore';

/** One row of production D1's `session_recap_publications`. */
export type PublishedRecapRow = {
  publication_id: string;
  session_id: string;
  client_email: string;
  revision: number;
  payload: string;
  published_at: number;
};

export type RestoreOutcome = {
  publicationId: string;
  sessionId: string;
  clientEmail: string;
  date: string;
  revision: number;
  status: 'restored' | 'exists' | 'would-restore' | 'error';
  detail?: string;
};

/** The latest published version of every session, which is what clients currently see. */
export function latestPublishedRecapsQuery(clientEmail?: string): { sql: string; params: string[] } {
  const email = clientEmail ? validateClientEmail(clientEmail) : null;
  return {
    sql: `SELECT p.publication_id, p.session_id, p.client_email, p.revision, p.payload, p.published_at
      FROM session_recap_publications p
      WHERE p.revision = (SELECT MAX(latest.revision) FROM session_recap_publications latest WHERE latest.session_id = p.session_id)${email ? ' AND p.client_email = ?' : ''}
      ORDER BY p.client_email, json_extract(p.payload, '$.date'), p.published_at`,
    params: email ? [email] : [],
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Rebuild the wire payload from a stored row without the Worker's schema dependency.
 * The Worker validated the payload strictly on publication; this checks the same shape
 * again and that the payload still matches the row's own identity columns.
 */
export function parsePublishedRecapRow(row: PublishedRecapRow): { payload: SessionPublicationPayload; publishedAt: number } {
  const label = `Publication ${String(row.publication_id)}`;
  let parsed: unknown;
  try { parsed = JSON.parse(row.payload); } catch { throw new SessionValidationError(`${label} has an unreadable payload`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SessionValidationError(`${label} payload must be an object`);
  const record = parsed as Record<string, unknown>;
  if (!record.recap || typeof record.recap !== 'object' || Array.isArray(record.recap)) throw new SessionValidationError(`${label} payload has no recap`);
  const recap = record.recap as Record<string, unknown>;
  const text = (value: unknown, name: string): string => {
    if (typeof value !== 'string') throw new SessionValidationError(`${label} ${name} must be a string`);
    return value;
  };
  if (!Array.isArray(record.topics)) throw new SessionValidationError(`${label} topics must be an array`);
  const payload: SessionPublicationPayload = {
    publicationId: text(record.publicationId, 'publicationId'),
    sessionId: validateSessionId(record.sessionId),
    clientEmail: validateClientEmail(record.clientEmail),
    revision: validateRevision(record.revision),
    date: validateDate(record.date),
    overview: text(record.overview, 'overview'),
    topics: record.topics.map((topic) => text(topic, 'topic')),
    recap: { takeaways: text(recap.takeaways, 'takeaways'), feedback: text(recap.feedback, 'feedback'), nextSteps: text(recap.nextSteps, 'nextSteps') },
  };
  if (!UUID_RE.test(payload.publicationId)) throw new SessionValidationError(`${label} has an invalid publication id`);
  if (payload.publicationId !== row.publication_id || payload.sessionId !== row.session_id
    || payload.clientEmail !== row.client_email || payload.revision !== row.revision) {
    throw new SessionValidationError(`${label} does not match its stored identity`);
  }
  if (!Number.isSafeInteger(row.published_at) || row.published_at <= 0) throw new SessionValidationError(`${label} has an invalid published_at`);
  return { payload, publishedAt: row.published_at };
}

/**
 * Restore each published recap into the private store. A row that cannot be read is
 * reported and skipped; the others still restore. Nothing is sent to production.
 */
export function restorePublishedRecaps(store: SessionStore, rows: PublishedRecapRow[], options: { dryRun?: boolean } = {}): RestoreOutcome[] {
  return rows.map((row) => {
    try {
      const { payload, publishedAt } = parsePublishedRecapRow(row);
      const base = { publicationId: payload.publicationId, sessionId: payload.sessionId, clientEmail: payload.clientEmail, date: payload.date, revision: payload.revision };
      if (options.dryRun) return { ...base, status: store.get(payload.clientEmail, payload.sessionId) ? 'exists' : 'would-restore' };
      const result = store.restorePublication(payload, publishedAt);
      return { ...base, status: result.restored ? 'restored' : 'exists' };
    } catch (error) {
      return {
        publicationId: String(row.publication_id), sessionId: String(row.session_id), clientEmail: String(row.client_email),
        date: '', revision: Number(row.revision) || 0, status: 'error', detail: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  });
}
