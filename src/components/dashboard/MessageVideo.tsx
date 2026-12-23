import { useEffect, useRef, useState } from 'react';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import type { ClientVideoView, VideoExerciseContext } from '../../lib/clientVideoViews';

/** What a message carries about its video; Coach OS also sees archive state and coach-assigned exercise/set context. */
export type MessageVideoView = ClientVideoView & { archived_at?: number | null; context?: VideoExerciseContext | null };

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
 */
export default function MessageVideo({ video, coach, sender, loadPlayback, archiveUrl, download = null, markup = null, seek = null }: {
  video: MessageVideoView;
  coach: boolean;
  sender: 'coach' | 'client';
  loadPlayback: () => Promise<string>;
  archiveUrl: string | null;
  download?: MessageVideoDownload | null;
  markup?: MessageVideoMarkup | null;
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
  const own = coach ? sender === 'coach' : sender === 'client';

  async function play(fromMs: number | null) {
    setState('loading');
    try {
      const url = await loadPlayback();
      setIframeUrl(fromMs === null ? url : startingAt(url, fromMs));
      setPlayer(current => current + 1);
      setState('idle');
    } catch (error) { setFailure((error as Error).message); setState('failed'); }
  }
  useEffect(() => {
    if (!seek || seek.nonce === handledSeek.current) return;
    handledSeek.current = seek.nonce;
    root.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (video.status === 'expired') {
      const copy = archivePlayer.current;
      if (copy) { copy.currentTime = seek.timeMs / 1000; void copy.play().catch(() => undefined); }
      return;
    }
    if (video.status !== 'ready') return;
    scrollOnPlayer.current = true;
    void play(seek.timeMs);
  }, [seek?.nonce]);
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
    {saving === 'failed' && <p className="comm-video-state" role="alert">{savingFailure || 'The video could not be downloaded.'}</p>}
  </>;

  if (video.status === 'expired') {
    if (coach && archived && archiveUrl) {
      return <figure ref={setRoot} className="comm-video">
        <video ref={archivePlayer} controls playsInline preload="metadata" src={archiveUrl} style={frame} />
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
      {coach && archived && <figcaption className="comm-muted">Archived in Coach OS</figcaption>}
      {saveControl}
    </figure>;
  }
  return <div ref={setRoot} className="comm-video">
    {coach ? (
      <button type="button" className="comm-video-play" disabled={state === 'loading'} onClick={() => void play(null)}>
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
    {state === 'failed' && <p className="comm-video-state" role="alert">{failure || 'The video could not load.'} Tap play to try again.</p>}
  </div>;
}
