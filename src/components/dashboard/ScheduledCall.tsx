import { useCallback, useEffect, useRef, useState } from 'react';
import { RealtimeKitProvider, useRealtimeKitClient } from '@cloudflare/realtimekit-react';
import { LockKeyhole, Mic, MicOff, Video, VideoOff } from 'lucide-react';
import { WAIT_SECONDS, type AppointmentWindow } from '../../lib/appointmentTime';
import { primeChime } from '../../lib/liveChime';
import { liveSessionClientOptions } from '../../lib/realtimeProtocol';
import { mirrorsSelf, Stage, useCallWakeLock } from './LiveSessionCall';

const endpoint = '/api/communication/live-sessions/wait';
const closed = 'Waiting has ended. Check your schedule before joining again.';
const retry = 'Could not connect. Check your connection and try again.';
type Reply = { expiresIn: number; sessionId?: string; token?: string };
type Phase = 'permission' | 'preview' | 'connecting' | 'live';
type Props = { slot: AppointmentWindow; deadline: number; onExit: () => void };

// One missing, blocked or busy device makes the browser refuse both, so ask
// again for each, as the call SDK does for unscheduled calls. With neither, only
// a block is an error, because the client can undo it. No devices still lets them watch.
async function openDevices() {
  const open = (options: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(options);
  try { return await open({ video: true, audio: true }); } catch { /* Try them one at a time. */ }
  const tracks: MediaStreamTrack[] = [];
  let blocked: unknown;
  for (const options of [{ audio: true }, { video: true }]) {
    try { tracks.push(...(await open(options)).getTracks()); }
    catch (error) { if ((error as DOMException).name === 'NotAllowedError') blocked = error; }
  }
  if (!tracks.length && blocked) throw blocked;
  return new MediaStream(tracks);
}

export default function ScheduledCall({ slot, deadline, onExit }: Props) {
  const [meeting, initMeeting] = useRealtimeKitClient();
  const [phase, setPhase] = useState<Phase>('permission');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const preview = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const fail = useRef<(message: string) => void>(() => {});
  const choices = useRef({ audio: true, video: true });
  const [devices, setDevices] = useState(choices.current);
  const [missing, setMissing] = useState({ audio: false, video: false });
  useCallWakeLock(!error && phase !== 'live');

  const toggle = (kind: 'audio' | 'video') => {
    const enabled = !choices.current[kind];
    choices.current = { ...choices.current, [kind]: enabled };
    for (const track of stream.current?.getTracks() ?? []) {
      if (track.kind === kind) track.enabled = enabled;
    }
    setDevices(choices.current);
  };

  useEffect(() => {
    const wait = { id: slot.id, revision: slot.revision, waitId: crypto.randomUUID() };
    let client: Awaited<ReturnType<typeof initMeeting>>;
    let media: MediaStream | undefined;
    let live = false;
    let stopped = false;
    let entered = false;
    let timer = 0;
    let watchdog = 0;
    let expires = deadline;
    const send = (action: 'enter' | 'refresh' | 'leave' | 'connect', sessionId?: string) =>
      fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ ...wait, action, sessionId }), keepalive: action === 'leave',
      });
    const release = () => {
      media?.getTracks().forEach(track => track.stop());
      client?.self.cleanUpTracks();
      if (client?.self.roomJoined) void client.leave().catch(() => {});
    };
    const stop = (message?: string) => {
      if (stopped) return;
      stopped = true;
      window.clearTimeout(timer);
      window.clearTimeout(watchdog);
      if (entered) void send('leave').catch(() => {});
      release();
      stream.current = null;
      if (message) setError(message);
    };
    fail.current = stop;
    // A suspended tab can wake with an old success response before its timer
    // runs. Check elapsed time and visibility after every asynchronous step.
    const current = () => {
      if (stopped) { release(); return false; }
      if (document.hidden || Date.now() >= expires) { stop(lapsed()); return false; }
      return true;
    };
    // Running out before the appointment ends means lost check-ins, so offer a retry.
    const lapsed = () => expires >= deadline ? closed : retry;
    const limit = (until: number) => {
      expires = Math.min(until, deadline);
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => stop(lapsed()), Math.max(0, expires - Date.now()));
    };
    const hide = () => {
      if (!live && document.hidden) stop('Waiting stopped when you left this screen. Tap to join again.');
    };
    const pageHide = () => stop(closed);

    async function check(action: 'enter' | 'refresh') {
      if (!current()) return;
      const sent = Date.now();
      entered = true;
      const again = () => { timer = window.setTimeout(() => void check('refresh'), 3000); };
      let reply: Reply;
      try {
        const response = await send(action);
        if (stopped && action === 'enter') {
          // A fast exit may have arrived at the server before this request.
          void send('leave').catch(() => {});
          return;
        }
        // The server holds a wait for 20 seconds. The watchdog ends it, not one lost check-in.
        if (action === 'refresh' && response.status >= 500) return current() ? again() : undefined;
        if (!response.ok) return stop(response.status >= 500 ? retry : closed);
        reply = await response.json();
      } catch {
        if (action === 'refresh') return current() ? again() : undefined;
        return stop(retry);
      }
      try {
        const { expiresIn, sessionId, token } = reply;
        if (!current()) return;
        limit(sent + expiresIn * 1000);
        if (!current()) return;
        if (!token || !sessionId) {
          again();
          return;
        }
        setPhase('connecting');
        // Join silently. Never let SDK defaults reacquire a muted device.
        client = await initMeeting({ ...liveSessionClientOptions(token), defaults: { audio: false, video: false } });
        if (!current()) return;
        if (!client || client.self.audioEnabled || client.self.videoEnabled) return stop(retry);
        await client.join();
        if (!current()) return;
        // The coach may have ended the room, the appointment may have moved,
        // or a new tab may own the wait by the time the SDK is ready.
        const confirmation = await send('connect', sessionId);
        if (!current()) return;
        if (!confirmation.ok) return stop(confirmation.status >= 500 ? retry : closed);
        entered = false;
        if (!client.self.roomJoined) return stop(retry);
        // A coach tab can disappear without ending the server session. Only
        // publish to the single peer identified by RealtimeKit's addCoach.
        const peers = client.participants.joined.toArray();
        if (peers.length !== 1 || peers[0]?.customParticipantId !== 'coach') {
          return stop('Could not confirm your coach is in the call. Try joining again.');
        }
        const [mic] = media!.getAudioTracks();
        const [camera] = media!.getVideoTracks();
        const audio = !!mic && choices.current.audio;
        const video = !!camera && choices.current.video;
        if (!audio) mic?.stop();
        if (!video) camera?.stop();
        await Promise.all([
          audio && client.self.enableAudio(mic),
          video && client.self.enableVideo(camera),
        ]);
        if (!current()) return;
        if (audio !== client.self.audioEnabled || video !== client.self.videoEnabled) return stop(retry);
        window.clearTimeout(watchdog);
        live = true;
        setPhase('live');
      } catch { stop(retry); }
    }

    async function prepare() {
      if (!current()) return;
      try {
        media = await openDevices();
        if (!current()) return;
        stream.current = media;
        const [mic] = media.getAudioTracks();
        const [camera] = media.getVideoTracks();
        setMissing({ audio: !mic, video: !camera });
        if (mic) mic.enabled = choices.current.audio;
        if (camera) {
          camera.enabled = choices.current.video;
          const element = preview.current!;
          element.srcObject = media;
          element.style.transform = mirrorsSelf(camera.label) ? 'scaleX(-1)' : '';
          await element.play();
          if (!current()) return;
        }
        setPhase('preview');
        limit(Date.now() + WAIT_SECONDS * 1000);
        void check('enter');
      } catch {
        stop('Could not start your preview. Allow camera and microphone access in your browser, then try again.');
      }
    }

    window.addEventListener('pagehide', pageHide);
    document.addEventListener('visibilitychange', hide);
    limit(deadline);
    void prepare();
    return () => {
      window.removeEventListener('pagehide', pageHide);
      document.removeEventListener('visibilitychange', hide);
      stop();
    };
  }, [attempt, slot, deadline, initMeeting]);

  const dropped = useCallback((last: typeof devices) => {
    choices.current = last;
    setDevices(last);
    fail.current('The connection dropped. Tap to join again.');
  }, []);
  if (!error && phase === 'live') {
    return <RealtimeKitProvider value={meeting}><Stage onEnded={onExit} onFailed={dropped} /></RealtimeKitProvider>;
  }
  const MicIcon = devices.audio && !missing.audio ? Mic : MicOff;
  const CameraIcon = devices.video && !missing.video ? Video : VideoOff;
  const button = 'inline-flex min-h-12 items-center gap-2 rounded-full px-4 text-sm font-semibold';
  const connecting = phase === 'connecting';
  return <div className="mx-auto flex h-full max-w-4xl flex-col items-center justify-center-safe gap-4 overflow-auto px-4 py-[max(1rem,env(safe-area-inset-top))] sm:gap-6 [@media(max-height:450px)]:gap-2">
    {error ? <>
      <p role="alert" className="max-w-sm text-lg">{error}</p>
      {error !== closed && Date.now() < deadline && <button type="button" className={`${button} bg-white/15`} onClick={() => {
        primeChime();
        setError('');
        setPhase('permission');
        setAttempt(n => n + 1);
      }}>Try joining again</button>}
      {Date.now() >= deadline && <a href="/dashboard/session" className={`${button} bg-white/15`}>Check for a live call</a>}
    </> : <>
      <div>
        <p className="mb-1 inline-flex items-center gap-2 text-sm text-white/75">
          {connecting ? 'Scheduled session' : <><LockKeyhole size={16} aria-hidden /> Private preview</>} · {new Date(slot.startsAt * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
        </p>
        <h1 role="status" className="text-xl font-semibold sm:text-2xl">{connecting ? 'Connecting to your coach…' : phase === 'permission' ? 'Starting your preview…' : 'Waiting for your coach'}</h1>
      </div>
      <div className="relative min-h-20 w-full flex-1 overflow-hidden rounded-2xl bg-white/5">
        <video ref={preview} autoPlay muted playsInline aria-label="Private camera preview" className={`absolute inset-0 h-full w-full object-contain ${devices.video && !missing.video ? '' : 'invisible'}`} />
        {(!devices.video || missing.video) && <VideoOff size={42} aria-hidden className="absolute inset-0 m-auto text-white/60" />}
      </div>
      {(missing.audio || missing.video) && <p className="text-sm">{missing.audio && missing.video ? 'Your camera and microphone are unavailable. You can still watch and listen.'
        : missing.audio ? 'Your microphone is unavailable, so your coach won’t hear you.' : 'Your camera is unavailable. You can join with sound only.'}</p>}
      <p className="max-w-md text-sm text-white/80 sm:text-base">
        {connecting ? 'Your coach has started this appointment. Only devices you left on will go live.'
          : 'Your coach only sees that you’re waiting. Your enabled camera and mic go live automatically when your coach starts this appointment.'}
      </p>
    </>}
    <div className="flex flex-wrap justify-center gap-2 pb-[env(safe-area-inset-bottom)]">
      {!error && <>
        <button type="button" className={`${button} ${devices.audio ? 'bg-white/15' : 'bg-white text-black'}`} aria-pressed={devices.audio && !missing.audio} disabled={connecting || missing.audio} onClick={() => toggle('audio')}>
          <MicIcon size={18} aria-hidden /> Mic {devices.audio && !missing.audio ? 'on' : 'off'}
        </button>
        <button type="button" className={`${button} ${devices.video ? 'bg-white/15' : 'bg-white text-black'}`} aria-pressed={devices.video && !missing.video} disabled={connecting || missing.video} onClick={() => toggle('video')}>
          <CameraIcon size={18} aria-hidden /> Camera {devices.video && !missing.video ? 'on' : 'off'}
        </button>
      </>}
      <button type="button" className={`${button} bg-red-600`} onClick={onExit}>{error ? 'Back to schedule' : 'Leave'}</button>
    </div>
  </div>;
}
