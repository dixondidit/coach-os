import { useEffect, useRef, useState } from 'react';
import { markTime, type VideoMarkChange, type VideoMarks } from '../../lib/videoMarks';

/**
 * Coach OS only (issue #78): set or correct where the movement starts and ends
 * in a client's video. It plays the archive copy, because Stream's
 * cross-origin player cannot say where it is. Each button saves at once.
 */
export default function MovementMarks({ marks, frame, loadSource, saveFailure, onSave, onClose }: {
  marks: VideoMarks | null;
  frame: React.CSSProperties;
  loadSource: (onProgress: (percent: number | null) => void) => Promise<string>;
  /** Why the last save failed; the caller keeps it, since this can close mid-save. */
  saveFailure: string;
  /** Null clears the marks. Settles either way. */
  onSave: (change: VideoMarkChange | null) => Promise<void>;
  onClose: () => void;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const [source, setSource] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setError('');
    loadSource(percent => { if (current) setProgress(percent); }).then(
      url => { if (current) setSource(url); },
      failure => { if (current) setError((failure as Error).message); },
    );
    return () => { current = false; };
  }, [attempt]);

  async function save(change: VideoMarkChange | null) {
    setSaving(true);
    await onSave(change);
    setSaving(false);
  }
  const here = () => Math.round((player.current?.currentTime ?? 0) * 1000);
  const start = marks?.startMs ?? null;
  const end = marks?.endMs ?? null;

  return <div className="comm-video comm-video-marks" role="group" aria-label="Movement marks">
    {source ? <video ref={player} controls playsInline preload="auto" src={source} style={frame} aria-label="Video to mark"
      onLoadedMetadata={event => { if (start !== null) event.currentTarget.currentTime = start / 1000; }} />
      : !error && <p className="comm-video-state" role="status">Preparing video…{progress === null ? '' : ` ${progress}%`}</p>}
    <p className="comm-muted" role="status">
      {start === null ? 'No movement start set. Pause where the movement begins, then set it.'
        : `Start ${markTime(start)}${end === null ? '' : ` · End ${markTime(end)}`} · Set by ${marks?.setBy === 'agent' ? 'an agent' : 'you'}`}
    </p>
    <div className="comm-video-marks-actions">
      {source && <>
        <button type="button" disabled={saving} onClick={() => void save({ startMs: here() })}>Set start here</button>
        <button type="button" disabled={saving || start === null} onClick={() => void save({ endMs: here() })}>Set end here</button>
        {start !== null && <button type="button" disabled={saving} onClick={() => void save(null)}>Clear marks</button>}
      </>}
      {!source && error && <button type="button" onClick={() => setAttempt(count => count + 1)}>Try again</button>}
      <button type="button" disabled={saving} onClick={onClose}>Done</button>
    </div>
    {(error || saveFailure) && <p className="comm-video-state" role="alert">{error || saveFailure}</p>}
  </div>;
}
