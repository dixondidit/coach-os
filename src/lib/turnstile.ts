const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

type SiteverifyOutcome = { success?: boolean; hostname?: string; 'error-codes'?: string[] };

const reject = (error: string, status: number, details?: unknown) =>
  Response.json(details === undefined ? { error } : { error, details }, { status, headers: { 'Cache-Control': 'private, no-store' } });

/**
 * Checks a public form's Turnstile token with Cloudflare before anything is
 * stored (#379). It fails closed: a missing secret, an unreachable or garbled
 * siteverify, or a token solved on another hostname all refuse the form.
 *
 * Under `astro dev` (`dev: true`) a missing secret skips the check, and the
 * hostname is not compared, because Cloudflare's test secrets always report
 * "example.com".
 *
 * Returns the response to send, or null when the form may go ahead.
 */
export async function verifyTurnstile({ request, token, secret, dev }: {
  request: Request;
  token: unknown;
  secret: string | undefined;
  dev: boolean;
}): Promise<Response | null> {
  if (!secret) {
    if (dev) return null;
    console.error('[Turnstile] TURNSTILE_SECRET_KEY is not set; refusing the form');
    return reject('Form verification is not configured', 503);
  }
  if (typeof token !== 'string' || !token) return reject('Invalid CAPTCHA', 400);

  let outcome: SiteverifyOutcome;
  try {
    const body = new FormData();
    body.append('secret', secret);
    body.append('response', token);
    body.append('remoteip', request.headers.get('cf-connecting-ip') || '');
    const result = await fetch(SITEVERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(10_000) });
    outcome = await result.json() as SiteverifyOutcome;
  } catch (error) {
    console.error('[Turnstile] siteverify failed:', error);
    return reject('Form verification is unavailable. Please try again.', 503);
  }

  if (outcome?.success !== true) return reject('Invalid CAPTCHA', 400, outcome?.['error-codes']);
  if (!dev && outcome.hostname !== new URL(request.url).hostname) {
    console.error(`[Turnstile] token was solved on ${outcome.hostname}, not ${new URL(request.url).hostname}`);
    return reject('Invalid CAPTCHA', 400);
  }
  return null;
}
