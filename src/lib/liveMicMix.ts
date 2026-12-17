import type { AudioMiddleware, RTKSelf } from '@cloudflare/realtimekit-react';

// RealtimeKit's high-level noise cancellation switch only supports full strength.
// Pin the exact worklet and embedded model whose delay the mixer compensates.
const assetRoot = 'https://rtk-assets.realtime.cloudflare.com/noise-cancellation/v1/';
const runtimeHash = 'sha384-WcvUWLyQVzKxqhJi6xotvmyWfEaCSxIBmOvnEqiPBifRbGH79SS/VgYZ5jpu2UJt';
const modelHash = 'sha384-7m+X0YkhVBg5sMt0BqX9ys2+POxJ96zjiltnrgDwAbHF2V8MUIQZ7fR1xyu3XiV3';

type Microphone = Pick<RTKSelf, 'audioEnabled' | 'addAudioMiddleware' | 'removeAudioMiddleware'> & {
  on(event: 'audioUpdate', listener: () => void): void;
  off(event: 'audioUpdate', listener: () => void): void;
};

async function loadMix(signal: AbortSignal) {
  const download = async (file: string, integrity: string) => {
    const response = await fetch(assetRoot + file, {
      signal, integrity, credentials: 'omit', referrerPolicy: 'no-referrer',
      // Give the live call priority over the model download. Both assets are immutable.
      priority: 'low', cache: 'force-cache',
    });
    if (!response.ok) throw new Error('Microphone filter unavailable');
    return response.arrayBuffer();
  };
  const [runtime, model, mixer] = await Promise.all([
    download('noise-cancellation.js', runtimeHash),
    download('assets/model-embedded.wasm', modelHash),
    import('./liveMicMix.worklet.js?raw'),
  ]);
  // One processor gets the same sample clock for both signals, without opening
  // another microphone stream or changing browser echo and gain settings.
  const module = new Blob([mixer.default, '\n', runtime], { type: 'text/javascript' });
  return { module, model };
}

type Mix = Awaited<ReturnType<typeof loadMix>>;

/** Resolve only once v1 is ready, so RealtimeKit keeps publishing the original mic during setup. */
async function createProcessor(context: AudioContext, mix: Mix, signal: AbortSignal, onFailure: () => void) {
  const url = URL.createObjectURL(mix.module);
  try {
    await context.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  signal.throwIfAborted();

  const node = new AudioWorkletNode(context, 'deepfilter-processor', { outputChannelCount: [1] });
  return new Promise<AudioWorkletNode>((resolve, reject) => {
    const timeout = setTimeout(onFailure, 10_000);
    signal.addEventListener('abort', () => {
      clearTimeout(timeout);
      node.onprocessorerror = null;
      node.port.onmessage = null;
      node.port.postMessage({ type: 'dispose' });
      node.port.close();
      node.disconnect();
      reject(signal.reason);
    }, { once: true });
    node.onprocessorerror = onFailure;
    node.port.onmessage = ({ data }: MessageEvent<{ type: string }>) => {
      if (data.type === 'error') onFailure();
      if (data.type === 'ready') {
        if (context.state !== 'running') return onFailure();
        clearTimeout(timeout);
        resolve(node);
      }
    };
    // A newly created context can still be starting. If the browser blocks
    // playback, the same setup timeout leaves the original microphone in place.
    if (context.state === 'suspended') void context.resume().catch(() => { if (!signal.aborted) onFailure(); });
    node.port.postMessage({ type: 'init', embeddedModel: true, wasmBuffer: mix.model });
  });
}

/** Install after joining. RealtimeKit owns microphone capture, mute and the audio context. */
export function startClientMicMix(self: Microphone) {
  if (!globalThis.AudioWorkletNode || !self.addAudioMiddleware) return;
  const lifetime = new AbortController();
  const timeout = setTimeout(stop, 30_000);
  let device: AbortController | undefined;
  let attached = false;

  function stop() {
    if (lifetime.signal.aborted) return;
    clearTimeout(timeout);
    lifetime.abort();
    self.off('audioUpdate', attach);
    if (attached) void self.removeAudioMiddleware(middleware).catch(() => {});
    device?.abort();
  }

  // RealtimeKit rebuilds the graph for a replacement microphone. Keep the
  // downloaded bytes for that case, but retire the old processor and its timers.
  const middleware: AudioMiddleware = async (context) => {
    lifetime.signal.throwIfAborted();
    device?.abort();
    const current = new AbortController();
    device = current;
    try {
      return await createProcessor(context, await assets, current.signal, stop);
    } catch (error) {
      if (!current.signal.aborted) stop();
      throw error;
    }
  };

  // Adding middleware while muted can skip graph creation until a device change.
  async function attach() {
    if (attached || !self.audioEnabled || lifetime.signal.aborted) return;
    attached = true;
    self.off('audioUpdate', attach);
    try {
      const result = await self.addAudioMiddleware(middleware);
      if (!result.success) stop();
    } catch {
      stop();
    }
  }

  const assets = loadMix(lifetime.signal);
  void assets.then(() => {
    clearTimeout(timeout);
    if (lifetime.signal.aborted) return;
    if (self.audioEnabled) void attach();
    else self.on('audioUpdate', attach);
  }, stop);
  return stop;
}
