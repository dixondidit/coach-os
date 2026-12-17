import { useEffect, useState } from 'react';
import type { CompletionLine, LoggedExercise } from '../lib/clientCompletion';

/**
 * Workout completion in the Client Cockpit's rail (#312, moved there by #461):
 * what the client ticked on each recent published workout, newest first, from
 * the local mirror. Shows the latest three, or the whole four-week window on
 * request. Renders nothing while loading, on an error, or when no published
 * workout falls in the window. A line calls `onOpenWorkout` with its date and
 * the completion as context; the Cockpit shows that day in its ledger.
 * A session the client logged numbers for (#330, ADR 0046) also shows a table
 * of prescribed against done under its bar: the latest such session open, the
 * older ones behind a "<k> logged" toggle. `compact` leaves those tables out,
 * for a narrow rail beside a ledger that already shows them.
 */

const COLLAPSED = 3;

type Props = { email: string; compact?: boolean; onOpenWorkout?: (date: string, context: string, label?: string) => void };

export const completionContext = (line: CompletionLine): string =>
  [line.summary, line.missing, line.orphans ? `Plan changed after start: ${line.orphans}` : null].filter(Boolean).join('\n');

const ARROW: Record<'up' | 'down' | 'both', string> = { up: '↑', down: '↓', both: '↕' };
const UNIT: Record<string, string> = { weight: 'lb', reps: 'reps', hold: 'hold' };

/** A list of sets that wraps between sets, never inside one ("30 × 10, 30 × 8"). */
function Sets({ text }: { text: string }) {
  const sets = text.split(', ');
  return <>{sets.map((set, index) => <span key={index} className="whitespace-nowrap">{set}{index < sets.length - 1 ? ', ' : ''}</span>)}</>;
}

/** Arrows after Done: up is green, down is amber, both ways is amber too. */
export function Directions({ direction }: { direction: LoggedExercise['direction'] }) {
  const entries = Object.entries(direction) as Array<[string, 'up' | 'down' | 'both']>;
  return <>{entries.map(([field, way]) => <span key={field} className={`ml-1.5 whitespace-nowrap text-xs font-semibold ${way === 'up' ? 'text-green-700' : 'text-amber-700'}`}>{ARROW[way]} {UNIT[field]}</span>)}</>;
}

function LoggedTable({ exercises }: { exercises: LoggedExercise[] }) {
  return <div className="overflow-x-auto px-4 pb-3">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">
          <th scope="col" className="py-1 pr-3 font-semibold">Exercise</th>
          <th scope="col" className="py-1 pr-3 font-semibold">Prescribed</th>
          <th scope="col" className="py-1 font-semibold">Done</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-100">
        {exercises.map((exercise, index) => <tr key={`${exercise.name}-${index}`} className="align-top">
          <td className="py-1.5 pr-3 font-medium text-gray-900">
            {exercise.name}
            {exercise.removed && <span className="ml-1.5 text-[10px] font-semibold uppercase tracking-wide text-amber-800">removed</span>}
          </td>
          <td className="py-1.5 pr-3 tabular-nums text-gray-600">{exercise.prescribed ? <Sets text={exercise.prescribed} /> : '—'}</td>
          <td className="py-1.5 tabular-nums text-gray-900">
            {exercise.status === 'logged' && <><Sets text={exercise.done} /><Directions direction={exercise.direction} /></>}
            {exercise.status === 'ticked' && <span className="text-gray-500">ticked, not logged</span>}
            {exercise.status === 'not-done' && <span className="text-gray-500">not done</span>}
          </td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}

export default function WorkoutCompletionCard({ email, compact = false, onOpenWorkout }: Props) {
  const [sessions, setSessions] = useState<CompletionLine[] | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [openLogs, setOpenLogs] = useState<Set<string>>(new Set());

  useEffect(() => {
    const controller = new AbortController();
    setSessions(null);
    setOpenLogs(new Set());
    fetch(`/api/client-completion?email=${encodeURIComponent(email)}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Workout completion request failed with ${response.status}`);
        const payload = await response.json() as { sessions?: CompletionLine[] };
        setSessions(Array.isArray(payload.sessions) ? payload.sessions : []);
      })
      .catch((error) => { if (!controller.signal.aborted) { console.error(error); setSessions([]); } });
    return () => controller.abort();
  }, [email]);

  if (!sessions?.length) return null;
  const shown = expanded ? sessions : sessions.slice(0, COLLAPSED);
  const loggedCount = (line: CompletionLine) => (line.logged ?? []).filter((exercise) => exercise.status === 'logged').length;
  // Sessions arrive newest first, so the first one with logged values is the most recent.
  const latestLogged = sessions.find((line) => (line.logged ?? []).length > 0)?.date;
  const toggleLog = (date: string) => setOpenLogs((current) => {
    const next = new Set(current);
    if (!next.delete(date)) next.add(date);
    return next;
  });

  return <section aria-labelledby="workout-completion-heading" className="mb-4 rounded-lg border border-gray-200 bg-white shadow-sm">
    <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-4 py-2.5">
      <h2 id="workout-completion-heading" className="text-sm font-bold text-gray-900">Workout completion <small className="text-coach-muted">· last sync</small></h2>
      {sessions.length > COLLAPSED && <button type="button" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded} className="text-xs font-semibold text-blue-700 hover:underline">
        {expanded ? 'Show latest 3' : 'Show last 4 weeks'}
      </button>}
    </div>
    <ul className="divide-y divide-gray-100">
      {shown.map((line) => {
        const logged = line.logged?.filter(row => row.status === 'logged').length ?? 0;
        const body = <>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
            <span className="flex flex-wrap items-center gap-2 text-sm font-semibold text-gray-900">
              {line.heading}
              {line.planChanged && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-800 ring-1 ring-amber-200">plan changed after start</span>}
            </span>
            <span className={`text-sm tabular-nums ${line.summary === 'Not started' ? 'text-gray-500' : 'text-gray-800'}`}>
              {logged > 0 && `${logged} logged · `}
              {line.summary === 'Not started' ? 'None checked' : `Checked · ${line.summary}`}
            </span>
          </div>
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-gray-100" role="progressbar" aria-label={`${line.heading} exercises ticked`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(line.fraction * 100)}>
            <div className={`h-full rounded-full ${line.fraction >= 1 ? 'bg-green-600' : 'bg-blue-600'}`} style={{ width: `${Math.round(line.fraction * 100)}%` }} />
          </div>
          {line.missing && <p className="mt-1.5 text-xs leading-snug text-gray-500">{line.missing}</p>}
          {line.orphans && <p className="mt-1 text-xs leading-snug text-amber-800">{line.orphans}</p>}
        </>;
        const hasLogs = !compact && (line.logged ?? []).length > 0;
        const logOpen = hasLogs && (line.date === latestLogged || openLogs.has(line.date));
        // The table and its toggle sit outside the row's button so using them never opens the workout.
        return <li key={line.date}>
          {onOpenWorkout
            ? <button type="button" onClick={() => onOpenWorkout(line.date, completionContext(line), 'Completion')} className="block w-full px-4 py-3 text-left transition-colors hover:bg-gray-50 focus:bg-gray-50 focus:outline-none">{body}</button>
            : <div className="px-4 py-3">{body}</div>}
          {hasLogs && line.date !== latestLogged && <div className="px-4 pb-2">
            <button type="button" onClick={() => toggleLog(line.date)} aria-expanded={logOpen} className="text-xs font-semibold text-blue-700 hover:underline">
              {logOpen ? 'Hide logged' : `${loggedCount(line)} logged`}
            </button>
          </div>}
          {logOpen && <LoggedTable exercises={line.logged} />}
        </li>;
      })}
    </ul>
  </section>;
}
