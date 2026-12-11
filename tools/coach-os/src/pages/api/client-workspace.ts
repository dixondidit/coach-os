import type { APIRoute } from 'astro';
import { loadClientWorkspace, normalizeClientEmail } from '../../lib/clientWorkspaceLoader';
export const GET: APIRoute = async ({ url }) => {
  const headers = { 'Cache-Control': 'no-store' };
  const email = normalizeClientEmail(url.searchParams.get('email') || undefined);
  if (!email) return Response.json({ error: 'A valid client email is required.' }, { status: 400, headers });
  try { return Response.json(await loadClientWorkspace(email), { headers }); }
  catch (error) { console.error('Failed to load client workspace:', error); return Response.json({ error: 'Could not load this client workspace.' }, { status: 500, headers }); }
};
