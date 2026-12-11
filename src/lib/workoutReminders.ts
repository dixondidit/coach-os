import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import { clientTimeZone, localClock } from './clientTime';
import { DEFAULT_COACH_BRANDING } from './coachBranding';
import { clientRef, logEvent } from './logEvent';
import { dueHabit, type Habit } from './habitPrompts';
import { prescriptionLeaves, type ProgramDay } from './programGroups';
import { pushPayload, sendPushNotice, vapidKeys, type PushOutcome } from './pushNotifications';
import { resolveTenantConfig } from './tenantConfig';

// Scheduled client reminders (#406, ADR 0051). The Worker cron calls
// `runScheduledReminders` at the top of every UTC hour. For each client the coach
// switched on, it reads the clock in the client's zone and sends at most one
// reminder that day, inside their send window, picked by `chooseReminder` in priority order:
// 1. workout: "Your workout for today is up", if the plan has a workout dated
//    today and nothing of it is ticked or logged yet (#406);
// 2. a habit prompt due that day (#409, `habitPrompts.ts`);
// 3. quiet: "Your next workout is up", for a client the coach marked as a
//    habitual ticker who has gone their quiet days without a tick or a logged
//    value, once per quiet stretch (#410).
// A client with a push device gets a push; one the coach flagged for email
// fallback with no device gets the workout reminder by email instead (#408),
// and no habit prompts or quiet nudges. Coach OS reads and writes the
// switches through `reminderSettings` / `setReminderSettings`.

/** The send window lasts four hours from the client's send hour, in their zone: 07:00 to 11:00, or 17:00 to 21:00. */
export const REMINDER_WINDOW_HOURS = 4;

/**
 * The coach's per-client settings. The send hour opens the window for every kind.
 * The habitual-ticker mark and its quiet days are optional, so a Coach OS
 * released before #410 can still save the other two.
 */
export const reminderSettingsSchema = z.object({
  workoutReminders: z.boolean(),
  reminderHour: z.number().int().min(5).max(20),
  // Optional so a Coach OS release older than #408 or #410 can still save the switch.
  emailFallback: z.boolean().optional(),
  habitualTicker: z.boolean().optional(),
  quietDays: z.number().int().min(2).max(14).optional(),
}).strict();
export type ReminderSettingsInput = z.infer<typeof reminderSettingsSchema>;

/** What a reminder announces; also its `client_reminders.kind` and push notice. */
export type ReminderKind = 'workout' | Habit | 'quiet';

/** Sends the `kind` reminder to every device of one client, expiring at `ttlSeconds`. */
export type SendReminder = (email: string, ttlSeconds: number, kind: ReminderKind) => Promise<PushOutcome>;

/** Emails the reminder for local day `localDate`, answering with the same counts as a push. */
export type SendEmailReminder = (email: string, localDate: string) => Promise<PushOutcome>;

/** How a day's reminder went out. A day has one channel, never both. */
export type ReminderChannel = 'push' | 'email';

/** Why a run did or did not send to one client. */
export type ReminderResult =
  | 'outside-window' | 'nothing-due' | 'done' | 'already-reminded'
  | 'sent' | 'unknown' | 'refused' | 'error';

/**
 * What competes for a client's one reminder on their local day:
 * - `workout`: `off` when the coach has workout reminders off for them, `none`
 *   without a workout dated today, `started` once something of it is ticked
 *   or logged, otherwise `due`;
 * - `habit`: the habit prompt due today, if any;
 * - `quiet`: true when a habitual ticker is past their quiet days and not yet
 *   nudged this stretch (#410).
 */
export type ReminderFacts = { workout: 'off' | 'none' | 'started' | 'due'; habit: Habit | null; quiet: boolean };

/**
 * The one reminder to send today, by priority: workout today, then a habit,
 * then the quiet nudge. A workout dated today, with workout reminders on, owns
 * the day even once started, so nothing else goes out beside it. With workout
 * reminders off, a dated day means nothing for that client and the habit or
 * nudge still goes out.
 */
export function chooseReminder(facts: ReminderFacts): { send: ReminderKind } | { skip: 'done' | 'nothing-due' } {
  if (facts.workout === 'due') return { send: 'workout' };
  if (facts.workout === 'started') return { skip: 'done' };
  if (facts.habit) return { send: facts.habit };
  if (facts.quiet) return { send: 'quiet' };
  return { skip: 'nothing-due' };
}

type Candidate = {
  email: string; time_zone: string | null; reminder_hour: number; workout_reminders: number;
  habitual_ticker: number; quiet_days: number; devices: number;
};

/**
 * One cron run. Candidates are active clients with workout reminders on, a
 * habit prompt enabled or the habitual-ticker mark (#410), who have not muted
 * reminders themselves (#407), and with at least one push device, plus, when
 * `sendEmail` is given, those with workout reminders on and flagged for email
 * fallback (#408). Each one is checked in their own zone, and the day's
 * `client_reminders` row is claimed before anything is sent, so overlapping
 * or repeated runs send at most one reminder per client per local day, by one
 * channel: push when the client has a device, otherwise email. A failure for
 * one client is logged and the run moves on.
 */
export async function runWorkoutReminders(
  db: D1Database,
  now: Date,
  send: SendReminder,
  sendEmail?: SendEmailReminder,
  defaultTimeZone?: string,
) {
  const { results } = await db.prepare(`SELECT lower(c.email) AS email, c.time_zone, c.reminder_hour, c.workout_reminders,
      c.habitual_ticker, c.quiet_days,
      (SELECT COUNT(*) FROM push_subscriptions s WHERE s.client_email = lower(c.email)) AS devices
    FROM clients c WHERE c.reminders_muted = 0 AND c.status = 'active'
      AND (c.workout_reminders = 1 OR c.habitual_ticker = 1
        OR EXISTS (SELECT 1 FROM client_habits h WHERE h.client_email = lower(c.email)))
      AND (EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.client_email = lower(c.email))
        OR (c.workout_reminders = 1 AND c.reminder_email_fallback = 1 AND ?))`).bind(sendEmail ? 1 : 0).all<Candidate>();
  const outcomes = new Map<string, ReminderResult>();
  for (const client of results) {
    try { outcomes.set(client.email, await remindClient(db, client, now, send, sendEmail, defaultTimeZone)); }
    catch (error) {
      logEvent('reminders.client-failed', { client: await clientRef(client.email) }, error);
      outcomes.set(client.email, 'error');
    }
  }
  return outcomes;
}

async function remindClient(
  db: D1Database,
  client: Candidate,
  now: Date,
  send: SendReminder,
  sendEmail?: SendEmailReminder,
  defaultTimeZone?: string,
): Promise<ReminderResult> {
  const clock = localClock(now, clientTimeZone(client.time_zone, defaultTimeZone));
  if (clock.hour < client.reminder_hour || clock.hour >= client.reminder_hour + REMINDER_WINDOW_HOURS) return 'outside-window';
  // Habit prompts and quiet nudges go by push only (#409, #410): a client
  // reached by email gets only the workout reminder.
  const byEmail = client.devices === 0 ? sendEmail : undefined;
  const choice = chooseReminder({
    workout: !client.workout_reminders ? 'off'
      : !await hasWorkoutOn(db, client.email, clock.date) ? 'none'
      : await workoutStarted(db, client.email, clock.date) ? 'started' : 'due',
    habit: byEmail ? null : await dueHabit(db, client.email, clock.date),
    quiet: !byEmail && Boolean(client.habitual_ticker) && await quietPast(db, client, clock.date, defaultTimeZone),
  });
  if ('skip' in choice) return choice.skip;
  if (!await claimDay(db, client.email, clock.date, choice.send, now, byEmail ? 'email' : 'push')) return 'already-reminded';
  const outcome = byEmail ? await byEmail(client.email, clock.date) : await send(client.email, clock.secondsToMidnight, choice.send);
  const result = outcome.sent ? 'sent' : outcome.unknown ? 'unknown' : 'refused';
  await db.prepare(`UPDATE client_reminders SET outcome = ?, sent = ?, refused = ?, unknown = ?, finished_at = ?
    WHERE client_email = ? AND local_date = ?`)
    .bind(result, outcome.sent, outcome.refused + outcome.pruned, outcome.unknown, now.getTime(), client.email, clock.date)
    .run();
  return result;
}

/**
 * True when a habitual ticker has gone `quiet_days` local days since their
 * last tick or logged value (last active Monday with 3 quiet days: due
 * Thursday) and has not been nudged since. A nudge that every device refused
 * did not arrive, so it does not count. A client who never ticked has no
 * stretch to measure and is never nudged. Unticks and cleared sets are rows
 * too, so only a ticked mark or a set with a value is activity.
 */
async function quietPast(db: D1Database, client: Candidate, today: string, defaultTimeZone?: string) {
  const row = await db.prepare(`SELECT max(changed_at) AS last_active FROM (
      SELECT changed_at FROM workout_checks WHERE client_email = ?1 AND checked = 1
      UNION ALL SELECT changed_at FROM logged_sets WHERE client_email = ?1
        AND (weight_lb IS NOT NULL OR reps IS NOT NULL OR hold_seconds IS NOT NULL OR level IS NOT NULL))`)
    .bind(client.email).first<{ last_active: string | null }>();
  if (!row?.last_active) return false;
  const lastActive = Date.parse(row.last_active);
  const lastDate = localClock(new Date(lastActive), clientTimeZone(client.time_zone, defaultTimeZone)).date;
  if (daysBetween(lastDate, today) < client.quiet_days) return false;
  const nudged = await db.prepare(`SELECT 1 FROM client_reminders WHERE client_email = ? AND kind = 'quiet'
      AND claimed_at > ? AND outcome IS NOT 'refused'`).bind(client.email, lastActive).first();
  return !nudged;
}

/** Whole calendar days from one `YYYY-MM-DD` to another. */
const daysBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

/** A plan day dated `date` with at least one exercise; a titled day with nothing in it is not a workout. */
async function hasWorkoutOn(db: D1Database, email: string, date: string) {
  const { results } = await db.prepare(`SELECT day.value AS day FROM client_plans p, json_each(p.data, '$.trainingPlan') AS day
    WHERE lower(p.email) = ? AND json_extract(day.value, '$.date') = ?`).bind(email, date).all<{ day: string }>();
  return results.some((row) => prescriptionLeaves(JSON.parse(row.day) as ProgramDay).length > 0);
}

/**
 * True once the client ticked anything or logged a value that day. An untick
 * stays as a `checked = 0` row and a cleared set as a row of nulls, so a bare
 * row is not evidence of work.
 */
async function workoutStarted(db: D1Database, email: string, date: string) {
  const row = await db.prepare(`SELECT
      EXISTS (SELECT 1 FROM workout_checks WHERE client_email = ?1 AND workout_date = ?2 AND checked = 1)
      OR EXISTS (SELECT 1 FROM logged_sets WHERE client_email = ?1 AND workout_date = ?2
        AND (weight_lb IS NOT NULL OR reps IS NOT NULL OR hold_seconds IS NOT NULL OR level IS NOT NULL)) AS started`)
    .bind(email, date).first<{ started: number }>();
  return Boolean(row?.started);
}

/**
 * Takes the client's one reminder for `date`, of any kind. Wins when no row exists, or when
 * the last attempt was refused by every device (nothing arrived, so a later
 * hour may retry). A sent, unknown or still-running attempt keeps the day:
 * missing a reminder is better than sending two.
 */
async function claimDay(db: D1Database, email: string, date: string, kind: ReminderKind, now: Date, channel: ReminderChannel) {
  const result = await db.prepare(`INSERT INTO client_reminders (client_email, local_date, kind, claimed_at, channel) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (client_email, local_date) DO UPDATE SET kind = excluded.kind, claimed_at = excluded.claimed_at, channel = excluded.channel,
      outcome = NULL, sent = 0, refused = 0, unknown = 0, finished_at = NULL
    WHERE client_reminders.outcome = 'refused'`).bind(email, date, kind, now.getTime(), channel).run();
  return result.meta.changes === 1;
}

/**
 * Emails the workout reminder through Resend, with the push's wording as the
 * subject. The idempotency key is the client's local day, so a retried send
 * cannot arrive twice. Resend's answer maps onto the push counts: accepted is
 * sent, an error status is refused (a later hour may retry), and a timeout or
 * network error is unknown (it may have gone out, so the day is kept).
 */
export async function sendReminderEmail(
  apiKey: string,
  email: string,
  localDate: string,
  send: typeof fetch = fetch,
  emailOptions?: { from?: string; publicOrigin?: string; coachName?: string },
): Promise<PushOutcome> {
  const { title, url } = pushPayload('workout', emailOptions?.coachName ?? DEFAULT_COACH_BRANDING.coachName);
  const outcome = { sent: 0, pruned: 0, refused: 0, unknown: 0 };
  const from = emailOptions?.from?.trim();
  if (!from) return { ...outcome, refused: 1 };
  const origin = emailOptions?.publicOrigin?.trim().replace(/\/+$/, '');
  const dashboardTarget = origin ? `${origin}${url}` : 'your dashboard';
  const installTarget = origin ? `${origin}/dashboard/guides/install` : 'your dashboard install guide';
  try {
    const response = await send('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `workout-reminder/${email}/${localDate}` },
      body: JSON.stringify({
        from,
        to: [email],
        subject: title,
        text: `${title}. Open your dashboard to see it: ${dashboardTarget}\n\n`
          + 'This comes by email because no device of yours has dashboard notifications on. '
          + `To get it as a notification instead, or to stop workout reminders: ${installTarget}`,
      }),
    });
    await response.body?.cancel().catch(() => undefined);
    return { ...outcome, ...(response.ok ? { sent: 1 } : { refused: 1 }) };
  } catch {
    return { ...outcome, unknown: 1 };
  }
}

/** Resend Free allows 100 emails a day across the whole site; reminders warn once they use half. */
export const REMINDER_EMAIL_WARNING = 50;

/** Reminder emails that went out, or may have, in the 24 hours before `now`. */
export async function reminderEmailsInLastDay(db: D1Database, now: Date) {
  const row = await db.prepare(`SELECT COUNT(*) AS emails FROM client_reminders
    WHERE channel = 'email' AND outcome IN ('sent', 'unknown') AND claimed_at > ?`).bind(now.getTime() - 24 * 3600 * 1000).first<{ emails: number }>();
  return row?.emails ?? 0;
}

type ScheduledEnv = {
  DB: D1Database;
  REMINDERS_ENABLED?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  RESEND_API_KEY?: string;
};

/**
 * The Worker's `scheduled` handler body. `REMINDERS_ENABLED` other than
 * "true" is the kill switch: nothing is read or sent. Without VAPID keys
 * there is nothing to send with. Without a Resend key (or `EMAIL_FROM`), flagged clients with
 * no device get nothing. Logs counts, never addresses, and warns when
 * reminder emails near Resend's shared daily cap.
 */
export async function runScheduledReminders(env: ScheduledEnv, now: Date) {
  if (env.REMINDERS_ENABLED !== 'true') return logEvent('reminders.skipped', { level: 'info', reason: 'REMINDERS_ENABLED is not "true"' });
  const vapid = vapidKeys(env);
  if (!vapid) return logEvent('reminders.skipped', { level: 'info', reason: 'no VAPID keys' });
  const tenant = resolveTenantConfig(env as unknown as Record<string, unknown>);
  const apiKey = env.RESEND_API_KEY;
  const sendEmail: SendEmailReminder | undefined = apiKey && tenant.emailFrom
    ? (email, localDate) => sendReminderEmail(apiKey, email, localDate, fetch, {
        from: tenant.emailFrom,
        publicOrigin: tenant.branding.publicOrigin,
        coachName: tenant.branding.coachName,
      })
    : undefined;
  const outcomes = await runWorkoutReminders(
    env.DB,
    now,
    (email, ttlSeconds, kind) => sendPushNotice(env.DB, email, kind, {
      vapid,
      ttlSeconds,
      coachName: tenant.branding.coachName,
      vapidSubject: tenant.vapidSubject,
    }),
    sendEmail,
    tenant.defaultTimeZone,
  );
  const tally: Partial<Record<ReminderResult, number>> = {};
  for (const result of outcomes.values()) tally[result] = (tally[result] ?? 0) + 1;
  logEvent('reminders.run', { level: 'info', clients: outcomes.size, ...tally });
  const emails = await reminderEmailsInLastDay(env.DB, now);
  if (emails >= REMINDER_EMAIL_WARNING) {
    // Resend Free allows 100 emails a day for all site email, not just reminders.
    logEvent('reminders.email-cap-near', { level: 'warn', emailsLastDay: emails, dailyCap: 100 });
  }
}

export type ReminderLogEntry = {
  localDate: string; kind: string; channel: ReminderChannel; claimedAt: number; outcome: 'sent' | 'unknown' | 'refused' | null;
  sent: number; refused: number; unknown: number;
};

/**
 * What the Coach OS client page shows: the switch, the send hour, whether the
 * client muted reminders on their dashboard (#407), the email fallback flag,
 * the habitual-ticker mark and its quiet days (#410), the zone the dashboard
 * last reported (null: none yet, read as America/Chicago), how many devices
 * have notifications on, and the last five reminders with the channel each
 * went out by.
 * Null when the client has no registry row, where the settings live.
 */
export async function reminderSettings(db: D1Database, email: string) {
  const key = email.trim().toLowerCase();
  const row = await db.prepare(`SELECT workout_reminders, reminder_hour, reminders_muted, reminder_email_fallback,
      habitual_ticker, quiet_days, time_zone,
      (SELECT COUNT(*) FROM push_subscriptions WHERE client_email = ?1) AS devices
    FROM clients WHERE lower(email) = ?1`).bind(key)
    .first<{
      workout_reminders: number; reminder_hour: number; reminders_muted: number; reminder_email_fallback: number;
      habitual_ticker: number; quiet_days: number; time_zone: string | null; devices: number;
    }>();
  if (!row) return null;
  const { results } = await db.prepare(`SELECT local_date AS localDate, kind, channel, claimed_at AS claimedAt, outcome, sent, refused, unknown
    FROM client_reminders WHERE client_email = ? ORDER BY local_date DESC LIMIT 5`).bind(key).all<ReminderLogEntry>();
  return {
    workoutReminders: Boolean(row.workout_reminders),
    reminderHour: row.reminder_hour,
    mutedByClient: Boolean(row.reminders_muted),
    emailFallback: Boolean(row.reminder_email_fallback),
    habitualTicker: Boolean(row.habitual_ticker),
    quietDays: row.quiet_days,
    timeZone: row.time_zone,
    devices: row.devices,
    recent: results,
  };
}

/** Saves the coach's settings, keeping any optional one left out; null when the client has no registry row. */
export async function setReminderSettings(db: D1Database, email: string, input: ReminderSettingsInput) {
  const key = email.trim().toLowerCase();
  const flag = (value: boolean | undefined) => value === undefined ? null : value ? 1 : 0;
  const result = await db.prepare(`UPDATE clients SET workout_reminders = ?, reminder_hour = ?,
      reminder_email_fallback = coalesce(?, reminder_email_fallback), habitual_ticker = coalesce(?, habitual_ticker),
      quiet_days = coalesce(?, quiet_days), updated_at = unixepoch() WHERE lower(email) = ?`)
    .bind(input.workoutReminders ? 1 : 0, input.reminderHour, flag(input.emailFallback), flag(input.habitualTicker),
      input.quietDays ?? null, key).run();
  return result.meta.changes ? reminderSettings(db, key) : null;
}

/**
 * Stores the zone the client's dashboard reports, so the cron reads "today"
 * the way their browser does. Only a change is written.
 */
export async function recordClientTimeZone(db: D1Database, email: string, zone: string) {
  await db.prepare('UPDATE clients SET time_zone = ? WHERE lower(email) = ? AND time_zone IS NOT ?')
    .bind(zone, email.trim().toLowerCase(), zone).run();
}
