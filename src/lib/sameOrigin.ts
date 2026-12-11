/**
 * CSRF guard for the signed-in client's writes: the browser's `Origin` must be
 * exactly the origin the request arrived on. In production that is only
 * https://coaching.example.com (in single-host deploys); under
 * `astro dev` it is the local dev server. No other host is trusted, including
 * preview hostnames such as `*.pages.dev`, which a stranger could claim (#370).
 *
 * Returns the 403 to send, or null when the request may go ahead.
 */
export function requireSameOrigin(request: Request, url: URL): Response | null {
  if (request.headers.get('Origin') === url.origin) return null;
  return Response.json({ error: 'Forbidden: Origin mismatch' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } });
}
