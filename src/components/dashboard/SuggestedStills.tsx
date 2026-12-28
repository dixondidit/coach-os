import { frameTimeLabel } from '../../lib/frameMarkup';
import { stillFromSuggestion, type VideoSuggestion } from '../../lib/videoSuggestions';

/**
 * Coach OS only (issue #84): the stills an agent suggests, apart from the ones
 * in the reply. A time moves the video there, and the coach grabs it, or a
 * frame near it, like any other. The reasons are for the coach alone.
 */
export default function SuggestedStills({ suggestions, duration, shownMs, stillsMs, grabbedFor, busy, failure, onGo, onCompare, onDismiss }: {
  suggestions: VideoSuggestion[];
  /** The open video's length in seconds, 0 until it is known. */
  duration: number;
  /** Where the video is, or null while a still is shown. */
  shownMs: number | null;
  /** The frames in the reply that are not yet in a compare still. */
  stillsMs: { free: number[]; compared: number[] };
  /** The still last grabbed after going to each suggested time, by that time. */
  grabbedFor: Readonly<Record<number, number>>;
  busy: boolean;
  failure: string;
  onGo: (timeMs: number) => void;
  /** Puts a pair's two stills side by side. */
  onCompare: (firstMs: number, secondMs: number) => void;
  onDismiss: (ids: string[]) => void;
}) {
  const all = [...stillsMs.free, ...stillsMs.compared];
  const label = (timeMs: number) => frameTimeLabel(timeMs / 1000);
  return <section className="comm-markup-suggested" aria-label="Suggested stills">
    <header>
      <h3>Suggested stills</h3>
      <button type="button" disabled={busy} onClick={() => onDismiss(suggestions.map(({ id }) => id))}>Dismiss all</button>
    </header>
    <ul>{suggestions.map(({ id, timesMs, reason }) => {
      const stills = timesMs.map(timeMs => stillFromSuggestion(timeMs, all, grabbedFor));
      const [first, second] = stills;
      const free = (still: number | null | undefined) => still != null && stillsMs.free.includes(still);
      const ready = first !== second && free(first) && free(second);
      return <li key={id}>
        <span className="comm-markup-suggested-times">{timesMs.map((timeMs, index) => {
          const outside = duration > 0 && timeMs >= duration * 1000;
          return <button key={timeMs} type="button" disabled={!duration || outside} title={outside ? 'Past the end of this video' : undefined} aria-pressed={shownMs === timeMs}
            aria-label={`Go to ${label(timeMs)}${stills[index] === null ? '' : ', added'}: ${reason}`} onClick={() => onGo(timeMs)}>{label(timeMs)}{stills[index] !== null && ' ✓'}</button>;
        })}
          {timesMs.length > 1 && !stills.every(still => still !== null && stillsMs.compared.includes(still)) && <button type="button" disabled={!ready} title={ready ? undefined : 'Needs both frames as stills of their own'} onClick={() => onCompare(first!, second!)}>Compare</button>}
        </span>
        <button type="button" className="comm-markup-suggested-dismiss" disabled={busy} aria-label={`Dismiss ${timesMs.map(label).join(' and ')}: ${reason}`} title="Dismiss" onClick={() => onDismiss([id])}>×</button>
        <span className="comm-markup-suggested-reason">{reason}</span>
      </li>;
    })}</ul>
    {failure && <p role="alert" className="comm-error">{failure}</p>}
    <p className="comm-muted">From an agent. Only you see these.</p>
  </section>;
}
