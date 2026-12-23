import { createContext, useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from 'react';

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

/** A moving test card at the requested resolution, so orientation and cropping are clear. */
function cameraStream(width: number, height: number): { stream: MediaStream; stop: () => void } {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d')!;
  let x = 0;
  const blockSize = Math.max(40, Math.round(Math.min(width, height) * 0.16));
  const draw = () => {
    context.fillStyle = '#1d4ed8';
    context.fillRect(0, 0, width, height);
    context.strokeStyle = '#93c5fd';
    context.lineWidth = Math.max(4, Math.round(Math.min(width, height) * 0.015));
    context.strokeRect(context.lineWidth / 2, context.lineWidth / 2, width - context.lineWidth, height - context.lineWidth);
    context.fillStyle = '#facc15';
    context.fillRect(x, Math.round((height - blockSize) / 2), blockSize, blockSize);
    context.fillStyle = '#ffffff';
    context.font = `700 ${Math.max(20, Math.round(Math.min(width, height) * 0.06))}px system-ui, sans-serif`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(`${width}×${height}`, width / 2, Math.round(height * 0.22));
    x = (x + 4) % Math.max(1, width - blockSize);
  };
  draw();
  const interval = window.setInterval(draw, 100);
  const stream = canvas.captureStream(10);
  return {
    stream,
    stop: () => {
      window.clearInterval(interval);
      stream.getTracks().forEach((track) => track.stop());
    },
  };
}

class FakeParticipant extends Emitter {
  name = 'Browser Fixture';
  get customParticipantId() { return this.id; }
  videoEnabled = true;
  audioEnabled = false;
  audioTrack: MediaStreamTrack | undefined = undefined;
  videoTrack: MediaStreamTrack | undefined = undefined;
  private camera: { stream: MediaStream; stop: () => void } | null = null;
  protected elements = new Set<HTMLVideoElement>();
  private size: { width: number; height: number };
  constructor(public id: string, size: { width?: number; height?: number } = {}) {
    super();
    this.size = { width: size.width ?? 640, height: size.height ?? 480 };
    this.camera = cameraStream(this.size.width, this.size.height);
    this.videoTrack = this.camera.stream.getVideoTracks()[0];
  }
  private ensureCamera() {
    if (!this.camera) {
      this.camera = cameraStream(this.size.width, this.size.height);
      this.videoTrack = this.camera.stream.getVideoTracks()[0];
    }
    return this.camera;
  }
  registerVideoElement(element: HTMLVideoElement) {
    this.elements.add(element);
    if (!this.videoEnabled) return;
    element.srcObject = this.camera?.stream ?? (this.videoTrack ? new MediaStream([this.videoTrack]) : this.ensureCamera().stream);
    void element.play().catch(() => {});
  }
  deregisterVideoElement(element: HTMLVideoElement) {
    this.elements.delete(element);
    if (!this.camera || element.srcObject === this.camera.stream) element.srcObject = null;
  }
  setVideoSize(width: number, height: number) {
    this.size = { width, height };
    this.camera?.stop();
    this.camera = cameraStream(width, height);
    this.videoTrack = this.camera.stream.getVideoTracks()[0];
    this.elements.forEach((element) => {
      element.srcObject = this.camera!.stream;
      void element.play().catch(() => {});
    });
    this.emit('videoUpdate', { videoEnabled: this.videoEnabled, videoTrack: this.videoTrack });
  }
  dispose() {
    this.camera?.stop();
    this.camera = null;
    this.videoTrack = undefined;
  }
}

class FakeSelf extends FakeParticipant {
  roomJoined = false;
  audioEnabled = true;
  private cameraId = harness.preferredCamera;
  async enableAudio(track?: MediaStreamTrack) {
    if (track) this.audioTrack = track;
    this.audioEnabled = true;
    this.emit('audioUpdate', { audioEnabled: true });
  }
  async disableAudio() { this.audioEnabled = false; this.emit('audioUpdate', { audioEnabled: false }); }
  // Synthetic camera streams have random canvas device IDs. Only expose the
  // raw custom track, so camera selection still uses the fixture device list.
  rawVideoTrack?: MediaStreamTrack;
  async enableVideo(track?: MediaStreamTrack) {
    if (this.videoEnabled) return;
    if (track && harness.failCamera) { harness.failCamera = false; return; }
    this.videoEnabled = true;
    if (!track) {
      if (this.cameraId === 'virtual') this.setVideoSize(1280, 720);
      else this.setVideoSize(640, 480);
      return;
    }
    this.cameraId = ''; // A custom video track has no matching camera device.
    this.videoTrack = track;
    this.rawVideoTrack = track;
    this.elements.forEach(element => { element.srcObject = new MediaStream([track]); });
    this.emit('videoUpdate', { videoEnabled: true, videoTrack: track });
  }
  async disableVideo() {
    this.videoEnabled = false;
    this.rawVideoTrack = undefined;
    this.dispose();
    this.elements.forEach(element => { element.srcObject = null; });
    this.emit('videoUpdate', { videoEnabled: false });
  }
  async getVideoDevices() { return harness.cameras; }
  getCurrentDevices() { return { video: harness.cameras.find((device) => device.deviceId === this.cameraId) }; }
  async setDevice(device: { deviceId: string }) {
    // The SDK saves the explicit choice and can resolve with video off if capture fails.
    harness.preferredCamera = device.deviceId;
    if (harness.failCamera) {
      harness.failCamera = false;
      await this.disableVideo();
      return;
    }
    this.cameraId = device.deviceId;
    if (this.videoEnabled) {
      if (this.cameraId === 'virtual') this.setVideoSize(1280, 720);
      else this.setVideoSize(640, 480);
    }
    this.emit('deviceUpdate', { device });
  }
  cleanUpTracks() {
    this.audioTrack?.stop();
    this.videoTrack?.stop();
    this.dispose();
  }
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
    if (type === 'private-clips') harness.relay?.postMessage({ type, payload, peerId: harness.view });
    return Promise.resolve();
  }
  async kickAll() {}
}

class FakeMeeting {
  self = new FakeSelf('self');
  participants = new FakeParticipants();
  async join() {
    if (harness.failJoin) { harness.failJoin = false; throw new Error('Synthetic join failure'); }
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
  view: location.pathname.startsWith('/dashboard') || new URLSearchParams(location.search).get('view') === 'live-client' ? 'client' : 'coach',
  meeting: null as FakeMeeting | null,
  cameras: [
    { deviceId: 'left', kind: 'videoinput', label: 'USB Camera' },
    { deviceId: 'right', kind: 'videoinput', label: 'USB Camera' },
    { deviceId: 'virtual', kind: 'videoinput', label: 'OBS Virtual Camera' },
  ],
  preferredCamera: 'right',
  failCamera: false,
  failJoin: false,
  unplugCamera(id: string) {
    const removed = harness.cameras.filter((device) => device.deviceId === id);
    harness.cameras = harness.cameras.filter((device) => device.deviceId !== id);
    harness.meeting?.self.emit('deviceListUpdate', { added: [], removed, devices: harness.cameras });
  },
  initOptions: null as unknown,
  broadcasts: [] as { type: string; payload: Record<string, unknown> }[],
  failNext: 0,
  throwNext: 0,
  /** The types of the sends `failNext` rejected, in order. */
  failed: [] as string[],
  relay: null as BroadcastChannel | null,
  connectClips() {
    harness.relay = new BroadcastChannel('test-live-clips');
    harness.relay.onmessage = ({ data }) => harness.meeting?.participants.emit('broadcastedMessage', data);
  },
  addClient(size?: { width?: number; height?: number }) {
    harness.meeting?.participants.joined.toArray().forEach((participant) => participant.dispose());
    harness.meeting?.participants.set([new FakeParticipant('client', size)]);
  },
  resizeClientVideo(width: number, height: number) {
    const client = harness.meeting?.participants.joined.toArray()[0];
    client?.setVideoSize(width, height);
  },
  startClientAudio(coach = false) {
    const client = coach ? harness.meeting!.self : harness.meeting!.participants.joined.toArray()[0];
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
  removeClient() {
    harness.meeting?.participants.joined.toArray().forEach((participant) => participant.dispose());
    harness.meeting?.participants.set([]);
  },
  receive(type: string, payload: Record<string, unknown>, peerId?: string) {
    harness.meeting?.participants.emit('broadcastedMessage', { type, payload, peerId, timestamp: Date.now() });
  },
};
(window as unknown as { liveHarness: typeof harness }).liveHarness = harness;

const MeetingContext = createContext<FakeMeeting | null>(null);

export function RealtimeKitProvider({ value, children }: { value: FakeMeeting; children: ReactNode }) {
  return <MeetingContext.Provider value={value}>{children}</MeetingContext.Provider>;
}

export function useRealtimeKitClient() {
  const [meeting, setMeeting] = useState<FakeMeeting | undefined>();
  const init = useCallback(async (options: { defaults: { audio: boolean; video: boolean } }) => {
    harness.initOptions = options;
    const next = new FakeMeeting();
    if (!options.defaults.video) await next.self.disableVideo();
    if (!options.defaults.audio) await next.self.disableAudio();
    harness.meeting = next;
    setMeeting(next);
    return next;
  }, []);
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
