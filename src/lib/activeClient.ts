import type { D1Database } from '@cloudflare/workers-types';
import { logEvent } from './logEvent';

const headers = { 'Cache-Control': 'private, no-store' };

/**
 * SQL condition for a lower-cased email the dashboard would show.
 * Require registry rows with none archived (an archived case variant wins)
 * or, with no registry row, a stored plan.
 */
export const activeClientCondition = (key: `?${number}` | 'v.client_email') => `CASE
  WHEN EXISTS (SELECT 1 FROM clients WHERE lower(email) = ${key})
    THEN NOT EXISTS (SELECT 1 FROM clients WHERE lower(email) = ${key} AND status = 'archived')
  ELSE EXISTS (SELECT 1 FROM client_plans WHERE lower(email) = ${key} AND data IS NOT NULL AND data != '')
END`;

/**
 * Client-route guard: the signed-in email must be a client the dashboard
 * would show. It asks the same questions as resolveClientDashboardTarget
 * (clients registry, then client_plans)
 * without loading the plan, because the media routes run it once per asset.
 * An archived or unknown address gets 403, so an ex-client still in the
 * Access policy cannot message, upload, subscribe or sign media (#379). A D1
 * failure is a 503, not a guess either way.
 *
 * Returns the response to send, or null when the request may go ahead.
 */
export async function requireActiveClient(db: D1Database, email: string): Promise<Response | null> {
  const key = email.trim().toLowerCase();
  try {
    const row = await db.prepare(`SELECT ${activeClientCondition('?1')} AS active`).bind(key).first<{ active: number }>();
    if (row?.active) return null;
  } catch (error) {
    logEvent('active-client.lookup-failed', { status: 503 }, error);
    return Response.json({ error: 'Client lookup temporarily unavailable', retryable: true }, { status: 503, headers });
  }
  return forbidden();
}

const forbidden = () => Response.json({ error: 'Forbidden: not an active client' }, { status: 403, headers });
