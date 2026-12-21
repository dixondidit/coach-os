import {
  indexedDbLiveAudioStore,
  stitchLiveAudioFile,
  type LiveAudioStore,
  type StoredLiveRecording,
} from './liveSessionAudioStore';

/**
 * Browser-side dual-channel stereo audio capture for Coach OS live sessions (#581).
 *
 * Merges `meeting.self.audioTrack` into Left (channel 0) and
 * `remoteParticipant.audioTrack` into Right (channel 1) via a Web Audio
 * `ChannelMergerNode`, records 2-channel WebM/Opus (~22–28 MB/hr at 64 kbps),
 * and flushes 10-second chunks to IndexedDB for crash/reload durability.
 *
 * A silent keepalive source keeps the timeline advancing continuously even
 * before the client joins or while either side is muted, so Left and Right stay
 * time-aligned for the whole session.
 */

export const LIVE_AUDIO_TIMESLICE_MS = 10_000;
export const LIVE_AUDIO_BITRATE = 64_000;
export const LIVE_CONSENT_BROADCAST_CHANNEL = 'coach-os-recording-consent';

const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
] as const;

export function pickStereoMimeType(
  isTypeSupported: (mime: string) => boolean = (mime) =>
    typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(mime),
): string {
  for (const mime of PREFERRED_MIME_TYPES) {
    if (isTypeSupported(mime)) return mime;
  }
  return 'audio/webm';
}

export function localDateStamp(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export interface RecorderLike {
  readonly state: string;
  readonly mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export interface AudioNodeLike {
  channelCount?: number;
  channelCountMode?: ChannelCountMode;
  channelInterpretation?: ChannelInterpretation;
  connect(destination: AudioNodeLike, output?: number, input?: number): unknown;
  disconnect(): void;
}

export interface GainNodeLike extends AudioNodeLike {
  gain: { value: number };
}

export interface ConstantSourceLike extends AudioNodeLike {
  offset: { value: number };
  start(): void;
  stop(): void;
}

export interface AudioContextLike {
  readonly state?: string;
  resume?(): Promise<void>;
  close(): Promise<void>;
  createChannelMerger(numberOfInputs: number): AudioNodeLike;
  createGain(): GainNodeLike;
  createConstantSource?(): ConstantSourceLike;
  createMediaStreamDestination(): AudioNodeLike & { stream: MediaStream };
  createMediaStreamSource(stream: MediaStream): AudioNodeLike;
}

export type DualChannelRecorderOptions = {
  liveSessionId: string;
  clientEmail: string;
  date: string;
  title: string;
  recordingRevision: number;
  store?: LiveAudioStore;
  timesliceMs?: number;
  audioBitsPerSecond?: number;
  onError?: (message: string) => void;
  createAudioContext?: () => AudioContextLike;
  createMediaStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  createMediaRecorder?: (stream: MediaStream, options: MediaRecorderOptions) => RecorderLike;
  isTypeSupported?: (mime: string) => boolean;
};

export interface DualChannelRecorder {
  readonly liveSessionId: string;
  readonly mimeType: string;
  start(): Promise<void>;
  setCoachTrack(track: MediaStreamTrack | null | undefined): void;
  setClientTrack(track: MediaStreamTrack | null | undefined): void;
  stopAndFinalize(): Promise<{ meta: StoredLiveRecording; file: File } | null>;
  discard(): Promise<void>;
}

export function createDualChannelRecorder(options: DualChannelRecorderOptions): DualChannelRecorder {
  const store = options.store ?? indexedDbLiveAudioStore;
  const timesliceMs = options.timesliceMs ?? LIVE_AUDIO_TIMESLICE_MS;
  const audioBitsPerSecond = options.audioBitsPerSecond ?? LIVE_AUDIO_BITRATE;
  const mimeType = pickStereoMimeType(options.isTypeSupported);
  const createAudioContext = options.createAudioContext ?? (() => new AudioContext() as unknown as AudioContextLike);
  const createMediaStream = options.createMediaStream ?? ((tracks) => new MediaStream(tracks));
  const createMediaRecorder = options.createMediaRecorder ?? ((stream, init) => new MediaRecorder(stream, init) as unknown as RecorderLike);

  let audioCtx: AudioContextLike | null = null;
  let coachGain: GainNodeLike | null = null;
  let clientGain: GainNodeLike | null = null;
  let coachSource: AudioNodeLike | null = null;
  let clientSource: AudioNodeLike | null = null;
  let coachTrackRef: MediaStreamTrack | null = null;
  let clientTrackRef: MediaStreamTrack | null = null;
  let keepalive: ConstantSourceLike | null = null;
  let recorder: RecorderLike | null = null;

  let started = false;
  let discarded = false;
  let stopped = false;
  let seq = 0;
  let writeQueue: Promise<void> = Promise.resolve();
  let stopPromise: Promise<void> = Promise.resolve();
  let resolveStop: (() => void) | null = null;

  function disconnectNode(node: AudioNodeLike | null): void {
    if (!node) return;
    try { node.disconnect(); } catch { /* already disconnected */ }
  }

  function attachTrack(side: 'coach' | 'client', track: MediaStreamTrack | null | undefined): void {
    const next = track ?? null;
    if (side === 'coach' && next === coachTrackRef) return;
    if (side === 'client' && next === clientTrackRef) return;

    if (side === 'coach') {
      disconnectNode(coachSource);
      coachSource = null;
      coachTrackRef = next;
      if (next && audioCtx && coachGain && !discarded && !stopped) {
        coachSource = audioCtx.createMediaStreamSource(createMediaStream([next]));
        coachSource.connect(coachGain);
      }
    } else {
      disconnectNode(clientSource);
      clientSource = null;
      clientTrackRef = next;
      if (next && audioCtx && clientGain && !discarded && !stopped) {
        clientSource = audioCtx.createMediaStreamSource(createMediaStream([next]));
        clientSource.connect(clientGain);
      }
    }
  }

  async function teardownAudioGraph(): Promise<void> {
    disconnectNode(coachSource);
    disconnectNode(clientSource);
    coachSource = null;
    clientSource = null;
    coachTrackRef = null;
    clientTrackRef = null;
    if (keepalive) {
      try { keepalive.stop(); } catch { /* ignore */ }
      disconnectNode(keepalive);
      keepalive = null;
    }
    coachGain = null;
    clientGain = null;
    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = null;
      try { await ctx.close(); } catch { /* ignore */ }
    }
  }

  function stopRecorderSafely(): Promise<void> {
    if (!recorder || recorder.state === 'inactive') return stopPromise;
    try {
      recorder.stop();
    } catch {
      resolveStop?.();
    }
    // Never hang teardown if a browser MediaRecorder fails to emit onstop.
    return Promise.race([
      stopPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
  }

  return {
    liveSessionId: options.liveSessionId,
    mimeType,

    async start() {
      if (started || discarded || stopped) return;
      started = true;

      const ctx = createAudioContext();
      audioCtx = ctx;
      if (ctx.state === 'suspended' && ctx.resume) {
        await ctx.resume().catch(() => {});
      }
      if (discarded || stopped) {
        await teardownAudioGraph();
        return;
      }

      const merger = ctx.createChannelMerger(2);
      const destination = ctx.createMediaStreamDestination();
      destination.channelCount = 2;
      destination.channelCountMode = 'explicit';
      destination.channelInterpretation = 'discrete';
      merger.connect(destination);

      coachGain = ctx.createGain();
      coachGain.channelCount = 1;
      coachGain.channelCountMode = 'explicit';
      coachGain.channelInterpretation = 'speakers';
      coachGain.connect(merger, 0, 0);

      clientGain = ctx.createGain();
      clientGain.channelCount = 1;
      clientGain.channelCountMode = 'explicit';
      clientGain.channelInterpretation = 'speakers';
      clientGain.connect(merger, 0, 1);

      if (ctx.createConstantSource) {
        const silent = ctx.createConstantSource();
        silent.offset.value = 0;
        const zeroGain = ctx.createGain();
        zeroGain.gain.value = 0;
        silent.connect(zeroGain);
        zeroGain.connect(merger, 0, 0);
        zeroGain.connect(merger, 0, 1);
        silent.start();
        keepalive = silent;
      }

      // Connect any tracks supplied before `start()` finished.
      if (coachTrackRef) {
        coachSource = ctx.createMediaStreamSource(createMediaStream([coachTrackRef]));
        coachSource.connect(coachGain);
      }
      if (clientTrackRef) {
        clientSource = ctx.createMediaStreamSource(createMediaStream([clientTrackRef]));
        clientSource.connect(clientGain);
      }

      const now = Date.now();
      const meta: StoredLiveRecording = {
        liveSessionId: options.liveSessionId,
        clientEmail: options.clientEmail.trim().toLowerCase(),
        date: options.date,
        title: options.title,
        mimeType,
        recordingRevision: options.recordingRevision,
        startedAt: now,
        updatedAt: now,
        status: 'recording',
      };
      await store.createRecording(meta);
      if (discarded || stopped) {
        await store.deleteRecording(options.liveSessionId).catch(() => {});
        await teardownAudioGraph();
        return;
      }

      const recorderOptions: MediaRecorderOptions = { audioBitsPerSecond };
      if (mimeType) recorderOptions.mimeType = mimeType;
      const mediaRecorder = createMediaRecorder(destination.stream, recorderOptions);
      recorder = mediaRecorder;

      stopPromise = new Promise<void>((resolve) => { resolveStop = resolve; });

      // Creating the IndexedDB entry can stall. Persist the capture origin with the audio.
      const startedAt = Date.now();
      mediaRecorder.ondataavailable = (event) => {
        if (discarded || !event.data || event.data.size === 0) return;
        const currentSeq = seq++;
        const blob = event.data;
        writeQueue = writeQueue
          .then(async () => {
            if (discarded) return;
            await store.appendChunk(options.liveSessionId, currentSeq, blob, startedAt);
          })
          .catch((error) => {
            options.onError?.(error instanceof Error ? error.message : 'Could not save audio chunk to browser storage');
          });
      };

      mediaRecorder.onstop = () => {
        resolveStop?.();
      };

      mediaRecorder.onerror = () => {
        options.onError?.('Local audio recorder encountered an error');
      };

      mediaRecorder.start(timesliceMs);
    },

    setCoachTrack(track) {
      attachTrack('coach', track);
    },

    setClientTrack(track) {
      attachTrack('client', track);
    },

    async stopAndFinalize() {
      if (stopped) return null;
      stopped = true;
      await stopRecorderSafely();
      await writeQueue;
      await teardownAudioGraph();
      if (discarded) {
        await store.deleteRecording(options.liveSessionId).catch(() => {});
        return null;
      }
      await store.markPendingUpload(options.liveSessionId);
      const loaded = await store.loadRecording(options.liveSessionId);
      if (!loaded) return null;
      const file = stitchLiveAudioFile(loaded.meta, loaded.blobs);
      if (!file) {
        await store.deleteRecording(options.liveSessionId).catch(() => {});
        return null;
      }
      return { meta: loaded.meta, file };
    },

    async discard() {
      discarded = true;
      stopped = true;
      await stopRecorderSafely();
      await writeQueue.catch(() => {});
      await teardownAudioGraph();
      await store.deleteRecording(options.liveSessionId);
    },
  };
}
