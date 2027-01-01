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

function PlaybackControls({ rate, setRate, loop, setLoop, step, disabled }: {
  rate: number;
  setRate: (rate: number) => void;
  loop: boolean;
  setLoop: (loop: boolean) => void;
  step: (direction: -1 | 1) => void;
  disabled: boolean;
}) {
  return <div className="live-signal-row">
    {[0.25, 0.5, 1].map(speed =>
      <button key={speed} type="button" className="ledger-button" data-small aria-pressed={rate === speed}
        data-primary={rate === speed || undefined} onClick={() => setRate(speed)}>{speed}×</button>)}
    <button type="button" className="ledger-button" data-small aria-label="Previous frame" disabled={disabled} onClick={() => step(-1)}>−1f</button>
    <button type="button" className="ledger-button" data-small aria-label="Next frame" disabled={disabled} onClick={() => step(1)}>+1f</button>
    <button type="button" className="ledger-button" data-small aria-pressed={loop} data-primary={loop || undefined} onClick={() => setLoop(!loop)}>Loop</button>
  </div>;
}

function MomentPlayer({ frames, active }: { frames: Extract<Clip, { kind: 'moment' }>['frames']; active: boolean }) {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const [loop, setLoop] = useState(false);
  const last = frames.length - 1;
  const seek = (target: number) => {
    setPlaying(false);
    setIndex(Math.max(0, Math.min(last, target)));
  };
  useEffect(() => {
    if (!playing) return;
    if (!active || (index === last && !loop)) return setPlaying(false);
    // Give the last frame the same time as its predecessor before wrapping.
    const end = Math.min(index + 1, last);
    const delay = (frames[end].time - frames[end - 1].time) / rate;
    const timer = window.setTimeout(() => setIndex(index === last ? 0 : index + 1), delay);
    return () => window.clearTimeout(timer);
  }, [active, frames, index, last, loop, playing, rate]);
  return <>
    <img src={frames[index].image} alt="Client movement" />
    <div className="live-signal-row">
      <button type="button" className="ledger-button" data-small disabled={!last} onClick={() => {
        if (!playing && index === last) setIndex(0);
        setPlaying(!playing);
      }}>{playing ? 'Pause moment' : 'Play moment'}</button>
      <input aria-label="Moment frame" type="range" min="0" max={last} value={index} onChange={event => seek(Number(event.target.value))} />
    </div>
    {last > 0 && <PlaybackControls rate={rate} setRate={setRate} loop={loop} setLoop={setLoop} step={direction => seek(index + direction)} disabled={false} />}
  </>;
}

function RecordingPlayer({ blob }: { blob: Blob }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [rate, setRate] = useState(1);
  const [loop, setLoop] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [times, setTimes] = useState<number[]>([]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    import('../lib/clipFrameTimes')
      .then(({ clipFrameTimes }) => clipFrameTimes(blob, controller.signal))
      .then(setTimes)
      .catch(() => { /* Native playback remains available if indexing fails. */ });
    return () => controller.abort();
  }, [blob]);

  const step = (direction: -1 | 1) => {
    const video = ref.current!;
    video.pause();
    const current = Math.max(0, times.findLastIndex(time => time <= video.currentTime));
    const target = Math.max(0, Math.min(times.length - 1, current + direction));
    // Seek inside the frame to avoid rounding onto the previous one.
    const start = times[target];
    video.currentTime = (start + (times[target + 1] ?? video.duration)) / 2;
  };
  useEffect(() => {
    const video = ref.current!;
    const url = URL.createObjectURL(blob);
    // Chromium writes WebM without a duration. Seek past the end once so
    // the native timeline knows its length before the coach presses Play.
    const rewind = () => { video.currentTime = 0; setReady(Number.isFinite(video.duration)); };
    const measure = () => {
      if (video.duration !== Infinity) return setReady(Number.isFinite(video.duration));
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
  return <>
    <video ref={ref} playsInline controls controlsList="nodownload noremoteplayback" disablePictureInPicture preload="auto"
      // Native looping can wrap even a paused seek to the final frame.
      loop={loop && playing} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
      onRateChange={event => setRate(event.currentTarget.playbackRate)} />
    <PlaybackControls rate={rate} setRate={speed => { ref.current!.playbackRate = speed; }}
      loop={loop} setLoop={setLoop} step={step} disabled={!ready || times.length < 2} />
  </>;
}

const names = { moment: 'Client moment', set: 'Client set · silent', demo: 'Coach demo · voice' };

function ReviewItem({ clip, active, discard }: { clip: Clip; active: boolean; discard: () => void }) {
  const [note, setNote] = useState('');
  const [accepted, setAccepted] = useState(false);
  return (
    <article className="live-clip">
      <strong>{time(clip.at)} · {names[clip.kind]} · {(clip.duration / 1000).toFixed(1)}s</strong>
      {clip.kind === 'moment' ? <MomentPlayer active={active} frames={clip.frames} /> : <RecordingPlayer blob={clip.blob} />}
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
        {clips.map(clip => <ReviewItem active={active} key={clip.kind + clip.at} clip={clip} discard={() => remove(clip)} />)}
      </div>
    </section>
  );
}
