import { clientVideoEmail, isClientVideoMessageId } from './clientVideoArchive';
import { libraryApiErrorResponse, libraryServiceHeaders } from './libraryApi';
import { laterDeps, replySent } from './messageLater';
import { sendFromDraft } from './replyDraftSend';

/**
 * Coach OS has no message store of its own: every Communication request is
 * forwarded to the Worker's service-authenticated `/api/admin/communication`
 * routes. The attachment routes (issue #287) share this one forwarder. Only a
 * fixed Worker path, a validated message id and the client's email ever leave
 * here; a browser write must carry Coach OS's own Origin, because Tailscale
 * terminates HTTPS before the loopback server and forwarded headers are not
 * authorization.
 */

const privateHeaders = { 'Cache-Control': 'private, no-store' };
const json = (body: unknown, status: number) => Response.json(body, { status, headers: privateHeaders });

export function communicationProxyEmail(url: URL) {
  return clientVideoEmail(url.searchParams.get('email'));
}

/**
 * Forward `request` to `/api/admin/communication/<kind>[/<messageId>/<action>]`
 * for the client named in the query. `messageId` undefined means the collection
 * route (start an upload).
 */
export async function proxyCommunicationAttachment(request: Request, options: { kind: 'images' | 'videos'; messageId?: string; action?: string }) {
  const incoming = new URL(request.url);
  const email = communicationProxyEmail(incoming);
  if (!email || (options.messageId !== undefined && !isClientVideoMessageId(options.messageId))) return json({ error: 'Invalid attachment request' }, 400);
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return json({ error: 'Communication service is not configured' }, 503);
  const expectedOrigin = process.env.COACH_OS_PUBLIC_ORIGIN || incoming.origin;
  if (request.method !== 'GET' && request.headers.get('Origin') !== expectedOrigin) return json({ error: 'Forbidden: Origin mismatch' }, 403);
  const path = [`/api/admin/communication/${options.kind}`, ...(options.messageId !== undefined ? [encodeURIComponent(options.messageId), options.action] : [])].filter(Boolean).join('/');
  const target = new URL(path, configured);
  target.searchParams.set('email', email);
  try {
    const body = request.method === 'GET' ? undefined : await request.text();
    const send = () => fetch(target, {
      method: request.method,
      headers: { ...libraryServiceHeaders(), ...(request.method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
      body,
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
    const response = options.messageId === undefined && request.method !== 'GET' ? await sendFromDraft(incoming, email, body, send) : await send();
    // The client hears of a reply once its images or video have landed, so that is when it closes a Reply later (issue #82).
    if (response.ok && options.action === 'uploaded') {
      const payload = await response.json() as { message?: Parameters<typeof replySent>[2] };
      if (payload.message) await replySent(laterDeps(), email, payload.message);
      return json(payload, response.status);
    }
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders } });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Communication service request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
}
