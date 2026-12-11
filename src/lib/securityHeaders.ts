/**
 * Headers every Worker response carries (#379). frame-ancestors 'none' is the
 * only CSP directive on purpose: nothing frames this site (Coach OS previews its
 * own copy of the dashboard), while a fuller policy would break the Stream,
 * YouTube and Turnstile frames this site embeds. The referrer policy is the
 * browser default, spelled out because Stream's signed players check the
 * Referer origin.
 *
 * A header the route already set is left alone. Responses with immutable
 * headers (Response.redirect, fetch results) are copied first.
 */
const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['Content-Security-Policy', "frame-ancestors 'none'"],
  ['X-Frame-Options', 'DENY'],
  ['X-Content-Type-Options', 'nosniff'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
];

function apply(headers: Headers) {
  for (const [name, value] of SECURITY_HEADERS) {
    if (!headers.has(name)) headers.set(name, value);
  }
}

export function withSecurityHeaders(response: Response): Response {
  try {
    apply(response.headers);
    return response;
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    const copy = new Response(response.body, response);
    apply(copy.headers);
    return copy;
  }
}
