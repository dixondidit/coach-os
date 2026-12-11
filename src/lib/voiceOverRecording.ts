/**
 * The rules behind a voice-over markup video (issue #291): The coach records
 * himself talking and drawing over a client's video in Coach OS's markup
 * player, and the result goes out as an ordinary coach reply video (ADR 0043).
 * No DOM here, so the rules are testable in Node.
 */
import { COACH_VIDEO_MAX_DURATION_SECONDS } from './clientVideoLimits';

/**
 * Container and codecs, best first. Safari records MP4 (H.264 and AAC);
 * Chrome on the Mac records MP4 too, and WebM (VP9 or VP8 with Opus) where
 * H.264 is missing, as in Linux Chromium. Stream accepts all of them, and the
 * client plays Stream's own encode, so the choice never reaches the client.
 */
const RECORDING_TYPES = [
  { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', extension: 'mp4' },
  { mimeType: 'video/mp4', extension: 'mp4' },
  { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm' },
  { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm' },
  { mimeType: 'video/webm', extension: 'webm' },
] as const;
export type RecordingType = typeof RECORDING_TYPES[number];

/** The first type this browser's MediaRecorder can write, or null when it can write none of them. */
export function pickRecordingType(isTypeSupported: (mimeType: string) => boolean): RecordingType | null {
  return RECORDING_TYPES.find(type => isTypeSupported(type.mimeType)) ?? null;
}

/**
 * Recording stops itself just short of a coach reply's five minutes, so the
 * encoded file's length can never edge past the limit Stream enforces.
 */
export const RECORDING_MAX_SECONDS = COACH_VIDEO_MAX_DURATION_SECONDS - 0.5;
export const RECORDING_FRAME_RATE = 30;

/** The longest side a recording is drawn at: phone footage in 4K is drawn at 1080p. */
const RECORDING_MAX_SIDE = 1920;

/** The recording canvas: the video's own size, scaled down to fit 1080p, in even pixels as encoders want. */
export function recordingSize(video: { width: number; height: number }) {
  const width = Math.max(2, video.width), height = Math.max(2, video.height);
  const scale = Math.min(1, RECORDING_MAX_SIDE / Math.max(width, height));
  const even = (value: number) => Math.max(2, Math.round(value * scale / 2) * 2);
  return { width: even(width), height: even(height) };
}

/**
 * Video bits per second: a tenth of a bit per pixel per frame, between 2.5 and
 * 8 Mbps. Five minutes at the most is 300 MB, well under the 2 GB a coach
 * reply video may be.
 */
export function recordingBitrate(size: { width: number; height: number }) {
  const target = size.width * size.height * RECORDING_FRAME_RATE * 0.1;
  return Math.round(Math.min(8_000_000, Math.max(2_500_000, target)));
}

/** What the recorded file is called: `voice-over-<yyyy-mm-dd>-<hhmmss>.<ext>`, unique enough to resume by. */
export function recordingFileName(at: Date, extension: string) {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `voice-over-${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}.${extension}`;
}

/** 1:05: whole minutes and seconds, for the recording clock. */
export function recordingClock(seconds: number) {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}
