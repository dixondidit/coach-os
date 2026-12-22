import { useEffect, useRef, useState } from 'react';
import { CLIP_REVIEW_MINUTES } from '../../../../src/lib/liveClipProtocol';
import { MAX_CLIPS, MAX_CLIP_MIB, type Clip } from '../lib/liveClips';
import type { LiveClips } from './useLiveClips';

const time = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
};

export function ClipControls({ clips }: { clips: LiveClips }) {
  const { phase, state, actions } = clips;
  const { recording, count } = state;
  return (
    <section className="live-signal" aria-label="Private clips">
      <div className="live-signal-row">
        <h3>Private clips</h3>
        {phase === 'off' && <button type="button" className="ledger-button" data-small onClick={() => actions.current?.enable()}>Enable clips</button>}
        {phase === 'enabling' && <>
          <span className="live-hint">Waiting for the client indicator…</span>
          <button type="button" className="ledger-button" data-small onClick={() => actions.current?.erase()}>Cancel</button>
        </>}
        {phase === 'on' && <span className="live-readout" aria-live="polite">{count}/{MAX_CLIPS}</span>}
        {phase === 'finishing' && <span className="live-hint">Checking clip status…</span>}
      </div>
      {phase === 'off' && <p className="live-hint">Get verbal consent before enabling clips for this call.</p>}
      {phase === 'on' && <>
        <div className="live-signal-row">
          <button type="button" className="ledger-button" data-small aria-keyshortcuts="V" title="Keep up to 2.75 seconds before and 0.25 seconds after the mark" disabled={count >= MAX_CLIPS} onClick={() => actions.current?.mark()}>Mark 3s (V)</button>
          <button type="button" className="ledger-button" data-small data-primary aria-keyshortcuts="R" disabled={state.busy || (!recording && count >= MAX_CLIPS)} onClick={() => actions.current?.record('set')}>
            {recording ? 'Stop (R) · ' + time(Date.now() - state.since) : 'Silent set (R)'}
          </button>
          {!recording && <button type="button" className="ledger-button" data-small disabled={count >= MAX_CLIPS} onClick={() => actions.current?.record('demo')}>Record my demo + mic</button>}
        </div>
        <p className="live-hint">Up to {MAX_CLIP_MIB} MiB total. Review here for {CLIP_REVIEW_MINUTES} min after you end the call. Leaving the Cockpit mid-call or losing connection erases clips.</p>
      </>}
      {state.note && <p className="live-hint" role="status">{state.note}</p>}
    </section>
  );
}

function MomentPlayer({ frames }: { frames: Extract<Clip, { kind: 'moment' }>['frames'] }) {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return;
    const next = frames[index + 1];
    if (!next) return setPlaying(false);
    const timer = window.setTimeout(() => setIndex(index + 1), next.time - frames[index].time);
    return () => window.clearTimeout(timer);
  }, [frames, index, playing]);
  return <>
    <img src={frames[index].image} alt="Client movement" />
    <div className="live-signal-row">
      <button type="button" className="ledger-button" data-small onClick={() => {
        if (index === frames.length - 1) setIndex(0);
        setPlaying(!playing);
      }}>{playing ? 'Pause moment' : 'Play moment'}</button>
      <input aria-label="Moment frame" type="range" min="0" max={frames.length - 1} value={index} onChange={event => {
        setPlaying(false);
        setIndex(Number(event.target.value));
      }} />
    </div>
  </>;
}

function RecordingPlayer({ blob }: { blob: Blob }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current!;
    const url = URL.createObjectURL(blob);
    // Chromium writes WebM without a duration. Seek past the end once so
    // the native timeline knows its length before the coach presses Play.
    const rewind = () => { video.currentTime = 0; };
    const measure = () => {
      if (video.duration !== Infinity) return;
      video.addEventListener('seeked', rewind, { once: true });
      video.currentTime = Number.MAX_SAFE_INTEGER;
    };
    video.addEventListener('loadedmetadata', measure);
    video.src = url;
    return () => {
      video.removeEventListener('loadedmetadata', measure);
      video.removeEventListener('seeked', rewind);
      video.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    };
  }, [blob]);
  return <video ref={ref} playsInline controls controlsList="nodownload noremoteplayback" disablePictureInPicture preload="auto" />;
}

const names = { moment: 'Client moment', set: 'Client set · silent', demo: 'Coach demo · voice' };

function ReviewItem({ clip, discard }: { clip: Clip; discard: () => void }) {
  const [note, setNote] = useState('');
  const [accepted, setAccepted] = useState(false);
  return (
    <article className="live-clip">
      <strong>{time(clip.at)} · {names[clip.kind]} · {(clip.duration / 1000).toFixed(1)}s</strong>
      {clip.kind === 'moment' ? <MomentPlayer frames={clip.frames} /> : <RecordingPlayer blob={clip.blob} />}
      <textarea rows={2} autoComplete="off" spellCheck={false} aria-label="Private observation" placeholder="What did you notice?" value={note} onChange={event => {
        setNote(event.target.value);
        setAccepted(false);
      }} />
      <div className="live-signal-row">
        <button type="button" className="ledger-button" data-small disabled={!note.trim()} aria-pressed={accepted} onClick={() => setAccepted(!accepted)}>{accepted ? 'Accepted ✓' : 'Accept observation'}</button>
        <button type="button" className="ledger-button" data-small data-danger onClick={discard}>Discard clip</button>
      </div>
    </article>
  );
}

export function ClipReviewTray({ clips, expiry, remove, active }: { clips: Clip[]; expiry: number; remove: (clip?: Clip) => void; active: boolean }) {
  const tray = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!active) tray.current?.querySelectorAll('video').forEach(video => video.pause());
  }, [active]);
  return (
    <section ref={tray} className="live-signal live-review" aria-label="Private clip review">
      <div className="live-signal-row">
        <h3>Private clip review</h3>
        <button type="button" className="ledger-button" data-small data-danger onClick={() => remove()}>Erase all clips</button>
      </div>
      <p className="live-hint">Clips and observations stay here only. They clear at {new Date(expiry).toLocaleTimeString()}, on reload or when starting another call. Nothing goes into the recap.</p>
      <div className="live-clip-list">
        {clips.map(clip => <ReviewItem key={clip.kind + clip.at} clip={clip} discard={() => remove(clip)} />)}
      </div>
    </section>
  );
}
