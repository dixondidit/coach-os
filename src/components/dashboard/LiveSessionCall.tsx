import { useCallback, useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Maximize, Mic, MicOff, Minimize, Video, VideoOff } from 'lucide-react';
import { brandingFromDocument } from '../../lib/coachBranding';
import {
  RealtimeKitProvider,
  useRealtimeKitClient,
  useRealtimeKitMeeting,
  useRealtimeKitSelector,
  type RTKParticipant,
} from '@cloudflare/realtimekit-react';
import type { AnatomyPlayback, LiveSessionActiveResponse, LiveSessionJoinResponse, LiveShape, ShownMedia } from '../../lib/realtimeProtocol';
import { AGENDA_LINE_TYPE, ANATOMY_PLAYBACK_TYPE, callPayload, liveSessionClientOptions, parseCallMessage, SHOWN_MEDIA_TYPE, SIGNAL_BOARD_TYPE, TELESTRATION_TYPE } from '../../lib/realtimeProtocol';
import type { AgendaShown } from '../../lib/liveAgendaLine';
import { playChime, primeChime } from '../../lib/liveChime';
import { formatCountdown, receivedTimer, TIMER_END_SHOW_MS, type LocalTimer } from '../../lib/liveSignals';
import LiveShownMedia from './LiveShownMedia';
import LiveClipIndicator from './LiveClipIndicator';
import TelestrationCanvas from './TelestrationCanvas';

/** How long the control bar stays up after interaction. */
export const CONTROLS_IDLE_MS = 4000;
/** A phone on its side: too short for the board under the picture, so it goes on the right. */
export const BOARD_SIDE_QUERY = '(orientation: landscape) and (max-height: 500px)';

/** Self preview shape: portrait phones get a tall tile, landscape a wide one. */
export function pipAspect(portrait: boolean): '3 / 4' | '4 / 3' {
  return portrait ? '3 / 4' : '4 / 3';
}

/**
 * The board's numbers, sized by the board's own box (container query units),
 * as large as fits: "59:59" and "999" fit at every size. Both up sit side by
 * side on a wide board and stacked on a tall one (on the right, or under a
 * portrait phone picture); pass which as `stacked`.
 */
export function boardFontSize(stacked: boolean, both: boolean, which: 'count' | 'timer'): string {
  // "59:59" is about 3.1em wide and "999" about 2.1em in a heavy system font, so each width cap leaves a margin.
  if (both) return stacked ? 'min(30cqh, 29cqw)' : 'min(60cqh, 14cqw)';
  if (which === 'count') return stacked ? 'min(62cqh, 42cqw)' : 'min(66cqh, 42cqw)';
  return stacked ? 'min(70cqh, 29cqw)' : 'min(75cqh, 29cqw)';
}

/**
 * The agenda line (#611) at the left end of the board, or the top of a tall
 * one: the current line large, the next one dim under it, each on one line
 * that truncates with an ellipsis. Sized by its own box, like the numbers.
 */
function AgendaLineView({ now, next }: { now: string; next: string }) {
  return (
    <div role="group" aria-label="Agenda" className="flex w-full min-w-0 flex-col justify-center gap-[0.12em] px-[5cqw] text-left" style={{ fontSize: 'min(30cqh, 11cqw)' }}>
      <p className="m-0 truncate font-extrabold leading-tight" data-agenda="now">{now}</p>
      {next && (
        <p className="m-0 truncate text-[0.55em] font-semibold leading-tight text-white/55" data-agenda="next">
          <span className="mr-[0.6em] text-[0.75em] tracking-[0.3em]">NEXT</span>{next}
        </p>
      )}
    </div>
  );
}

/** Whether a media query matches, following changes. */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(list.matches);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** The camera after `currentId` in the list, wrapping; null with fewer than two cameras. */
export function nextVideoDevice<T extends { deviceId: string }>(devices: T[], currentId: string | undefined): T | null {
  if (devices.length < 2) return null;
  const index = devices.findIndex((device) => device.deviceId === currentId);
  return devices[(index + 1) % devices.length];
}

/** Only the front camera reads as a mirror; an unlabelled camera is left unmirrored. */
export function mirrorsSelf(label: string | undefined): boolean {
  return !!label && /front|user|facetime/i.test(label);
}

/** The reason a join POST failed, in words for a client. */
export function joinErrorMessage(status: number): string {
  if (status === 404) return 'This session has ended.';
  if (status === 503) return 'Live sessions are not available right now.';
  if (status === 403) return 'You are not able to join this session.';
  return 'Could not join. Try again.';
}

type Phase = 'loading' | 'none' | 'ready' | 'joining' | 'joined' | 'ended';

const page = 'fixed inset-0 flex flex-col items-center justify-center gap-4 bg-black px-6 text-center text-white';
const bigButton = 'min-h-14 rounded-xl bg-white px-8 text-lg font-semibold text-black';

function Leave() {
  return (
    <a href="/dashboard" className="min-h-11 content-center rounded-lg border border-white/40 px-5 text-sm font-semibold text-white">
      Back to dashboard
    </a>
  );
}

/** The small tile in the top corner of the picture: the client's own camera, or the coach's while he draws on the client's video. */
const PIP_CLASS = 'absolute right-3 z-10 w-[clamp(7rem,13vw,11rem)] rounded-lg bg-black object-cover ring-1 ring-white/40';
const pipStyle = (portrait: boolean): React.CSSProperties => ({
  top: 'calc(env(safe-area-inset-top) + 4.5rem)',
  aspectRatio: pipAspect(portrait),
  marginRight: 'env(safe-area-inset-right)',
});

function RemoteView({ participant, objectFit, onBlocked, unlock, pip, portrait, hidden, presentation, onPlayback }: {
  participant: RTKParticipant;
  objectFit: 'cover' | 'contain';
  onBlocked: () => void;
  unlock: number;
  /** The coach is drawing on the client's own video, which takes the screen; his goes to the corner. */
  pip: boolean;
  portrait: boolean;
  /** A demo or image is shown in his place (#601): his video is hidden, not removed, and his audio carries on. */
  hidden: boolean;
  presentation?: string;
  onPlayback: (status: AnatomyPlayback) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [audioTrack, setAudioTrack] = useState<MediaStreamTrack | undefined>(participant.audioEnabled ? participant.audioTrack : undefined);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    participant.registerVideoElement(el);
    return () => participant.deregisterVideoElement(el);
  }, [participant]);

  // The coach sends the selection after publishing its first frame. Confirm
  // receipt only after this device actually displays new video, even on rejoin.
  useEffect(() => {
    const video = videoRef.current;
    if (!presentation || !video) return;
    const timeout = window.setTimeout(() => onPlayback('failed'), 8000);
    const seen = () => {
      if (document.hidden || !video.videoWidth || video.paused) return;
      window.clearTimeout(timeout);
      onPlayback('started');
      video.removeEventListener('timeupdate', seen);
    };
    let frame = 0;
    if (video.requestVideoFrameCallback) {
      const check = () => {
        if (document.hidden || !video.videoWidth || video.paused) frame = video.requestVideoFrameCallback(check);
        else seen();
      };
      frame = video.requestVideoFrameCallback(check);
    } else video.addEventListener('timeupdate', seen);
    return () => {
      window.clearTimeout(timeout);
      if (frame) video.cancelVideoFrameCallback(frame);
      video.removeEventListener('timeupdate', seen);
    };
  }, [participant, presentation, onPlayback]);

  useEffect(() => {
    const onAudio = (payload: { audioEnabled: boolean; audioTrack: MediaStreamTrack }) => setAudioTrack(payload.audioEnabled ? payload.audioTrack : undefined);
    participant.on('audioUpdate', onAudio);
    setAudioTrack(participant.audioEnabled ? participant.audioTrack : undefined);
    return () => {
      participant.off('audioUpdate', onAudio);
    };
  }, [participant]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    if (!audioTrack) {
      el.srcObject = null;
      return;
    }
    el.srcObject = new MediaStream([audioTrack]);
    el.play().catch(onBlocked);
    return () => {
      el.srcObject = null;
    };
  }, [audioTrack, unlock, onBlocked]);

  return (
    <>
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        aria-label={presentation ? 'Live 3D demo' : undefined}
        className={presentation ? 'order-1 min-h-0 min-w-0 w-full flex-1 object-contain' : `${pip ? PIP_CLASS : 'absolute inset-0 h-full w-full bg-black'} ${hidden ? 'invisible' : ''}`}
        style={presentation ? undefined : pip ? pipStyle(portrait) : { objectFit }}
      />
      <audio ref={audioRef} autoPlay playsInline />
    </>
  );
}

/** Keep the phone awake in the preview and on the call, where supported. */
export function useCallWakeLock(enabled: boolean) {
  useEffect(() => {
    if (!enabled || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let released = false;
    const acquire = async () => {
      if (released || (lock && !lock.released)) return;
      try {
        const sentinel = await navigator.wakeLock.request('screen');
        // Left while the request was pending: let the screen sleep again.
        if (released) void sentinel.release().catch(() => {});
        else lock = sentinel;
      } catch {
        // Denied or low battery: the call still works.
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void acquire();
    };
    void acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      released = true;
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release().catch(() => {});
      lock = null;
    };
  }, [enabled]);
}

export function Stage({ onEnded, onFailed }: {
  onEnded: () => void;
  onFailed: (devices: { audio: boolean; video: boolean }) => void;
}) {
  const { meeting } = useRealtimeKitMeeting();
  const remotes = useRealtimeKitSelector((m) => m.participants.joined.toArray());
  const stageRef = useRef<HTMLDivElement>(null);
  const selfRef = useRef<HTMLVideoElement>(null);
  const [selfVideo, setSelfVideo] = useState<HTMLVideoElement | null>(null);
  const idleTimer = useRef<number>(0);

  const [audioOn, setAudioOn] = useState(meeting.self.audioEnabled);
  const [videoOn, setVideoOn] = useState(meeting.self.videoEnabled);
  const [fit, setFit] = useState<'cover' | 'contain'>('cover');
  const [fullscreen, setFullscreen] = useState(false);
  const [showSelf, setShowSelf] = useState(true);
  const portrait = useMediaQuery('(orientation: portrait)');
  const side = useMediaQuery(BOARD_SIDE_QUERY);
  const wide = useMediaQuery('(min-width: 600px)');
  const landscape = useMediaQuery('(orientation: landscape) and (min-width: 568px)');
  const [controls, setControls] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const [unlock, setUnlock] = useState(0);
  const [cameraCount, setCameraCount] = useState(0);
  const [mirror, setMirror] = useState(false);
  const [count, setCount] = useState(0);
  const [timer, setTimer] = useState<LocalTimer>(null);
  // A finished timer shows an inverted 0:00 for TIMER_END_SHOW_MS, then leaves the board.
  const [ended, setEnded] = useState(false);
  // Changes once a second while a timer runs, so the board redraws only when its number does.
  const [, setShownSecond] = useState('');
  const [shown, setShown] = useState<ShownMedia>(null);
  const anatomy = shown?.kind === 'anatomy';
  const presented = anatomy && shown.presented;
  const landscapeDemo = anatomy && landscape;
  const shownRef = useRef<ShownMedia>(null);
  const [shownAt, setShownAt] = useState('');
  const latestShow = useRef('');
  const reportPlayback = useCallback(async (status: AnatomyPlayback) => {
    if (!shownAt || shownAt !== latestShow.current) return;
    try {
      const payload = callPayload({ type: ANATOMY_PLAYBACK_TYPE, payload: { sentAt: shownAt, status } });
      await meeting.participants.broadcastMessage(ANATOMY_PLAYBACK_TYPE, payload);
    } catch {
      // A missing receipt leaves the coach at "Sent", never a false confirmation.
    }
  }, [meeting, shownAt]);

  const [marks, setMarks] = useState<LiveShape[]>([]);
  const [agenda, setAgenda] = useState<AgendaShown>({ on: false, now: '', next: '' });
  const [error, setError] = useState<string | null>(null);
  const { coachName } = brandingFromDocument();

  const showControls = useCallback(() => {
    setControls(true);
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setControls(false), CONTROLS_IDLE_MS);
  }, []);

  useEffect(() => {
    showControls();
    return () => window.clearTimeout(idleTimer.current);
  }, [showControls, anatomy]);

  // The browser can also exit fullscreen with Escape or a swipe.
  const wasFullscreen = useRef(false);
  useEffect(() => {
    const sync = () => {
      const filled = document.fullscreenElement === stageRef.current;
      setFullscreen(filled);
      if (filled) wasFullscreen.current = true;
    };
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  const refreshCameras = useCallback(() => {
    meeting.self
      .getVideoDevices()
      .then((devices) => setCameraCount(devices.length))
      .catch(() => {});
    setMirror(mirrorsSelf(meeting.self.getCurrentDevices().video?.label));
  }, [meeting]);

  useEffect(() => {
    const onRoomLeft = ({ state }: { state: string }) => {
      if (state === 'ended' || state === 'kicked' || state === 'left') onEnded();
      // The SDK gave up reconnecting, without its own cleanup: release the camera and offer a fresh join.
      else if (state === 'failed' || state === 'rejected') {
        // Cleanup can emit a second 'left' and dismiss the retry screen.
        meeting.self.off('roomLeft', onRoomLeft);
        meeting.self.cleanUpTracks();
        onFailed({ audio: audioOn, video: videoOn });
      }
    };
    const onAudio = (p: { audioEnabled: boolean }) => setAudioOn(p.audioEnabled);
    const onVideo = (p: { videoEnabled: boolean }) => setVideoOn(p.videoEnabled);
    const onMessage = (event: unknown) => {
      const message = parseCallMessage(event);
      if (message?.type === SHOWN_MEDIA_TYPE) {
        if (!meeting.participants.joined.toArray().length) return;
        const { media, sentAt } = message.payload;
        if (Date.parse(sentAt) < Date.parse(latestShow.current)) return;
        latestShow.current = sentAt;
        setShownAt(sentAt);
        // Marks belong to what they were drawn on (#602): new media, or none, drops them. The same media sent again keeps them.
        if (shownMediaIdentity(media) !== shownMediaIdentity(shownRef.current)) setMarks([]);
        shownRef.current = media;
        setShown(media);
      } else if (message?.type === TELESTRATION_TYPE) setMarks(message.payload.shapes);
      else if (message?.type === AGENDA_LINE_TYPE) setAgenda(message.payload);
      else if (message?.type === SIGNAL_BOARD_TYPE) {
        // The time left counts from arrival, on this device's clock.
        const { count, timer } = message.payload;
        const now = Date.now();
        setCount(count);
        setTimer((current) => receivedTimer(current, timer, now));
        // A new timer replaces a finished one's 0:00; any other board lets it finish showing.
        if (timer && timer.state !== 'ended') setEnded(false);
      }
    };
    meeting.self.on('roomLeft', onRoomLeft);
    meeting.self.on('audioUpdate', onAudio);
    meeting.self.on('videoUpdate', onVideo);
    meeting.participants.on('broadcastedMessage', onMessage);
    refreshCameras();
    return () => {
      meeting.self.off('roomLeft', onRoomLeft);
      meeting.self.off('audioUpdate', onAudio);
      meeting.self.off('videoUpdate', onVideo);
      meeting.participants.off('broadcastedMessage', onMessage);
    };
  }, [meeting, onEnded, onFailed, refreshCameras, audioOn, videoOn]);

  useEffect(() => {
    if (remotes.length) return;
    latestShow.current = '';
    shownRef.current = null;
    setShown(null);
    setShownAt('');
    setMarks([]);
  }, [remotes.length]);

  // A running timer ticks on this device's clock and, at zero, chimes and shows 0:00.
  // It ends on the dot, not at the next tick, so a board that arrives just after zero finds it already ended and cannot cancel the chime.
  useEffect(() => {
    if (timer?.state !== 'running') return;
    const interval = window.setInterval(() => setShownSecond(formatCountdown(timer.endsAt - Date.now())), 250);
    const end = window.setTimeout(() => {
      playChime();
      setTimer(null);
      setEnded(true);
    }, Math.max(0, timer.endsAt - Date.now()));
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(end);
    };
  }, [timer]);

  useEffect(() => {
    if (!ended) return;
    const timeout = window.setTimeout(() => setEnded(false), TIMER_END_SHOW_MS);
    return () => window.clearTimeout(timeout);
  }, [ended]);

  useEffect(() => {
    const el = selfRef.current;
    if (!el) return;
    setSelfVideo(el);
    meeting.self.registerVideoElement(el, true);
    return () => meeting.self.deregisterVideoElement(el, true);
  }, [meeting]);

  // Closing the tab or swiping away leaves the call, so the coach is not left with a frozen tile.
  useEffect(() => {
    const leave = () => void meeting.leave().catch(() => {});
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, [meeting]);

  useCallWakeLock(true);

  const run = async (action: () => Promise<unknown>, failure: string) => {
    setError(null);
    try {
      await action();
    } catch {
      setError(failure);
    }
  };

  // Fullscreen the whole stage so the board, drawings and controls stay with the video.
  const toggleFullscreen = () => {
    const stage = stageRef.current;
    if (!stage) return;
    return run(
      () => document.fullscreenElement === stage ? document.exitFullscreen() : stage.requestFullscreen({ navigationUI: 'hide' }),
      'Could not change fullscreen mode.',
    );
  };

  // On a touch screen the first tap on the picture fills the screen, once, so a
  // client who leaves fullscreen stays out. Not at Join: iPad Safari hides its
  // camera and microphone prompt behind a fullscreen page. Not on click: Safari
  // sends none for a tap that brings the controls back.
  const pressedAt = useRef({ x: 0, y: 0 });
  const fillOnFirstTap = (event: React.PointerEvent) => {
    if (wasFullscreen.current || !document.fullscreenEnabled || event.pointerType === 'mouse') return;
    if ((event.target as Element).closest('button, a, input')) return;
    // Turning a 3D demo is not a tap.
    if (Math.hypot(event.clientX - pressedAt.current.x, event.clientY - pressedAt.current.y) > 10) return;
    wasFullscreen.current = true;
    void stageRef.current?.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  };

  const flip = () =>
    run(async () => {
      const devices = await meeting.self.getVideoDevices();
      const next = nextVideoDevice(devices, meeting.self.getCurrentDevices().video?.deviceId);
      if (!next) return;
      await meeting.self.setDevice(next);
      refreshCameras();
    }, 'Could not switch camera.');

  const leave = async () => {
    try {
      await meeting.leave();
    } finally {
      onEnded();
    }
  };

  const onBlocked = useCallback(() => setBlocked(true), []);
  // While the coach draws on the client's video, it fills the screen, whole (contain), so every mark lands where he put it.
  // While he shows a demo or image, that takes the picture instead; marks then belong to a shown image and are drawn on it (#602).
  const marked = marks.length > 0 && !shown;
  const pill = 'inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full px-1.5 text-sm font-semibold whitespace-nowrap @lg:min-h-12 @lg:min-w-12 @lg:px-3 ';
  const MicIcon = audioOn ? Mic : MicOff;
  const CameraIcon = videoOn ? Video : VideoOff;
  const PreviewIcon = showSelf ? EyeOff : Eye;
  const FullscreenIcon = fullscreen ? Minimize : Maximize;
  const previewLabel = showSelf ? 'Hide self-view' : 'Show self-view';
  const fullscreenLabel = fullscreen ? 'Exit fullscreen' : 'Fullscreen';
  const showTimer = timer !== null || ended;
  const agendaUp = agenda.on && !!agenda.now;
  const numbers = count > 0 || showTimer;
  const board = numbers || agendaUp;
  const both = count > 0 && showTimer;
  const outsideSideBoard = board && side && !landscapeDemo;
  const stackAgenda = landscapeDemo || side || (portrait && !wide && !anatomy);
  // On a short phone the interactive player also needs space for its cues.
  // Keep the agenda above the numbers but put reps and time on the same row.
  const stackNumbers = stackAgenda && !(landscapeDemo && side && !presented);
  // Leave space for the interactive demo and its controls on portrait phones.
  const boardHeight = anatomy && !wide ? 'clamp(7.5rem, 20%, 10rem)'
    : wide ? 'min(18%, 10rem)' : portrait ? '44%' : '30%';
  const number = 'font-extrabold leading-none tabular-nums';

  // The same board stays visible while a demo loads, plays or falls back.
  const signalBoard = board && (
    <section
      aria-label="Reps and timer"
      className={landscapeDemo ? 'live-demo-board' : `shrink-0 bg-black ${side ? 'border-l border-white/25' : 'border-t border-white/25'}`}
      style={landscapeDemo ? undefined : {
        containerType: 'size',
        ...(side
          ? { width: anatomy ? '32%' : '40%', paddingRight: 'env(safe-area-inset-right)' }
          : { height: boardHeight, paddingBottom: 'env(safe-area-inset-bottom)' }),
      }}
    >
      <div className={`flex h-full w-full ${stackAgenda ? 'flex-col' : 'flex-row'}`}>
        {agendaUp && (
          // Beside the numbers it takes the left end (the top of a tall board); alone, the whole board.
          <div className="flex min-h-0 min-w-0" style={{ containerType: 'size', flex: numbers ? `0 0 ${stackAgenda ? '34%' : '42%'}` : '1 1 auto' }}>
            <AgendaLineView now={agenda.now} next={agenda.next} />
          </div>
        )}
        {numbers && (
          // The numbers size by their own box, so with no agenda line they look as they did before it.
          <div className="min-h-0 min-w-0 flex-1" style={{ containerType: 'size' }}>
            <div className={`flex h-full w-full items-center justify-center ${stackNumbers ? 'flex-col gap-[6cqh]' : 'flex-row gap-[6cqw]'}`}>
              {count > 0 && (
                <div role="group" aria-label="Rep count" className={`flex flex-col items-center ${number}`} style={{ fontSize: boardFontSize(stackNumbers, both, 'count') }}>
                  <span>{count}</span>
                  <span className="mt-[0.08em] text-[max(0.7rem,0.14em)] font-semibold tracking-[0.3em] text-white/70">REPS</span>
                </div>
              )}
              {showTimer && (
                <div
                  role="group"
                  aria-label="Timer"
                  data-state={ended ? 'ended' : timer?.state}
                  className={`${number} ${ended ? 'rounded-[0.08em] bg-white px-[0.1em] text-black' : 'text-[#ffd60a]'} ${timer?.state === 'paused' ? 'opacity-60' : ''}`}
                  style={{ fontSize: boardFontSize(stackNumbers, both, 'timer') }}
                >
                  {timer ? formatCountdown(timer.state === 'running' ? timer.endsAt - Date.now() : timer.remainingMs) : '0:00'}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );

  return (
    <div
      ref={stageRef}
      className={`live-call fixed inset-0 flex overflow-hidden bg-black text-white ${side ? 'flex-row' : 'flex-col'}`}
      style={{ height: '100dvh' }}
      onPointerDown={(event) => {
        pressedAt.current = { x: event.clientX, y: event.clientY };
        showControls();
      }}
      onPointerUp={fillOnFirstTap}
      onPointerMove={anatomy ? showControls : undefined}
      onFocusCapture={showControls}
    >
      <div
        className={`relative min-h-0 min-w-0 flex-1 overflow-hidden ${landscapeDemo ? 'live-demo-wide' : anatomy ? 'flex flex-col' : ''}`}
        style={anatomy ? {
          paddingTop: 'env(safe-area-inset-top)',
          paddingLeft: 'env(safe-area-inset-left)',
          paddingRight: outsideSideBoard ? undefined : 'env(safe-area-inset-right)',
          paddingBottom: landscapeDemo ? 'env(safe-area-inset-bottom)' : undefined,
        } : undefined}
      >
        {/* Keep the registered video mounted when the call changes layout. */}
        <div className={landscapeDemo && presented ? 'live-demo-feed' : 'contents'}>
          {remotes.length === 0 ? (
            <p className="absolute inset-0 flex items-center justify-center text-sm text-white/70">Waiting for {coachName} to join</p>
          ) : (
            remotes.map((p) => <RemoteView key={p.id} participant={p} objectFit={fit} onBlocked={onBlocked} unlock={unlock} pip={marked} portrait={portrait}
              hidden={!!shown && !presented} presentation={presented ? shownAt : undefined} onPlayback={reportPlayback} />)
          )}
          {landscapeDemo && presented && signalBoard}
        </div>

        <div
          className={`pointer-events-none z-30 flex flex-col items-center gap-2 px-4 ${anatomy ? 'col-span-full max-h-[45dvh] overflow-y-auto empty:hidden' : 'absolute inset-x-0 top-0'}`}
          style={anatomy ? undefined : { paddingTop: 'calc(env(safe-area-inset-top) + 0.75rem)' }}
        >
          {blocked && (
            <button
              type="button"
              className="pointer-events-auto min-h-11 rounded-full bg-white px-5 text-sm font-semibold text-black"
              onClick={() => {
                // Play the call audio inside the tap, leaving other dashboard audio alone.
                const audio = stageRef.current?.querySelectorAll('audio') ?? [];
                const plays = [...audio].filter(el => el.srcObject).map(el => el.play());
                Promise.all(plays).then(() => setBlocked(false), () => setUnlock((n) => n + 1));
              }}
            >
              Tap to turn on sound
            </button>
          )}
          {error && <p className="rounded-lg bg-black/80 px-3 py-1 text-sm ring-1 ring-white/40" role="alert">{error}</p>}
        </div>

        {/* During a 3D demo the self-view and call controls sit outside the figure. */}
        <div className={anatomy && !landscapeDemo ? `flex min-h-11 shrink-0 items-center justify-between gap-3 py-1 pr-2 ${fullscreen ? 'pl-22' : 'pl-4'}` : 'contents'}>
          {anatomy && (
            // iPadOS puts its own close button over the first 80px of a fullscreen page's top left corner.
            <p className={`text-sm font-semibold ${landscapeDemo ? `col-start-1 row-start-2 mr-2 line-clamp-3 wrap-anywhere ${fullscreen ? 'ml-22' : 'ml-4'}` : 'truncate'}`}>
              {shown.name}
            </p>
          )}
          <video
            ref={selfRef}
            autoPlay
            playsInline
            muted
            aria-label={marked ? `Your video, marked up by ${coachName}` : 'Self-view'}
            className={marked ? 'absolute inset-0 h-full w-full bg-black object-contain'
              : anatomy ? `h-12 shrink-0 rounded-md object-cover ring-1 ring-white/40 sm:h-16 ${landscapeDemo ? 'col-start-3 row-start-2 mr-2 justify-self-end' : ''} ${showSelf ? '' : 'hidden'}`
              : `${PIP_CLASS} ${showSelf ? '' : 'invisible'}`}
            style={{ ...(marked ? {} : anatomy ? { aspectRatio: pipAspect(portrait) } : pipStyle(portrait)), transform: mirror ? 'scaleX(-1)' : undefined }}
          />
        </div>
        {marked && <TelestrationCanvas media={selfVideo} fit="contain" shapes={marks} mirrored={mirror} />}
        {shown && !presented && (
          <LiveShownMedia
            sentAt={shownAt}
            onPlayback={reportPlayback}
            media={shown}
            marks={marks}
            sideBoard={landscapeDemo && signalBoard}
          />
        )}

        <div
          role={anatomy ? 'group' : undefined}
          aria-label={anatomy ? 'Call controls' : undefined}
          className={`@container z-30 flex justify-center transition-opacity duration-200 ${anatomy ? 'col-start-2 row-start-2 shrink-0' : 'absolute inset-x-0 bottom-0'}
            ${controls ? '' : 'pointer-events-none opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100'}`}
          style={landscapeDemo ? undefined : anatomy ? { paddingBottom: board && !side ? undefined : 'env(safe-area-inset-bottom)' } : {
            paddingBottom: board && !side ? '1rem' : 'calc(env(safe-area-inset-bottom) + 1rem)',
            paddingLeft: 'env(safe-area-inset-left)',
            paddingRight: board && side ? undefined : 'env(safe-area-inset-right)',
          }}
        >
          <div className="flex flex-wrap justify-center gap-1 rounded-[2rem] bg-black/80 p-1.5 ring-1 ring-white/30 @lg:gap-2 @lg:p-2">
            <button type="button" className={pill + (audioOn ? 'bg-white/15' : 'bg-white text-black')}
              onClick={() => run(() => (audioOn ? meeting.self.disableAudio() : meeting.self.enableAudio()), 'Could not change microphone.')}>
              <MicIcon className="@lg:hidden" size={20} aria-hidden />
              <span className="sr-only @lg:not-sr-only">{audioOn ? 'Mic on' : 'Mic off'}</span>
            </button>
            <button type="button" className={pill + (videoOn ? 'bg-white/15' : 'bg-white text-black')}
              onClick={() => run(() => (videoOn ? meeting.self.disableVideo() : meeting.self.enableVideo()), 'Could not change camera.')}>
              <CameraIcon className="@lg:hidden" size={20} aria-hidden />
              <span className="sr-only @lg:not-sr-only">{videoOn ? 'Camera on' : 'Camera off'}</span>
            </button>
            {cameraCount > 1 && (
              <button type="button" className={pill + 'bg-white/15'} onClick={flip}>Flip</button>
            )}
            {!anatomy && (
              <button type="button" className={pill + 'bg-white/15'} onClick={() => setFit(fit === 'cover' ? 'contain' : 'cover')}>
                {fit === 'cover' ? 'Fit' : 'Fill'}
              </button>
            )}
            {!marked && (
              <button type="button" className={pill + 'bg-white/15'} title={previewLabel} onClick={() => setShowSelf(!showSelf)}>
                <PreviewIcon size={20} aria-hidden />
                <span className="sr-only @3xl:not-sr-only">{previewLabel}</span>
              </button>
            )}
            {document.fullscreenEnabled && (
              <button type="button" className={pill + 'bg-white/15'} title={fullscreenLabel} onClick={toggleFullscreen}>
                <FullscreenIcon size={20} aria-hidden />
                <span className="sr-only @3xl:not-sr-only">{fullscreenLabel}</span>
              </button>
            )}
            <button type="button" className={pill + 'bg-red-600'} onClick={leave}>Leave</button>
          </div>
        </div>
      </div>

      {!landscapeDemo && signalBoard}
      <LiveClipIndicator
        peer={remotes.length === 1 ? remotes[0] : null}
        besidePreview={anatomy && showSelf && !outsideSideBoard}
      />
    </div>
  );
}

/** The signed-in client's current session id, or null. The server scopes it to their sign-in. Throws when the lookup fails. */
async function currentSessionId(): Promise<string | null> {
  const response = await fetch('/api/communication/live-sessions/active');
  if (!response.ok) throw new Error(`Lookup failed: ${response.status}`);
  const data: LiveSessionActiveResponse = await response.json();
  return data.configured && data.session ? data.session.id : null;
}

export default function LiveSessionCall() {
  const [meeting, initMeeting] = useRealtimeKitClient();
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState<string | null>(null);
  const { coachName } = brandingFromDocument();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const id = await currentSessionId();
        if (!cancelled) setPhase(id ? 'ready' : 'none');
      } catch {
        if (!cancelled) setPhase('none');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const join = async () => {
    // Inside the tap, so iPhone and iPad Safari let the timer's chime play later.
    primeChime();
    setError(null);
    setPhase('joining');
    // Asked again at the tap: The coach may have restarted the session since this page loaded.
    let id: string | null;
    try {
      id = await currentSessionId();
    } catch {
      setError('Could not reach the server. Try again.');
      setPhase('ready');
      return;
    }
    if (!id) {
      setPhase('none');
      return;
    }
    let client: Awaited<ReturnType<typeof initMeeting>>;
    try {
      const response = await fetch(`/api/communication/live-sessions/${encodeURIComponent(id)}/join`, { method: 'POST' });
      if (!response.ok) {
        setError(joinErrorMessage(response.status));
        setPhase(response.status === 404 ? 'none' : 'ready');
        return;
      }
      const { token } = (await response.json()) as LiveSessionJoinResponse;
      client = await initMeeting(liveSessionClientOptions(token));
      if (!client) throw new Error('init failed');
      await client.join();
      setPhase('joined');
    } catch {
      // Turn the camera and microphone back off.
      client?.self.cleanUpTracks();
      setError('Could not connect. Check camera and microphone permissions, then try again.');
      setPhase('ready');
    }
  };

  const onEnded = useCallback(() => setPhase('ended'), []);
  const onFailed = useCallback(() => {
    setError('The connection dropped. Join again.');
    setPhase('ready');
  }, []);

  if (phase === 'joined' && meeting) {
    return (
      <RealtimeKitProvider value={meeting}>
        <Stage onEnded={onEnded} onFailed={onFailed} />
      </RealtimeKitProvider>
    );
  }
  if (phase === 'loading') return <div className={page}><p className="text-sm text-white/70">Loading</p></div>;
  if (phase === 'ended') {
    return <div className={page}><h1 className="text-xl font-semibold">Session ended</h1><Leave /></div>;
  }
  if (phase === 'none') {
    return (
      <div className={page}>
        <h1 className="text-xl font-semibold">No live session right now</h1>
        {error && <p className="text-sm text-white/70" role="alert">{error}</p>}
        <Leave />
      </div>
    );
  }
  return (
    <div className={page}>
      <h1 className="text-xl font-semibold">Live session with {coachName}</h1>
      {error && <p className="text-sm text-white/80" role="alert">{error}</p>}
      <button type="button" className={bigButton} disabled={phase === 'joining'} onClick={join}>
        {phase === 'joining' ? 'Joining' : 'Join session'}
      </button>
      <Leave />
    </div>
  );
}

function shownMediaIdentity(media: ShownMedia): string {
  if (!media) return 'none';
  if (media.kind === 'anatomy') {
    return `${media.presented ? 'presentation' : 'anatomy'}:${media.motionId}:${media.cameraPreset ?? ''}:${media.defaultPhase ?? ''}`;
  }
  return `${media.kind}:${media.url}`;
}
