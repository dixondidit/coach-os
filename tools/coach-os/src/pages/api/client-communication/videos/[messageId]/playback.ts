export const prerender = false;

import type { APIRoute } from 'astro';
import { clientVideoEmail, isClientVideoMessageId } from '../../../../../lib/clientVideoArchive';
import { libraryApiErrorResponse, libraryServiceHeaders } from '../../../../../lib/libraryApi';

const privateHeaders = { 'Cache-Control': 'private, no-store' };

/**
 * Coach OS playback of a client's message video while Stream still has it.
 * The Worker's answer passes through with its status: 410 once Stream has
 * deleted the video, 409 while it processes, 403 for another client's video.
 */
export const GET: APIRoute = async ({ params, url }) => {
  const messageId = params.messageId;
  const email = clientVideoEmail(url.searchParams.get('email'));
  if (!isClientVideoMessageId(messageId) || !email) return Response.json({ error: 'Invalid video request' }, { status: 400, headers: privateHeaders });
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return Response.json({ error: 'Communication service is not configured' }, { status: 503, headers: privateHeaders });
  // Fixed path on the configured origin; only the validated id and email are forwarded.
  const target = new URL(`/api/admin/communication/videos/${encodeURIComponent(messageId)}/playback`, configured);
  target.searchParams.set('email', email);
  try {
    const response = await fetch(target, { headers: libraryServiceHeaders(), signal: AbortSignal.timeout(30_000), redirect: 'error' });
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders } });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Communication service request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
};
