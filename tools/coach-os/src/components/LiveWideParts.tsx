import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { DEFAULT_TIMER_MS, formatCountdown, parseDuration, remainingMs, TIMER_PRESETS, type LocalTimer } from '../../../../src/lib/liveSignals';
import type { LiveAgenda } from '../lib/liveAgenda';
import { AgendaSaveLine, NOTE_LIMIT } from './SessionAgendaCard';

/** Room for the video and the run sheet side by side. Smaller windows keep the compact rail. */
const WIDE = '(min-width: 1100px) and (min-height: 620px)';
const subscribeWide = (listener: () => void) => {
  const query = window.matchMedia(WIDE);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
};
export const useWideWindow = () => useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE).matches, () => false);

/** A button that opens a small panel. A click elsewhere or Esc closes it, and that Esc does not also collapse the stage. */
export function LiveMenu({ label, name, className = '', children }: { label: ReactNode; name?: string; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('dialog[open]')) return;
      event.stopPropagation();
      setOpen(false);
      ref.current?.querySelector('button')?.focus();
    };
    document.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  return (
    <div ref={ref} className={`live-menu ${className}`}>
      <button type="button" className="live-button" data-quiet aria-expanded={open} aria-label={name} onClick={() => setOpen(!open)}>{label}</button>
      {open && <div className="live-menu-panel">{children}</div>}
    </div>
  );
}

/** The rep count and rest timer over the video, large enough to read from across a room. Both are on the client's screen too. */
export function LiveHud({ count, timer, timerEnded, planned, onCount, onReset, onStart, onToggle, onStop }: {
  count: number;
  timer: LocalTimer;
  timerEnded: boolean;
  /** The current exercise's rest, which Start uses. */
  planned: number | null;
  onCount: (delta: 1 | -1) => void;
  onReset: () => void;
  onStart: (ms: number) => void;
  onToggle: () => void;
  onStop: () => void;
}) {
  const [custom, setCustom] = useState('');
  const customMs = parseDuration(custom);
  const running = timer !== null;
  return (
    <div className="live-hud">
      <div role="group" aria-label="Reps">
        <button type="button" className="live-button" aria-label="One rep fewer" disabled={!count} onClick={() => onCount(-1)}>−</button>
        <span className="live-hud-count" aria-label="Count on the client's screen">{count}</span>
        <button type="button" className="live-button" aria-label="One more rep" onClick={() => onCount(1)}>+</button>
        {count > 0 && <button type="button" className="live-button live-hud-small" data-quiet aria-keyshortcuts="0" onClick={onReset}>Reset</button>}
      </div>
      <div role="group" aria-label="Rest">
        <span className="live-hud-time" data-state={timer?.state ?? (timerEnded ? 'ended' : 'idle')} aria-label={running || timerEnded ? "Timer on the client's screen" : 'Planned rest'}>
          {formatCountdown(timer ? remainingMs(timer, Date.now()) : timerEnded ? 0 : planned ?? DEFAULT_TIMER_MS)}
        </span>
        <button type="button" className="live-button live-hud-small" aria-keyshortcuts="T" onClick={() => (running ? onToggle() : onStart(planned ?? DEFAULT_TIMER_MS))}>
          {timer ? (timer.state === 'running' ? 'Pause' : 'Resume') : planned ? 'Start rest' : 'Start timer'} <kbd>T</kbd>
        </button>
        {running && <button type="button" className="live-button live-hud-small" onClick={onStop}>Stop</button>}
        <LiveMenu label="Other" name="Other times">
          <form className="live-menu-row" onSubmit={(event) => { event.preventDefault(); if (customMs) { onStart(customMs); setCustom(''); } }}>
            {TIMER_PRESETS.map((preset, index) => <button key={preset.label} type="button" className="live-button" onClick={() => onStart(preset.ms)}>{preset.label} <kbd>{index + 1}</kbd></button>)}
            <input value={custom} onChange={(event) => setCustom(event.target.value)} placeholder="0:45" aria-label="Custom time" inputMode="numeric" />
            <button type="submit" className="live-button" disabled={!customMs}>Start</button>
          </form>
        </LiveMenu>
      </div>
    </div>
  );
}

/** The agenda's bullets and live note, the same ones the Cockpit's card edits, in reach while the video is large. */
export function LiveSideNote({ live, noteRef, onStart, error }: {
  live: LiveAgenda | null;
  noteRef: RefObject<HTMLTextAreaElement | null>;
  /** Starts today's note when there is none. */
  onStart?: () => void;
  error?: string | null;
}) {
  // A finished set adds a line at the end; keep it in view unless the coach is reading or typing in the box.
  const text = live?.view().agenda.liveNote;
  useEffect(() => {
    const note = noteRef.current;
    if (note && note !== document.activeElement) note.scrollTop = note.scrollHeight;
  }, [text, noteRef]);
  if (!live) {
    return (
      <section className="live-side-note" aria-label="Note">
        <p className="run-empty">No note for today yet.</p>
        {onStart && <button type="button" className="live-button" aria-keyshortcuts="N" onClick={onStart}>Start a note <kbd>N</kbd></button>}
        {error && <p className="live-error" role="alert">{error}</p>}
      </section>
    );
  }
  const { agenda, otherNote } = live.view();
  const ticked = agenda.items.filter((item) => item.checked).length;
  return (
    <section className="live-side-note" aria-label="Note">
      {agenda.items.length > 0 && (
        <details>
          <summary>To cover <span>{ticked} of {agenda.items.length}</span></summary>
          <ul>
            {agenda.items.map((item) => (
              <li key={item.id}><label><input type="checkbox" checked={item.checked} onChange={() => live.toggle(item.id)} /> <span>{item.text}</span></label></li>
            ))}
          </ul>
        </details>
      )}
      <div className="live-side-head"><label htmlFor="live-side-note">Note</label><AgendaSaveLine live={live} /><kbd>N</kbd></div>
      <textarea id="live-side-note" ref={noteRef} maxLength={NOTE_LIMIT} value={agenda.liveNote} aria-keyshortcuts="N"
        placeholder="Finished sets are added here. Type anything else as you go."
        onChange={(event) => live.setNote(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
          event.stopPropagation();
          event.currentTarget.blur();
        }}
        onBlur={() => void live.flush()} />
      {otherNote !== null && <p role="note" aria-label="The other note">The other note: {otherNote || '(empty)'}</p>}
    </section>
  );
}
