export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { habitChangeSchema, habitSettings, setHabit } from '../../../lib/habitPrompts';
import { isLibraryServiceIdentity } from '../../../lib/libraryServiceAuth';

// Coach OS's client page (through its /api/client-habits proxy): read and
// change which habit prompts a client gets, and on which weekdays (#409).
// Service identity only.
const authorized = (locals: App.Locals) => isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB);
const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });
const notRegistered = () => json({ error: 'Client is not in the client registry' }, { status: 404 });

// Answers with every habit's weekdays (0 is Sunday); an empty list is off.
export const GET: APIRoute = async ({ locals, url }) => {
  if (!authorized(locals)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = url.searchParams.get('email')?.trim().toLowerCase();
  if (!email) return json({ error: 'Missing email' }, { status: 400 });
  const habits = await habitSettings(env.DB, email);
  return habits ? json(habits) : notRegistered();
};

// Body: `{ habit, weekdays }`, one habit at a time; no weekdays turns it off.
export const POST: APIRoute = async ({ locals, url, request }) => {
  if (!authorized(locals)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = url.searchParams.get('email')?.trim().toLowerCase();
  if (!email) return json({ error: 'Missing email' }, { status: 400 });
  const parsed = habitChangeSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) return json({ error: 'A habit change needs a habit from the menu and weekdays from 0 (Sunday) to 6' }, { status: 400 });
  const habits = await setHabit(env.DB, email, parsed.data);
  return habits ? json(habits) : notRegistered();
};
