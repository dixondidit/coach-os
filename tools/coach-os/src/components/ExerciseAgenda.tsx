import { createContext, useContext, useState } from 'react';
import type { LedgerDay, LedgerNode } from '../lib/dayLedger';
import type { LiveAgenda } from '../lib/liveAgenda';
import { searchShowable } from '../lib/liveShow';
import type { AgendaExercise } from '../lib/sessionAgendaStore';
import { formatShortDate } from '../lib/todayDashboard';
import { useDemoCatalog } from './LiveShowRow';

export const ExerciseAgendaContext = createContext<{
  live: LiveAgenda | null;
  workoutDate?: string;
  workouts?: Record<string, LedgerDay>;
  focusLiveNote?: () => boolean;
  /** Starts today's note while no agenda is open; absent when one is, or while it is being made. */
  startNote?: () => void;
  noteError?: string | null;
}>({ live: null });

type Choice = Pick<AgendaExercise, 'name' | 'demo'>;

/** What a demo is, in a word. */
export const demoKind = (demo: AgendaExercise['demo']) => demo.kind === 'anatomy' ? '3D' : demo.kind === 'video' ? 'Video' : 'Image';

function workoutDemos(nodes: LedgerNode[]): Choice[] {
  return nodes.flatMap(node => node.kind === 'group' ? workoutDemos(node.children)
    : node.demo ? [{ name: node.name, demo: node.demo }] : []);
}

const kind = ({ demo }: Choice) => demoKind(demo);

function Picker({ live }: { live: LiveAgenda }) {
  const { workoutDate, workouts = {} } = useContext(ExerciseAgendaContext);
  const [term, setTerm] = useState('');
  const catalog = useDemoCatalog();
  const results = searchShowable(catalog.exercises, term);
  const day = workoutDate && workouts[workoutDate];
  const program = day ? workoutDemos(day.nodes) : [];
  const recent = Object.values(workouts)
    .filter(other => other.date !== workoutDate && (other.state === 'recorded' || other.state === 'some'))
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(workout => ({ ...workout, demos: workoutDemos(workout.nodes) }))
    .filter(workout => workout.demos.length);

  const add = ({ name, demo }: Choice) => {
    live.addExercise({ id: crypto.randomUUID(), name, demo, shown: false, done: false });
    setTerm('');
  };
  const options = (choices: Choice[]) => <div className="exercise-options">
    {choices.map((choice, index) => (
      <button type="button" className="ledger-button" data-small key={index} onClick={() => add(choice)}>
        + {choice.name} <small>{kind(choice)}{choice.demo.kind === 'anatomy' && choices.some(other => other !== choice && other.name === choice.name) && ` · ${choice.demo.motionId}`}</small>
      </button>
    ))}
  </div>;

  if (live.view().agenda.exercises.length >= 50) return <p className="live-hint">Agenda full. Remove an exercise to add another.</p>;
  return (
    <div className="exercise-picker">
      <input type="search" aria-label="Find a demo to queue" placeholder="Find a video or 3D demo"
        value={term} onFocus={catalog.load} onChange={event => setTerm(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.blur();
          }
        }} />
      {catalog.loadError && <p className="live-error">{catalog.loadError} Refocus to retry.</p>}
      {term.trim() ? results.length ? options(results) : <p className="live-hint">{catalog.loading ? 'Loading demos…' : 'No matching demos'}</p> : <>
        <p>Program{day && ` · ${formatShortDate(day.date)}`}</p>
        {program.length ? options(program) : <p className="live-hint">No demos on this day. Pick another workout in Program.</p>}
        {recent.length > 0 && <details>
          <summary>Recent workouts this week</summary>
          {recent.map(workout => <div key={workout.date}>
            <p>{workout.heading}</p>
            {options(workout.demos)}
          </div>)}
        </details>}
      </>}
    </div>
  );
}

/** One editor before and during a call. Only the joined stage provides a sender. */
export function ExerciseAgenda({ onShow, currentId }: { onShow?: (item: AgendaExercise) => void; currentId?: string }) {
  const { live } = useContext(ExerciseAgendaContext);
  const [editing, setEditing] = useState(false);
  if (!live) return null;
  const { agendaId, exercises, scheduledDate, status } = live.view().agenda;
  if (status !== 'active') return null;
  return (
    <div className="exercise-agenda" role="group" aria-label="Exercise agenda">
      <div className="live-signal-row">
        <span className="live-signal-label">Exercises{onShow && ` · ${formatShortDate(scheduledDate)}`}</span>
        <button type="button" className="agenda-link" aria-expanded={editing} onClick={() => setEditing(!editing)}>
          {editing ? 'Finish editing' : exercises.length ? 'Edit exercises' : '+ Add exercises'}
        </button>
      </div>
      <ol>
        {exercises.map((item, index) => (
          <li key={item.id} aria-current={currentId === item.id ? 'step' : undefined}>
            <button type="button" className="ledger-button" data-small disabled={!onShow}
              aria-label={`${onShow ? 'Show ' : ''}${item.name} (${kind(item)})`} onClick={() => onShow?.(item)}>
              {index + 1}. {item.name} <small>{kind(item)}{item.shown && ' · Shown'}</small>
            </button>
            <label><input type="checkbox" checked={item.done} aria-label={`${item.name} done`}
              onChange={() => live.markExercise(item.id, { done: !item.done })} /> Done</label>
            {editing && <>
              <button type="button" aria-label={`Move ${item.name} up`} disabled={!index} onClick={() => live.moveExercise(item.id, -1)}>↑</button>
              <button type="button" aria-label={`Move ${item.name} down`} disabled={index === exercises.length - 1} onClick={() => live.moveExercise(item.id, 1)}>↓</button>
              <button type="button" aria-label={`Remove ${item.name}`} onClick={() => live.removeExercise(item.id)}>×</button>
            </>}
          </li>
        ))}
      </ol>
      {onShow && exercises.length > 0 && <p className="live-hint">[ previous · ] next · click to show</p>}
      {editing && <Picker key={agendaId} live={live} />}
    </div>
  );
}
