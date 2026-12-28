import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import type { ClientVideoView, VideoExerciseContext } from '../../lib/clientVideoViews';
import { draftText } from './ReplyDraftStatus';
import { playbackStart, posterTime, type VideoMarkChange, type VideoMarks } from '../../lib/videoMarks';
import { suggestedStillCount, type VideoSuggestion } from '../../lib/videoSuggestions';
import type { VideoBrief } from '../../lib/videoBriefs';
import MessageMenu from './MessageMenu';

// Coach OS only, so the client's Messages never loads it.
const MovementMarks = lazy(() => import('./MovementMarks'));

/** What a message carries about its video; Coach OS also sees archive state, coach-assigned exercise/set context, movement marks, the stills an agent suggests and its review brief. */
export type MessageVideoView = ClientVideoView & { stream_uid?: string; archived_at?: number | null; context?: VideoExerciseContext | null; marks?: VideoMarks | null; suggestions?: VideoSuggestion[]; brief?: VideoBrief | null };

/**
 * Coach OS can save the original MP4 (issue #288): `name` is the file name it
 * is saved under, and `ensure` archives the video first when the hourly job has
 * not reached it yet, reporting Stream's progress while it builds the MP4.
 */
export type MessageVideoDownload = { name: string; ensure: (onProgress: (percent: number | null) => void) => Promise<string> };

/**
 * Coach OS can grab frames from a client's video and draw on them (issue #289).
 * `draft` is an unsent one, with its number of stills and who last wrote it. `next` marks the video
 * waiting for the coach, whose button stands out (issue #83).
 */
export type MessageVideoMarkup = { draft: { stills: number; writtenBy: 'coach' | 'agent' } | null; next: boolean; open: () => void };

/**
 * A tap on a still's timestamp chip (issue #290): play this video from
 * `timeMs`. Each tap carries a new `nonce`, so tapping the same chip twice
 * seeks twice.
 */
export type MessageVideoSeek = { timeMs: number; nonce: number };

/** What a review brief (issue #85) does to its video: move it, or put another beside it. */
export type BriefPlayer = { show: (timeMs: number, play: boolean) => void; compare: (beside: ReactNode) => void };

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

/** Coach OS can show or mark up this video now, from Stream or its archive copy. */
export const videoPlayable = (video: MessageVideoView) => video.status === 'ready' || (video.status === 'expired' && Boolean(video.archived_at));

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
 * In Coach OS (issue #83) the video leads its message: it rests on a frame at
 * the left, with `details` (who, when, what they wrote and the exercise), Mark
 * up, `later` and a More menu beside it. Playing it or setting its marks gives
 * it the full width. A video with a movement start (issue #78) begins about a
 * second before it, and says so beside From the beginning. `onMark` lets the
 * coach set the marks. A frame that cannot load leaves the play control. A
 * review `brief` (issue #85) sits beside the video, open or not. Its times play
 * the archive copy when there is one, which can stop on an exact frame.
 */
export default function MessageVideo({ video, coach, sender, loadPlayback, archiveUrl, download = null, markup = null, onMark = null, suggestions = [], seek = null, loadPoster, details, later, brief }: {
  video: MessageVideoView;
  coach: boolean;
  sender: 'coach' | 'client';
  loadPlayback: () => Promise<string>;
  archiveUrl: string | null;
  download?: MessageVideoDownload | null;
  markup?: MessageVideoMarkup | null;
  onMark?: ((change: VideoMarkChange | null) => Promise<void>) | null;
  /** The stills an agent suggests for this video, waiting for the coach (issue #84). */
  suggestions?: VideoSuggestion[];
  seek?: MessageVideoSeek | null;
  /** A signed still from `timeSeconds` into the video. */
  loadPoster?: (timeSeconds: number) => Promise<string>;
  details?: ReactNode;
  later?: ReactNode;
  brief?: ((player: BriefPlayer) => ReactNode) | null;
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
  // The archive copy rests on its poster frame until it has been played.
  const [archiveOpen, setArchiveOpen] = useState(false);
  // A brief's time plays the archive copy even while Stream still has the video.
  const [preferArchive, setPreferArchive] = useState(false);
  const local = video.status === 'expired' || preferArchive;
  const pendingShow = useRef<{ timeMs: number; play: boolean } | null>(null);
  const [shows, setShows] = useState(0);
  const [beside, setBeside] = useState<ReactNode>(null);
  const media = useRef<HTMLDivElement>(null);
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
  const playable = videoPlayable({ ...video, archived_at: archived ? 1 : null });
  const posterMs = posterTime(video.marks, measuredSeconds ?? video.duration_seconds);
  const [poster, setPoster] = useState<{ url: string; ms: number } | null>(null);
  // Signed once the video is near the screen, so a long thread does not sign them all.
  useEffect(() => {
    if (!coach || !loadPoster || video.status !== 'ready' || !root.current) return;
    let current = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      loadPoster(posterMs / 1000).then(url => { if (current) setPoster({ url, ms: posterMs }); }, () => { if (current) setPoster(null); });
    }, { rootMargin: '400px' });
    observer.observe(root.current);
    return () => { current = false; observer.disconnect(); };
  }, [coach, video.status, posterMs]);
  function cueArchive() {
    const copy = archivePlayer.current;
    if (!copy || copy.readyState < 1 || archiveOpen) return;
    const from = posterTime(video.marks, Number.isFinite(copy.duration) ? copy.duration : video.duration_seconds) / 1000;
    if (copy.currentTime !== from) copy.currentTime = from;
  }
  useEffect(cueArchive, [posterMs, archiveOpen]);
  function playArchive(fromMs: number) {
    const copy = archivePlayer.current;
    if (!copy) return;
    setArchiveOpen(true);
    copy.currentTime = fromMs / 1000;
    void copy.play().catch(() => undefined);
  }
  /** Moves the open player, or opens one there. Stream starts on the whole second before. */
  function show(timeMs: number, playing: boolean) {
    if (marking) closeMarks();
    if (!archived || !archiveUrl) { scrollOnPlayer.current = true; void play(timeMs); return; }
    // A Stream player still on its way must not take over.
    playRequest.current++;
    setState('idle');
    pendingShow.current = { timeMs, play: playing };
    setIframeUrl(null); setPreferArchive(true); setArchiveOpen(true);
    setShows(count => count + 1);
  }
  function showPending() {
    const copy = archivePlayer.current;
    const next = pendingShow.current;
    if (!copy || copy.readyState < 1 || !next) return;
    pendingShow.current = null;
    copy.currentTime = next.timeMs / 1000;
    if (next.play) void copy.play().catch(() => undefined); else copy.pause();
  }
  useEffect(() => {
    if (!shows) return;
    showPending();
    // Not smoothly: a thread just opened drops its New line when it is marked read, and the shift stops a scroll under way.
    media.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, [shows]);
  /** The archive copy would not play. Stream still has the video. */
  function archiveFailed() {
    if (video.status === 'expired' || !preferArchive) return;
    const timeMs = pendingShow.current?.timeMs ?? Math.round((archivePlayer.current?.currentTime ?? 0) * 1000);
    pendingShow.current = null;
    setPreferArchive(false); setArchiveOpen(false);
    void play(timeMs);
  }
  async function saveMarks(change: VideoMarkChange | null) {
    setMarkSaving(true); setMarkFailure('');
    try { await onMark?.(change); }
    catch (error) { setMarkFailure((error as Error).message || 'The marks could not be saved.'); }
    finally { setMarkSaving(false); }
  }
  function openMarks() { setMarkFailure(''); setMarking(true); }
  function closeMarks() { setMarking(false); setIframeUrl(null); setArchiveOpen(false); setPreferArchive(false); }
  useEffect(() => { if (marking) media.current?.focus(); }, [marking]);
  useEffect(() => {
    if (!seek || seek.nonce === handledSeek.current) return;
    // The player comes back first; this runs again once it has.
    if (marking) { closeMarks(); return; }
    handledSeek.current = seek.nonce;
    root.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (local) {
      playArchive(seek.timeMs);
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

  if (coach) {
    const label = state === 'loading' ? 'Loading video…' : `Play video${length(video.duration_seconds)}`;
    const cover = (onPlay: () => void) => <>
      <button type="button" className="comm-video-cover" disabled={state === 'loading'} aria-label={label} onClick={onPlay}>
        <span className="comm-video-cover-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="30" height="30"><path d="M8 5.5v13l11-6.5z" fill="currentColor" /></svg></span>
      </button>
      {video.duration_seconds !== null && <span className="comm-video-length" aria-hidden="true">{videoDuration(video.duration_seconds)}</span>}
      {markup?.draft && <span className="comm-video-draft">{draftText(markup.draft.writtenBy)}{markup.draft.stills > 0 && ` · ${markup.draft.stills} ${markup.draft.stills === 1 ? 'still' : 'stills'}`}</span>}
    </>;
    const stateBox = (role: 'status' | 'note', text: string, failed = false) => <p className="comm-video-box" role={role} data-failed={failed || undefined}>{text}</p>;
    const inline = { aspectRatio: String(video.aspect ?? 9 / 16) };
    const shown = marking && onMark && download
      ? <Suspense fallback={<p className="comm-video-state" role="status">Preparing video…</p>}>
        <MovementMarks marks={video.marks ?? null} frame={frame} loadSource={download.ensure} saving={markSaving} saveFailure={markFailure} onSave={change => void saveMarks(change)}
          onClose={() => { closeMarks(); root.current?.querySelector<HTMLElement>('.comm-video-more > summary')?.focus(); }} />
      </Suspense>
      : local ? (playable && archiveUrl
        ? <div className="comm-video-poster" style={archiveOpen ? undefined : inline}>
          <video ref={archivePlayer} controls={archiveOpen} playsInline preload="metadata" src={archiveUrl} style={archiveOpen ? frame : undefined} aria-label="Video message" aria-hidden={!archiveOpen || undefined}
            onLoadedMetadata={event => { const { duration } = event.currentTarget; setMeasuredSeconds(Number.isFinite(duration) ? duration : null); cueArchive(); showPending(); }} onError={archiveFailed} />
          {!archiveOpen && cover(() => playArchive(startMs))}
        </div>
        : stateBox('note', 'This video expired before it was archived.', true))
      : video.status === 'uploading' ? (video.abandoned ? stateBox('note', own ? 'This video did not finish uploading. Send it again.' : 'This video did not finish uploading.', true) : stateBox('status', 'Uploading video…'))
      : video.status === 'processing' ? stateBox('status', 'Processing video… It will play here when it is ready.')
      : video.status === 'error' ? stateBox('note', own ? 'This video could not be processed. Try sending it again.' : 'This video could not be processed.', true)
      : iframeUrl ? <MessageVideoFrame key={player} src={iframeUrl} aspect={video.aspect} />
      : <div className="comm-video-poster" style={inline}>
        {poster?.ms === posterMs && <img src={poster.url} alt="" onError={() => setPoster(null)} />}
        {cover(playFromStart)}
      </div>;
    const open = playable && (marking || archiveOpen || Boolean(iframeUrl));
    // An open Stream player says what it skipped: nothing after From the beginning or a tap on a still's time.
    const begins = marking ? 0 : iframeUrl ? skippedMs : startMs;
    const canSave = playable && download && archiveUrl;
    const suggested = suggestedStillCount(suggestions);
    return <div ref={setRoot} className="comm-video comm-video-lead" data-wide={(video.aspect ?? 0) >= 1 || !playable || undefined} data-open={open || undefined} data-brief={(brief && !marking) || undefined} data-compare={(beside && !marking) || undefined}>
      <div ref={media} className="comm-video-media" tabIndex={-1}>{shown}{!marking && beside}</div>
      <div className="comm-video-details">
        {details}
        {playable && begins > 0 && <p className="comm-muted comm-video-skip">
          Starts at {videoDuration(begins / 1000)}{video.marks?.setBy === 'agent' && ', suggested'} · <button type="button" className="comm-text-link" disabled={state === 'loading'} onClick={() => { if (local) playArchive(0); else void play(null); }}>From the beginning</button>
        </p>}
        {playable && markup && suggested > 0 && <p className="comm-muted comm-video-suggested">{suggested} suggested {suggested === 1 ? 'still' : 'stills'} waiting in Mark up</p>}
        {(later || (playable && markup) || canSave) && <div className="comm-video-actions">
          {playable && markup && <button type="button" className={markup.next ? 'comm-primary' : undefined} onClick={markup.open}>{markup.draft ? 'Resume mark-up' : 'Mark up'}</button>}
          {later}
          {canSave && <MessageMenu label="More" className="comm-video-more">{close => <>
            <button type="button" disabled={saving === 'preparing'} onClick={() => { close(); void save(); }}>Download video</button>
            {onMark && <button type="button" disabled={marking || state === 'loading' || markSaving} onClick={() => { close(); openMarks(); }}>{video.marks?.startMs == null ? 'Set movement start' : 'Correct movement start'}</button>}
          </>}</MessageMenu>}
        </div>}
        {saving === 'preparing' && <p className="comm-muted" role="status">Preparing download…{progress === null ? '' : ` ${progress}%`}</p>}
        {saving === 'failed' && <p className="comm-video-state" role="alert">{savingFailure || 'The video could not be downloaded.'}</p>}
        {markFailure && !marking && <p className="comm-video-state" role="alert">{markFailure}</p>}
        {state === 'failed' && <p className="comm-video-state" role="alert">{failure || 'The video could not load.'} {iframeUrl ? 'Try again.' : 'Press play to try again.'}</p>}
        {open && archived && <p className="comm-muted">{video.status === 'expired' ? 'Played from the Coach OS archive. Stream deleted this video after 90 days.' : 'Archived in Coach OS'}</p>}
      </div>
      {brief?.({ show, compare: next => { setBeside(next); if (next) show(startMs, true); } })}
    </div>;
  }

  if (video.status === 'expired') return <p className="comm-video-state" role="note">{`This video can no longer be played here. Ask ${branding.coachName} if you need it.`}</p>;
  if (video.status === 'uploading') {
    if (video.abandoned) return <p className="comm-video-state" role="note">{own ? 'This video did not finish uploading. Send it again.' : 'This video did not finish uploading.'}</p>;
    return <p className="comm-video-state" role="status">Uploading video…</p>;
  }
  if (video.status === 'processing') return <p className="comm-video-state" role="status">Processing video… It will play here when it is ready.</p>;
  if (video.status === 'error') return <p className="comm-video-state" role="note">{own ? 'This video could not be processed. Try sending it again.' : 'This video could not be processed.'}</p>;

  if (iframeUrl) {
    return <figure ref={setRoot} className="comm-video">
      <MessageVideoFrame key={player} src={iframeUrl} aspect={video.aspect} />
      {state === 'failed' && <p className="comm-video-state" role="alert">{failure || 'The video could not load.'} Try again.</p>}
    </figure>;
  }
  return <div ref={setRoot} className="comm-video">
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
    {state === 'failed' && <p className="comm-video-state" role="alert">{failure || 'The video could not load.'} Tap play to try again.</p>}
  </div>;
}
