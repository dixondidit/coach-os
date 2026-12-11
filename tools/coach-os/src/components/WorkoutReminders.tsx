import { useEffect, useState } from 'react';
import { HABITS } from '../../../../src/lib/habitPrompts';
import type { ReminderLogEntry } from '../../../../src/lib/workoutReminders';
import { coachTimeZone } from '../lib/dateKeys';

type Choices = { workoutReminders: boolean; reminderHour: number; emailFallback: boolean; habitualTicker: boolean; quietDays: number };
type Settings = Choices & { mutedByClient: boolean; timeZone: string | null; devices: number; recent: ReminderLogEntry[] };
type State =
  | { phase: 'loading' | 'failed'; settings: null; message: string }
  | { phase: 'ready' | 'saving'; settings: Settings; message: string };

// The send hours the Worker accepts, 5 am to 8 pm. Each window closes four hours
// later, as REMINDER_WINDOW_HOURS in src/lib/workoutReminders.ts (kept out of
// this bundle, which would pull in the Worker's push code).
const HOURS = Array.from({ length: 16 }, (_, index) => index + 5);
const WINDOW_HOURS = 4;
const hourLabel = (hour: number) => `${hour % 12 || 12}:00 ${hour % 24 < 12 ? 'am' : 'pm'}`;
const QUIET_DAYS = Array.from({ length: 13 }, (_, index) => index + 2);

const OUTCOME: Record<'sent' | 'unknown' | 'refused', string> = {
  sent: 'Sent',
  unknown: 'Unknown: a device did not answer, so it may have arrived',
  refused: 'Refused by every device',
};

const EMAIL_OUTCOME: Record<'sent' | 'unknown' | 'refused', string> = {
  sent: 'Emailed',
  unknown: 'Email unknown: Resend did not answer, so it may have gone out',
  refused: 'Email refused by Resend',
};

/** The log's name for a reminder kind: the workout, the quiet nudge (#410), a habit prompt's menu label (#409), or the raw kind. */
function kindText(kind: string) {
  if (kind === 'workout') return 'Workout today';
  if (kind === 'quiet') return 'Quiet nudge';
  return kind in HABITS ? HABITS[kind as keyof typeof HABITS].label : kind;
}

function outcomeText(entry: ReminderLogEntry) {
  if (entry.channel === 'email') return EMAIL_OUTCOME[entry.outcome ?? 'unknown'];
  if (entry.outcome === 'sent') return `${OUTCOME.sent} to ${entry.sent} ${entry.sent === 1 ? 'device' : 'devices'}`;
  return OUTCOME[entry.outcome ?? 'unknown'];
}

/**
 * Scheduled reminders (#406, #410). Saved straight to production on each
 * change, apart from the client form's Save, like Always notify by email.
 * Workout-day reminders send "Your workout for today is up" on days with a
 * workout dated that day, unless they already ticked or logged some of it.
 * Marking a habitual ticker sends "Your next workout is up" once they go the
 * chosen number of days without a tick or logged set, once per quiet stretch.
 * Both go out in the four hours from the send hour in the client's zone, at most
 * one a day, unless the client muted reminders on their dashboard (#407),
 * which shows as "Muted by client". With email fallback on, a client with no
 * device gets the workout reminder by email instead (#408). Lists the last
 * five reminders, the channel and what each device answered.
 */
export default function WorkoutReminders({ email, clientName }: { email: string; clientName: string }) {
  const [state, setState] = useState<State>({ phase: 'loading', settings: null, message: '' });
  const endpoint = `/api/client-reminders?email=${encodeURIComponent(email)}`;

  useEffect(() => {
    let current = true;
    setState({ phase: 'loading', settings: null, message: '' });
    void fetch(endpoint)
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || 'Reminder settings could not be loaded.');
        if (current) setState({ phase: 'ready', settings: payload as Settings, message: '' });
      })
      .catch((failure) => { if (current) setState({ phase: 'failed', settings: null, message: (failure as Error).message }); });
    return () => { current = false; };
  }, [endpoint]);

  async function change(update: Partial<Choices>) {
    if (!state.settings) return;
    const previous = state.settings;
    const { workoutReminders, reminderHour, emailFallback, habitualTicker, quietDays } = { ...previous, ...update };
    const next = { workoutReminders, reminderHour, emailFallback, habitualTicker, quietDays };
    setState({ phase: 'saving', settings: { ...previous, ...next }, message: '' });
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(next) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Reminder settings could not be saved.');
      setState({ phase: 'ready', settings: payload as Settings, message: 'Saved.' });
    } catch (failure) {
      setState({ phase: 'ready', settings: previous, message: `Not saved. ${(failure as Error).message}` });
    }
  }

  const settings = state.settings;
  return (
    <div className="rounded-lg border border-gray-200 p-4">
      <label className="flex items-start gap-3">
        <input
          type="checkbox"
          className="mt-1"
          checked={settings?.workoutReminders ?? false}
          disabled={state.phase !== 'ready'}
          onChange={(event) => void change({ workoutReminders: event.target.checked })}
        />
        <span>
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-bold text-gray-900">Workout-day reminders</span>
            {settings?.mutedByClient && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800">Muted by client</span>}
          </span>
          <span className="block text-xs text-gray-500">On days with a workout dated that day, {clientName}'s devices get "Your workout for today is up", unless they already ticked or logged some of it. Saves as soon as you change it.</span>
        </span>
      </label>
      {settings && (
        <div className="mt-3 space-y-2 pl-7 text-xs text-gray-600">
          <label className="flex flex-wrap items-center gap-2">
            <span>Send from</span>
            <select
              aria-label="Reminder send hour"
              value={settings.reminderHour}
              disabled={state.phase !== 'ready'}
              onChange={(event) => void change({ reminderHour: Number(event.target.value) })}
              className="rounded border border-gray-300 px-2 py-1 text-xs"
            >
              {HOURS.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
            </select>
            <span>to {hourLabel(settings.reminderHour + WINDOW_HOURS)}, {settings.timeZone ? `${settings.timeZone} time` : `${coachTimeZone()} time (their dashboard has not reported a zone yet)`}.</span>
          </label>
          {settings.mutedByClient && <p className="font-bold text-amber-800">{clientName} muted reminders on their dashboard, so nothing will send until they turn them back on. Messages and plan updates still notify them.</p>}
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={settings.emailFallback}
              disabled={state.phase !== 'ready'}
              onChange={(event) => void change({ emailFallback: event.target.checked })}
            />
            <span>Email it when no device has notifications on. Never sent both ways.</span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={settings.habitualTicker}
              disabled={state.phase !== 'ready'}
              onChange={(event) => void change({ habitualTicker: event.target.checked })}
            />
            <span>
              <span className="font-bold text-gray-900">Habitual ticker</span>
              {' '}gets "Your next workout is up" once after going quiet, then not again until they tick or log something. Only on a day with no workout-day reminder or habit prompt, and only by push. Mark only clients who usually tick: unticked is not skipped.
            </span>
          </label>
          <label className="flex flex-wrap items-center gap-2 pl-5">
            <span>Quiet after</span>
            <select
              aria-label="Quiet days"
              value={settings.quietDays}
              disabled={state.phase !== 'ready'}
              onChange={(event) => void change({ quietDays: Number(event.target.value) })}
              className="rounded border border-gray-300 px-2 py-1 text-xs"
            >
              {QUIET_DAYS.map((days) => <option key={days} value={days}>{days} days</option>)}
            </select>
            <span>since their last tick or logged set.</span>
          </label>
          {settings.devices === 0 && (
            <p className="font-bold text-amber-800">
              {settings.emailFallback ? 'No device has notifications on, so reminders go by email.' : 'No device has notifications on, so nothing will send.'}
            </p>
          )}
          {settings.recent.length > 0 && (
            <div>
              <p className="font-bold text-gray-900">Last reminders, in their time</p>
              <ul className="mt-1 space-y-0.5">
                {settings.recent.map((entry) => (
                  <li key={entry.localDate}>
                    <span className="font-medium text-gray-900">{entry.localDate}</span>
                    {` · ${kindText(entry.kind)} · ${entry.channel === 'email' ? 'Email' : 'Push'} · `}
                    {new Date(entry.claimedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: settings.timeZone ?? coachTimeZone() })}
                    {' · '}{outcomeText(entry)}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {state.phase === 'loading' && <p role="status" className="mt-2 text-xs text-gray-400">Loading…</p>}
      {state.phase === 'failed' && <p role="alert" className="mt-2 text-xs font-bold text-red-700">{state.message}</p>}
      {state.phase === 'ready' && state.message && <p role="status" className="mt-2 text-xs text-gray-500">{state.message}</p>}
    </div>
  );
}
