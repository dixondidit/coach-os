import type { APIContext } from 'astro';
import { logEvent } from './logEvent';
import type { z } from 'zod';
import { requireSameOrigin } from './sameOrigin';

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });

/**
 * Shared shape of the `/api/push/*` writes: a signed-in client, a same-origin
 * POST, and a body that passes `schema`. Answers with what `write` returns, or `{ ok: true }`.
 * `guard`, when given, runs after the origin check and may refuse the caller.
 */
export async function pushRequest<Schema extends z.ZodType>(
  { locals, request, url }: Pick<APIContext, 'locals' | 'request' | 'url'>,
  schema: Schema,
  write: (email: string, input: z.infer<Schema>) => Promise<object | void>,
  guard?: (email: string) => Promise<Response | null>,
) {
  const email = locals.user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  const forbidden = requireSameOrigin(request, url);
  if (forbidden) return forbidden;
  const refused = guard ? await guard(email) : null;
  if (refused) return refused;
  const parsed = schema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) return json({ error: 'Invalid push subscription' }, { status: 400 });
  try {
    return json(await write(email, parsed.data) ?? { ok: true });
  } catch (error) {
    logEvent('push.request-failed', { route: url.pathname, status: 500 }, error);
    return json({ error: 'Push subscription request failed' }, { status: 500 });
  }
}
