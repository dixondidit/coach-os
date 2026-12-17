import { useState } from 'react';
import CoachDialog from '../CoachDialog';
import { useRailFilters } from './LibraryRail';
import type { Exercise } from './types';

type Props = {
  exercises: Exercise[];
  swapName?: string;
  onPick: (exercise: Exercise) => void;
  onClose: () => void;
};

/** Use the same active exercise and alias search as the desktop library. */
export default function MobileExercisePicker({ exercises, swapName, onPick, onClose }: Props) {
  const { filtered, searchTerm, setSearchTerm } = useRailFilters(exercises, [], new Set());
  const [choice, setChoice] = useState<Exercise>();
  const title = swapName ? 'Replace exercise' : 'Add exercise';
  return <CoachDialog variant="drawer" onClose={onClose} aria-label={title}>
    <div className="settings-head">
      <h2>{title}</h2>
      <button className="ml-auto" onClick={onClose}>Cancel</button>
    </div>
    {swapName && <p className="px-4 pt-3">Replace {swapName} and keep its prescription.</p>}
    <input autoFocus type="search" className="m-4 rounded border border-coach-border p-3"
      aria-label="Search exercises" placeholder="Search exercises" value={searchTerm}
      onChange={event => { setChoice(undefined); setSearchTerm(event.target.value); }} />
    <div className="coach-dialog__body px-4">
      {!filtered.length && <p>No matching exercises.</p>}
      {filtered.map(exercise => (
        <button className="settings-row" key={exercise.id} aria-pressed={choice?.id === exercise.id}
          onClick={() => setChoice(exercise)}>
          {exercise.name}{exercise.isDraft && ' · draft'}
          {choice?.id === exercise.id && <span>✓</span>}
        </button>
      ))}
    </div>
    <button className="ledger-button m-4" data-primary disabled={!choice} onClick={() => choice && onPick(choice)}>
      {choice ? `${swapName ? 'Replace with' : 'Add'} ${choice.name}` : title}
    </button>
  </CoachDialog>;
}
