export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { isLibraryServiceIdentity } from '../../../lib/libraryServiceAuth';
import { reminderSettings, reminderSettingsSchema, setReminderSettings } from '../../../lib/workoutReminders';

// Coach OS's client page (through its /api/client-reminders proxy): read and
// change a client's reminder settings (workout-day switch, send hour, email
// fallback flag, habitual-ticker mark and quiet days), with the last few
// reminders sent (#406, #408, #410). Service identity only.
const authorized = (locals: App.Locals) => isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB);
const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });
const notRegistered = () => json({ error: 'Client is not in the client registry' }, { status: 404 });

export const GET: APIRoute = async ({ locals, url }) => {
  if (!authorized(locals)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = url.searchParams.get('email')?.trim().toLowerCase();
  if (!email) return json({ error: 'Missing email' }, { status: 400 });
  const settings = await reminderSettings(env.DB, email);
  return settings ? json(settings) : notRegistered();
};

// Body: `{ workoutReminders, reminderHour, emailFallback?, habitualTicker?, quietDays? }`; answers with the saved settings.
export const POST: APIRoute = async ({ locals, url, request }) => {
  if (!authorized(locals)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = url.searchParams.get('email')?.trim().toLowerCase();
  if (!email) return json({ error: 'Missing email' }, { status: 400 });
  const parsed = reminderSettingsSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) return json({ error: 'Reminders need an on/off switch, a send hour from 5 to 20, quiet days from 2 to 14 and optional flags' }, { status: 400 });
  const settings = await setReminderSettings(env.DB, email, parsed.data);
  return settings ? json(settings) : notRegistered();
};
