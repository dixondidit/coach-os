import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import type { ClientVideoView, VideoExerciseContext } from '../../lib/clientVideoViews';
import { playbackStart, type VideoMarkChange, type VideoMarks } from '../../lib/videoMarks';

// Coach OS only, so the client's Messages never loads it.
const MovementMarks = lazy(() => import('./MovementMarks'));

/** What a message carries about its video; Coach OS also sees archive state, coach-assigned exercise/set context and movement marks. */
export type MessageVideoView = ClientVideoView & { archived_at?: number | null; context?: VideoExerciseContext | null; marks?: VideoMarks | null };

/**
 * Coach OS can save the original MP4 (issue #288): `name` is the file name it
 * is saved under, and `ensure` archives the video first when the hourly job has
 * not reached it yet, reporting Stream's progress while it builds the MP4.
 */
export type MessageVideoDownload = { name: string; ensure: (onProgress: (percent: number | null) => void) => Promise<string> };

/** Coach OS can grab frames from a client's video and draw on them (issue #289); `resume` says a draft is waiting. */
export type MessageVideoMarkup = { resume: boolean; open: () => void };

/**
 * A tap on a still's timestamp chip (issue #290): play this video from
 * `timeMs`. Each tap carries a new `nonce`, so tapping the same chip twice
 * seeks twice.
 */
export type MessageVideoSeek = { timeMs: number; nonce: number };

/** Stream's player starts where `startTime` says, in whole seconds. */
function startingAt(iframeUrl: string, timeMs: number) {
  const url = new URL(iframeUrl);
  url.searchParams.set('startTime', String(Math.floor(timeMs / 1000)));
  return url.toString();
}

export function videoDuration(seconds: number) {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

const length = (seconds: number | null) => seconds === null ? '' : ` · ${videoDuration(seconds)}`;

export function MessageVideoFrame({ src, aspect, title = 'Video message' }: { src: string; aspect: number | null; title?: string }) {
  return <iframe src={src} title={title} allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen
    className="block w-full rounded-lg bg-black" style={{ aspectRatio: String(aspect ?? 9 / 16), maxHeight: '70vh' }} />;
}

/**
 * A message's video. A ready video rests as a play button and signs its
 * playback link only when tapped, which also starts it (ADR 0039). Before
 * then it says where it is: uploading, processing, failed, or past Stream's
 * 90 days. The client is then told it can no longer be played here, not that
 * it is gone (issue #384), since Coach OS usually keeps an archive copy. Coach
 * OS plays its archive copy once Stream has deleted the video, and can
 * download that copy at any time. "Send it again" is for whoever sent it: the
 * client on a form check, and Coach OS on a reply video, since the coach sends
 * those from there (issue #287). A seek scrolls the video into view and plays
 * it from that time: a Stream video opens a fresh player at `startTime` (its
 * iframe is cross-origin, so it cannot be scripted), and Coach OS's archive
 * copy is a plain <video>.
 *
 * In Coach OS a video with a movement start (issue #78) begins about a second
 * before it, and says what it skipped beside From the beginning. `onMark` lets
 * the coach set the marks.
 */
export default function MessageVideo({ video, coach, sender, loadPlayback, archiveUrl, download = null, markup = null, onMark = null, seek = null }: {
  video: MessageVideoView;
  coach: boolean;
  sender: 'coach' | 'client';
  loadPlayback: () => Promise<string>;
  archiveUrl: string | null;
  download?: MessageVideoDownload | null;
  markup?: MessageVideoMarkup | null;
  onMark?: ((change: VideoMarkChange | null) => Promise<void>) | null;
  seek?: MessageVideoSeek | null;
}) {
  const [iframeUrl, setIframeUrl] = useState<string | null>(null);
  // Every new player is a new iframe, so a seek on an open player reloads it at the new time.
  const [player, setPlayer] = useState(0);
  const root = useRef<HTMLElement | null>(null);
  const setRoot = (element: HTMLElement | null) => { root.current = element; };
  const archivePlayer = useRef<HTMLVideoElement>(null);
  // A seek made before this video mounted (another thread, an earlier render) is not for it.
  const handledSeek = useRef(seek?.nonce ?? 0);
  const scrollOnPlayer = useRef(false);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [failure, setFailure] = useState('');
  const [archivedHere, setArchivedHere] = useState(false);
  // The thread refreshes behind this component, so a copy the hourly job made since counts too.
  const archived = Boolean(video.archived_at) || archivedHere;
  const [saving, setSaving] = useState<'idle' | 'preparing' | 'failed'>('idle');
  const [progress, setProgress] = useState<number | null>(null);
  const [savingFailure, setSavingFailure] = useState('');
  const frame = { aspectRatio: String(video.aspect ?? 9 / 16), maxHeight: '70vh' };
  const { branding } = useDashboardRuntime();
  const [marking, setMarking] = useState(false);
  // Kept here because a tap on a still's time closes the editor, even while it saves. One save at a time, so the last one asked for wins.
  const [markSaving, setMarkSaving] = useState(false);
  const [markFailure, setMarkFailure] = useState('');
  // The archive copy's own length, when its file gives one: that file is what plays, so it decides a mark past the end.
  const [measuredSeconds, setMeasuredSeconds] = useState<number | null>(null);
  const startMs = coach ? playbackStart(video.marks, measuredSeconds ?? video.duration_seconds) : 0;
  // What the open Stream player skipped: nothing after From the beginning or a tap on a still's time.
  const [skippedMs, setSkippedMs] = useState(0);
  // The archive copy is placed at the start until it has been played.
  const archivePlayed = useRef(false);
  const own = coach ? sender === 'coach' : sender === 'client';

  // Only the latest request may open the player: a tap on a still's time can overtake Play.
  const playRequest = useRef(0);
  async function play(fromMs: number | null, skipped = 0) {
    const request = ++playRequest.current;
    setState('loading');
    try {
      const url = await loadPlayback();
      if (request !== playRequest.current) return;
      setSkippedMs(skipped);
      setIframeUrl(fromMs === null ? url : startingAt(url, fromMs));
      setPlayer(current => current + 1);
      setState('idle');
    } catch (error) {
      if (request !== playRequest.current) return;
      setFailure((error as Error).message); setState('failed');
    }
  }
  /** Play from about a second before the movement, or as usual without a mark. Stream starts on whole seconds, so take the nearest. */
  function playFromStart() {
    const fromMs = Math.round(startMs / 1000) * 1000;
    void play(fromMs || null, fromMs);
  }
  function cueArchive() {
    const copy = archivePlayer.current;
    if (!copy || copy.readyState < 1 || archivePlayed.current) return;
    const from = coach ? playbackStart(video.marks, Number.isFinite(copy.duration) ? copy.duration : video.duration_seconds) / 1000 : 0;
    if (copy.currentTime !== from) copy.currentTime = from;
  }
  useEffect(cueArchive, [startMs]);
  async function saveMarks(change: VideoMarkChange | null) {
    setMarkSaving(true); setMarkFailure('');
    try { await onMark?.(change); }
    catch (error) { setMarkFailure((error as Error).message || 'The marks could not be saved.'); }
    finally { setMarkSaving(false); }
  }
  function openMarks() { setMarkFailure(''); setMarking(true); }
  function closeMarks() { setMarking(false); setIframeUrl(null); archivePlayed.current = false; }
  useEffect(() => {
    if (!seek || seek.nonce === handledSeek.current) return;
    // The player comes back first; this runs again once it has.
    if (marking) { closeMarks(); return; }
    handledSeek.current = seek.nonce;
    root.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (video.status === 'expired') {
      const copy = archivePlayer.current;
      if (copy) { archivePlayed.current = true; copy.currentTime = seek.timeMs / 1000; void copy.play().catch(() => undefined); }
      return;
    }
    if (video.status !== 'ready') return;
    scrollOnPlayer.current = true;
    void play(seek.timeMs);
  }, [seek?.nonce, marking]);
  // The player is taller than the play button it replaces, so bring it into view again once it is there.
  useEffect(() => {
    if (!scrollOnPlayer.current || !iframeUrl) return;
    scrollOnPlayer.current = false;
    root.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [player]);

  /** Save the archive copy; archive it first when the hourly job has not yet. */
  async function save() {
    if (!download || !archiveUrl) return;
    if (!archived) {
      setSaving('preparing'); setProgress(null);
      try { await download.ensure(setProgress); setArchivedHere(true); setSaving('idle'); }
      catch (error) { setSavingFailure((error as Error).message); setSaving('failed'); return; }
    }
    const url = new URL(archiveUrl, window.location.origin);
    url.searchParams.set('download', download.name);
    // An anchor with `download` saves the file without leaving the page or waking the unsaved-change guard.
    const anchor = Object.assign(document.createElement('a'), { href: url.toString(), download: `${download.name}.mp4` });
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }
  const markupControl = coach && markup && <button type="button" className="comm-video-download" onClick={markup.open}>{markup.resume ? 'Resume mark-up' : 'Mark up'}</button>;
  const saveControl = coach && download && archiveUrl && <>
    <button type="button" className="comm-video-download" disabled={saving === 'preparing'} onClick={() => void save()}>
      {saving === 'preparing' ? `Preparing download…${progress === null ? '' : ` ${progress}%`}` : 'Download video'}
    </button>
    {markupControl}
    {onMark && <button type="button" className="comm-video-download" disabled={state === 'loading' || markSaving} onClick={openMarks}>{video.marks?.startMs == null ? 'Set movement start' : 'Correct movement start'}</button>}
    {saving === 'failed' && <p className="comm-video-state" role="alert">{savingFailure || 'The video could not be downloaded.'}</p>}
    {markFailure && <p className="comm-video-state" role="alert">{markFailure}</p>}
  </>;

  if (marking && onMark && download) {
    return <div ref={setRoot}><Suspense fallback={<p className="comm-video-state" role="status">Preparing video…</p>}>
      <MovementMarks marks={video.marks ?? null} frame={frame} loadSource={download.ensure} saving={markSaving} saveFailure={markFailure} onSave={change => void saveMarks(change)} onClose={closeMarks} />
    </Suspense></div>;
  }
  const skipNote = (skipped: number, fromBeginning: () => void) => skipped > 0 && <p className="comm-muted comm-video-skip">
    Skips the first {videoDuration(skipped / 1000)} · <button type="button" disabled={state === 'loading'} onClick={fromBeginning}>From the beginning</button>
  </p>;

  if (video.status === 'expired') {
    if (coach && archived && archiveUrl) {
      return <figure ref={setRoot} className="comm-video">
        <video ref={archivePlayer} controls playsInline preload="metadata" src={archiveUrl} style={frame} onLoadedMetadata={event => { const { duration } = event.currentTarget; setMeasuredSeconds(Number.isFinite(duration) ? duration : null); cueArchive(); }} onPlay={() => { archivePlayed.current = true; }} />
        {skipNote(startMs, () => {
          const copy = archivePlayer.current;
          if (copy) { archivePlayed.current = true; copy.currentTime = 0; void copy.play().catch(() => undefined); }
        })}
        <figcaption className="comm-muted">Played from the Coach OS archive. Stream deleted this video after 90 days.</figcaption>
        {saveControl}
      </figure>;
    }
    return <p className="comm-video-state" role="note">{coach ? 'This video expired before it was archived.' : `This video can no longer be played here. Ask ${branding.coachName} if you need it.`}</p>;
  }
  if (video.status === 'uploading') {
    if (video.abandoned) return <p className="comm-video-state" role="note">{own ? 'This video did not finish uploading. Send it again.' : 'This video did not finish uploading.'}</p>;
    return <p className="comm-video-state" role="status">Uploading video…</p>;
  }
  if (video.status === 'processing') return <p className="comm-video-state" role="status">Processing video… It will play here when it is ready.</p>;
  if (video.status === 'error') return <p className="comm-video-state" role="note">{own ? 'This video could not be processed. Try sending it again.' : 'This video could not be processed.'}</p>;

  if (iframeUrl) {
    return <figure ref={setRoot} className="comm-video">
      <MessageVideoFrame key={player} src={iframeUrl} aspect={video.aspect} />
      {skipNote(skippedMs, () => void play(null))}
      {state === 'failed' && <p className="comm-video-state" role="alert">{failure || 'The video could not load.'} Try again.</p>}
      {coach && archived && <figcaption className="comm-muted">Archived in Coach OS</figcaption>}
      {saveControl}
    </figure>;
  }
  return <div ref={setRoot} className="comm-video">
    {coach ? (
      <button type="button" className="comm-video-play" disabled={state === 'loading'} onClick={playFromStart}>
        {state === 'loading' ? 'Loading video…' : `▶ Play video${length(video.duration_seconds)}`}
      </button>
    ) : (
      <button
        type="button"
        className="comm-video-play comm-video-pill"
        disabled={state === 'loading'}
        aria-label={state === 'loading' ? 'Loading video…' : `Play video${length(video.duration_seconds)}`}
        onClick={() => void play(null)}
      >
        <span className="comm-video-play-dot" aria-hidden="true">▶</span>
        <span>{state === 'loading' ? 'Loading video…' : `Video${length(video.duration_seconds)}`}</span>
      </button>
    )}
    {saveControl}
    {skipNote(startMs, () => void play(null))}
    {state === 'failed' && <p className="comm-video-state" role="alert">{failure || 'The video could not load.'} Tap play to try again.</p>}
  </div>;
}
