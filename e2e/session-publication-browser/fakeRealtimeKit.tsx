import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from 'react';

/**
 * Stands in for `@cloudflare/realtimekit-react` in the browser harness (the
 * Vite config aliases it), so the live-session spec runs the real coach pane
 * and client call screen with no RealtimeKit room. Every video shows a canvas
 * stream, so frames can be grabbed and marks laid over them. The spec drives
 * the other end through `window.liveHarness`: `addClient()` brings a client
 * into the coach's call, `receive(type, payload)` delivers a broadcast to this
 * screen, `broadcasts` lists what this screen sent, `failNext` rejects
 * that many sends and `throwNext` throws on that many before any promise
 * exists, as the real SDK's rate limit of five sends a second does, both
 * listing their types in `failed`.
 */

type Listener = (payload: never) => void;

class Emitter {
  private listeners = new Map<string, Set<Listener>>();
  on(event: string, listener: Listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  }
  off(event: string, listener: Listener) {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string, payload: unknown) {
    for (const listener of this.listeners.get(event) ?? []) (listener as (payload: unknown) => void)(payload);
  }
}

/** A moving test card, so the stream keeps producing frames. */
function cameraStream(): MediaStream {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 480;
  const context = canvas.getContext('2d')!;
  let x = 0;
  const draw = () => {
    context.fillStyle = '#1d4ed8';
    context.fillRect(0, 0, 640, 480);
    context.fillStyle = '#facc15';
    context.fillRect(x, 200, 80, 80);
    x = (x + 4) % 560;
  };
  draw();
  window.setInterval(draw, 100);
  return canvas.captureStream(10);
}

const showCamera = (element: HTMLVideoElement) => {
  element.srcObject = cameraStream();
  void element.play().catch(() => {});
};

class FakeParticipant extends Emitter {
  name = 'Browser Fixture';
  videoEnabled = true;
  audioEnabled = false;
  audioTrack: MediaStreamTrack | undefined = undefined;
  constructor(public id: string) { super(); }
  registerVideoElement(element: HTMLVideoElement) { showCamera(element); }
  deregisterVideoElement() {}
}

class FakeSelf extends FakeParticipant {
  roomJoined = false;
  audioEnabled = true;
  async enableAudio() { this.audioEnabled = true; this.emit('audioUpdate', { audioEnabled: true }); }
  async disableAudio() { this.audioEnabled = false; this.emit('audioUpdate', { audioEnabled: false }); }
  async enableVideo() { this.videoEnabled = true; this.emit('videoUpdate', { videoEnabled: true }); }
  async disableVideo() { this.videoEnabled = false; this.emit('videoUpdate', { videoEnabled: false }); }
  async getVideoDevices() { return []; }
  getCurrentDevices() { return {}; }
  async setDevice() {}
  cleanUpTracks() {}
}

class FakeParticipants extends Emitter {
  private list: FakeParticipant[] = [];
  private version = 0;
  private watchers = new Set<() => void>();
  joined = { toArray: () => [...this.list] };
  subscribe = (watcher: () => void) => {
    this.watchers.add(watcher);
    return () => { this.watchers.delete(watcher); };
  };
  snapshot = () => this.version;
  set(list: FakeParticipant[]) {
    this.list = list;
    this.version += 1;
    this.watchers.forEach((watcher) => watcher());
  }
  broadcastMessage(type: string, payload: Record<string, unknown>): Promise<void> {
    if (harness.throwNext > 0) {
      harness.throwNext -= 1;
      harness.failed.push(type);
      throw new Error('Method rate limit 5 invocations/1sec exceeded');
    }
    if (harness.failNext > 0) {
      harness.failNext -= 1;
      harness.failed.push(type);
      return Promise.reject(new Error('Synthetic broadcast failure'));
    }
    harness.broadcasts.push({ type, payload });
    return Promise.resolve();
  }
  async kickAll() {}
}

class FakeMeeting {
  self = new FakeSelf('self');
  participants = new FakeParticipants();
  async join() {
    this.self.roomJoined = true;
    this.self.emit('roomJoined', {});
    // The client's screen joins a room Coach is already in.
    if (harness.view === 'client') this.participants.set([new FakeParticipant('coach')]);
  }
  async leave() {
    this.self.roomJoined = false;
    this.self.emit('roomLeft', { state: 'left' });
  }
}

const harness = {
  view: new URLSearchParams(location.search).get('view') === 'live-client' ? 'client' : 'coach',
  meeting: null as FakeMeeting | null,
  initOptions: null as unknown,
  broadcasts: [] as { type: string; payload: Record<string, unknown> }[],
  failNext: 0,
  throwNext: 0,
  /** The types of the sends `failNext` rejected, in order. */
  failed: [] as string[],
  addClient() { harness.meeting?.participants.set([new FakeParticipant('client')]); },
  startClientAudio() {
    const client = harness.meeting!.participants.joined.toArray()[0];
    const context = new AudioContext();
    const tone = context.createOscillator();
    const output = context.createMediaStreamDestination();
    tone.connect(output);
    tone.start();
    client.audioEnabled = true;
    client.audioTrack = output.stream.getAudioTracks()[0];
    client.emit('audioUpdate', { audioEnabled: true, audioTrack: client.audioTrack });
    return client.audioTrack.id;
  },
  removeClient() { harness.meeting?.participants.set([]); },
  receive(type: string, payload: Record<string, unknown>) {
    harness.meeting?.participants.emit('broadcastedMessage', { type, payload, timestamp: Date.now() });
  },
};
(window as unknown as { liveHarness: typeof harness }).liveHarness = harness;

const MeetingContext = createContext<FakeMeeting | null>(null);

export function RealtimeKitProvider({ value, children }: { value: FakeMeeting; children: ReactNode }) {
  return <MeetingContext.Provider value={value}>{children}</MeetingContext.Provider>;
}

export function useRealtimeKitClient() {
  const [meeting, setMeeting] = useState<FakeMeeting | undefined>();
  const init = async (options: unknown) => {
    harness.initOptions = options;
    const next = new FakeMeeting();
    harness.meeting = next;
    setMeeting(next);
    return next;
  };
  return [meeting, init] as const;
}

export function useRealtimeKitMeeting() {
  return { meeting: useContext(MeetingContext)! };
}

export function useRealtimeKitSelector<T>(selector: (meeting: FakeMeeting) => T): T {
  const meeting = useContext(MeetingContext)!;
  useSyncExternalStore(meeting.participants.subscribe, meeting.participants.snapshot);
  return selector(meeting);
}
