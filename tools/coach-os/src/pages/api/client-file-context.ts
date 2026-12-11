export const prerender = false;

import type { APIRoute } from 'astro';
import { loadClientFileContext } from '../../lib/clientFileContext';
import { normalizeClientEmail } from '../../lib/clientWorkspaceLoader';

/**
 * Selected excerpts of one client's living file for the Client Cockpit.
 * Read-only. A missing file answers 200 with `available: false`, so the
 * Cockpit still works in local dev with no client files.
 */
export const GET: APIRoute = async ({ url }) => {
  const headers = { 'Cache-Control': 'no-store' };
  const email = normalizeClientEmail(url.searchParams.get('email') || undefined);
  if (!email) return Response.json({ error: 'A valid client email is required.' }, { status: 400, headers });
  return Response.json({ email, ...loadClientFileContext(email) }, { headers });
};
