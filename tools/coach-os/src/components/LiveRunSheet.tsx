import { useEffect, useMemo, useRef, useState } from 'react';
import { finishSet, isFinished, type RunChoice, type RunItem, type RunSheet } from '../lib/liveRunSheet';
import { searchShowable, similarExercises } from '../lib/liveShow';
import type { AgendaExercise } from '../lib/sessionAgendaStore';
import { demoKind } from './ExerciseAgenda';
import { useExerciseCatalog } from './LiveShowRow';

/** What the search is for: the line it will swap, or null to add one. */
export type RunPicker = { swap: string | null };

/**
 * The expanded call's list of exercises. Finished ones fold to a line, the
 * current one is open in place with its plan and the one button that comes
 * next, and any line can be made current with a click, so the order is only
 * ever a suggestion. The search takes the list's place while it is open.
 */
export default function LiveRunSheet({ sheet, title, ready, shownName, lastSet, picker, prepared, onPicker, onFinish, onUndo, onSelect, onDrop, onMoveOn, onSwap, onAdd, onShow, onHide, onShowPrepared }: {
  sheet: RunSheet;
  title: string;
  /** The client is in the call. */
  ready: boolean;
  /** The name of the demo on the client's screen. */
  shownName: string | null;
  /** What the last finished set recorded, while it can be taken back. */
  lastSet: string | null;
  picker: RunPicker | null;
  /** Demos queued before the call that are not on the sheet. */
  prepared: readonly AgendaExercise[];
  onPicker: (picker: RunPicker | null) => void;
  onFinish: () => void;
  onUndo: () => void;
  onSelect: (index: number) => void;
  onDrop: (index: number) => void;
  onMoveOn: () => void;
  onSwap: (id: string, choice: RunChoice) => void;
  onAdd: (choice: RunChoice) => void;
  onShow: (choice: RunChoice) => void;
  onHide: () => void;
  onShowPrepared: (item: AgendaExercise) => void;
}) {
  const { items, index } = sheet;
  const currentRef = useRef<HTMLLIElement>(null);
  const currentId = items[index]?.id;
  useEffect(() => { currentRef.current?.scrollIntoView({ block: 'nearest' }); }, [currentId, picker]);

  if (picker) {
    const swapping = items.find((item) => item.id === picker.swap);
    return <ExercisePicker key={picker.swap} swapping={swapping} ready={ready} onClose={() => onPicker(null)} onSwap={onSwap} onAdd={onAdd} onShow={onShow} />;
  }

  const partners = ({ id, loop }: RunItem) => loop && items.filter((other) => other.loop === loop && other.id !== id).map((other) => other.name).join(', ');
  const undo = lastSet && (
    <p className="run-undo"><span role="status">{lastSet}</span> <button type="button" className="agenda-link" onClick={onUndo}>Undo</button></p>
  );
  return (
    <section className="run-sheet" aria-label="Run sheet">
      <header>
        <h2>{title}</h2>
        {items.length > 0 && <span>{items.filter(isFinished).length} of {items.length} done</span>}
      </header>
      <ol>
        {items.map((item, at) => at === index ? (
          <li key={item.id} ref={currentRef} className="run-now" aria-current="step" data-loop={item.loop !== null || undefined}>
            <div className="run-progress">
              <span>{setLabel(item)}</span>
              {item.sets.length > 1 && <span className="run-pips" aria-hidden="true">{item.sets.map((_, set) => <i key={set} data-state={set < item.done ? 'done' : set === item.done ? 'now' : undefined} />)}</span>}
            </div>
            <h3>{item.name}</h3>
            {item.prescribed && <p className="run-plan">{item.prescribed}{item.rest && `, rest ${item.rest}`}</p>}
            {partners(item) && <p className="run-plan">In rounds with {partners(item)}</p>}
            {item.original && (
              <p className="run-plan">In for {item.original.name}. <button type="button" className="agenda-link" onClick={() => onSwap(item.id, item.original!)}>Swap back</button></p>
            )}
            {item.cue && <p className="run-cue">{item.cue}</p>}
            <div className="run-actions">
              {shownName === item.name
                ? <button type="button" className="live-button" aria-pressed="true" onClick={onHide}>Hide demo <kbd>X</kbd></button>
                : item.demo && <button type="button" className="live-button" disabled={!ready} onClick={() => onShow(item)}>Show demo</button>}
              <button type="button" className="live-button" aria-keyshortcuts="S" onClick={() => onPicker({ swap: item.id })}>Swap <kbd>S</kbd></button>
            </div>
            {isFinished(item) ? <button type="button" className="live-button run-next" disabled={!ready} onClick={onFinish}>Log another set</button> : (
              <button type="button" className="live-button run-next" data-primary aria-keyshortcuts="Enter" disabled={!ready} onClick={onFinish}>
                {item.sets.length === 1 ? 'Done' : `Set ${item.done + 1} done`}{finishSet(sheet).rest ? ', start rest' : ''} <kbd>Enter</kbd>
              </button>
            )}
            <div className="run-quiet">
              {!isFinished(item) && <button type="button" onClick={onMoveOn}>{item.done ? 'Stop here, move on' : 'Skip'}</button>}
              <button type="button" onClick={() => onDrop(at)}>Remove</button>
            </div>
            {undo}
          </li>
        ) : (
          <li key={item.id} data-loop={item.loop !== null || undefined} data-finished={isFinished(item) || undefined}>
            <button type="button" className="run-row" onClick={() => onSelect(at)}>
              <span aria-hidden="true">{isFinished(item) && item.done ? '✓' : at + 1}</span>
              <b>{item.name}</b>
              <small>{rowDetail(item)}</small>
            </button>
            <button type="button" className="run-swap" aria-label={`Swap ${item.name}`} onClick={() => onPicker({ swap: item.id })}>Swap</button>
          </li>
        ))}
      </ol>
      {!items.length && <p className="run-empty">No workout is loaded for today. Add exercises as you go.</p>}
      <button type="button" className="live-button run-add" onClick={() => onPicker({ swap: null })}>Add an exercise</button>
      {prepared.length > 0 && (
        <div className="run-prepared" role="group" aria-label="Prepared demos">
          <p>Prepared demos <kbd>[</kbd> <kbd>]</kbd></p>
          {prepared.map((item) => (
            <button key={item.id} type="button" className="live-button" disabled={!ready} aria-pressed={shownName === item.name} onClick={() => onShowPrepared(item)}>
              {item.name} <small>{demoKind(item.demo)}{item.shown && ', shown'}</small>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function setLabel({ done, sets, closed }: RunItem): string {
  if (sets.length && done >= sets.length) return done === 1 ? 'Done' : `${done} sets done`;
  if (closed) return done ? `Stopped after ${done} of ${sets.length || done}` : 'Skipped';
  return sets.length > 1 ? `Set ${done + 1} of ${sets.length}` : sets.length ? 'One set' : `Set ${done + 1}`;
}

/** The plan while it is ahead, and what was done once it is behind. */
function rowDetail(item: RunItem): string {
  if (item.closed && !item.done) return 'Skipped';
  if (!item.done) return item.prescribed;
  const planned = item.sets.length;
  if (planned && item.done < planned) return `${item.done} of ${planned} sets`;
  return `${item.done} ${item.done === 1 ? 'set' : 'sets'}`;
}

/**
 * Finds an exercise by name or alias, demo or not. Opened to swap, it starts
 * with the exercises most like the one that did not work. Enter takes the
 * highlighted one; anything the library lacks can be used as typed.
 */
function ExercisePicker({ swapping, ready, onClose, onSwap, onAdd, onShow }: {
  swapping?: RunItem;
  ready: boolean;
  onClose: () => void;
  onSwap: (id: string, choice: RunChoice) => void;
  onAdd: (choice: RunChoice) => void;
  onShow: (choice: RunChoice) => void;
}) {
  const { library, exercises, loading, loadError, load } = useExerciseCatalog();
  const [term, setTerm] = useState('');
  const [highlight, setHighlight] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const typed = term.trim();
  const results = useMemo((): RunChoice[] => {
    if (!typed) return swapping ? similarExercises(library, swapping.name) : [];
    const found = searchShowable(exercises, typed);
    return found.some((item) => item.name.toLowerCase() === typed.toLowerCase()) ? found : [...found, { name: typed, demo: null }];
  }, [library, exercises, typed, swapping]);
  // The library loads on open, so the similar exercises are there before anything is typed.
  useEffect(load, []);
  useEffect(() => { listRef.current?.children[highlight]?.scrollIntoView({ block: 'nearest' }); }, [highlight]);
  const at = Math.min(highlight, results.length - 1);
  const choose = (choice: RunChoice) => (swapping ? onSwap(swapping.id, choice) : onAdd(choice));
  // Only the row made from the typed text is not in the catalog.
  const isTyped = (choice: RunChoice) => choice.name === typed && !exercises.some((item) => item === choice);

  return (
    <section className="run-sheet run-picker" aria-label={swapping ? `Swap ${swapping.name}` : 'Add an exercise'} onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
      // Closes the search without collapsing the stage.
      event.stopPropagation();
      onClose();
    }}>
      <header>
        <h2>{swapping ? `Swap ${swapping.name}` : 'Add an exercise'}</h2>
        <button type="button" className="live-button" onClick={onClose}>Close <kbd>Esc</kbd></button>
      </header>
      <input type="search" className="run-search" autoFocus value={term} placeholder="Search exercises" aria-label="Find an exercise"
        onFocus={load}
        onChange={(event) => { setTerm(event.target.value); setHighlight(0); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (results.length) setHighlight((at + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
          } else if (event.key === 'Enter' && results[at]) {
            event.preventDefault();
            choose(results[at]);
          }
        }} />
      {loadError && <p className="live-error" role="alert">{loadError} Click the search box to try again.</p>}
      {!typed && results.length > 0 && <p className="run-label">Similar exercises</p>}
      <ul ref={listRef} className="run-results">
        {results.map((choice, index) => (
          <li key={`${index}:${choice.name}`} data-highlighted={index === at || undefined}>
            <div><b>{isTyped(choice) ? `“${choice.name}”` : choice.name}</b><small>{isTyped(choice) ? 'Not in the library, use as typed' : choice.demo ? demoKind(choice.demo) : 'No demo'}</small></div>
            <div className="run-actions">
              {swapping && <button type="button" className="live-button" data-primary={index === at || undefined} aria-label={`Swap in ${choice.name}`} onClick={() => choose(choice)}>Swap in</button>}
              <button type="button" className="live-button" data-primary={(!swapping && index === at) || undefined} aria-label={`Add ${choice.name} next`} onClick={() => onAdd(choice)}>Add next</button>
              {choice.demo && <button type="button" className="live-button" disabled={!ready} aria-label={`Show ${choice.name}`} onClick={() => onShow(choice)}>Show</button>}
            </div>
          </li>
        ))}
      </ul>
      {loading ? <p className="run-empty">Loading exercises…</p>
        : !results.length && !loadError && <p className="run-empty">Type a name to search the whole library.</p>}
    </section>
  );
}
