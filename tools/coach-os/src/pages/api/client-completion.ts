export const prerender = false;

import type { APIRoute } from 'astro';
import { normalizeClientEmail } from '../../lib/clientWorkspaceLoader';
import { loadRecentCompletion } from '../../lib/clientCompletionLoader';
import { localDateKey } from '../../lib/todayDashboard';

/**
 * Recent Completion for the client page (#312): one line per published
 * workout in the last four weeks up to today (this server's local date),
 * newest first, read from the local mirror. Read-only.
 */
export const GET: APIRoute = async ({ url }) => {
  const headers = { 'Cache-Control': 'no-store' };
  const email = normalizeClientEmail(url.searchParams.get('email') || undefined);
  if (!email) return Response.json({ error: 'A valid client email is required.' }, { status: 400, headers });
  try {
    const today = localDateKey(new Date());
    return Response.json({ email, today, sessions: loadRecentCompletion(email, today) }, { headers });
  } catch (error) {
    console.error('Failed to load workout completion:', error);
    return Response.json({ error: 'Could not load workout completion.' }, { status: 500, headers });
  }
};
