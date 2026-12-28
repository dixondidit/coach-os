import { joinWindowOpen, type Appointment } from '../../../../src/lib/appointmentTime';
import type { useAppointments } from '../../../../src/lib/useAppointments';
import { coachTimeZone } from '../lib/dateKeys';
import { useRecording } from './RecordingSettings';
import { useLiveCamera } from './useLiveCamera';
import { usePresentationVideo, type Presentation } from './usePresentationVideo';
import LiveAnatomyPresentation from './LiveAnatomyPresentation';
import LiveDrawingTools from './LiveDrawingTools';
import { ExerciseAgenda, ExerciseAgendaContext } from './ExerciseAgenda';
import LiveRunSheet, { type RunPicker } from './LiveRunSheet';
import { LiveHud, LiveMenu, LiveSideNote, useWideWindow } from './LiveWideParts';
import { NOTE_LIMIT } from './SessionAgendaCard';
import type { AgendaExercise } from '../lib/sessionAgendaStore';
import { useContext, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  RealtimeKitProvider,
  useRealtimeKitClient,
  useRealtimeKitMeeting,
  useRealtimeKitSelector,
  type RTKParticipant,
} from '@cloudflare/realtimekit-react';
import {
  agendaLineMessage,
  ANATOMY_PLAYBACK_TYPE,
  callPayload,
  parseCallMessage,
  liveSessionClientOptions,
  shownMediaMessage,
  signalBoardMessage,
  TELESTRATION_MAX_SHAPES,
  telestrationMessage,
  type AnatomyPlayback,
  type CallMessage,
  type LiveSessionStartResponse,
  type LiveSessionSummary,
  type LiveShape,
  type LiveTool,
  type ShownMedia,
} from '../../../../src/lib/realtimeProtocol';
import { MARKUP_COLOURS } from '../../../../src/lib/frameMarkup';
import { playChime, primeChime } from '../../../../src/lib/liveChime';
import {
  DEFAULT_TIMER_MS,
  formatCountdown,
  LIVE_SHORTCUT_GROUPS,
  parseDuration,
  remainingMs,
  signalHotkey,
  signalTimer,
  stepCount,
  TIMER_END_SHOW_MS,
  TIMER_PRESETS,
  toggleTimer,
  type LocalTimer,
  type SignalHotkey,
} from '../../../../src/lib/liveSignals';
import {
  agendaShown,
  dropAgendaLine,
  lateSeedAgendaLine,
  seedAgendaLine,
  selectAgendaLine,
  stepAgendaLine,
  todaysItems,
  type AgendaLine,
  type AgendaSeed,
} from '../../../../src/lib/liveAgendaLine';
import TelestrationCanvas from '../../../../src/components/dashboard/TelestrationCanvas';
import CoachDialog from './CoachDialog';
import LiveAgendaRow from './LiveAgendaRow';
import { ClipControls, ClipReviewTray } from './LiveClips';
import { useLiveClips, type ClipReview } from './useLiveClips';
import { CLIP_REVIEW_MINUTES } from '../../../../src/lib/liveClipProtocol';
import type { ShowOnCall } from './DayLedgerView';
import LiveFrameTray, { type LibraryDay, type ShowFrame } from './LiveFrameTray';
import LiveShowRow, { IMAGE_ACCEPT } from './LiveShowRow';
import type { DemoMedia } from '../lib/dayLedger';
import { addRunItem, finishSet, isFinished, moveOn, parseRest, runItem, setNoteLine, swapRunItem, undoSet, type RunChoice, type RunPlan, type RunSheet } from '../lib/liveRunSheet';
import { callImageProblem, drawSurface, signedDemoUrl, uploadCallImage } from '../lib/liveShow';
import { aspectFromDimensions, DEFAULT_STAGE_ASPECT, readRemoteVideoAspect, stageOrientation } from '../lib/liveStageLayout';
import { addToTray, grabVideoFrame, trayIsLive, type LiveFrame } from '../lib/liveStills';
import { indexedDbLiveAudioStore, type StoredLiveRecording } from '../lib/liveSessionAudioStore';
import { recoverPendingLiveRecordings, uploadLiveSessionAudio } from '../lib/liveSessionAudioUpload';
import {
  createDualChannelRecorder,
  LIVE_CONSENT_BROADCAST_CHANNEL,
  localDateStamp,
  type DualChannelRecorder,
} from '../lib/liveSessionRecorder';

/**
 * Live video session pane (#580, #581), docked in the Cockpit rail. Idle it
 * shows a Start button and the client's recording preference (the server reads
 * it again when the session starts). When recording is On, joining also starts
 * local dual-channel stereo WebM/Opus capture (Left = Coach, Right = Client)
 * flushing 10-second chunks to IndexedDB for crash/reload durability. On call
 * end (or reload recovery), the stitched `.webm` uploads directly to
 * `POST /api/session-jobs`. Mid-call consent revocation immediately stops local
 * capture and clears IndexedDB chunks. With the client in the call, the coach
 * puts a rep count and a countdown on the client's screen (#600) by button or
 * hotkey, shows any library demo or an ad hoc image in place of his video
 * (#601), draws over the client's video (#582) or over a shown image,
 * a grabbed frame included (#602), and steps a now-and-next agenda line on
 * the client's board (#611) that starts from today's workout.
 *
 * Expanded in a wide window, the same call is laid out around a run sheet
 * instead of the rail: call controls in a bar on top, the picture tools under
 * the video, reps and rest over it, and today's exercises with the live note
 * at the side. Docked, or in a small window, the rail stays.
 */

const CONSENT_POLL_INTERVAL_MS = 10_000;

type PendingRevoke = { sessionId: string; revision: number; sessionOnly?: boolean };
const pendingRevokesKey = (email: string) => `coach-os-pending-revokes:${email.trim().toLowerCase()}`;
function loadPendingRevokes(email: string): PendingRevoke[] {
  try {
    const saved = JSON.parse(localStorage.getItem(pendingRevokesKey(email)) ?? '[]') as unknown;
    return Array.isArray(saved) ? saved : [];
  } catch { return []; }
}

async function recordingConsentChanged(email: string, revision: number): Promise<boolean> {
  try {
    const response = await fetch(`/api/session-recording-settings?email=${encodeURIComponent(email)}`, { signal: AbortSignal.timeout(3000) });
    const { recording } = await response.json() as { recording?: RecordingPref };
    return !!recording && (!recording.enabled || recording.revision > revision);
  } catch { return false; } // The transcript import checks consent again.
}

/** The Show row's notes for a show or Hide whose broadcast failed twice; a join resend that arrives clears them. */
const SHOW_UNSENT = "That did not reach the client's screen";
const HIDE_UNSENT = 'The hide did not reach the client';

type Phase = 'idle' | 'starting' | 'live' | 'ending' | 'ended';
/** `endedId`: the id of the last timer when it ran out and none has started since, else null; boards send it as `ended`, which the client tells apart from Stop. */
type Board = { count: number; timer: LocalTimer; endedId: number | null };

/** A key press meant for something else: typing in a field, or frame markup's dialog open over the pane. Arrow keys also stay with a focused player or slider. */
function hotkeyBelongsElsewhere(target: EventTarget | null, key: string): boolean {
  if (document.querySelector('dialog[open]')) return true;
  if (!(target instanceof HTMLElement)) return false;
  // Space belongs to Done. Keep the call shortcuts available after checking it.
  if (target.matches('.exercise-agenda input[type=checkbox]')) return key === ' ';
  // Enter on a button the coach tabbed to presses that button.
  if (key === 'Enter' && target.closest('button, a, summary')) return true;
  if (key.startsWith('Arrow') && target.closest('video, audio, [role="slider"]')) return true;
  return target.isContentEditable || !!target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]');
}

/** The real SDK allows five broadcasts a second; a retry waits past that window rather than spend itself inside it. */
const BROADCAST_RETRY_MS = 1100;
const NO_SEED: AgendaSeed<RunPlan> = {};
/** The run sheet as the client's agenda line reads it: names only. */
const agendaNames = (sheet: RunSheet): AgendaLine => ({ ...sheet, items: sheet.items.map((item) => item.name) });
const shownKey = (sheet: RunSheet) => JSON.stringify(agendaShown(agendaNames(sheet)));
type RecordingPref = { enabled: boolean; revision: number };
type ActiveRecorder = { recorder: DualChannelRecorder; revision: number };

function clock(seconds: number): string {
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Writes to a Coach OS route and returns its JSON, or throws the route's own error text. */
async function sendJson<T>(url: string, body?: unknown, method: 'POST' | 'PATCH' = 'POST'): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => null) as ({ error?: string } & T) | null;
  if (!response.ok) throw new Error(data?.error || `Request failed with ${response.status}`);
  return data as T;
}

/** The client's video, with its audio on a separate element; a blocked autoplay asks for a tap. */
function RemoteView({ participant, fit, hidden, quiet, unlock, onBlocked, onAudioTrack, onVideo, onAspectRatio }: {
  participant: RTKParticipant;
  fit: 'contain' | 'cover';
  /** A shown image is on the stage (#602): the video is hidden, not removed, so the client is still heard and frames can still be grabbed. */
  hidden: boolean;
  /** Mute only playback. The recorder consumes the incoming track directly. */
  quiet: boolean;
  unlock: number;
  onBlocked: () => void;
  onAudioTrack: (track: MediaStreamTrack | null) => void;
  /** Hears the client's `<video>`, for drawing over it and grabbing frames from it. */
  onVideo: (video: HTMLVideoElement | null) => void;
  /** Hears the client video's aspect ratio from decoded dimensions or track settings. */
  onAspectRatio: (aspect: number | null) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const videoTrackRef = useRef<MediaStreamTrack | undefined>(participant.videoEnabled ? participant.videoTrack : undefined);
  const [videoEnabled, setVideoEnabled] = useState(participant.videoEnabled);
  const [audioTrack, setAudioTrack] = useState<MediaStreamTrack | undefined>(participant.audioEnabled ? participant.audioTrack : undefined);

  const syncAspect = useCallback((preferTrack = false) => {
    const ratio = readRemoteVideoAspect(videoRef.current, videoTrackRef.current, { preferTrack });
    if (ratio !== null) onAspectRatio(ratio);
  }, [onAspectRatio]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    const onSize = () => syncAspect(false);
    el.addEventListener('loadedmetadata', onSize);
    el.addEventListener('resize', onSize);
    participant.registerVideoElement(el);
    syncAspect(false);
    onVideo(el);
    return () => {
      el.removeEventListener('loadedmetadata', onSize);
      el.removeEventListener('resize', onSize);
      onVideo(null);
      onAspectRatio(null);
      participant.deregisterVideoElement(el);
    };
  }, [participant, onVideo, onAspectRatio, syncAspect]);

  useEffect(() => {
    const onVideoUpdate = (payload: { videoEnabled: boolean; videoTrack?: MediaStreamTrack }) => {
      setVideoEnabled(payload.videoEnabled);
      const nextTrack = payload.videoEnabled ? (payload.videoTrack ?? participant.videoTrack) : undefined;
      const trackChanged = Boolean(nextTrack && nextTrack !== videoTrackRef.current);
      videoTrackRef.current = nextTrack;
      if (payload.videoEnabled) syncAspect(trackChanged);
    };
    const onAudio = (payload: { audioEnabled: boolean; audioTrack: MediaStreamTrack }) => {
      const next = payload.audioEnabled ? payload.audioTrack : undefined;
      setAudioTrack(next);
      onAudioTrack(next ?? null);
    };
    participant.on('videoUpdate', onVideoUpdate);
    participant.on('audioUpdate', onAudio);
    const initialTrack = participant.audioEnabled ? participant.audioTrack : undefined;
    videoTrackRef.current = participant.videoEnabled ? participant.videoTrack : undefined;
    setVideoEnabled(participant.videoEnabled);
    setAudioTrack(initialTrack);
    onAudioTrack(initialTrack ?? null);
    onAspectRatio(readRemoteVideoAspect(videoRef.current, videoTrackRef.current, { preferTrack: true }));
    return () => {
      participant.off('videoUpdate', onVideoUpdate);
      participant.off('audioUpdate', onAudio);
      onAudioTrack(null);
    };
  }, [participant, onAudioTrack, onAspectRatio, syncAspect]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    if (!audioTrack) { el.srcObject = null; return; }
    el.srcObject = new MediaStream([audioTrack]);
    el.play().catch(onBlocked);
    return () => { el.srcObject = null; };
  }, [audioTrack, unlock, onBlocked]);

  return (
    <>
      <video ref={videoRef} className="live-remote" data-fit={fit} data-hidden={hidden || undefined} autoPlay playsInline muted />
      <audio ref={audioRef} autoPlay playsInline muted={quiet} />
      {!videoEnabled && !hidden && <p className="live-camera-off">{participant.name || 'Client'} has the camera off</p>}
    </>
  );
}

type StageProps = {
  session: LiveSessionSummary;
  /** False while the Cockpit is hidden under another mode: the call carries on, the hotkeys stand down. */
  active: boolean;
  expanded: boolean;
  /** Expanded with room for the run sheet layout. */
  wide: boolean;
  clientName: string;
  onHelp: () => void;
  onExpand: (expanded: boolean) => void;
  onEnd: (review?: Promise<ClipReview | null>) => void;
  onDropped: () => void;
  ending: boolean;
  error: string | null;
  recordingActive: boolean;
  revoking: boolean;
  canRetryRemoteRevoke: boolean;
  onCoachAudioTrack: (track: MediaStreamTrack | null) => void;
  onClientAudioTrack: (track: MediaStreamTrack | null) => void;
  canDiscard: boolean;
  onRevokeRecording: (sessionOnly: boolean) => void;
  onRetryRemoteRevoke: () => void;
  recordingNote: string | null;
  /** Hears each frame grabbed from the client's video. */
  onGrab: (frame: LiveFrame) => void;
  /** Hears the Day Ledger's "Show on call" sender while joined, and null once the call is gone. */
  onShowOnCallChange?: (show: ShowOnCall | null) => void;
  /** Hears the frame tray's "Show on call" sender while joined with the client, and null otherwise. */
  onShowFrameChange?: (show: ShowFrame | null) => void;
  /** Each loaded day's published exercises in plan order, by day; the run sheet and agenda line start from today's (#611). */
  agendaSeed: AgendaSeed<RunPlan>;
};

/** Everything inside a joined call. Rendered under the provider so the meeting hooks apply. */
function Stage({
  session,
  active,
  expanded,
  wide,
  clientName,
  onHelp,
  onExpand,
  onEnd,
  onDropped,
  ending,
  error,
  recordingActive,
  revoking,
  canRetryRemoteRevoke,
  onCoachAudioTrack,
  onClientAudioTrack,
  canDiscard,
  onRevokeRecording,
  onRetryRemoteRevoke,
  recordingNote,
  onGrab,
  onShowOnCallChange,
  onShowFrameChange,
  agendaSeed,
}: StageProps) {
  const { meeting } = useRealtimeKitMeeting();
  const selfRef = useRef<HTMLVideoElement>(null);
  const clients = useRealtimeKitSelector((m) => m.participants.joined.toArray());
  const [joined, setJoined] = useState(meeting.self.roomJoined);
  const [audioOn, setAudioOn] = useState(meeting.self.audioEnabled);
  const [quiet, setQuiet] = useState(false);
  const toggleQuiet = () => setQuiet((value) => !value);
  const camera = useLiveCamera(meeting.self);
  const { select: selectVideo, publish, pending: pendingVideo, restoring, error: videoError, setError: setVideoError } = usePresentationVideo(meeting.self, ending);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const demoShortcut = useRef<(key: string) => void>(null);
  const [fit, setFit] = useState<'contain' | 'cover'>('contain');
  const [remoteAspect, setRemoteAspect] = useState<number | null>(null);
  const [stageImageAspect, setStageImageAspect] = useState<{ url: string; aspect: number } | null>(null);
  const [unlock, setUnlock] = useState(0);
  const [soundBlocked, setSoundBlocked] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  // The rep count and timer on the client's screen; boardRef is the latest, for sends and retries.
  const [board, setBoard] = useState<Board>({ count: 0, timer: null, endedId: null });
  const boardRef = useRef(board);
  const [boardUnsent, setBoardUnsent] = useState(false);
  // A finished timer shows 0:00 here for TIMER_END_SHOW_MS, as it does on the client.
  const [timerEnded, setTimerEnded] = useState(false);
  const [, setShownSecond] = useState('');
  const [customTime, setCustomTime] = useState('');
  const [micError, setMicError] = useState<string | null>(null);
  const [remoteVideo, setRemoteVideo] = useState<HTMLVideoElement | null>(null);
  const [tool, setTool] = useState<LiveTool>('arrow');
  const [colour, setColour] = useState<string>(MARKUP_COLOURS[0].value);
  const [marks, setMarks] = useState<LiveShape[]>([]);
  const marksRef = useRef<LiveShape[]>([]);
  const [drawNote, setDrawNote] = useState<{ text: string; error?: boolean } | null>(null);
  // The last set did not reach the client: Clear stays offered so the client's screen can still be cleared.
  const [unsent, setUnsent] = useState(false);
  const unsentRef = useRef(false);
  // What the client's picture shows in place of the coach's video (#601); shownRef is the latest, for sends and retries.
  const [shown, setShown] = useState<ShownMedia>(null);
  const demo = shown?.kind === 'anatomy' ? shown : null;
  useEffect(() => {
    if (demo && panel) panel.closest('.live-rail, .live-side')?.scrollTo({ top: 0 });
  }, [demo, panel]);
  const shownRef = useRef<ShownMedia>(null);
  // Bumped by every show and Hide, so a demo that is still loading cannot replace a later choice.
  const showSeq = useRef(0);
  const sendSeq = useRef(0);
  // The number of the send the client is known to have, from its own broadcast or from a join resend.
  const arrivedSeq = useRef(0);
  // Bumped each time the client joins: a broadcast that finishes after a rejoin says nothing about the client who is here now.
  const joinSeq = useRef(0);
  const [showBusy, setShowBusy] = useState<string | null>(null);
  const [showNote, setShowNote] = useState<string | null>(null);
  // A Hide is on its way, or did not arrive: the Hide button stays until one does.
  const [hiding, setHiding] = useState(false);
  // The latest show or Hide has reached the client; until it does, drawing is off, since the client may still see the old picture.
  const [showSettled, setShowSettled] = useState(true);
  // The stage shows the shown image, to draw on, in place of the client's video (#602). Only meaningful while an image is shown.
  const [onImage, setOnImage] = useState(false);
  const [stageImage, setStageImage] = useState<HTMLImageElement | null>(null);
  const [stageImageFailed, setStageImageFailed] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const joinedAtRef = useRef(Date.now());
  // The run sheet, whose names are the agenda line (#611): every call starts from today's workout, off, on the first line; nothing is kept across a reload.
  // agendaRef is the latest, for sends, retries and the arrow keys; agendaDelivered is what the client's screen in this
  // connection is known to have, so a failed send of that same state says nothing.
  const [agenda, setAgenda] = useState<RunSheet>(() => seedAgendaLine(todaysItems(agendaSeed, localDateStamp()).map(runItem)));
  const agendaRef = useRef(agenda);
  const agendaDelivered = useRef<string | null>(null);
  // Counts the client's connections, so a send that resolves after a rejoin is not taken as delivered to the new screen.
  const agendaConnection = useRef(0);
  // No line added or dropped: today's workout may still fill an empty list when it loads after the call joined.
  const agendaPristine = useRef(true);
  const [agendaUnsent, setAgendaUnsent] = useState(false);

  useEffect(() => {
    const onJoined = () => setJoined(true);
    // `disconnected` is the SDK reconnecting; any other leave is final for this call.
    const onLeft = ({ state }: { state: string }) => {
      setJoined(false);
      if (state === 'disconnected') return;
      // A failed or rejected room skips the SDK's own cleanup: turn the camera and microphone off.
      if (state === 'failed' || state === 'rejected') meeting.self.cleanUpTracks();
      onDropped();
    };
    const onAudio = (payload: { audioEnabled: boolean; audioTrack?: MediaStreamTrack }) => {
      setAudioOn(payload.audioEnabled);
      onCoachAudioTrack(payload.audioEnabled ? (payload.audioTrack ?? meeting.self.audioTrack ?? null) : null);
    };
    meeting.self.on('roomJoined', onJoined);
    meeting.self.on('roomLeft', onLeft);
    meeting.self.on('audioUpdate', onAudio);
    onCoachAudioTrack(meeting.self.audioEnabled ? (meeting.self.audioTrack ?? null) : null);
    return () => {
      meeting.self.off('roomJoined', onJoined);
      meeting.self.off('roomLeft', onLeft);
      meeting.self.off('audioUpdate', onAudio);
      onCoachAudioTrack(null);
    };
  }, [meeting, onDropped, onCoachAudioTrack]);

  useEffect(() => {
    const el = selfRef.current;
    if (!el) return;
    meeting.self.registerVideoElement(el, !joined);
    return () => meeting.self.deregisterVideoElement(el, !joined);
  }, [meeting, joined]);

  useEffect(() => {
    if (!joined) return;
    const startedAt = Date.now();
    joinedAtRef.current = startedAt;
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [joined]);

  // The search over the run sheet, and the last finished set while it can be taken back.
  const [picker, setPicker] = useState<RunPicker | null>(null);
  const pickerRef = useRef(picker);
  pickerRef.current = wide ? picker : null;
  const [lastSet, setLastSet] = useState<{ id: string; label: string; line: string; count: number; timerId: number | null } | null>(null);
  const sideNoteRef = useRef<HTMLTextAreaElement>(null);
  const imageRef = useRef<HTMLInputElement>(null);
  const [dropping, setDropping] = useState(false);

  // Escape collapses the stage, or first closes the search.
  useEffect(() => {
    if (!expanded) return;
    // Frame markup's dialog takes its own Escape; require a fresh, unmodified, non-composing Escape so holding Escape to dismiss a dialog does not also collapse the stage.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !event.repeat && !(event.metaKey || event.ctrlKey || event.altKey) && !document.querySelector('dialog[open]')) {
        if (pickerRef.current) setPicker(null);
        else onExpand(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded, onExpand]);

  const blocked = useCallback(() => setSoundBlocked(true), []);
  const client = clients[0];
  const clips = useLiveClips(active && joined && clients.length === 1 ? client : null, remoteVideo, joinedAtRef);
  const endCall = () => onEnd(clips.actions.current?.finish());
  const status = !joined ? 'Connecting' : client ? `Live ${clock(elapsed)}` : 'Client not here yet';

  useEffect(() => {
    if (!client) onClientAudioTrack(null);
  }, [client, onClientAudioTrack]);

  // The SDK's rate limit (five a second) throws before any promise exists; as a rejection, every sender's failure handling sees it.
  const broadcast = useCallback((message: CallMessage): Promise<unknown> => {
    try {
      return meeting.participants.broadcastMessage(message.type, callPayload(message));
    } catch (error) {
      return Promise.reject(error);
    }
  }, [meeting]);
  const clientId = client?.id ?? null;

  // Give every selection and rejoin a distinct stamp. Retries (including
  // the second join sync) repeat it so they do not restart the same clip.
  const shownAt = useRef(0);
  const [playback, setPlayback] = useState<AnatomyPlayback | null>(null);
  const newShow = useCallback((media: ShownMedia) => {
    const stamp = Math.max(Date.now(), shownAt.current + 1);
    const message = shownMediaMessage(media, new Date(stamp));
    if (message) {
      shownAt.current = stamp;
      setPlayback(null);
    }
    return message;
  }, []);

  useEffect(() => {
    if (!clientId || !joined) return;
    const receive = (event: unknown) => {
      if (shownRef.current?.kind !== 'anatomy') return;
      const message = parseCallMessage(event);
      if (message?.type === ANATOMY_PLAYBACK_TYPE && message.payload.sentAt === new Date(shownAt.current).toISOString()) {
        setPlayback(message.payload.status);
      }
    };
    meeting.participants.on('broadcastedMessage', receive);
    return () => { meeting.participants.off('broadcastedMessage', receive); };
  }, [meeting, clientId, joined]);

  /** Every change sends the whole set, kept to what the client keeps, so both screens show the same marks. */
  const sendMarks = useCallback((all: LiveShape[]) => {
    const next = all.slice(-TELESTRATION_MAX_SHAPES);
    marksRef.current = next;
    setMarks(next);
    unsentRef.current = false;
    broadcast(telestrationMessage(next)).then(
      () => { if (marksRef.current === next) { setUnsent(false); setDrawNote(null); } },
      (err) => {
        if (marksRef.current !== next) return;
        unsentRef.current = true;
        setUnsent(true);
        setDrawNote({ text: err instanceof Error ? err.message : 'The drawing did not reach the client', error: true });
      },
    );
  }, [broadcast]);

  /**
   * Clears the marks on both screens whenever what they are drawn on changes
   * (#602), so a set always belongs to what the client is looking at. Sends
   * only when there is something to clear.
   */
  const clearMarks = useCallback(() => {
    if (marksRef.current.length || unsentRef.current) sendMarks([]);
  }, [sendMarks]);

  /**
   * Puts `next` in the client's picture, or clears it with null. Resolves true
   * once sent, or false when a later send replaced it first. A failed send is
   * retried once if no later send has started, then rejects with a note under
   * the Show row. While a Hide is unsent, `hiding` keeps the Hide button up.
   * Every send clears the marks first; `drawOn` puts a shown image on the
   * stage to draw on, and any other send returns the stage to the client.
   */
  const sendShown = useCallback((next: ShownMedia, drawOn = false): Promise<boolean> => {
    const message = newShow(next);
    if (!message) {
      setShowNote("The client's screen does not accept that link");
      return Promise.reject(new Error('Unshowable link'));
    }
    clearMarks();
    setOnImage(drawOn && next?.kind === 'image');
    setStageImageFailed(false);
    shownRef.current = next;
    setShown(next);
    setHiding(next === null);
    setShowSettled(false);
    // Each send has its own number: two Hides both send null, so the value cannot tell them apart.
    const seq = ++sendSeq.current;
    const prepared = selectVideo(next);
    const join = joinSeq.current;
    // Still the latest send, to the client who was here when it started; after a rejoin the join resend takes over.
    const latest = () => sendSeq.current === seq && joinSeq.current === join;
    const send = (retry: boolean): Promise<boolean> => broadcast(message).then(
      () => {
        if (!latest()) return false;
        arrivedSeq.current = seq;
        setShowNote(null);
        setHiding(false);
        setShowSettled(true);
        return true;
      },
      (error) => {
        if (!latest()) return false;
        // A join resend got it there in the meantime.
        if (arrivedSeq.current === seq) return true;
        if (retry) return new Promise<void>((resolve) => window.setTimeout(resolve, BROADCAST_RETRY_MS)).then(() => (latest() ? send(false) : false));
        setShowNote(next ? SHOW_UNSENT : HIDE_UNSENT);
        throw error;
      },
    );
    if (prepared) return prepared.then(ok => ok && latest() ? send(true) : false);
    return send(true);
  }, [broadcast, clearMarks, newShow, selectVideo]);

  const presentationFailed = useCallback((media: Presentation) => {
    if (shownRef.current !== media) return;
    setVideoError('Could not present this 3D demo. Check the movement and video connection, then try again.');
    void sendShown(null).catch(() => {});
  }, [sendShown, setVideoError]);

  /**
   * Runs one show: says what is on its way, notes why it could not be fetched,
   * and resolves `cancelled` when another show or Hide came first. `drawOn`
   * puts a shown image on the stage to draw on.
   */
  const runShow = useCallback(async (busy: string, fetchShown: () => Promise<Exclude<ShownMedia, null>>, drawOn = false): Promise<'shown' | 'cancelled'> => {
    const seq = ++showSeq.current;
    setShowBusy(busy);
    setShowNote(null);
    let next: Exclude<ShownMedia, null>;
    try {
      next = await fetchShown();
    } catch (error) {
      if (seq !== showSeq.current) return 'cancelled';
      setShowBusy(null);
      setShowNote(error instanceof Error ? error.message : 'That could not be shown');
      throw error;
    }
    if (seq !== showSeq.current) return 'cancelled';
    setShowBusy(null);
    return (await sendShown(next, drawOn)) ? 'shown' : 'cancelled';
  }, [sendShown]);

  /** A library demo, signed by the Worker through Coach OS, or 3D anatomy metadata (#601, #632), with the Exercise's name. */
  const showDemo = useCallback((name: string, demo: DemoMedia) =>
    demo.kind === 'anatomy'
      ? runShow('Showing 3D anatomy', async () => ({
          kind: 'anatomy',
          presented: true,
          motionId: demo.motionId,
          ...(demo.cameraPreset ? { cameraPreset: demo.cameraPreset } : {}),
          ...(demo.defaultPhase ? { defaultPhase: demo.defaultPhase } : {}),
          name,
        }))
      : runShow('Loading the demo', async () => ({ kind: demo.kind, url: await signedDemoUrl(demo), name })), [runShow]);

  /** An ad hoc image: uploaded as a private image for this session, shown with no name, never posted to Messages. A file the call cannot take is refused with the reason under the Show row. */
  const showImage = useCallback(async (file: File, drawOn: boolean) => {
    const problem = callImageProblem(file);
    if (problem) {
      setShowNote(problem);
      throw new Error(problem);
    }
    return runShow('Uploading', async () => ({ kind: 'image', url: await uploadCallImage(session.id, file), name: '' }), drawOn);
  }, [runShow, session.id]);
  const showFile = (file: File) => void showImage(file, false).catch(() => {});

  /** Draw on it, or Back to live: moves the stage between the shown image and the client, clearing the marks either way. */
  const toggleDrawOnImage = () => {
    clearMarks();
    setStageImageFailed(false);
    setOnImage(!onImage);
  };

  /** Clears the client's picture, and cancels a show still on its way. */
  const hide = () => {
    showSeq.current += 1;
    setShowBusy(null);
    void sendShown(null).catch(() => {});
  };

  // While joined with the client here, each Day Ledger row's demo goes through the same Show path, so the row echoes it.
  useEffect(() => {
    if (!onShowOnCallChange || !joined || !clientId) return;
    onShowOnCallChange(async (exercise) => {
      if (!exercise.demo) throw new Error('This exercise has no demo');
      return showDemo(exercise.name, exercise.demo);
    });
    return () => onShowOnCallChange(null);
  }, [onShowOnCallChange, joined, clientId, showDemo]);

  // While joined with the client here, a grabbed frame goes on their screen as a call image, and onto this stage to draw on.
  useEffect(() => {
    if (!onShowFrameChange || !joined || !clientId) return;
    onShowFrameChange((frame) => showImage(new File([frame.image], `frame-${frame.timeMs}.png`, { type: 'image/png' }), true));
    return () => onShowFrameChange(null);
  }, [onShowFrameChange, joined, clientId, showImage]);

  // A client who joins or rejoins gets what is shown, nothing included: after this pane reloads, that clears a picture the client still shows.
  // Except for presentations (marks are in the video), the whole mark set, empty included, follows only once that picture has arrived and nothing has been shown or hidden since,
  // so marks meant for a still never land on the client's own camera, and a client that missed a Clear loses its stale marks.
  // An arrived resend also settles a show or Hide whose own send failed, as the client now has it: the Hide button and the unsent note go.
  // Until one arrives drawing is off, because a client who just rejoined is back on live video whatever was shown before.
  // It goes twice, like the board, because a broadcast that lands before the client's screen is listening is lost.
  useEffect(() => {
    if (!clientId || !joined) return;
    setShowSettled(false);
    const join = ++joinSeq.current;
    newShow(shownRef.current);
    let waitingForVideo = false;
    const send = async () => {
      if (waitingForVideo) return;
      const seq = sendSeq.current;
      const preparation = pendingVideo.current;
      if (preparation) {
        waitingForVideo = true;
        const ready = await preparation.ready;
        waitingForVideo = false;
        if (!ready) return;
      }
      if (seq !== sendSeq.current || join !== joinSeq.current) return;
      const message = shownMediaMessage(shownRef.current, new Date(shownAt.current));
      if (!message) return;
      try { await broadcast(message); } catch { return; }
      if (sendSeq.current !== seq || joinSeq.current !== join) return;
      arrivedSeq.current = seq;
      setShowSettled(true);
      setHiding(false);
      setShowNote((note) => (note === SHOW_UNSENT || note === HIDE_UNSENT ? null : note));
      if (!preparation) void broadcast(telestrationMessage(marksRef.current)).catch(() => {});
    };
    void send();
    const again = window.setTimeout(() => void send(), 2000);
    return () => window.clearTimeout(again);
  }, [clientId, joined, broadcast, newShow, pendingVideo]);

  const grab = async () => {
    if (!remoteVideo) return;
    try {
      const frame = await grabVideoFrame(remoteVideo, Date.now() - joinedAtRef.current);
      if (!frame) { setDrawNote({ text: 'No picture to grab yet', error: true }); return; }
      onGrab(frame);
      setDrawNote({ text: `Grabbed ${frame.width}×${frame.height}` });
    } catch (err) {
      setDrawNote({ text: err instanceof Error ? err.message : 'The frame could not be grabbed', error: true });
    }
  };

  const toggleMic = async () => {
    setMicError(null);
    try {
      await (audioOn ? meeting.self.disableAudio() : meeting.self.enableAudio());
    } catch (err) {
      setMicError(err instanceof Error ? err.message : 'Could not change the microphone');
    }
  };

  /** Every change sends the whole board, with a timer as the time it has left. A failed send is retried once if nothing has changed since. */
  const sendBoard = (next: Board) => {
    boardRef.current = next;
    setBoard(next);
    const send = (retry: boolean) => {
      broadcast(signalBoardMessage({ count: next.count, timer: signalTimer(next.timer, next.endedId, Date.now()) })).then(
        () => { if (boardRef.current === next) setBoardUnsent(false); },
        () => {
          if (boardRef.current !== next) return;
          if (retry) window.setTimeout(() => { if (boardRef.current === next) send(false); }, 400);
          else setBoardUnsent(true);
        },
      );
    };
    send(true);
  };

  /**
   * Every change sends what the client's agenda line shows, whole. A failed
   * send is retried once, past the SDK's rate window, if nothing has changed
   * since; neither the retry nor the note happens for a state the client
   * already has, say from a join resend.
   */
  const sendAgenda = (next: RunSheet) => {
    agendaRef.current = next;
    setAgenda(next);
    const key = shownKey(next);
    const arrived = () => agendaDelivered.current === key;
    // A finished set changes the sheet but not what the client sees, so the names decide whether this send is still the latest.
    const latest = () => shownKey(agendaRef.current) === key;
    const send = (retry: boolean) => {
      const connection = agendaConnection.current;
      broadcast(agendaLineMessage(agendaShown(agendaNames(next)))).then(
        () => {
          // A send that resolves after a rejoin says nothing about the new screen: no delivery, and the note stays.
          if (agendaConnection.current !== connection) return;
          agendaDelivered.current = key;
          if (latest()) setAgendaUnsent(false);
        },
        () => {
          if (!latest()) return;
          if (arrived()) setAgendaUnsent(false);
          else if (retry) window.setTimeout(() => { if (latest() && !arrived()) send(false); }, BROADCAST_RETRY_MS);
          else setAgendaUnsent(true);
        },
      );
    };
    send(true);
  };
  /** A line added or dropped: today's workout no longer fills the list. */
  const editAgenda = (next: RunSheet) => {
    agendaPristine.current = false;
    sendAgenda(next);
  };
  /** A change to the run sheet, sent only when it changes what the client sees. */
  const updateSheet = (next: RunSheet) => {
    if (shownKey(next) !== shownKey(agendaRef.current)) { editAgenda(next); return; }
    agendaPristine.current = false;
    agendaRef.current = next;
    setAgenda(next);
  };

  // Today's workout loaded after the call joined: it fills a list nobody has touched yet.
  useEffect(() => {
    if (!agendaPristine.current) return;
    const next = lateSeedAgendaLine(agendaRef.current, todaysItems(agendaSeed, localDateStamp()).map(runItem));
    if (next !== agendaRef.current) sendAgenda(next);
  }, [agendaSeed]);

  // Each timer's id is its start time, so it stays unique across a reload of this pane,
  // and always above the last one's, so two starts in one millisecond still differ.
  const startTimer = (ms: number, count = boardRef.current.count) => {
    primeChime();
    setTimerEnded(false);
    const { timer: last, endedId } = boardRef.current;
    const id = Math.max(Date.now(), (last?.id ?? endedId ?? 0) + 1);
    sendBoard({ count, timer: { state: 'running', endsAt: Date.now() + ms, id }, endedId: null });
    return id;
  };
  const customMs = parseDuration(customTime);

  // A client who joins or rejoins gets the board and the agenda line as they stand, empty and off included: after this pane reloads,
  // that clears a count the client still shows. It goes twice, because a broadcast that lands before the client's screen is listening is lost.
  useEffect(() => {
    if (!clientId || !joined) return;
    // A new connection: what an earlier screen received says nothing about this one.
    agendaDelivered.current = null;
    const connection = ++agendaConnection.current;
    const send = () => {
      const { count, timer, endedId } = boardRef.current;
      void broadcast(signalBoardMessage({ count, timer: signalTimer(timer, endedId, Date.now()) })).catch(() => {});
      const line = agendaRef.current;
      void broadcast(agendaLineMessage(agendaShown(agendaNames(line)))).then(() => {
        if (agendaConnection.current !== connection) return;
        agendaDelivered.current = shownKey(line);
        if (shownKey(agendaRef.current) === shownKey(line)) setAgendaUnsent(false);
      }, () => {});
    };
    send();
    const again = window.setTimeout(send, 2000);
    return () => window.clearTimeout(again);
  }, [clientId, joined, broadcast]);

  // The timer runs on this clock too: at zero it chimes, shows 0:00, then leaves the board. The client ends on its own clock, so nothing is sent.
  useEffect(() => {
    const timer = board.timer;
    if (timer?.state !== 'running') return;
    const interval = window.setInterval(() => setShownSecond(formatCountdown(timer.endsAt - Date.now())), 250);
    // On the dot, as on the client, so both chimes land together.
    const end = window.setTimeout(() => {
      playChime();
      setTimerEnded(true);
      const next = { ...boardRef.current, timer: null, endedId: timer.id };
      boardRef.current = next;
      setBoard(next);
    }, Math.max(0, timer.endsAt - Date.now()));
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(end);
    };
  }, [board.timer]);

  useEffect(() => {
    if (!timerEnded) return;
    const timeout = window.setTimeout(() => setTimerEnded(false), TIMER_END_SHOW_MS);
    return () => window.clearTimeout(timeout);
  }, [timerEnded]);

  const { live, workouts, focusLiveNote, startNote, noteError } = useContext(ExerciseAgendaContext);
  const [confirmEnd, setConfirmEnd] = useState(false);
  useEffect(() => { if (ending) setConfirmEnd(false); }, [ending]);
  // Keep the last successful step across Hide and ad hoc shows, but highlight
  // it only while that exact send is still on the client's screen.
  const [step, setStep] = useState<{ id: string; media: ShownMedia }>();
  const queue = live?.view().agenda;
  const exercises = queue?.status === 'active' ? queue.exercises : [];
  const showExercise = (item: AgendaExercise) => {
    void showDemo(item.name, item.demo).then(result => {
      if (result !== 'shown') return;
      setStep({ id: item.id, media: shownRef.current });
      if (!item.shown) live?.markExercise(item.id, { shown: true });
    }).catch(() => {}); // Show reports loading and broadcast failures.
  };

  const currentItem = agenda.items[agenda.index];
  const plannedRest = currentItem ? parseRest(currentItem.rest) : null;
  /** One set done: it goes in the note with the count, the count clears, and the planned rest starts, in one change to the client's board. */
  const finishCurrentSet = () => {
    const item = agendaRef.current.items[agendaRef.current.index];
    if (!item) return;
    const { sheet, rest } = finishSet(agendaRef.current);
    const { count } = boardRef.current;
    const line = setNoteLine(item, count);
    const note = live?.view().agenda.liveNote ?? '';
    const noted = `${note}${note && !note.endsWith('\n') ? '\n' : ''}${line}`;
    const fits = Boolean(live) && noted.length <= NOTE_LIMIT;
    if (fits) live?.setNote(noted);
    let timerId: number | null = null;
    if (rest) timerId = startTimer(rest, 0);
    else if (count) sendBoard({ ...boardRef.current, count: 0 });
    updateSheet(sheet);
    setLastSet({ id: item.id, label: `${item.name}, set ${item.done + 1} ${fits ? 'is in the note' : 'done'}.`, line: fits ? line : '', count, timerId });
  };
  /** Takes back the last finished set: its line in the note if nothing was typed after it, its rest if still running, and its count. */
  const undoLastSet = () => {
    if (!lastSet) return;
    const note = live?.view().agenda.liveNote ?? '';
    if (lastSet.line && note.endsWith(lastSet.line)) live?.setNote(note.slice(0, -lastSet.line.length).replace(/\n$/, ''));
    const { timer: running, endedId, count } = boardRef.current;
    const resting = running && running.id === lastSet.timerId;
    sendBoard({ count: count || lastSet.count, timer: resting ? null : running, endedId: resting ? null : endedId });
    updateSheet(undoSet(agendaRef.current, lastSet.id));
    setLastSet(null);
  };
  /** Swaps and additions close the search and leave the set's undo behind, as it names the old exercise. */
  const changeExercises = (next: RunSheet) => {
    setPicker(null);
    setLastSet(null);
    updateSheet(next);
  };
  const showChoice = ({ name, demo: chosen }: RunChoice) => { if (chosen) void showDemo(name, chosen).catch(() => {}); };

  const hasExercises = exercises.length > 0;
  const canHandleHotkey = (hotkey: SignalHotkey): boolean => {
    if (hotkey.kind === 'moment' || hotkey.kind === 'recordSet') return clips.phase === 'on' && !ending;
    if (hotkey.kind === 'help') return false;
    if (hotkey.kind === 'presentation') return !!demo && !ending;
    if (hotkey.kind === 'camera') return !demo && !restoring && !camera.pending && !ending;
    if (hotkey.kind === 'mic' || hotkey.kind === 'expand' || hotkey.kind === 'fit') return true;
    if (hotkey.kind === 'quiet') return Boolean(clientId || quiet);
    if (hotkey.kind === 'note') return Boolean(wide ? live || startNote : focusLiveNote);
    if (hotkey.kind === 'setDone') return Boolean(wide && !picker && clientId && !ending && currentItem && !isFinished(currentItem));
    if (hotkey.kind === 'end') return !ending;
    if (hotkey.kind === 'agendaStep') return Boolean(clientId && agendaRef.current.items.length);
    if (hotkey.kind === 'exerciseStep') return Boolean(clientId && hasExercises);
    return Boolean(clientId);
  };
  const onHotkey = (hotkey: SignalHotkey) => {
    const current = boardRef.current;
    if (hotkey.kind === 'count') sendBoard({ ...current, count: stepCount(current.count, hotkey.delta) });
    else if (hotkey.kind === 'reset') sendBoard({ ...current, count: 0 });
    else if (hotkey.kind === 'preset') startTimer(TIMER_PRESETS[hotkey.index].ms);
    else if (hotkey.kind === 'mic') void toggleMic();
    else if (hotkey.kind === 'camera') void camera.toggle();
    else if (hotkey.kind === 'expand') onExpand(!expanded);
    else if (hotkey.kind === 'fit') setFit((currentFit) => (currentFit === 'contain' ? 'cover' : 'contain'));
    else if (hotkey.kind === 'setDone') finishCurrentSet();
    else if (hotkey.kind === 'note' && wide) {
      const note = sideNoteRef.current;
      if (!note) { startNote?.(); return; }
      note.focus();
      note.setSelectionRange(note.value.length, note.value.length);
    } else if (hotkey.kind === 'note') {
      if (expanded) onExpand(false);
      focusLiveNote?.();
    } else if (hotkey.kind === 'end') setConfirmEnd(true);
    else if (hotkey.kind === 'quiet') toggleQuiet();
    else if (hotkey.kind === 'grab') void grab();
    else if (hotkey.kind === 'moment') clips.actions.current?.mark();
    else if (hotkey.kind === 'recordSet') clips.actions.current?.record('set');
    else if (hotkey.kind === 'search' && wide) {
      const search = document.querySelector<HTMLInputElement>('.live-side .run-search');
      if (search) search.focus();
      else setPicker({ swap: agendaRef.current.items[agendaRef.current.index]?.id ?? null });
    } else if (hotkey.kind === 'search') searchRef.current?.focus();
    // Always sent, so a Hide that did not arrive can be sent again.
    else if (hotkey.kind === 'hide') hide();
    else if (hotkey.kind === 'presentation') demoShortcut.current?.(hotkey.key);
    else if (hotkey.kind === 'agenda') sendAgenda({ ...agendaRef.current, on: !agendaRef.current.on });
    else if (hotkey.kind === 'exerciseStep') {
      const index = exercises.findIndex(item => item.id === step?.id);
      const next = exercises[index < 0 ? (hotkey.delta > 0 ? 0 : exercises.length - 1) : index + hotkey.delta];
      if (next) showExercise(next);
    } else if (hotkey.kind === 'agendaStep') {
      const next = stepAgendaLine(agendaRef.current, hotkey.delta);
      if (next !== agendaRef.current) sendAgenda(next);
    } else if (current.timer) sendBoard({ ...current, timer: toggleTimer(current.timer, Date.now()) });
    else startTimer((wide ? plannedRest : customMs) ?? DEFAULT_TIMER_MS);
  };
  const canHandleHotkeyRef = useRef(canHandleHotkey);
  canHandleHotkeyRef.current = canHandleHotkey;
  const onHotkeyRef = useRef(onHotkey);
  onHotkeyRef.current = onHotkey;
  const showFileRef = useRef(showFile);
  showFileRef.current = showFile;

  // Hotkeys while joined and the Cockpit is the mode on screen (it stays mounted, hidden, under Build and Messages).
  // Space blurs a focused button first, so its key-up cannot also click it.
  useEffect(() => {
    if (!active || !joined) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || hotkeyBelongsElsewhere(event.target, event.key)) return;
      const hotkey = signalHotkey(event.key, event.metaKey || event.ctrlKey || event.altKey);
      if (!hotkey || !canHandleHotkeyRef.current(hotkey)) return;
      event.preventDefault();
      // Holding a key down must not run the count up, or restart and pause the timer over and over.
      if (event.repeat) return;
      if (event.key === ' ' && document.activeElement instanceof HTMLButtonElement) document.activeElement.blur();
      onHotkeyRef.current(hotkey);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, joined]);

  // A pasted image goes on the client's screen from anywhere, the Show search and the page itself included.
  // Anything else pasted, such as text into a field, is left to the browser.
  useEffect(() => {
    if (!active || !joined || !clientId) return;
    const onPaste = (event: ClipboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      const file = [...(event.clipboardData?.files ?? [])].find((item) => item.type.startsWith('image/'));
      if (!file) return;
      event.preventDefault();
      showFileRef.current(file);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [active, joined, clientId]);

  const shownImageUrl = shown?.kind === 'image' ? shown.url : null;
  useEffect(() => {
    if (!stageImage || !shownImageUrl || !stageImage.complete || !(stageImage.naturalWidth > 0)) return;
    const aspect = aspectFromDimensions(stageImage.naturalWidth, stageImage.naturalHeight);
    setStageImageAspect(aspect !== null ? { url: shownImageUrl, aspect } : null);
  }, [stageImage, shownImageUrl]);

  const timer = board.timer;
  // What a drag on the stage draws on: the client's video, the shown image, or nothing while the client sees media he is not drawing on.
  const surface = drawSurface(shown, onImage, showSettled);
  const drawOff = surface === null;
  const activeImageAspect = surface === 'image' && shownImageUrl && stageImageAspect?.url === shownImageUrl
    ? stageImageAspect.aspect
    : null;
  // Keep one landscape frame when docking, expanding or rotating. The viewer
  // fits the entire motion to it and marks stay in the same coordinates.
  const stageAspect = demo ? 4 / 3 : activeImageAspect ?? (client ? remoteAspect : null) ?? DEFAULT_STAGE_ASPECT;
  const stageFit: 'contain' | 'cover' = surface === 'image' || demo ? 'contain' : fit;
  const orientation = stageOrientation(stageAspect);

  const canClip = joined && clients.length === 1 && remoteVideo && (!ending || clips.phase === 'finishing');
  // Shared by the rail and the wide layout.
  const demoPanel = demo && (
    <section className="live-demo-panel" aria-label="Present 3D demo">
      <div className="live-demo-heading">
        <strong>{demo.name}</strong>
        <button type="button" className="ledger-button" data-small aria-keyshortcuts="X" onClick={hide}>Hide</button>
      </div>
      {client && (
        <p role="status" className={playback === 'failed' || showNote ? 'live-error' : 'live-hint'}>
          {showNote ?? (playback === 'failed' ? 'No video confirmation from the client'
            : playback === 'started' ? 'Client video confirmed'
            : showSettled ? 'Waiting for client video' : 'Preparing movement…')}
        </p>
      )}
      <div ref={setPanel} />
    </section>
  );
  const soundButton = soundBlocked && !quiet && (
    <button type="button" className="ledger-button" data-small onClick={() => {
      // Safari only lets play() start sound inside the click itself.
      const plays = [...document.querySelectorAll<HTMLAudioElement>('.live-pane audio')].filter((audio) => audio.srcObject).map((audio) => audio.play());
      Promise.all(plays).then(() => setSoundBlocked(false), () => setUnlock((n) => n + 1));
    }}>Turn on sound</button>
  );
  const drawTools = (
    <LiveDrawingTools tool={tool} setTool={setTool} colour={colour} setColour={setColour} disabled={drawOff}
      canUndo={!!marks.length} canClear={!!marks.length || unsent}
      onUndo={() => sendMarks(marksRef.current.slice(0, -1))} onClear={() => sendMarks([])} />
  );
  const drawNotes = (
    <>
      {drawOff && <span className="live-hint live-draw-off">{!showSettled ? "Drawing waits until the client's screen has changed." : shown?.kind === 'image' ? 'Drawing is off while the client sees the image. Press Draw on it to mark it.' : 'Drawing is off while the client sees the demo.'}</span>}
      {drawNote && <span className={drawNote.error ? 'live-error' : 'live-note'} role={drawNote.error ? 'alert' : 'status'}>{drawNote.text}</span>}
    </>
  );
  const firstName = clientName.split(' ')[0] || 'Client';
  const recordingLabel = recordingActive ? 'Recording audio' : !session.transcribeOnEnd ? 'Audio recording off' : canDiscard ? 'Transcript only, local audio failed' : 'Recording stopped';
  const wideBar = (
    <header className="live-bar">
      <strong>{clientName}</strong>
      <span className="live-bar-status" data-live={client ? '' : undefined} role="status">{status}</span>
      {canDiscard || canRetryRemoteRevoke ? (
        <LiveMenu label={revoking ? 'Working…' : recordingLabel} name={`Recording options: ${recordingLabel}`}>
          {canDiscard && <>
            <button type="button" className="live-button" disabled={revoking} onClick={() => onRevokeRecording(true)}>Discard this recording only</button>
            <button type="button" className="live-button" data-danger disabled={revoking} onClick={() => onRevokeRecording(false)}>Discard and turn off future recording</button>
          </>}
          {!recordingActive && canRetryRemoteRevoke && <button type="button" className="live-button" data-danger disabled={revoking} onClick={onRetryRemoteRevoke}>{revoking ? 'Retrying…' : 'Retry Cloudflare revoke'}</button>}
        </LiveMenu>
      ) : <span className="live-bar-note">{recordingLabel}</span>}
      <span className="live-bar-gap" />
      <button type="button" className="live-button" data-off={!audioOn || undefined} aria-pressed={audioOn} aria-keyshortcuts="M" onClick={toggleMic}>{audioOn ? 'Mic on' : 'Mic off'} <kbd>M</kbd></button>
      {!demo && !restoring && <button type="button" className="live-button" data-off={!camera.on || undefined} aria-pressed={camera.on} aria-keyshortcuts="C" disabled={camera.pending || ending} onClick={camera.toggle}>{camera.on ? 'Camera on' : 'Camera off'} <kbd>C</kbd></button>}
      <button type="button" className="live-button" data-off={quiet || undefined} aria-pressed={!quiet} aria-keyshortcuts="Q" title="Client sound on this device only" disabled={!client && !quiet} onClick={toggleQuiet}>Client sound {quiet ? 'off' : 'on'} <kbd>Q</kbd></button>
      <LiveMenu label="Setup">
        {!demo && !restoring && (
          <label>Camera
            <select aria-label="Camera source" title={camera.label} value={camera.selected?.device.deviceId ?? ''} onChange={(event) => camera.select(event.currentTarget.value)} disabled={camera.pending || ending || !camera.options.length}>
              {!camera.selected && <option value="" disabled>{camera.label}</option>}
              {camera.options.map(({ device, name }) => <option key={device.deviceId} value={device.deviceId}>{name}</option>)}
            </select>
          </label>
        )}
        {!demo && camera.listFailed && <button type="button" className="live-button" onClick={camera.retry}>Retry camera list</button>}
        <button type="button" className="live-button" aria-keyshortcuts="F" onClick={() => setFit(fit === 'contain' ? 'cover' : 'contain')}>{fit === 'contain' ? 'Fill frame' : 'Fit frame'} <kbd>F</kbd></button>
        {canClip && clips.phase !== 'on' && <ClipControls clips={clips} />}
      </LiveMenu>
      <button type="button" className="live-button live-shortcuts" data-quiet aria-haspopup="dialog" aria-keyshortcuts="?" onClick={onHelp}><kbd>?</kbd> Shortcuts</button>
      <button type="button" className="live-button" aria-keyshortcuts="E" onClick={() => onExpand(false)}>Collapse <kbd>E</kbd></button>
      <button type="button" className="live-button" data-danger aria-keyshortcuts="H" disabled={ending} onClick={() => setConfirmEnd(true)}>{ending ? 'Ending…' : 'End session'} <kbd>H</kbd></button>
    </header>
  );
  const alerts = [
    videoError, micError, error, camera.error,
    boardUnsent && 'The count did not reach the client',
    agendaUnsent && 'The agenda did not reach the client',
    !demo && showNote,
  ].filter(Boolean);
  // The clip controls show their own note once on; until then they are in Setup, where it would go unseen.
  const notices = [recordingNote, clips.phase !== 'on' && clips.state.note].filter(Boolean);
  const onScreen = showBusy ? `${showBusy.toLowerCase()}…` : shown ? shown.name || 'an image' : camera.on ? 'your camera' : 'no picture, your camera is off';
  const heading = workouts?.[localDateStamp()]?.heading.split(' · ').slice(1).join(' · ');
  const wideParts = (
    <>
      <div className="live-strip">
        {client && !demo && (
          <div className="live-draw" role="toolbar" aria-label="Draw on the call" aria-disabled={drawOff || undefined}>
            <button type="button" className="ledger-button" data-small aria-keyshortcuts="G" disabled={!remoteVideo} onClick={() => void grab()}>Grab frame <kbd>G</kbd></button>
            <button type="button" className="ledger-button" data-small onClick={() => imageRef.current?.click()}>Show an image</button>
            {shown?.kind === 'image' && <button type="button" className="ledger-button" data-small data-primary onClick={toggleDrawOnImage}>{onImage ? 'Back to live' : 'Draw on it'}</button>}
            {drawTools}
            {drawNotes}
          </div>
        )}
        <input ref={imageRef} type="file" accept={IMAGE_ACCEPT} hidden aria-label="Image to show" onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) showFile(file);
        }} />
      </div>
      <aside
        className="live-side"
        data-drop={dropping || undefined}
        onDragOver={(event) => { if (client && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDropping(true); } }}
        onDragLeave={() => setDropping(false)}
        onDrop={(event) => {
          setDropping(false);
          const file = event.dataTransfer.files[0];
          if (!client || !file) return;
          event.preventDefault();
          showFile(file);
        }}
      >
        {(alerts.length > 0 || notices.length > 0 || (soundBlocked && !quiet)) && (
          <div className="live-side-alerts">
            {soundButton}
            {alerts.map((text) => <p key={String(text)} className="live-error" role="alert">{text}</p>)}
            {notices.map((text) => <p key={String(text)} className="live-note" role="status">{text}</p>)}
          </div>
        )}
        {demoPanel}
        {canClip && clips.phase === 'on' && <ClipControls clips={clips} />}
        <LiveRunSheet
          sheet={agenda}
          title={heading || 'Today'}
          ready={Boolean(client) && !ending}
          shownName={shown?.name || null}
          lastSet={lastSet?.label ?? null}
          picker={picker}
          prepared={exercises.filter((item) => !agenda.items.some((line) => line.name === item.name))}
          onPicker={setPicker}
          onFinish={finishCurrentSet}
          onUndo={undoLastSet}
          onSelect={(index) => updateSheet(selectAgendaLine(agenda, index))}
          onDrop={(index) => changeExercises(dropAgendaLine(agenda, index))}
          onMoveOn={() => updateSheet(moveOn(agenda))}
          onSwap={(id, choice) => changeExercises(swapRunItem(agenda, id, choice))}
          onAdd={(choice) => changeExercises(addRunItem(agenda, choice))}
          onShow={showChoice}
          onHide={hide}
          onShowPrepared={showExercise}
        />
        <LiveSideNote live={live} noteRef={sideNoteRef} onStart={startNote} error={noteError} />
        <section className="live-sees" aria-label="On the client's screen">
          <p>{client ? <>{firstName} sees <b>{[board.count ? `${board.count} ${board.count === 1 ? 'rep' : 'reps'}` : '', timer ? 'the timer' : '', agenda.on && currentItem ? 'now and next' : '', onScreen].filter(Boolean).join(', ')}</b></> : `${firstName} is not in the call yet`}</p>
          {client && <div>
            <button type="button" className="live-button" aria-pressed={agenda.on} aria-keyshortcuts="O" aria-label="Agenda on the client's screen" onClick={() => sendAgenda({ ...agenda, on: !agenda.on })}>{agenda.on ? 'Hide' : 'Show'} now and next <kbd>O</kbd></button>
            {(shown || showBusy || hiding) && !demo && <button type="button" className="live-button" aria-keyshortcuts="X" onClick={hide}>Hide {shown?.kind === 'image' && !shown.name ? 'image' : 'demo'} <kbd>X</kbd></button>}
          </div>}
        </section>
      </aside>
    </>
  );

  return (
    <div
      className="live-stage"
      data-presenting={demo ? '' : undefined}
      data-orientation={orientation}
      data-fit={stageFit}
      style={{ '--live-aspect': String(stageAspect) } as CSSProperties}
      // A clicked button gives focus back, so Enter and Space stay the set's keys rather than pressing it again.
      onClick={wide ? (event) => { if (event.detail) (event.target as Element).closest<HTMLElement>('button, summary, input[type=checkbox]')?.blur(); } : undefined}
    >
      {wide && wideBar}
      <div className="live-stage-media">
        <div className="live-videos">
          {client ? (
            <RemoteView
              participant={client}
              fit={fit}
              hidden={surface === 'image'}
              quiet={quiet}
              unlock={unlock}
              onBlocked={blocked}
              onAudioTrack={onClientAudioTrack}
              onVideo={setRemoteVideo}
              onAspectRatio={setRemoteAspect}
            />
          ) : (
            <p className="live-waiting">{status}</p>
          )}
          {client && surface === 'image' && shown?.kind === 'image' && (stageImageFailed ? (
            <p className="live-waiting">
              <span>The image did not load here. <button type="button" className="ledger-button" data-small onClick={toggleDrawOnImage}>Back to live</button></span>
            </p>
          ) : (
            // Always whole (contain), whatever Fill frame says, so every mark lands where it does on the client's screen.
            <img
              key={shown.url}
              ref={setStageImage}
              className="live-stage-image"
              src={shown.url}
              alt="The image on the client's screen"
              onLoad={(event) => {
                const img = event.currentTarget;
                const aspect = aspectFromDimensions(img.naturalWidth, img.naturalHeight);
                setStageImageAspect(aspect !== null ? { url: shown.url, aspect } : null);
              }}
              onError={() => {
                setStageImageAspect(null);
                setStageImageFailed(true);
              }}
            />
          ))}
          {demo && !ending && (
            <LiveAnatomyPresentation media={demo} panel={panel} publishing={joined && !camera.pending && !restoring}
              publish={publish} onFailure={presentationFailed} shortcut={demoShortcut} />
          )}
          {client && !demo && (
            <TelestrationCanvas
              // A new surface is a new canvas, which drops a stroke still in progress on the old one.
              key={surface === 'image' && shown?.kind === 'image' ? `image:${shown.url}` : surface ?? 'off'}
              media={surface === 'image' ? stageImage : remoteVideo}
              fit={surface === 'image' ? 'contain' : fit}
              shapes={marks}
              label={surface === 'image' ? 'Draw on the shown image' : surface === 'video' ? "Draw on the client's video" : undefined}
              draw={surface ? { tool, colour, onShape: (shape) => sendMarks([...marksRef.current, shape]) } : undefined}
            />
          )}
          <video ref={selfRef} className="live-self" autoPlay playsInline muted />
          <span className="live-status" role="status">
            {status}
            {recordingActive ? ' · recording stereo' : !session.transcribeOnEnd ? '' : canDiscard ? ' · transcript only, local audio failed' : ' · recording stopped'}
            {quiet && <strong className="block">Client quiet here</strong>}
          </span>
          {clips.phase === 'on' && (
            <div className="live-clip-status">
              <span role="status">{clips.state.recording === 'demo' ? 'Recording demo + mic' : clips.state.recording === 'set' ? 'Recording silent set' : 'Silent buffer on'}</span>
              <button type="button" onClick={() => clips.actions.current?.erase()}>Stop and erase clips</button>
            </div>
          )}
        </div>
        {wide && client && (
          <LiveHud count={board.count} timer={timer} timerEnded={timerEnded} planned={plannedRest}
            onCount={(delta) => sendBoard({ ...board, count: stepCount(board.count, delta) })}
            onReset={() => sendBoard({ ...board, count: 0 })}
            onStart={startTimer}
            onToggle={() => { if (timer) sendBoard({ ...board, timer: toggleTimer(timer, Date.now()) }); }}
            onStop={() => sendBoard({ ...board, timer: null, endedId: null })} />
        )}
      </div>
      {wide ? wideParts : (
        <div className="live-rail">
          {demoPanel}
          {videoError && <p className="live-error" role="alert">{videoError}</p>}
          {soundButton}
          <div className="live-controls">
            <button type="button" className="ledger-button" data-small aria-pressed={audioOn} aria-keyshortcuts="M" title="Toggle microphone (M)" onClick={toggleMic}>{audioOn ? 'Mic on' : 'Mic off'}</button>
            <button type="button" className="ledger-button" data-small aria-pressed={!quiet} aria-keyshortcuts={client || quiet ? 'Q' : undefined}
              title="Toggle client sound on this device only (Q)" disabled={!client && !quiet} onClick={toggleQuiet}>
              Client sound {quiet ? 'off' : 'on'}{client && ' (Q)'}
            </button>
            {!demo && !restoring && <div className="live-camera" aria-busy={camera.pending}>
              <button type="button" className="ledger-button" data-small aria-pressed={camera.on} aria-keyshortcuts="C" title="Toggle camera (C)" disabled={camera.pending || ending} onClick={camera.toggle}>{camera.on ? 'Camera on' : 'Camera off'}</button>
              <select className="ledger-button" data-small aria-label="Camera source" title={`${camera.label} · Your choice is saved in this browser`}
                value={camera.selected?.device.deviceId ?? ''} onChange={event => camera.select(event.currentTarget.value)}
                disabled={camera.pending || ending || !camera.options.length}>
                {!camera.selected && <option value="" disabled>{camera.label}</option>}
                {camera.options.map(({ device, name }) => <option key={device.deviceId} value={device.deviceId}>{name}</option>)}
              </select>
            </div>}
            {!demo && camera.listFailed && <button type="button" className="ledger-button" data-small onClick={camera.retry}>Retry camera list</button>}
            {camera.error && <p className="live-error" role="alert">{camera.error}</p>}
            <button type="button" className="ledger-button" data-small aria-keyshortcuts="F" title="Toggle Fill / Fit frame (F)" onClick={() => setFit(fit === 'contain' ? 'cover' : 'contain')}>{fit === 'contain' ? 'Fill frame' : 'Fit frame'}</button>
            <button type="button" className="ledger-button" data-small aria-keyshortcuts="E" title={expanded ? 'Collapse stage (E or Esc)' : 'Expand stage (E)'} onClick={() => onExpand(!expanded)}>{expanded ? 'Collapse' : 'Expand'}</button>
            {canDiscard && <>
              <button type="button" className="ledger-button" data-small disabled={revoking} onClick={() => onRevokeRecording(true)}>
                Discard this recording only
              </button>
              <button type="button" className="ledger-button" data-small data-danger disabled={revoking} onClick={() => onRevokeRecording(false)}>
                Discard and turn off future recording
              </button>
            </>}
            {!recordingActive && canRetryRemoteRevoke && (
              <button type="button" className="ledger-button" data-small data-danger disabled={revoking} onClick={onRetryRemoteRevoke}>
                {revoking ? 'Retrying…' : 'Retry Cloudflare revoke'}
              </button>
            )}
            <button type="button" className="ledger-button" data-small data-danger aria-keyshortcuts="H" title="End session (H, asks to confirm)" disabled={ending} onClick={endCall}>{ending ? 'Ending…' : 'End session'}</button>
          </div>
          {canClip && <ClipControls clips={clips} />}
          {!client && <ExerciseAgenda />}
          {client && (
            <section className="live-signal" aria-label="On the client's screen">
              <h3>On the client's screen</h3>
              <div className="live-signal-row">
                <span className="live-signal-label">Reps</span>
                <button type="button" className="ledger-button" data-small aria-label="One rep fewer" disabled={!board.count} onClick={() => sendBoard({ ...board, count: stepCount(board.count, -1) })}>−</button>
                <span className="live-readout" aria-label="Count on the client's screen">{board.count}</span>
                <button type="button" className="ledger-button" data-small aria-label="One more rep" onClick={() => sendBoard({ ...board, count: stepCount(board.count, 1) })}>+</button>
                <button type="button" className="ledger-button" data-small disabled={!board.count} onClick={() => sendBoard({ ...board, count: 0 })}>Reset</button>
              </div>
              <p className="live-hint">Space +1 · Backspace −1 · 0 reset</p>
              <form className="live-signal-row" onSubmit={(event) => { event.preventDefault(); if (customMs) startTimer(customMs); }}>
                <span className="live-signal-label">Timer</span>
                {TIMER_PRESETS.map((preset) => (
                  <button key={preset.label} type="button" className="ledger-button" data-small onClick={() => startTimer(preset.ms)}>{preset.label}</button>
                ))}
                <input value={customTime} onChange={(event) => setCustomTime(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.repeat && !(event.metaKey || event.ctrlKey || event.altKey)) { event.stopPropagation(); event.currentTarget.blur(); } }} placeholder="0:45" aria-label="Custom time" inputMode="numeric" />
                <button type="submit" className="ledger-button" data-small disabled={!customMs}>Start</button>
                {timer && (
                  <>
                    <button type="button" className="ledger-button" data-small onClick={() => sendBoard({ ...board, timer: toggleTimer(timer, Date.now()) })}>{timer.state === 'running' ? 'Pause' : 'Resume'}</button>
                    <button type="button" className="ledger-button" data-small onClick={() => sendBoard({ ...board, timer: null, endedId: null })}>Stop</button>
                  </>
                )}
                {(timer || timerEnded) && (
                  <span className="live-readout" aria-label="Timer on the client's screen" data-state={timer?.state ?? 'ended'}>
                    {formatCountdown(timer ? remainingMs(timer, Date.now()) : 0)}
                  </span>
                )}
              </form>
              <p className="live-hint">1 2 3 start · T pause</p>
              {boardUnsent && <p className="live-error" role="alert">The count did not reach the client</p>}
              <ExerciseAgenda onShow={showExercise} currentId={showSettled && step?.media === shown ? step?.id : undefined} />
              <LiveShowRow
                shown={shown}
                busy={showBusy}
                hiding={hiding}
                note={demo ? null : showNote}
                searchRef={searchRef}
                onImage={onImage}
                onShowDemo={(exercise) => void showDemo(exercise.name, exercise.demo).catch(() => {})}
                onShowFile={showFile}
                onHide={hide}
                onDrawToggle={toggleDrawOnImage}
              />
              <LiveAgendaRow
                agenda={agendaNames(agenda)}
                unsent={agendaUnsent}
                onToggle={() => sendAgenda({ ...agenda, on: !agenda.on })}
                onStep={(delta) => sendAgenda(stepAgendaLine(agenda, delta))}
                onSelect={(index) => sendAgenda(selectAgendaLine(agenda, index))}
                onDrop={(index) => editAgenda(dropAgendaLine(agenda, index))}
                onAdd={(text) => editAgenda(addRunItem(agenda, { name: text, demo: null }))}
              />
            </section>
          )}
          {client && !demo && (
            <div className="live-draw" role="toolbar" aria-label="Draw on the call" aria-disabled={drawOff || undefined}>
              <button type="button" className="ledger-button" data-small data-primary disabled={!remoteVideo} onClick={() => void grab()}>Grab frame</button>
              {drawTools}
              {drawNotes}
            </div>
          )}
          {recordingNote && <p className="live-note" role="status">{recordingNote}</p>}
          {micError && <p className="live-error" role="alert">{micError}</p>}
          {error && <p className="live-error" role="alert">{error}</p>}
        </div>
      )}
      {confirmEnd && (
        <CoachDialog open onClose={() => setConfirmEnd(false)} aria-labelledby="live-end-title" aria-describedby="live-end-description" className="live-confirm-dialog">
          <div className="live-dialog-head">
            <h2 id="live-end-title">End live session?</h2>
          </div>
          <div className="live-confirm-body">
            <p id="live-end-description">
              This ends the live call for you and the client.
              {recordingActive ? ' Stereo recording will stop and archive to Sessions.' : canDiscard && session.transcribeOnEnd ? ' It will still be transcribed. Discard this recording first to prevent that.' : ''}
            </p>
          </div>
          <div className="live-dialog-foot">
            <button type="button" className="ledger-button" autoFocus onClick={() => setConfirmEnd(false)}>Cancel</button>
            <button
              type="button"
              className="ledger-button"
              data-danger
              disabled={ending}
              onClick={() => {
                setConfirmEnd(false);
                endCall();
              }}
            >
              {ending ? 'Ending…' : 'End session'}
            </button>
          </div>
        </CoachDialog>
      )}
    </div>
  );
}

const withId = (ids: string[], id: string) => (ids.includes(id) ? ids : [...ids, id]);

export default function LiveSessionPane({ email, clientName, active, schedule, onShowOnCallChange, libraryDay = null, agendaSeed = NO_SEED }: {
  email: string;
  clientName: string;
  active: boolean;
  schedule?: ReturnType<typeof useAppointments<Appointment>>;
  /** Hears the Day Ledger's "Show on call" sender while a call is joined (#582). */
  onShowOnCallChange?: (show: ShowOnCall | null) => void;
  /** The Cockpit day on screen, whose library demos a grabbed frame can be compared with. */
  libraryDay?: LibraryDay | null;
  /** Each loaded day's published exercises in plan order, by day; each call's run sheet and agenda line start from today's (#611), empty with no workout today. */
  agendaSeed?: AgendaSeed<RunPlan>;
}) {
  const [meeting, initMeeting] = useRealtimeKitClient();
  const [phase, setPhase] = useState<Phase>('idle');
  const [session, setSession] = useState<LiveSessionSummary | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [expanded, setExpanded] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { refresh: refreshRecording, pref, ready } = useRecording();
  const [recordingActive, setRecordingActive] = useState(false);
  const [consentWatchRevision, setConsentWatchRevision] = useState<number | null>(null);
  const [pendingRemoteRevokes, setPendingRemoteRevokes] = useState<PendingRevoke[]>(() => loadPendingRevokes(email));
  // A discard that has not been confirmed must survive a reload.
  useEffect(() => { try { localStorage.setItem(pendingRevokesKey(email), JSON.stringify(pendingRemoteRevokes)); } catch { /* storage blocked */ } }, [email, pendingRemoteRevokes]);
  const [revoking, setRevoking] = useState(false);
  const [closeoutId, setCloseoutId] = useState<string | null>(null);
  const [recordingNote, setRecordingNote] = useState<string | null>(null);
  const [failedRecoveries, setFailedRecoveries] = useState<Array<{ meta: StoredLiveRecording; message: string }>>([]);
  const [recovering, setRecovering] = useState(false);
  // Sessions whose end request failed: the client may still be invited, so offer to close them again.
  const [unclosed, setUnclosed] = useState<string[]>([]);
  const [closing, setClosing] = useState(false);
  // Frames grabbed from the client's video (#582), with the session they belong to. They outlast the call until the Cockpit closes.
  const [tray, setTray] = useState<{ sessionId: string; frames: LiveFrame[] } | null>(null);
  const trayRef = useRef(tray);
  trayRef.current = tray;
  useEffect(() => () => trayRef.current?.frames.forEach((frame) => URL.revokeObjectURL(frame.thumb)), []);
  const onGrab = useCallback((frame: LiveFrame) => {
    const sessionId = sessionRef.current?.id;
    if (!sessionId) return;
    setTray((previous) => {
      // A new session starts a new tray; the old one's unsent mark-up stays as a draft.
      if (previous && previous.sessionId !== sessionId) previous.frames.forEach((item) => URL.revokeObjectURL(item.thumb));
      return { sessionId, frames: addToTray(previous?.sessionId === sessionId ? previous.frames : [], frame) };
    });
  }, []);

  // The frame tray's Show on call, while the call is joined with the client (#602).
  const [showFrame, setShowFrame] = useState<ShowFrame | null>(null);
  const onShowFrameChange = useCallback((show: ShowFrame | null) => setShowFrame(() => show), []);

  const meetingRef = useRef(meeting);
  meetingRef.current = meeting;
  const liveRef = useRef(false);
  liveRef.current = phase === 'live' || phase === 'ending';
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const recorderRef = useRef<ActiveRecorder | null>(null);
  const finalizingIdsRef = useRef<Set<string>>(new Set());
  const recoveryTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const activeEmailRef = useRef(email.trim().toLowerCase());
  const callRunIdRef = useRef(0);
  const coachTrackRef = useRef<MediaStreamTrack | null>(null);
  const clientTrackRef = useRef<MediaStreamTrack | null>(null);

  const normalizedEmail = email.trim().toLowerCase();
  const [review, setReview] = useState<(ClipReview & { email: string; expiry: number }) | null>(null);
  useEffect(() => {
    if (!review) return;
    const remove = () => setReview(null);
    const check = () => {
      if (review.email !== normalizedEmail || Date.now() >= review.expiry) remove();
    };
    check();
    // A single long timer pauses while the computer sleeps.
    const timer = window.setInterval(check, 1000);
    window.addEventListener('pagehide', remove);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', remove);
      document.removeEventListener('visibilitychange', check);
    };
  }, [review, normalizedEmail]);
  activeEmailRef.current = normalizedEmail;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (recoveryTimerRef.current) {
        window.clearTimeout(recoveryTimerRef.current);
        recoveryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!active) setHelpOpen(false);
  }, [active]);

  useEffect(() => {
    if (!active) return;
    if (helpOpen) {
      const onKey = (event: KeyboardEvent) => {
        if (event.isComposing || event.key !== '?' || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) setHelpOpen(false);
      };
      window.addEventListener('keydown', onKey, true);
      return () => window.removeEventListener('keydown', onKey, true);
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || hotkeyBelongsElsewhere(event.target, event.key)) return;
      const hotkey = signalHotkey(event.key, event.metaKey || event.ctrlKey || event.altKey);
      if (hotkey?.kind !== 'help') return;
      event.preventDefault();
      if (!event.repeat) setHelpOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, helpOpen]);

  // Recover any audio chunks persisted to IndexedDB before a refresh or crash.
  const runRecovery = useCallback(async () => {
    if (recoveryTimerRef.current) {
      window.clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
    setRecovering(true);
    try {
      const excluded = new Set<string>(finalizingIdsRef.current);
      if (recorderRef.current) excluded.add(recorderRef.current.recorder.liveSessionId);
      const result = await recoverPendingLiveRecordings({
        email: normalizedEmail,
        excludeSessionIds: excluded,
      });
      if (!mountedRef.current || activeEmailRef.current !== normalizedEmail) return;
      setFailedRecoveries(result.failed);
      if (result.uploaded.length > 0) {
        setRecordingNote(`Recovered and archived ${result.uploaded.length} unsaved live recording${result.uploaded.length > 1 ? 's' : ''} — recap draft queued in Sessions.`);
      } else if (result.skipped > 0) {
        setRecordingNote('Discarded stale local audio for a previously resolved or deleted session.');
      } else if (result.discarded > 0) {
        setRecordingNote('Discarded unsaved local audio because recording consent is off.');
      }
      if (result.nextRetryInMs !== null && !liveRef.current && mountedRef.current && activeEmailRef.current === normalizedEmail) {
        recoveryTimerRef.current = window.setTimeout(() => {
          recoveryTimerRef.current = null;
          if (!liveRef.current && mountedRef.current && activeEmailRef.current === normalizedEmail) void runRecovery();
        }, result.nextRetryInMs);
      }
    } catch {
      /* IndexedDB unavailable in private/test environments */
    } finally {
      if (mountedRef.current && activeEmailRef.current === normalizedEmail) setRecovering(false);
    }
  }, [normalizedEmail]);

  useEffect(() => {
    // Turning consent off deletes a leftover local copy even while another mode is open.
    if ((!active && pref?.enabled !== false) || phase === 'live' || phase === 'ending') {
      if (recoveryTimerRef.current) {
        window.clearTimeout(recoveryTimerRef.current);
        recoveryTimerRef.current = null;
      }
      return;
    }
    void runRecovery();
    return () => {
      if (recoveryTimerRef.current) {
        window.clearTimeout(recoveryTimerRef.current);
        recoveryTimerRef.current = null;
      }
    };
  }, [active, phase, runRecovery, pref?.enabled]);

  // Immediately stops local capture and clears IndexedDB chunks when consent is revoked mid-call.
  const discardActiveRecorder = useCallback(async (note: string) => {
    callRunIdRef.current++;
    const activeRec = recorderRef.current;
    recorderRef.current = null;
    setRecordingActive(false);
    setConsentWatchRevision(null);
    setRecordingNote(note);
    if (activeRec) {
      finalizingIdsRef.current.add(activeRec.recorder.liveSessionId);
      try {
        await activeRec.recorder.discard().catch(() => {});
      } finally {
        finalizingIdsRef.current.delete(activeRec.recorder.liveSessionId);
      }
    }
  }, []);

  // Watch for mid-call consent revocation from Sessions tab (BroadcastChannel) or periodic polling.
  // Runs whenever the call started opted-in — even if local capture failed — so Cloudflare is still revoked.
  useEffect(() => {
    if (phase !== 'live' || consentWatchRevision === null) return;
    const expectedRevision = consentWatchRevision;
    let cancelled = false;
    let revokedTriggered = false;

    const onExternalRevocation = () => {
      if (revokedTriggered) return;
      revokedTriggered = true;
      refreshRecording();
      void discardActiveRecorder('Recording stopped and discarded because consent changed.');
      if (session?.id) {
        const targetSessionId = session.id;
        void (async () => {
          try {
            const res = await fetch(`/api/live-sessions/${encodeURIComponent(targetSessionId)}/revoke`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ email, expectedRevision }),
            });
            const body = await res.json().catch(() => null) as { error?: string; remoteRevoked?: boolean } | null;
            if (body?.remoteRevoked === true) {
              setPendingRemoteRevokes((prev) => prev.filter((item) => item.sessionId !== targetSessionId));
              if (!res.ok && res.status !== 409) {
                setError(`Local recording was discarded and Cloudflare transcription disabled, but saving consent failed: ${body?.error || `HTTP ${res.status}`}`);
              }
            } else {
              setPendingRemoteRevokes((prev) => prev.some((item) => item.sessionId === targetSessionId) ? prev : [...prev, { sessionId: targetSessionId, revision: expectedRevision }]);
              setError(body?.error || 'Local recording was discarded, but Cloudflare could not be updated mid-call; retry below or any transcript will be ignored.');
            }
          } catch {
            setPendingRemoteRevokes((prev) => prev.some((item) => item.sessionId === targetSessionId) ? prev : [...prev, { sessionId: targetSessionId, revision: expectedRevision }]);
            setError('Local recording was discarded, but Cloudflare could not be updated mid-call; retry below or any transcript will be ignored.');
          }
        })();
      }
    };

    const checkConsent = async () => {
      try {
        const response = await fetch(`/api/session-recording-settings?email=${encodeURIComponent(email)}`, { headers: { Accept: 'application/json' } });
        if (!response.ok || cancelled) return;
        const data = await response.json() as { recording?: { enabled?: boolean; revision?: number } };
        if (cancelled || typeof data.recording?.enabled !== 'boolean' || typeof data.recording?.revision !== 'number') return;
        // Ignore stale older revisions from delayed in-flight responses.
        if (data.recording.revision < expectedRevision) return;
        if (!data.recording.enabled || data.recording.revision > expectedRevision) {
          onExternalRevocation();
        }
      } catch { /* retry on next tick */ }
    };

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(LIVE_CONSENT_BROADCAST_CHANNEL);
        channel.onmessage = (event: MessageEvent<{ email?: string; enabled?: boolean; revision?: number }>) => {
          const msg = event.data;
          if (!msg || msg.email !== normalizedEmail) return;
          if (typeof msg.enabled === 'boolean' && typeof msg.revision === 'number') {
            // Ignore stale older revisions from delayed responses to an earlier call.
            if (msg.revision < expectedRevision) return;
            if (!msg.enabled || msg.revision > expectedRevision) {
              onExternalRevocation();
            }
          }
        };
      }
    } catch { /* polling still covers revocation */ }

    // Consent may have been turned off while the call was connecting.
    void checkConsent();
    const timer = window.setInterval(() => { void checkConsent(); }, CONSENT_POLL_INTERVAL_MS);
    const onVisible = () => { if (!document.hidden) void checkConsent(); };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      try { channel?.close(); } catch { /* ignore */ }
    };
  }, [phase, consentWatchRevision, email, normalizedEmail, discardActiveRecorder, session?.id, refreshRecording]);

  // Closing the tab leaves the room; IndexedDB chunks stay persisted so reload recovers them.
  useEffect(() => {
    const leave = () => { if (liveRef.current) void meetingRef.current?.leave().catch(() => {}); };
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); leave(); };
  }, []);

  const handleCoachTrack = useCallback((track: MediaStreamTrack | null) => {
    coachTrackRef.current = track;
    recorderRef.current?.recorder.setCoachTrack(track);
  }, []);

  const handleClientTrack = useCallback((track: MediaStreamTrack | null) => {
    clientTrackRef.current = track;
    recorderRef.current?.recorder.setClientTrack(track);
  }, []);

  const finalizeAndUploadRecording = useCallback(async () => {
    const run = ++callRunIdRef.current;
    const note = (text: string | null) => { if (callRunIdRef.current === run) setRecordingNote(text); };
    const activeRec = recorderRef.current;
    recorderRef.current = null;
    setRecordingActive(false);
    setConsentWatchRevision(null);
    if (!activeRec) return;

    const liveId = activeRec.recorder.liveSessionId;
    finalizingIdsRef.current.add(liveId);
    setRecordingNote('Archiving stereo audio…');
    try {
      const finalized = await activeRec.recorder.stopAndFinalize().catch(() => null);
      if (!finalized) {
        note(null);
        return;
      }
      const outcome = await uploadLiveSessionAudio({ meta: finalized.meta, file: finalized.file });
      if (outcome.status === 'uploaded') {
        if (callRunIdRef.current === run) setCloseoutId(outcome.sessionId);
        note('Audio archived — recap draft queued in Sessions.');
        setFailedRecoveries((prev) => prev.filter((item) => item.meta.liveSessionId !== finalized.meta.liveSessionId));
      } else if (outcome.status === 'skipped' || outcome.status === 'discarded-revoked') {
        note(outcome.message);
        setFailedRecoveries((prev) => prev.filter((item) => item.meta.liveSessionId !== finalized.meta.liveSessionId));
      } else {
        note(null);
        setFailedRecoveries((prev) => [
          ...prev.filter((item) => item.meta.liveSessionId !== finalized.meta.liveSessionId),
          { meta: finalized.meta, message: outcome.message },
        ]);
      }
    } finally {
      finalizingIdsRef.current.delete(liveId);
    }
  }, []);

  const submitRemoteRevoke = useCallback(async (targetSessionId: string, expectedRevision: number, sessionOnly = false) => {
    setRevoking(true);
    setError(null);
    let remoteConfirmed = false;
    try {
      const response = await fetch(`/api/live-sessions/${encodeURIComponent(targetSessionId)}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, expectedRevision, sessionOnly }),
      });
      const payload = await response.json().catch(() => null) as { error?: string; recording?: RecordingPref; remoteRevoked?: boolean } | null;
      remoteConfirmed = payload?.remoteRevoked === true;
      if (payload?.recording) {
        refreshRecording();
        try {
          if (typeof BroadcastChannel !== 'undefined') {
            const ch = new BroadcastChannel(LIVE_CONSENT_BROADCAST_CHANNEL);
            ch.postMessage({ email: normalizedEmail, enabled: payload.recording.enabled, revision: payload.recording.revision });
            ch.close();
          }
        } catch { /* ignore */ }
      }
      if (!response.ok) {
        if (remoteConfirmed) {
          setPendingRemoteRevokes((prev) => prev.filter((item) => item.sessionId !== targetSessionId));
        } else {
          setPendingRemoteRevokes((prev) => prev.some((item) => item.sessionId === targetSessionId) ? prev : [...prev, { sessionId: targetSessionId, revision: expectedRevision, sessionOnly }]);
        }
        throw new Error(payload?.error || `Revoking recording consent failed (${response.status})`);
      }
      if (!remoteConfirmed) {
        setPendingRemoteRevokes((prev) => prev.some((item) => item.sessionId === targetSessionId) ? prev : [...prev, { sessionId: targetSessionId, revision: expectedRevision, sessionOnly }]);
        setError('Local recording discarded. Cloudflare did not confirm the stop. Retry below. This transcript will be ignored.');
      } else {
        setPendingRemoteRevokes((prev) => prev.filter((item) => item.sessionId !== targetSessionId));
        setRecordingNote(sessionOnly ? 'Recording discarded. Future recording preference unchanged.' : 'Recording discarded. Future recording is off.');
      }
    } catch (err) {
      if (!remoteConfirmed) {
        setPendingRemoteRevokes((prev) => prev.some((item) => item.sessionId === targetSessionId) ? prev : [...prev, { sessionId: targetSessionId, revision: expectedRevision, sessionOnly }]);
      }
      const label = remoteConfirmed ? 'Local recording was discarded and Cloudflare transcription disabled, but saving consent failed' : 'Local recording was discarded, but revoking failed';
      setError(err instanceof Error ? `${label}: ${err.message}` : `${label}.`);
    } finally {
      setRevoking(false);
    }
  }, [email, normalizedEmail, refreshRecording]);

  const handleRevokeRecording = useCallback(async (sessionOnly: boolean) => {
    if (consentWatchRevision === null || !session?.id || revoking) return;
    // Stop capture immediately. Block ingestion even if the local recorder failed to start.
    await Promise.all([
      discardActiveRecorder('Recording stopped and discarded.'),
      submitRemoteRevoke(session.id, consentWatchRevision, sessionOnly),
    ]);
  }, [consentWatchRevision, discardActiveRecorder, revoking, session?.id, submitRemoteRevoke]);

  const handleRetryRemoteRevoke = useCallback(async () => {
    const target = pendingRemoteRevokes[0];
    if (!target || revoking) return;
    await submitRemoteRevoke(target.sessionId, target.revision, target.sessionOnly);
  }, [pendingRemoteRevokes, revoking, submitRemoteRevoke]);
  // The coach already chose to discard. Send it again before the transcript is imported.
  useEffect(() => { void handleRetryRemoteRevoke(); /* eslint-disable-next-line react-hooks/exhaustive-deps -- once, on load */ }, []);

  const start = async (slot?: Appointment) => {
    setReview(null);
    setError(null);
    setRecordingNote(null);
    setPhase('starting');
    const runId = ++callRunIdRef.current;
    let started: LiveSessionStartResponse | null = null;
    let client: Awaited<ReturnType<typeof initMeeting>>;
    try {
      const appointment = slot && { id: slot.id, revision: slot.revision };
      started = await sendJson<LiveSessionStartResponse>('/api/live-sessions', { email, appointment });
      setSession(started.session);
      if (started.recording) {
        refreshRecording();
      }
      client = await initMeeting(liveSessionClientOptions(started.token));
      if (!client) throw new Error('The call could not be set up');
      await client.join();
      if (slot) {
        if (!client.self.roomJoined) throw new Error('Could not join the scheduled call.');
        await sendJson('/api/live-sessions', { sessionId: started.session.id }, 'PATCH');
      }

      // Only start local dual-channel stereo capture when session_recording_preferences is On.
      // Install recorderRef and recordingActive BEFORE awaiting start() so track updates,
      // consent broadcasts, and End never race recorder initialization.
      if (started.recording?.enabled) {
        setConsentWatchRevision(started.recording.revision);
        const recorder = createDualChannelRecorder({
          liveSessionId: started.session.id,
          clientEmail: normalizedEmail,
          date: localDateStamp(),
          title: 'Live session',
          recordingRevision: started.recording.revision,
          onError: (message) => setError(`Local audio capture warning: ${message}`),
        });
        recorderRef.current = { recorder, revision: started.recording.revision };
        setRecordingActive(true);
        setPhase('live');
        try {
          recorder.setCoachTrack(coachTrackRef.current ?? (client.self.audioEnabled ? client.self.audioTrack : null));
          if (clientTrackRef.current) recorder.setClientTrack(clientTrackRef.current);
          await recorder.start();
          if (callRunIdRef.current !== runId || recorderRef.current?.recorder !== recorder) {
            await recorder.discard().catch(() => {});
            return;
          }
          // Re-apply any tracks that arrived while recorder.start() awaited IndexedDB.
          recorder.setCoachTrack(coachTrackRef.current ?? (client.self.audioEnabled ? client.self.audioTrack : null));
          recorder.setClientTrack(clientTrackRef.current);
        } catch (captureErr) {
          if (recorderRef.current?.recorder === recorder) {
            recorderRef.current = null;
            setRecordingActive(false);
          }
          await recorder.discard().catch(() => {});
          setError(captureErr instanceof Error ? `Live call connected, but local audio archive could not start: ${captureErr.message}` : 'Live call connected, but local audio archive could not start.');
        }
      } else {
        setConsentWatchRevision(null);
        setPhase('live');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The live session could not start');
      setPhase('idle');
      // Turn the camera and microphone back off.
      client?.self.cleanUpTracks();
      if (client?.self.roomJoined) void client.leave().catch(() => {});
      if (slot) schedule?.reload();
      if (recorderRef.current) {
        await recorderRef.current.recorder.discard().catch(() => {});
        recorderRef.current = null;
        setRecordingActive(false);
      }
      // The client's banner is already up: close the session so they are not invited into an empty room.
      if (started) {
        const id = started.session.id;
        void sendJson(`/api/live-sessions/${encodeURIComponent(id)}/end`).catch(() => setUnclosed((ids) => withId(ids, id)));
      }
    }
  };

  const end = async (clipReview?: Promise<ClipReview | null>) => {
    if (!session) return;
    // Set now, not on render: leave() fires roomLeft, and onDropped must see that this was on purpose.
    phaseRef.current = 'ending';
    setPhase('ending');
    setError(null);
    setCloseoutId(null);
    const watched = consentWatchRevision;
    const finalizePromise = finalizeAndUploadRecording();
    // Consent may have changed since the last poll. Cloudflare must hear before the room empties.
    if (watched !== null && await recordingConsentChanged(email, watched)) await submitRemoteRevoke(session.id, watched, true);
    if (clipReview) {
      const result = await clipReview.catch(() => ({ clips: [], note: 'Clip review unavailable.' }));
      if (result && mountedRef.current && activeEmailRef.current === normalizedEmail) {
        setReview({ ...result, email: normalizedEmail, expiry: Date.now() + CLIP_REVIEW_MINUTES * 60_000 });
      }
    }
    // The host preset may not allow kicking; leaving still ends the coach side.
    try { await meeting?.participants.kickAll(); } catch { /* keep going */ }
    try { await meeting?.leave(); } catch { /* keep going */ }
    setExpanded(false);
    // The audio uploads in the background so it cannot use up the clip review time.
    void finalizePromise;
    await closeSession(session.id);
    setPhase('ended');
  };

  const closeSession = async (id: string) => {
    try {
      await sendJson(`/api/live-sessions/${encodeURIComponent(id)}/end`);
      setUnclosed((ids) => ids.filter((other) => other !== id));
      schedule?.reload();
    } catch (err) {
      setUnclosed((ids) => withId(ids, id));
      setError(`You left the call, but the session is not closed yet: ${err instanceof Error ? err.message : 'request failed'}`);
    }
  };

  // The call dropped for good (network, or ended elsewhere): mark finalizing BEFORE switching to idle so recovery never races it.
  const onDropped = useCallback(() => {
    if (!liveRef.current || phaseRef.current === 'ending') return;
    void finalizeAndUploadRecording();
    setExpanded(false);
    setError('The call dropped. Start again to reconnect, which ends this session.');
    setPhase('idle');
  }, [finalizeAndUploadRecording]);

  const discardFailedRecovery = async (liveSessionId: string) => {
    await indexedDbLiveAudioStore.deleteRecording(liveSessionId).catch(() => {});
    setFailedRecoveries((prev) => prev.filter((item) => item.meta.liveSessionId !== liveSessionId));
    setRecordingNote('Unsaved local audio discarded.');
  };

  // In a call, reflect active local capture; otherwise what the next Start will use.
  const inCall = (phase === 'live' || phase === 'ending') && meeting;
  const openSlots = schedule?.appointments?.filter(row => joinWindowOpen(row, schedule.now ?? 0)) ?? [];
  const showConsent = inCall ? recordingActive : ready ? pref?.enabled : null;
  // The local copy failed, but nothing has told Cloudflare to stop.
  const transcriptOnly = inCall && !recordingActive && consentWatchRevision !== null && session?.transcribeOnEnd;
  const wide = useWideWindow() && expanded && Boolean(inCall);
  const classes = `cockpit-card live-pane${expanded && inCall ? ' live-expanded' : ''}${wide ? ' live-wide' : ''}`;

  return (
    <section className={classes} aria-label="Live session">
      <div className="cockpit-section">
        {/* The wide layout has its own bar. */}
        {!wide && <div className="live-head">
          <h2>
            Live session
            <small>Audio recording: {transcriptOnly ? 'Transcript only' : showConsent == null ? 'Unknown' : showConsent ? 'On' : 'Off'}</small>
          </h2>
          <button
            type="button"
            className="live-shortcuts-hint"
            aria-keyshortcuts="?"
            aria-expanded={helpOpen}
            aria-haspopup="dialog"
            title="Keyboard shortcuts (?)"
            onClick={() => setHelpOpen(true)}
          >
            <kbd>?</kbd> Shortcuts
          </button>
        </div>}
        {!inCall && <ExerciseAgenda />}
        {inCall ? (
          <RealtimeKitProvider value={meeting}>
            <Stage
              session={session!}
              active={active}
              expanded={expanded}
              wide={wide}
              clientName={clientName}
              onHelp={() => setHelpOpen(true)}
              onExpand={setExpanded}
              onEnd={review => void end(review)}
              onDropped={onDropped}
              ending={phase === 'ending'}
              error={error}
              recordingActive={recordingActive}
              revoking={revoking}
              canRetryRemoteRevoke={pendingRemoteRevokes.length > 0}
              onCoachAudioTrack={handleCoachTrack}
              onClientAudioTrack={handleClientTrack}
              canDiscard={consentWatchRevision !== null}
              onRevokeRecording={sessionOnly => void handleRevokeRecording(sessionOnly)}
              onRetryRemoteRevoke={() => void handleRetryRemoteRevoke()}
              recordingNote={recordingNote}
              onGrab={onGrab}
              onShowOnCallChange={onShowOnCallChange}
              onShowFrameChange={onShowFrameChange}
              agendaSeed={agendaSeed}
            />
          </RealtimeKitProvider>
        ) : (
          <>
            {phase === 'ended' && unclosed.length === 0 && <p className="live-note" role="status">Session ended. {closeoutId &&
              <a className="text-coach-accent" href={`?view=sessions&session=${encodeURIComponent(closeoutId)}&tab=closeout`}>Open closeout →</a>}</p>}
            {recordingNote && <p className="live-note" role="status">{recordingNote}</p>}
            {review?.email === normalizedEmail && review.note && <p className="live-note" role="status">{review.note}</p>}
            {review?.email === normalizedEmail && review.clips.length > 0 && (
              <ClipReviewTray active={active} clips={review.clips} expiry={review.expiry} remove={clip => {
                const remaining = clip ? review.clips.filter(item => item !== clip) : [];
                setReview(remaining.length ? { ...review, clips: remaining } : null);
              }} />
            )}
            {pendingRemoteRevokes.length > 0 && (
              <div className="live-recovery" role="alert">
                <p className="live-error">Cloudflare transcription revoke for {pendingRemoteRevokes.length === 1 ? 'a previous session' : `${pendingRemoteRevokes.length} previous sessions`} was not confirmed.</p>
                <div className="live-controls">
                  <button type="button" className="ledger-button" data-small data-danger disabled={revoking} onClick={() => void handleRetryRemoteRevoke()}>
                    {revoking ? 'Retrying…' : 'Retry Cloudflare revoke'}
                  </button>
                </div>
              </div>
            )}
            {failedRecoveries.map(({ meta, message }) => (
              <div key={meta.liveSessionId} className="live-recovery" role="alert">
                <p className="live-error">Unsaved live audio from {meta.date}: {message}</p>
                <div className="live-controls">
                  <button type="button" className="ledger-button" data-small disabled={recovering} onClick={() => void runRecovery()}>
                    {recovering ? 'Retrying…' : 'Retry upload'}
                  </button>
                  <button type="button" className="ledger-button" data-small data-danger disabled={recovering} onClick={() => void discardFailedRecovery(meta.liveSessionId)}>
                    Discard
                  </button>
                </div>
              </div>
            ))}
            {unclosed.length > 0 && (
              <button
                type="button"
                className="ledger-button"
                data-danger
                disabled={closing}
                onClick={() => {
                  setError(null);
                  setClosing(true);
                  void Promise.all(unclosed.map(closeSession)).finally(() => setClosing(false));
                }}
              >
                {closing ? 'Closing…' : 'Close the session again'}
              </button>
            )}
            {openSlots.map(slot => {
              const time = new Date(slot.startsAt * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: coachTimeZone() });
              const existing = slot.liveSessionId;
              return <div key={slot.id} className="mb-2 flex flex-wrap items-center gap-2">
                {!!slot.waiting && <strong role="status" className="text-sm text-coach-accent">Client waiting</strong>}
                <button type="button" className="ledger-button" data-primary={!existing || undefined} disabled={phase === 'starting'}
                  onClick={() => existing ? void closeSession(existing) : void start(slot)}>
                  {existing ? `End open ${time} call` : `Start ${time} appointment`}
                </button>
              </div>;
            })}
            <button type="button" className="ledger-button" data-primary={!openSlots.length || undefined} disabled={phase === 'starting'} onClick={() => void start()}>
              {phase === 'starting' ? 'Connecting…' : openSlots.length ? 'Start unscheduled call' : `Start live session with ${clientName.split(' ')[0] || 'client'}`}
            </button>
            <p className="cockpit-quiet">FaceTime and Google Meet still work as before.</p>
            {error && <p className="live-error" role="alert">{error}</p>}
          </>
        )}
        <LiveFrameTray email={normalizedEmail} clientName={clientName} sessionId={tray?.sessionId ?? null} frames={tray?.frames ?? []} libraryDay={libraryDay} onShowFrame={trayIsLive(tray?.sessionId ?? null, session?.id ?? null) ? showFrame : null} />
      </div>
      {helpOpen && (
        <CoachDialog open onClose={() => setHelpOpen(false)} aria-labelledby="live-shortcuts-title" className="live-shortcuts-dialog">
          <div className="live-dialog-head">
            <h2 id="live-shortcuts-title">Live session shortcuts</h2>
            <button type="button" className="ledger-button" data-small onClick={() => setHelpOpen(false)}>Close</button>
          </div>
          <div className="live-shortcuts-body">
            {LIVE_SHORTCUT_GROUPS.map((group) => (
              <section key={group.heading} className="live-shortcuts-group">
                <h3>{group.heading}</h3>
                <dl className="live-shortcuts-list">
                  {group.shortcuts.map((entry) => (
                    <div key={`${group.heading}:${entry.keys.join(',')}`} className="live-shortcuts-row">
                      <dt>{entry.keys.map((key) => <kbd key={key}>{key}</kbd>)}</dt>
                      <dd>{entry.label}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>
          <p className="live-shortcuts-foot">Shortcuts pause while typing in a field or holding Cmd, Ctrl, or Alt. Press ? or Esc to close.</p>
        </CoachDialog>
      )}
    </section>
  );
}
