import { useEffect, useState } from 'react';
import { HABIT_KEYS, HABITS, type Habit, type HabitCadences } from '../../../../src/lib/habitPrompts';

type State =
  | { phase: 'loading' | 'failed'; habits: null; message: string }
  | { phase: 'ready' | 'saving'; habits: HabitCadences; message: string };

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/**
 * Habit prompts (#409), below the workout-day reminders on the client form.
 * Each habit from the fixed menu is on when it has at least one weekday, and
 * each change saves straight to production. Turning on a habit with a default
 * cadence (CARs every day, the check-in on Sunday) saves that; the others wait
 * here, ticked, until the coach picks a day. The cron sends at most one reminder
 * a day, at the send hour above, and a workout reminder takes the day first.
 */
export default function HabitPrompts({ email, clientName }: { email: string; clientName: string }) {
  const [state, setState] = useState<State>({ phase: 'loading', habits: null, message: '' });
  // Ticked with no days picked yet; nothing is saved until a day is.
  const [picking, setPicking] = useState<Habit[]>([]);
  const endpoint = `/api/client-habits?email=${encodeURIComponent(email)}`;

  useEffect(() => {
    let current = true;
    setState({ phase: 'loading', habits: null, message: '' });
    setPicking([]);
    void fetch(endpoint)
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || 'Habit prompts could not be loaded.');
        if (current) setState({ phase: 'ready', habits: payload as HabitCadences, message: '' });
      })
      .catch((failure) => { if (current) setState({ phase: 'failed', habits: null, message: (failure as Error).message }); });
    return () => { current = false; };
  }, [endpoint]);

  async function save(habit: Habit, weekdays: number[]) {
    if (!state.habits) return;
    const previous = state.habits;
    setPicking((list) => list.filter((item) => item !== habit));
    setState({ phase: 'saving', habits: { ...previous, [habit]: weekdays }, message: '' });
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ habit, weekdays }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Habit prompts could not be saved.');
      setState({ phase: 'ready', habits: payload as HabitCadences, message: 'Saved.' });
    } catch (failure) {
      setState({ phase: 'ready', habits: previous, message: `Not saved. ${(failure as Error).message}` });
    }
  }

  function turn(habit: Habit, on: boolean) {
    const defaults = [...HABITS[habit].days];
    if (!on) {
      if (state.habits?.[habit].length) void save(habit, []);
      else setPicking((list) => list.filter((item) => item !== habit));
    } else if (defaults.length) void save(habit, defaults);
    else setPicking((list) => [...list, habit]);
  }

  const habits = state.habits;
  const busy = state.phase !== 'ready';
  return (
    <div className="rounded-lg border border-gray-200 p-4">
      <p className="text-sm font-bold text-gray-900">Habit prompts</p>
      <p className="text-xs text-gray-500">
        Preset lock-screen prompts for {clientName}, on the days you pick, at the send hour above. One reminder a day at most: a day with a dated workout gets the workout reminder instead when that is on. Saves as soon as you change it.
      </p>
      {habits && (
        <ul className="mt-3 space-y-3">
          {HABIT_KEYS.map((habit) => {
            const days = habits[habit];
            const on = days.length > 0 || picking.includes(habit);
            return (
              <li key={habit}>
                <label className="flex items-start gap-3">
                  <input type="checkbox" className="mt-1" checked={on} disabled={busy} onChange={(event) => turn(habit, event.target.checked)} />
                  <span>
                    <span className="block text-sm font-bold text-gray-900">{HABITS[habit].label}</span>
                    <span className="block text-xs text-gray-500">"{HABITS[habit].title}", opens {HABITS[habit].opens}</span>
                  </span>
                </label>
                {on && (
                  <div role="group" aria-label={`${HABITS[habit].label} days`} className="mt-2 flex flex-wrap items-center gap-1 pl-7">
                    {WEEKDAYS.map((name, day) => {
                      const pressed = days.includes(day);
                      return (
                        <button
                          key={name}
                          type="button"
                          aria-label={name}
                          aria-pressed={pressed}
                          disabled={busy}
                          onClick={() => void save(habit, pressed ? days.filter((item) => item !== day) : [...days, day].sort((a, b) => a - b))}
                          className={`w-9 rounded border px-1 py-1 text-xs font-bold ${pressed ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 text-gray-600'}`}
                        >
                          {name.slice(0, 3)}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      disabled={busy || days.length === 7}
                      onClick={() => void save(habit, EVERY_DAY)}
                      className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-600"
                    >
                      Every day
                    </button>
                    {days.length === 0 && <span className="text-xs font-bold text-amber-800">Pick the days to send it.</span>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {state.phase === 'loading' && <p role="status" className="mt-2 text-xs text-gray-400">Loading…</p>}
      {state.phase === 'failed' && <p role="alert" className="mt-2 text-xs font-bold text-red-700">{state.message}</p>}
      {state.phase === 'ready' && state.message && <p role="status" className="mt-2 text-xs text-gray-500">{state.message}</p>}
    </div>
  );
}
