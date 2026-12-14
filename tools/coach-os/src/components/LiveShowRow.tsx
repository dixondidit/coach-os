import { useRef, useState, type RefObject } from 'react';
import type { ShownMedia } from '../../../../src/lib/realtimeProtocol';
import { loadShowableExercises, searchShowable, type ShowableExercise } from '../lib/liveShow';

/** The file types the Image button offers, as coach reply images accept them. */
const IMAGE_ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif';

/**
 * The Show row of the live pane's "On the client's screen" (#601): search the
 * Exercise Library and show a demo, pick or drop an image, and Hide. It echoes
 * what the client sees. The pane owns sending; `searchRef` lets its S hotkey
 * focus the search box. Esc in the box leaves it, so the hotkeys work again.
 * While an image is shown, Draw on it puts it on the coach's stage to draw on
 * (#602), and reads Back to live once it is there.
 */
export default function LiveShowRow({ shown, busy, hiding, note, searchRef, onImage, onShowDemo, onShowFile, onHide, onDrawToggle }: {
  shown: ShownMedia;
  /** The coach's stage is on the shown image rather than the client's video. */
  onImage: boolean;
  /** "Uploading" or "Loading the demo" while a show is on its way. */
  busy: string | null;
  /** A Hide is on its way or did not arrive; Hide stays offered until one does. */
  hiding: boolean;
  note: string | null;
  searchRef: RefObject<HTMLInputElement | null>;
  onShowDemo: (exercise: ShowableExercise) => void;
  onShowFile: (file: File) => void;
  onHide: () => void;
  onDrawToggle: () => void;
}) {
  const [term, setTerm] = useState('');
  const [exercises, setExercises] = useState<ShowableExercise[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dropping, setDropping] = useState(false);
  const loading = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const results = exercises ? searchShowable(exercises, term) : [];

  // The library is read on first focus, not with the pane.
  const load = () => {
    if (exercises || loading.current) return;
    loading.current = true;
    setLoadError(null);
    loadShowableExercises().then(setExercises, (error) => setLoadError(error instanceof Error ? error.message : 'The library could not load')).finally(() => { loading.current = false; });
  };

  const pick = (exercise: ShowableExercise) => {
    onShowDemo(exercise);
    setTerm('');
    searchRef.current?.blur();
  };

  const showing = shown ? shown.name || 'An image' : 'Nothing';
  const open = focused && term.trim() !== '' && exercises !== null;

  return (
    <>
      <div
        className="live-signal-row"
        data-drop={dropping || undefined}
        onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDropping(true); } }}
        onDragLeave={() => setDropping(false)}
        onDrop={(event) => {
          setDropping(false);
          const file = event.dataTransfer.files[0];
          if (!file) return;
          event.preventDefault();
          onShowFile(file);
        }}
      >
        <span className="live-signal-label">Show</span>
        <span className="live-show">
          <input
            ref={searchRef}
            type="search"
            value={term}
            placeholder="Search exercises"
            aria-label="Search exercises"
            role="combobox"
            aria-expanded={open}
            aria-controls="live-show-results"
            aria-autocomplete="list"
            onFocus={() => { setFocused(true); load(); }}
            onBlur={() => setFocused(false)}
            onChange={(event) => { setTerm(event.target.value); setHighlight(0); }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                // Leaves the box without collapsing an expanded stage.
                event.stopPropagation();
                event.currentTarget.blur();
              } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                if (results.length) setHighlight((index) => (index + (event.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length);
              } else if (event.key === 'Enter') {
                event.preventDefault();
                const chosen = results[Math.min(highlight, results.length - 1)];
                if (chosen) pick(chosen);
              }
            }}
          />
          {open && (
            <ul className="live-show-results" id="live-show-results" role="listbox" aria-label="Exercises to show">
              {results.map((exercise, index) => (
                <li
                  key={exercise.name}
                  role="option"
                  aria-selected={index === highlight}
                  // Keeps focus in the box, so the pick lands before the blur closes the list.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(exercise)}
                >
                  <span>{exercise.name}</span>
                  <small>{exercise.demo.kind === 'anatomy' ? '3D' : exercise.demo.kind === 'video' ? 'Video' : 'Image'}</small>
                </li>
              ))}
              {results.length === 0 && <li role="option" aria-selected={false} aria-disabled="true">No exercise with a demo matches</li>}
            </ul>
          )}
        </span>
        <button type="button" className="ledger-button" data-small onClick={() => fileRef.current?.click()}>Image</button>
        <input ref={fileRef} type="file" accept={IMAGE_ACCEPT} hidden aria-label="Image to show" onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) onShowFile(file);
        }} />
        <span className="live-readout live-show-shown" aria-label="Shown on the client's screen" title={showing}>{busy ?? showing}</span>
        {shown?.kind === 'image' && <button type="button" className="ledger-button" data-small onClick={onDrawToggle}>{onImage ? 'Back to live' : 'Draw on it'}</button>}
        {/* Also while a show is on its way, which Hide cancels. */}
        {(shown || busy || hiding) && <button type="button" className="ledger-button" data-small onClick={onHide}>Hide</button>}
      </div>
      <p className="live-hint">S search · X hide · paste or drop an image</p>
      {(note || loadError) && <p className="live-error" role="alert">{note ?? loadError}</p>}
    </>
  );
}
