import { useMemo, useRef, useState, type RefObject } from 'react';
import AnatomyRigPlayer from '../../../../src/components/anatomy/AnatomyRigPlayer';
import { anatomyRigAssetBaseUrlFromDocument } from '../../../../src/lib/anatomyDemo';
import { loadAnatomyRegistry } from '../../../../src/lib/anatomyManifestCache';
import type { ShownMedia } from '../../../../src/lib/realtimeProtocol';
import { loadShowableExercises, searchShowable, withAnatomyMotions, type ShowableExercise } from '../lib/liveShow';

/** The file types the Image button offers, as coach reply images accept them. */
const IMAGE_ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif';

async function loadMotions() {
  const base = anatomyRigAssetBaseUrlFromDocument();
  return base ? (await loadAnatomyRegistry(base)).listMotions() : [];
}

/** Load each list independently on first focus. Refocusing retries only a failed source. */
function useShowSource<T>(fetchItems: () => Promise<readonly T[]>) {
  const [items, setItems] = useState<readonly T[]>([]);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  function load() {
    if (status === 'loading' || status === 'ready') return;
    setStatus('loading');
    fetchItems().then((list) => {
      setItems(list);
      setStatus('ready');
    }, () => setStatus('failed'));
  }
  return { items, status, load };
}

export function useDemoCatalog() {
  const library = useShowSource(loadShowableExercises);
  const rig = useShowSource(loadMotions);
  const exercises = useMemo(() => withAnatomyMotions(library.items, rig.items), [library.items, rig.items]);
  const loading = library.status === 'loading' || rig.status === 'loading';
  const loadError = library.status === 'failed' ? 'The exercise library could not load.'
    : rig.status === 'failed' ? 'The 3D catalog could not load.' : null;
  return { exercises, loading, loadError, load: () => { library.load(); rig.load(); } };
}

/** Coaches can inspect the motion without replacing the client's video or changing the client's playback. */
function CoachMotionView({ media }: { media: Extract<ShownMedia, { kind: 'anatomy' }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" className="ledger-button" data-small aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Close my view' : 'View 3D here'}
      </button>
      {open && <AnatomyRigPlayer compact workout title={media.name} anatomyDemo={{
        motionId: media.motionId,
        cameraPreset: media.cameraPreset ?? null,
        defaultPhase: media.defaultPhase ?? null,
        playbackConfig: {},
        poster: null,
      }} />}
    </div>
  );
}

function optionKey({ name, demo }: ShowableExercise) {
  return `${demo.kind}:${demo.kind === 'anatomy' ? demo.motionId : demo.id}:${name}`;
}

/**
 * The Show row of the live pane's "On the client's screen" (#601): search the
 * Exercise Library and Anatomy Rig, pick or drop an image, and Hide. It echoes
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
  const { exercises, loading, loadError, load } = useDemoCatalog();
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [dropping, setDropping] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const results = useMemo(() => searchShowable(exercises, term), [exercises, term]);
  const highlight = Math.max(0, results.findIndex((item) => optionKey(item) === highlightKey));

  const pick = (exercise: ShowableExercise) => {
    onShowDemo(exercise);
    setTerm('');
    searchRef.current?.blur();
  };

  const showing = shown ? shown.name || 'An image' : 'Nothing';
  const open = focused && term.trim() !== '';

  return (
    <>
      <div
        className="live-signal-row live-show-row"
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
            aria-activedescendant={open && results.length ? `live-show-option-${highlight}` : undefined}
            aria-autocomplete="list"
            onFocus={() => { setFocused(true); load(); }}
            onBlur={() => setFocused(false)}
            onChange={(event) => { setTerm(event.target.value); setHighlightKey(null); }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                // Leaves the box without collapsing an expanded stage.
                event.stopPropagation();
                event.currentTarget.blur();
              } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                if (results.length) {
                  const next = (highlight + step + results.length) % results.length;
                  setHighlightKey(optionKey(results[next]));
                  document.getElementById(`live-show-option-${next}`)?.scrollIntoView({ block: 'nearest' });
                }
              } else if (event.key === 'Enter') {
                event.preventDefault();
                const chosen = results[highlight];
                if (chosen) pick(chosen);
              }
            }}
          />
          {open && (
            <ul className="live-show-results" id="live-show-results" role="listbox" aria-label="Exercises to show">
              {results.map((exercise, index) => (
                <li
                  key={optionKey(exercise)}
                  id={`live-show-option-${index}`}
                  role="option"
                  aria-selected={index === highlight}
                  // Keeps focus in the box, so the pick lands before the blur closes the list.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(exercise)}
                >
                  <span>
                    {exercise.name}
                    {exercise.demo.kind === 'anatomy' && results.some((other) => other !== exercise && other.demo.kind === 'anatomy' && other.name === exercise.name) &&
                      <small className="block">{exercise.demo.motionId}</small>}
                  </span>
                  <small>{exercise.demo.kind === 'anatomy' ? '3D' : exercise.demo.kind === 'video' ? 'Video' : 'Image'}</small>
                </li>
              ))}
              {results.length === 0 && <li role="option" aria-selected={false} aria-disabled="true">{loading ? 'Loading demos…' : 'No exercise with a demo matches'}</li>}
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
      {shown?.kind === 'anatomy' && <CoachMotionView media={shown} />}
    </>
  );
}
