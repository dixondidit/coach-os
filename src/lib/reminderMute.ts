import type { D1Database } from '@cloudflare/workers-types';
import { logEvent } from './logEvent';
import { z } from 'zod';
import { requireActiveClient } from './activeClient';
import { requireSameOrigin } from './sameOrigin';

// The client's "Remind me" toggle (#407). The coach's per-client settings (the
// workout switch `clients.workout_reminders`, #406, and habit prompts in
// `client_habits`, #409) decide whether a client gets scheduled reminders at
// all; the client can only mute them. Muting stops the reminder
// cron and nothing else: message, plan and recap pushes still arrive.
// `GET` and `POST /api/push/reminders` call `reminderMuteGet` / `reminderMutePost`.

export const reminderMuteSchema = z.object({ muted: z.boolean() }).strict();

/** What the dashboard shows: `offered` is whether the coach turned on any reminder for them, `muted` the client's own toggle. */
export type ReminderMute = { offered: boolean; muted: boolean };

/** The signed-in client's mute and whether the coach offers reminders; null without a registry row. */
export async function reminderMute(db: D1Database, email: string): Promise<ReminderMute | null> {
  const row = await db.prepare(`SELECT workout_reminders OR EXISTS (SELECT 1 FROM client_habits WHERE client_email = ?1) AS offered, reminders_muted
    FROM clients WHERE lower(email) = ?1`)
    .bind(email.trim().toLowerCase()).first<{ offered: number; reminders_muted: number }>();
  return row ? { offered: Boolean(row.offered), muted: Boolean(row.reminders_muted) } : null;
}

/** Saves the client's own toggle; null without a registry row. */
export async function setReminderMute(db: D1Database, email: string, muted: boolean) {
  const key = email.trim().toLowerCase();
  const result = await db.prepare('UPDATE clients SET reminders_muted = ?, updated_at = unixepoch() WHERE lower(email) = ?')
    .bind(muted ? 1 : 0, key).run();
  return result.meta.changes ? reminderMute(db, key) : null;
}

type RouteContext = {
  db: D1Database;
  locals: { user?: { email?: string; impersonating?: boolean } };
  request: Request;
  url: URL;
};

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });
// A client with a plan but no registry row has no reminder settings: nothing is offered and nothing can be muted.
const unregistered: ReminderMute = { offered: false, muted: false };

/** GET /api/push/reminders: the signed-in, active client's own `ReminderMute`. */
export async function reminderMuteGet({ db, locals }: Pick<RouteContext, 'db' | 'locals'>) {
  const email = locals.user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  const inactive = await requireActiveClient(db, email);
  if (inactive) return inactive;
  try {
    return json(await reminderMute(db, email) ?? unregistered);
  } catch (error) {
    logEvent('reminder-mute.read-failed', { route: '/api/push/reminders', status: 500 }, error);
    return json({ error: 'Reminder settings could not be loaded' }, { status: 500 });
  }
}

/**
 * POST /api/push/reminders, body `{ muted }`: a signed-in, same-origin, active
 * client changes their own toggle, never while impersonating. Muting is
 * always allowed; unmuting only means something while the coach offers reminders,
 * and the cron checks his switch either way. Answers the saved `ReminderMute`.
 */
export async function reminderMutePost({ db, locals, request, url }: RouteContext) {
  const email = locals.user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  const forbidden = requireSameOrigin(request, url);
  if (forbidden) return forbidden;
  if (locals.user?.impersonating) return json({ error: 'impersonating' }, { status: 403 });
  const inactive = await requireActiveClient(db, email);
  if (inactive) return inactive;
  const parsed = reminderMuteSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) return json({ error: 'Invalid reminder setting' }, { status: 400 });
  try {
    const saved = await setReminderMute(db, email, parsed.data.muted);
    return saved ? json(saved) : json({ error: 'No reminder settings for this client' }, { status: 404 });
  } catch (error) {
    logEvent('reminder-mute.save-failed', { route: '/api/push/reminders', status: 500 }, error);
    return json({ error: 'Reminder setting could not be saved' }, { status: 500 });
  }
}
