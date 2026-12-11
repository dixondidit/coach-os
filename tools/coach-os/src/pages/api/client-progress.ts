export const prerender = false;

import type { APIRoute } from 'astro';
import { loadClientProgress, loadRecentRhythm } from '../../lib/clientProgressLoader';
import { normalizeClientEmail } from '../../lib/clientWorkspaceLoader';
import { applyCoachDefaults } from '../../lib/coachDefaults';
import { coachDay } from '../../lib/dateKeys';

/**
 * Client Progress (#464): the sets a client recorded over the last twelve
 * weeks and the dates of their live sessions, read from the local mirror,
 * for the Progress mode. `view=rhythm` answers the Cockpit's Recent rhythm
 * card with four weeks of per-day counts instead (#524 L10). Read-only.
 */
export const GET: APIRoute = async ({ url }) => {
  const headers = { 'Cache-Control': 'no-store' };
  const email = normalizeClientEmail(url.searchParams.get('email') || undefined);
  if (!email) return Response.json({ error: 'A valid client email is required.' }, { status: 400, headers });
  try {
    applyCoachDefaults();
    const today = coachDay();
    return Response.json(url.searchParams.get('view') === 'rhythm' ? loadRecentRhythm(email, today) : loadClientProgress(email, today), { headers });
  } catch (error) {
    console.error('Failed to load client progress:', error);
    return Response.json({ error: 'Could not load progress.' }, { status: 500, headers });
  }
};
