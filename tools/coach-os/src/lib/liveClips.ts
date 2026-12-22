// All media lives in the coach tab. Never borrow the meeting's mixed audio,
// clone a device, stop an SDK track, or pass a clip to the still-frame tray.
export const MAX_CLIPS = 12;
export const MAX_CLIP_MIB = 128;
const MAX_BYTES = MAX_CLIP_MIB * 1024 * 1024;
const BEFORE_MS = 2750;
const AFTER_MS = 250;

type Frame = { time: number; image: string };
export type Clip = { at: number; duration: number } & (
  | { kind: 'moment'; frames: Frame[] }
  | { kind: 'set' | 'demo'; blob: Blob }
);
export type CaptureState = {
  recording: 'set' | 'demo' | null;
  since: number;
  count: number;
  busy: boolean;
  note: string;
};
export const emptyCapture: CaptureState = { recording: null, since: 0, count: 0, busy: false, note: '' };
type Source = { videoEnabled: boolean; videoTrack?: MediaStreamTrack; audioEnabled: boolean; audioTrack?: MediaStreamTrack };

function live(track?: MediaStreamTrack): track is MediaStreamTrack {
  return !!track && track.readyState === 'live' && track.enabled && !track.muted;
}

export function captureClips(
  video: HTMLVideoElement, client: Source, coach: Source, joinedAt: number,
  update: (state: CaptureState) => void, abort: (reason: string) => void,
) {
  const clientTrack = client.videoTrack;
  if (!client.videoEnabled || !live(clientTrack)) throw new Error('Client camera unavailable.');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Video buffer unavailable.');

  let clips: Clip[] = [];
  let bytes = 0;
  let ring: Frame[] = [];
  let pending: { at: number; frames: Frame[] } | null = null;
  let recording: { recorder: MediaRecorder; kind: 'set' | 'demo'; at: number; tracks: MediaStreamTrack[]; size: number } | null = null;
  let closed = false;
  let note = '';
  let lastFrame = performance.now();
  let lastTime = -1;
  let markTimer = 0;
  let drain: Promise<void> | null = null;
  let drained: (() => void) | null = null;
  let drainTimer = 0;

  const report = (message = '') => {
    note = message;
    if (!closed) update({
      count: clips.length, recording: recording?.kind ?? null, since: recording?.at ?? 0,
      busy: !!drain, note,
    });
  };
  const full = () => {
    if (clips.length + Number(!!pending) + Number(!!recording) < MAX_CLIPS) return false;
    report('Clip limit reached. End the call to review.');
    return true;
  };
  const saveMoment = () => {
    window.clearTimeout(markTimer);
    if (!pending) return;
    const { frames, at } = pending;
    pending = null;
    const size = frames.reduce((sum, frame) => sum + frame.image.length, 0);
    if (size + bytes + (recording?.size ?? 0) > MAX_BYTES) return report('Memory limit reached. Moment skipped.');
    bytes += size;
    clips.push({ kind: 'moment', frames, at: at - joinedAt, duration: frames.at(-1)!.time - frames[0].time });
    report();
  };
  const mark = () => {
    if (closed || pending || full()) return;
    const at = performance.now();
    const frames = ring.filter(frame => frame.time >= at - BEFORE_MS);
    if (!frames.length || at - lastFrame > 500) return report('Waiting for client video. Try again.');
    pending = { frames, at: Date.now() };
    markTimer = window.setTimeout(saveMoment, AFTER_MS);
  };

  // Sample only the raw remote video, including when a demo or drawing
  // covers it. Keep a bounded, low-resolution ring independent of the encoder.
  const sample = () => {
    if (!client.videoEnabled || client.videoTrack !== clientTrack || !live(clientTrack)) {
      return abort('Client video changed. Clips erased.');
    }
    if (recording?.kind === 'demo' && !drain) {
      const [camera, mic] = recording.tracks;
      if (!coach.videoEnabled || !coach.audioEnabled || camera !== coach.videoTrack || mic !== coach.audioTrack || !live(camera) || !live(mic)) {
        stopRecording('Coach camera or mic changed. Demo stopped.');
      }
    }
    const now = performance.now();
    if (now - lastFrame > 3000) return abort('Client video stalled. Clips erased.');
    if (lastTime === video.currentTime || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    lastFrame = now;
    lastTime = video.currentTime;
    try {
      const scale = Math.min(1, 448 / Math.max(video.videoWidth, video.videoHeight));
      const width = Math.round(video.videoWidth * scale);
      const height = Math.round(video.videoHeight * scale);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.drawImage(video, 0, 0, width, height);
      const frame = { time: now, image: canvas.toDataURL('image/jpeg', 0.72) };
      ring = ring.filter(item => item.time >= now - BEFORE_MS);
      ring.push(frame);
      if (pending && Date.now() - pending.at <= AFTER_MS) pending.frames.push(frame);
    } catch {
      abort('Could not read video. Clips erased.');
    }
  };
  const interval = window.setInterval(sample, 125);

  // A recorder emits its last chunk asynchronously after stop(). Detach on
  // discard so even a late event cannot put footage back into a later call.
  function release() {
    if (recording) {
      const { recorder } = recording;
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      if (recorder.state !== 'inactive') {
        try { recorder.stop(); } catch { /* already interrupted */ }
      }
      recording = null;
    }
    window.clearTimeout(drainTimer);
    drained?.();
    drained = null;
    drain = null;
  }
  function stopRecording(message = '') {
    if (!recording || drain) return;
    const { recorder } = recording;
    try {
      recorder.stop();
      drain = new Promise<void>(resolve => { drained = resolve; });
      drainTimer = window.setTimeout(() => {
        release();
        report('No video received. Clip discarded.');
      }, 1800);
      report(message);
    } catch {
      release();
      report('Recording interrupted. Clip discarded.');
    }
  }
  function record(kind: 'set' | 'demo') {
    if (closed || drain) return;
    if (recording) return stopRecording();
    if (full()) return;
    let tracks: MediaStreamTrack[];
    if (kind === 'demo') {
      if (!coach.videoEnabled || !coach.audioEnabled || !live(coach.videoTrack) || !live(coach.audioTrack)) {
        return report('Turn on your camera and mic before recording a demo.');
      }
      tracks = [coach.videoTrack, coach.audioTrack];
    } else {
      if (!live(clientTrack) || clientTrack !== client.videoTrack || !client.videoEnabled) return abort('Client video changed. Clips erased.');
      tracks = [clientTrack];
    }
    try {
      const recorder = new MediaRecorder(new MediaStream(tracks), { videoBitsPerSecond: 1_500_000 });
      const chunks: Blob[] = [];
      const at = Date.now();
      const current = { recorder, kind, at, tracks, size: 0 };
      recording = current;
      recorder.ondataavailable = ({ data }) => {
        if (!data.size) return;
        current.size += data.size;
        if (bytes + current.size > MAX_BYTES) {
          release();
          return report('Memory limit reached. Latest clip discarded.');
        }
        chunks.push(data);
        if (bytes + current.size > MAX_BYTES - 2 * 1024 * 1024 && recorder.state === 'recording') stopRecording('Near memory limit. Recording stopped.');
      };
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type });
        bytes += blob.size;
        if (blob.size) clips.push({ kind, blob, at: at - joinedAt, duration: Date.now() - at });
        release();
        report(blob.size ? note : 'Empty recording discarded.');
      };
      recorder.onerror = () => {
        release();
        report('Video recording failed. Clip discarded.');
      };
      recorder.start(1000);
      report();
    } catch {
      release();
      report('Video recording unavailable. You can still mark moments.');
    }
  }
  function close() {
    closed = true;
    window.clearInterval(interval);
    window.clearTimeout(markTimer);
    ring = [];
    canvas.width = 0;
  }
  return {
    mark, record,
    discard() {
      close();
      pending = null;
      clips = [];
      release();
    },
    async finish() {
      close();
      saveMoment();
      stopRecording();
      await drain;
      return clips.sort((a, b) => a.at - b.at);
    },
  };
}
