export const prerender = false;

import type { APIRoute } from 'astro';
import { normalizeClientEmail } from '../../lib/clientWorkspaceLoader';
import { applyCoachDefaults } from '../../lib/coachDefaults';
import { coachDay, isDateKey } from '../../lib/dateKeys';
import { loadDayLedger } from '../../lib/dayLedgerLoader';

/**
 * One client's week of published days with the work recorded on each (issue
 * #461): the Monday-to-Sunday week holding `date`. `GET ?email=&date=YYYY-MM-DD`
 * reads the local mirror, for Today's Program Peek; `&live=1` asks production
 * first and falls back to the mirror, for the Client Cockpit. `date` defaults
 * to today in the coach's configured time zone, whatever zone this server runs in. Read-only.
 */
export const GET: APIRoute = async ({ url }) => {
  const headers = { 'Cache-Control': 'no-store' };
  const email = normalizeClientEmail(url.searchParams.get('email') || undefined);
  if (!email) return Response.json({ error: 'A valid client email is required.' }, { status: 400, headers });
  applyCoachDefaults();
  const today = coachDay();
  const date = url.searchParams.get('date') ?? today;
  if (!isDateKey(date)) return Response.json({ error: 'The date must be written YYYY-MM-DD.' }, { status: 400, headers });
  try {
    return Response.json(await loadDayLedger(email, date, today, { live: url.searchParams.get('live') === '1' }), { headers });
  } catch (error) {
    console.error('Failed to load the day ledger:', error);
    return Response.json({ error: 'Could not load this day.' }, { status: 500, headers });
  }
};
