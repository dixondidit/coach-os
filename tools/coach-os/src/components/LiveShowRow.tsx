import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import AnatomyRigPlayer from '../../../../src/components/anatomy/AnatomyRigPlayer';
import { anatomyRigAssetBaseUrlFromDocument } from '../../../../src/lib/anatomyDemo';
import { loadAnatomyRegistry } from '../../../../src/lib/anatomyManifestCache';
import type { AnatomyPlayback, ShownMedia } from '../../../../src/lib/realtimeProtocol';
import { loadShowableExercises, searchShowable, withAnatomyMotions, type ShowableExercise } from '../lib/liveShow';
import { anchorInClip, dropdownPlacement, type DropdownPosition } from '../lib/liveStageLayout';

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
export default function LiveShowRow({ shown, playback, settled, busy, hiding, note, searchRef, onImage, onShowDemo, onShowFile, onHide, onDrawToggle }: {
  shown: ShownMedia;
  playback: AnatomyPlayback | null;
  settled: boolean;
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
  const rowRef = useRef<HTMLDivElement>(null);
  const [menuPos, setMenuPos] = useState<DropdownPosition | null>(null);
  const results = useMemo(() => searchShowable(exercises, term), [exercises, term]);
  const highlight = Math.max(0, results.findIndex((item) => optionKey(item) === highlightKey));

  const pick = (exercise: ShowableExercise) => {
    onShowDemo(exercise);
    setTerm('');
    searchRef.current?.blur();
  };

  const showing = shown ? shown.name || 'An image' : 'Nothing';
  const open = focused && term.trim() !== '';
  const menuVisible = open && menuPos !== null;

  useLayoutEffect(() => {
    if (!open) { setMenuPos(null); return; }
    const row = rowRef.current;
    if (!row) return;
    const update = () => {
      const rowRect = row.getBoundingClientRect();
      const anchor = searchRef.current ?? row;
      const anchorRect = anchor.getBoundingClientRect();
      let clipLeft = 0;
      let clipRight = window.innerWidth;
      let clipTop = 0;
      let clipBottom = window.innerHeight;
      let node = anchor.parentElement;
      while (node) {
        const style = getComputedStyle(node);
        if (/(auto|scroll|hidden|clip)/.test(style.overflowX) || /(auto|scroll|hidden|clip)/.test(style.overflowY)) {
          const rect = node.getBoundingClientRect();
          if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
            clipLeft = Math.max(clipLeft, rect.left);
            clipRight = Math.min(clipRight, rect.right);
          }
          if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
            clipTop = Math.max(clipTop, rect.top);
            clipBottom = Math.min(clipBottom, rect.bottom);
          }
        }
        node = node.parentElement;
      }
      if (!anchorInClip(anchorRect, { left: clipLeft, right: clipRight, top: clipTop, bottom: clipBottom })) {
        setMenuPos(null);
        return;
      }
      const next = dropdownPlacement(rowRect, { width: window.innerWidth, height: window.innerHeight });
      setMenuPos((prev) => (
        prev
        && prev.placement === next.placement
        && prev.left === next.left
        && prev.width === next.width
        && prev.top === next.top
        && prev.bottom === next.bottom
        && prev.maxHeight === next.maxHeight
          ? prev
          : next
      ));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, { passive: true, capture: true });
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    if (observer) {
      const stage = row.closest('.live-stage');
      const targets = new Set<Element>();
      for (const el of [
        row,
        row.closest('.live-signal'),
        row.closest('.live-rail'),
        stage,
        stage?.querySelector('.live-stage-media'),
        stage?.querySelector('.live-videos'),
        row.closest('.live-pane'),
        document.body,
      ]) {
        if (el) targets.add(el);
      }
      for (const el of targets) observer.observe(el);
    }
    const mutationRoot = row.closest('.live-pane') ?? row.closest('.live-stage') ?? row.parentElement;
    const mutations = typeof MutationObserver === 'function' && mutationRoot ? new MutationObserver(update) : null;
    mutations?.observe(mutationRoot!, { childList: true, subtree: true, attributes: true, characterData: true });
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, { capture: true });
      observer?.disconnect();
      mutations?.disconnect();
    };
  }, [open, term, results.length]);

  return (
    <>
      <div
        ref={rowRef}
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
            aria-expanded={menuVisible}
            aria-controls={menuVisible ? 'live-show-results' : undefined}
            aria-activedescendant={menuVisible && results.length ? `live-show-option-${highlight}` : undefined}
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
                if (!menuVisible) return;
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                if (results.length) {
                  const next = (highlight + step + results.length) % results.length;
                  setHighlightKey(optionKey(results[next]));
                  document.getElementById(`live-show-option-${next}`)?.scrollIntoView({ block: 'nearest' });
                }
              } else if (event.key === 'Enter') {
                event.preventDefault();
                if (!menuVisible) return;
                const chosen = results[highlight];
                if (chosen) pick(chosen);
              }
            }}
          />
          {menuVisible && menuPos && typeof document !== 'undefined' && createPortal(
            <ul
              className="live-show-results"
              id="live-show-results"
              role="listbox"
              aria-label="Exercises to show"
              data-placement={menuPos.placement}
              style={{
                left: `${menuPos.left}px`,
                width: `${menuPos.width}px`,
                maxHeight: `${menuPos.maxHeight}px`,
                ...(menuPos.top !== undefined ? { top: `${menuPos.top}px` } : { bottom: `${menuPos.bottom}px` }),
              }}
            >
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
            </ul>,
            document.body,
          )}
        </span>
        <button type="button" className="ledger-button" data-small onClick={() => fileRef.current?.click()}>Image</button>
        <input ref={fileRef} type="file" accept={IMAGE_ACCEPT} hidden aria-label="Image to show" onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) onShowFile(file);
        }} />
        <span className="live-readout live-show-shown" aria-label={shown?.kind === 'anatomy' ? 'Selected 3D movement' : "Shown on the client's screen"} title={showing}>{busy ?? showing}</span>
        {shown?.kind === 'image' && <button type="button" className="ledger-button" data-small onClick={onDrawToggle}>{onImage ? 'Back to live' : 'Draw on it'}</button>}
        {/* Also while a show is on its way, which Hide cancels. */}
        {(shown || busy || hiding) && <button type="button" className="ledger-button" data-small onClick={onHide}>Hide</button>}
      </div>
      {shown?.kind === 'anatomy' && !busy && !note ? (
        <p role="status" className={playback === 'failed' ? 'live-error' : 'live-hint'}>
          {playback === 'failed' ? 'Client could not play this movement'
            : playback === 'started' ? 'Playback started'
            : settled ? 'Sent · awaiting playback' : 'Sending movement…'}
        </p>
      ) : <p className="live-hint">S search · X hide · paste or drop an image</p>}
      {(note || loadError) && <p className="live-error" role="alert">{note ?? loadError}</p>}
      {shown?.kind === 'anatomy' && <CoachMotionView media={shown} />}
    </>
  );
}
