import { useEffect, useRef, useState } from 'react';
import { brandingFromDocument, readStorageWithLegacy, storageKey } from '../../lib/coachBranding';
import { MARKUP_COLOURS, MARKUP_TOOLS, commitShapes, drawShapes, emptyHistory, isMark, redoShapes, stillPoint, undoShapes, type MarkupHistory, type MarkupTool, type Point, type Shape } from '../../lib/frameMarkup';
import { RECORDING_FRAME_RATE, RECORDING_MAX_SECONDS, pickRecordingType, recordingBitrate, recordingClock, recordingFileName, recordingSize } from '../../lib/voiceOverRecording';

/** A finished voice-over, ready to preview and send as a coach reply video. */
export type VoiceOverTake = { file: File; durationSeconds: number };
export type VoiceOverPhase = 'setup' | 'starting' | 'recording' | 'preview';
export type VoiceOverState = { phase: VoiceOverPhase; take: VoiceOverTake | null };

// The coach is talking, so the voice-over keeps to the marks made with one drag: text needs the keyboard, and the rest are for a still.
const VOICE_OVER_TOOLS: readonly MarkupTool[] = ['pen', 'line', 'arrow', 'ellipse'];
const TOOLS = MARKUP_TOOLS.filter(item => VOICE_OVER_TOOLS.includes(item.tool));
const CLEAR_ON_PLAY_SUFFIX = 'voice-over-clear-on-play';
const clearOnPlayKey = () => storageKey(CLEAR_ON_PLAY_SUFFIX, brandingFromDocument());
const readClearOnPlay = () => {
  try {
    return readStorageWithLegacy(localStorage, CLEAR_ON_PLAY_SUFFIX, brandingFromDocument()) !== 'false';
  } catch {
    return true;
  }
};

/**
 * Voice-over recording inside frame markup (issue #291). The client's video
 * keeps playing in the markup player, out of sight; this canvas shows each
 * frame it presents with the coach's live drawings on top, and the recording is
 * that canvas plus his microphone. Play, pause, speed, frame steps and the
 * scrub bar stay the player's own, so the recording shows the video exactly
 * as he drove it. Stop gives a preview; the markup sends it as a reply video.
 */
export default function VoiceOverRecorder({ video, disabled, keysOff, playedOn, onChange, onExit }: {
  video: HTMLVideoElement | null;
  disabled: boolean;
  /** The markup's shortcut list is open over the recorder. */
  keysOff: boolean;
  /** Whether the video last started by itself, after a drag of the scrub bar or at the end of a loop. */
  playedOn: { readonly current: boolean };
  onChange: (state: VoiceOverState) => void;
  onExit: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef<Shape | null>(null);
  const shapes = useRef<Shape[]>([]);
  const recorder = useRef<{ media: MediaRecorder; tracks: MediaStreamTrack[]; startedAt: number; stoppedAt: number | null } | null>(null);
  const [size, setSize] = useState(() => recordingSize({ width: video?.videoWidth ?? 0, height: video?.videoHeight ?? 0 }));
  const [phase, setPhase] = useState<VoiceOverPhase>('setup');
  const [take, setTake] = useState<(VoiceOverTake & { url: string }) | null>(null);
  const [history, setHistory] = useState<MarkupHistory>(emptyHistory());
  const [tool, setTool] = useState<MarkupTool>('arrow');
  const [colour, setColour] = useState<string>(MARKUP_COLOURS[0].value);
  const [clearOnPlay, setClearOnPlay] = useState(readClearOnPlay);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  shapes.current = history.shapes;

  const report = useRef(onChange);
  report.current = onChange;
  useEffect(() => { report.current({ phase, take: take ? { file: take.file, durationSeconds: take.durationSeconds } : null }); }, [phase, take]);

  // The video's size can arrive after the recorder opens.
  useEffect(() => {
    if (!video) return;
    const measure = () => { if (video.videoWidth) setSize(recordingSize({ width: video.videoWidth, height: video.videoHeight })); };
    measure();
    video.addEventListener('loadedmetadata', measure);
    return () => video.removeEventListener('loadedmetadata', measure);
  }, [video]);

  // Paint every display frame, so the recording carries whatever the player shows and every stroke as it is drawn.
  useEffect(() => {
    if (phase === 'preview') return;
    let handle = 0;
    const paint = () => {
      const element = canvas.current;
      if (element && video) {
        const context = element.getContext('2d')!;
        if (video.readyState >= 2) context.drawImage(video, 0, 0, element.width, element.height);
        else { context.fillStyle = '#111'; context.fillRect(0, 0, element.width, element.height); }
        drawShapes(context, drawing.current ? [...shapes.current, drawing.current] : shapes.current, element);
      }
      handle = requestAnimationFrame(paint);
    };
    handle = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(handle);
  }, [phase, video]);

  // Drawings made on a paused frame go stale once the video moves, so by default playing clears them (undoably). A video that plays on by itself keeps them.
  useEffect(() => {
    if (!video || !clearOnPlay || phase === 'preview') return;
    const clear = () => { if (!playedOn.current) setHistory(previous => previous.shapes.length ? commitShapes(previous, []) : previous); };
    video.addEventListener('play', clear);
    return () => video.removeEventListener('play', clear);
  }, [video, clearOnPlay, phase]);
  function changeClearOnPlay(next: boolean) {
    setClearOnPlay(next);
    try { localStorage.setItem(clearOnPlayKey(), String(next)); } catch { /* a convenience only */ }
  }

  // The recording clock, and the stop at five minutes.
  useEffect(() => {
    if (phase !== 'recording') return;
    const timer = setInterval(() => {
      const current = recorder.current;
      if (!current) return;
      const seconds = (performance.now() - current.startedAt) / 1000;
      setElapsed(seconds);
      if (seconds >= RECORDING_MAX_SECONDS) stop();
    }, 200);
    return () => clearInterval(timer);
  }, [phase]);

  // Leaving the page loses an unsent recording.
  useEffect(() => {
    if (phase === 'setup') return;
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [phase]);

  // Closing mid-recording throws the take away and lets go of the microphone.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => {
    mounted.current = false;
    const current = recorder.current;
    recorder.current = null;
    if (current) { current.media.ondataavailable = null; current.media.onstop = null; if (current.media.state !== 'inactive') current.media.stop(); current.tracks.forEach(track => track.stop()); }
  }; }, []);
  useEffect(() => () => { if (take) URL.revokeObjectURL(take.url); }, [take]);

  async function start() {
    const element = canvas.current;
    if (!element || phase !== 'setup') return;
    setError('');
    const type = typeof MediaRecorder === 'undefined' ? null : pickRecordingType(mimeType => MediaRecorder.isTypeSupported(mimeType));
    if (!type || typeof element.captureStream !== 'function' || !navigator.mediaDevices?.getUserMedia) { setError('This browser cannot record a voice-over. Use Chrome or Safari on the Mac.'); return; }
    setPhase('starting');
    let microphone: MediaStream;
    try { microphone = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch (failure) {
      if (!mounted.current) return;
      setPhase('setup');
      const name = (failure as DOMException).name;
      setError(name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Coach OS needs your microphone to record your voice. Allow it in the browser’s settings for this site, then try again.'
        : 'No microphone could be opened. Check one is connected, then try again.');
      return;
    }
    // Closed while the browser asked for the microphone.
    if (!mounted.current) { microphone.getTracks().forEach(track => track.stop()); return; }
    const picture = element.captureStream(RECORDING_FRAME_RATE);
    const tracks = [...picture.getVideoTracks(), ...microphone.getAudioTracks()];
    let media: MediaRecorder;
    try { media = new MediaRecorder(new MediaStream(tracks), { mimeType: type.mimeType, videoBitsPerSecond: recordingBitrate(size), audioBitsPerSecond: 128_000 }); }
    catch { tracks.forEach(track => track.stop()); setPhase('setup'); setError('This browser cannot record a voice-over. Use Chrome or Safari on the Mac.'); return; }
    const chunks: Blob[] = [];
    const current = { media, tracks, startedAt: performance.now(), stoppedAt: null as number | null };
    media.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    media.onstop = () => {
      tracks.forEach(track => track.stop());
      if (recorder.current !== current) return;
      recorder.current = null;
      const durationSeconds = Math.round(Math.min(RECORDING_MAX_SECONDS, ((current.stoppedAt ?? performance.now()) - current.startedAt) / 1000) * 100) / 100;
      const contentType = (media.mimeType || type.mimeType).split(';')[0];
      const blob = new Blob(chunks, { type: contentType });
      if (!blob.size) { setPhase('setup'); setError('Nothing was recorded. Try again.'); return; }
      const file = new File([blob], recordingFileName(new Date(), contentType === 'video/mp4' ? 'mp4' : type.extension), { type: contentType, lastModified: Date.now() });
      setTake({ file, durationSeconds, url: URL.createObjectURL(file) });
      setPhase('preview');
    };
    media.onerror = () => { setError('The recording stopped unexpectedly. What was recorded so far is kept.'); stop(); };
    recorder.current = current;
    media.start(1000);
    setElapsed(0);
    setPhase('recording');
  }
  function stop() {
    const current = recorder.current;
    if (!current || current.stoppedAt !== null) return;
    current.stoppedAt = performance.now();
    video?.pause();
    if (current.media.state !== 'inactive') current.media.stop();
  }
  function recordAgain() {
    if (!window.confirm('Record again? This voice-over will be lost.')) return;
    setTake(null);
    setHistory(emptyHistory());
    setPhase('setup');
  }

  function pointAt(event: React.PointerEvent<HTMLCanvasElement> | PointerEvent): Point {
    const element = canvas.current!;
    // Letterboxed in the phone layout (issue #294); on the Mac the picture fills its box.
    return stillPoint({ x: event.clientX, y: event.clientY }, element.getBoundingClientRect(), element);
  }
  function pointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
    const at = pointAt(event);
    drawing.current = tool === 'pen' ? { tool, colour, points: [at] } : { tool: tool as 'line' | 'arrow' | 'ellipse', colour, from: at, to: at };
  }
  function pointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    const shape = drawing.current;
    if (!shape) return;
    if (shape.tool === 'pen') {
      const events = 'getCoalescedEvents' in event.nativeEvent ? event.nativeEvent.getCoalescedEvents() : [];
      for (const item of events.length ? events : [event.nativeEvent]) shape.points.push(pointAt(item));
    } else if ('to' in shape) shape.to = pointAt(event);
  }
  function pointerUp(event: React.PointerEvent<HTMLCanvasElement>) {
    const shape = drawing.current;
    drawing.current = null;
    if (shape && event.type === 'pointerup' && isMark(shape, size)) setHistory(previous => commitShapes(previous, [...previous.shapes, shape]));
  }

  // ⌘Z and ⇧⌘Z undo and redo drawings; the markup's own keys (Space, ← / →) keep driving the video.
  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keyHandler.current = (event) => {
    if (keysOff || phase === 'preview' || !(event.metaKey || event.ctrlKey) || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
    const key = event.key.toLowerCase();
    if (key === 'z') { event.preventDefault(); setHistory(event.shiftKey ? redoShapes : undoShapes); }
    else if (key === 'y') { event.preventDefault(); setHistory(redoShapes); }
  };
  useEffect(() => {
    const listener = (event: KeyboardEvent) => keyHandler.current(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  if (phase === 'preview' && take) return <div className="comm-voiceover">
    <video
      className="comm-voiceover-preview"
      src={take.url}
      controls
      playsInline
      aria-label="Voice-over preview"
      // A recorded WebM carries no length until it has been read to the end; jump there once so the scrub bar works.
      onLoadedMetadata={event => {
        const element = event.currentTarget;
        if (Number.isFinite(element.duration)) return;
        const reset = () => { element.removeEventListener('timeupdate', reset); element.currentTime = 0; };
        element.addEventListener('timeupdate', reset);
        element.currentTime = 1e9;
      }}
    />
    <div className="comm-voiceover-bar">
      <span>Voice-over · {recordingClock(take.durationSeconds)}</span>
      <button type="button" disabled={disabled} onClick={recordAgain}>Record again</button>
      <button type="button" disabled={disabled} onClick={onExit}>Leave voice-over</button>
    </div>
    <p className="comm-muted">Watch it back, then send it with the reply text beside it. The client plays it like any reply video.</p>
  </div>;

  const live = phase === 'recording';
  return <div className="comm-voiceover">
    <div className="comm-markup-tools">
      <span className="comm-markup-group" role="group" aria-label="Drawing tool">{TOOLS.map(item => <button key={item.tool} type="button" aria-pressed={tool === item.tool} onClick={() => setTool(item.tool)}>{item.label}</button>)}</span>
      <span className="comm-markup-group" role="group" aria-label="Colour">{MARKUP_COLOURS.map(item => <button key={item.value} type="button" className="comm-markup-colour" aria-pressed={colour === item.value} aria-label={item.name} title={item.name} onClick={() => setColour(item.value)}><span style={{ background: item.value }} /></button>)}</span>
      <span className="comm-markup-group">
        <button type="button" disabled={!history.past.length} onClick={() => setHistory(undoShapes)} title="Undo (⌘Z)">Undo</button>
        <button type="button" disabled={!history.future.length} onClick={() => setHistory(redoShapes)} title="Redo (⇧⌘Z)">Redo</button>
        <button type="button" disabled={!history.shapes.length} onClick={() => setHistory(previous => commitShapes(previous, []))}>Clear</button>
      </span>
      <label className="comm-voiceover-option"><input type="checkbox" checked={clearOnPlay} onChange={event => changeClearOnPlay(event.target.checked)} /> Clear drawings when the video plays</label>
    </div>
    <div className="comm-markup-canvas">
      <canvas
        ref={canvas}
        width={size.width}
        height={size.height}
        aria-label="Client video with your drawings. Draw on it."
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={pointerUp}
      />
    </div>
    <div className="comm-voiceover-bar">
      {live
        ? <><span className="comm-voiceover-live" role="status"><span aria-hidden="true">●</span> Recording {recordingClock(elapsed)} of 5:00</span><button type="button" className="comm-primary" onClick={stop}>Stop recording</button></>
        : <><button type="button" className="comm-primary" disabled={phase === 'starting' || disabled} onClick={() => void start()}>{phase === 'starting' ? 'Starting…' : 'Start recording'}</button><button type="button" disabled={phase === 'starting'} onClick={onExit}>Leave voice-over</button></>}
    </div>
    {error && <p role="alert" className="comm-error">{error}</p>}
    <p className="comm-muted">{live
      ? 'Talk, play, pause, slow down, scrub and draw: everything in the picture above, and your voice, is recorded. Up to 5 minutes.'
      : 'Find where to start, then record. Your voice and this picture are recorded, with the video at whatever speed and place you play it. Up to 5 minutes.'}</p>
  </div>;
}
