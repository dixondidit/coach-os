import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';

// Habit prompts (#409): a fixed menu the coach turns on per client in Coach OS,
// each on a set of the client's local weekdays. The lock-screen text and the
// page each prompt opens are preset here, so nothing the coach types reaches a
// lock screen. The reminder cron (`workoutReminders.ts`) asks `dueHabit` for
// the habit due on a client's day; Coach OS reads and writes the cadences
// through `habitSettings` / `setHabit` behind `/api/admin/habits`.

/**
 * The menu, in the order Coach OS lists it. `title` is the lock-screen text,
 * `url` the dashboard page the notification opens, and `days` the cadence a
 * habit starts with when the coach turns it on (0 is Sunday); empty means he
 * picks the days himself.
 */
export const HABITS = {
  cars: { label: 'Daily CARs', title: 'Time for your CARs', url: '/dashboard/guides/cars', opens: 'the CARs guide', days: [0, 1, 2, 3, 4, 5, 6] },
  // `compose` opens the messages page on a new message to Coach, with the box focused.
  'check-in': { label: 'Weekly check-in', title: 'How did this week go?', url: '/dashboard/messages?compose=1', opens: 'a new message to you', days: [0] },
  'pails-rails': { label: 'PAILs/RAILs', title: 'Mobility time', url: '/dashboard/guides/pails-rails', opens: 'the PAILs/RAILs guide', days: [] },
  squat: { label: 'Squat practice', title: 'Squat practice today', url: '/dashboard/guides/squat', opens: 'the squat guide', days: [] },
} as const;

export type Habit = keyof typeof HABITS;
export const HABIT_KEYS = Object.keys(HABITS) as Habit[];

/** Each habit's cadence as weekdays, 0 (Sunday) to 6; an empty list is off. */
export type HabitCadences = Record<Habit, number[]>;

/** Body of a Coach OS change: one habit's new weekdays, where an empty list turns it off. */
export const habitChangeSchema = z.object({
  habit: z.enum(HABIT_KEYS),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7),
}).strict();
export type HabitChange = z.infer<typeof habitChangeSchema>;

const toMask = (weekdays: readonly number[]) => weekdays.reduce((mask, day) => mask | (1 << day), 0);
const fromMask = (mask: number) => [0, 1, 2, 3, 4, 5, 6].filter((day) => mask & (1 << day));

/** The weekday of a `YYYY-MM-DD` local date, 0 (Sunday) to 6. */
export const weekdayOf = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();

/**
 * The one habit due on the client's local `date`, or null. When several are
 * due, the one on the fewest weekdays wins, so a weekly check-in is never
 * crowded out by a daily habit; a tie goes to the menu order.
 */
export async function dueHabit(db: D1Database, email: string, date: string): Promise<Habit | null> {
  const { results } = await db.prepare('SELECT habit, weekdays FROM client_habits WHERE client_email = ? AND (weekdays & ?) != 0')
    .bind(email, 1 << weekdayOf(date)).all<{ habit: Habit; weekdays: number }>();
  const due = results.filter((row) => row.habit in HABITS).sort((a, b) =>
    fromMask(a.weekdays).length - fromMask(b.weekdays).length || HABIT_KEYS.indexOf(a.habit) - HABIT_KEYS.indexOf(b.habit));
  return due[0]?.habit ?? null;
}

/** Every habit's cadence for the Coach OS client page; null when the client has no registry row. */
export async function habitSettings(db: D1Database, email: string): Promise<HabitCadences | null> {
  const key = email.trim().toLowerCase();
  const registered = await db.prepare('SELECT 1 AS found FROM clients WHERE lower(email) = ?').bind(key).first();
  if (!registered) return null;
  const { results } = await db.prepare('SELECT habit, weekdays FROM client_habits WHERE client_email = ?').bind(key).all<{ habit: Habit; weekdays: number }>();
  const cadences = Object.fromEntries(HABIT_KEYS.map((habit) => [habit, [] as number[]])) as HabitCadences;
  for (const row of results) if (row.habit in HABITS) cadences[row.habit] = fromMask(row.weekdays);
  return cadences;
}

/** Saves one habit's cadence, or turns it off with no weekdays; null when the client has no registry row. */
export async function setHabit(db: D1Database, email: string, change: HabitChange, now = Date.now()) {
  const key = email.trim().toLowerCase();
  const registered = await db.prepare('SELECT 1 AS found FROM clients WHERE lower(email) = ?').bind(key).first();
  if (!registered) return null;
  const mask = toMask(change.weekdays);
  if (mask) {
    await db.prepare(`INSERT INTO client_habits (client_email, habit, weekdays, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (client_email, habit) DO UPDATE SET weekdays = excluded.weekdays, updated_at = excluded.updated_at`)
      .bind(key, change.habit, mask, now).run();
  } else {
    await db.prepare('DELETE FROM client_habits WHERE client_email = ? AND habit = ?').bind(key, change.habit).run();
  }
  return habitSettings(db, key);
}
