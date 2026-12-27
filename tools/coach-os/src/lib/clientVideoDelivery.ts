import { clientVideoEmail, isClientVideoMessageId } from './clientVideoArchive';
import { libraryApiErrorResponse, libraryServiceHeaders } from './libraryApi';

const privateHeaders = { 'Cache-Control': 'private, no-store' };

/**
 * Ask the Worker for a signed link to a message's video while Stream still has
 * it. The Worker's answer passes through with its status: 410 once Stream has
 * deleted the video, 409 while it processes, 403 for another client's video.
 */
export async function clientVideoDelivery(kind: 'playback' | 'poster', messageId: string | undefined, url: URL, query: Record<string, string> = {}) {
  const email = clientVideoEmail(url.searchParams.get('email'));
  if (!isClientVideoMessageId(messageId) || !email) return Response.json({ error: 'Invalid video request' }, { status: 400, headers: privateHeaders });
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return Response.json({ error: 'Communication service is not configured' }, { status: 503, headers: privateHeaders });
  // Fixed path on the configured origin; only the validated id, email and the caller's own query are forwarded.
  const target = new URL(`/api/admin/communication/videos/${encodeURIComponent(messageId)}/${kind}`, configured);
  target.search = String(new URLSearchParams({ email, ...query }));
  try {
    const response = await fetch(target, { headers: libraryServiceHeaders(), signal: AbortSignal.timeout(30_000), redirect: 'error' });
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders } });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Communication service request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
}
