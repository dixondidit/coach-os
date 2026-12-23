export const CLIENT_VIDEO_RETENTION_DAYS = 90;
export const CLIENT_VIDEO_ARCHIVE_WARNING_DAYS = 14;

/**
 * Limits on a message video, shared by the browser check before upload and the
 * server check that repeats it. A client's form check (issue #278) may run two
 * minutes; a coach reply (issue #287) five. Stream also enforces the length
 * through `maxDurationSeconds`.
 */
export const CLIENT_VIDEO_MAX_DURATION_SECONDS = 120;
export const CLIENT_VIDEO_MAX_SIZE_BYTES = 1024 ** 3;
export const COACH_VIDEO_MAX_DURATION_SECONDS = 300;
export const COACH_VIDEO_MAX_SIZE_BYTES = 2 * 1024 ** 3;

export type VideoLimits = { maxDurationSeconds: number; maxSizeBytes: number };
export const CLIENT_VIDEO_LIMITS: VideoLimits = { maxDurationSeconds: CLIENT_VIDEO_MAX_DURATION_SECONDS, maxSizeBytes: CLIENT_VIDEO_MAX_SIZE_BYTES };
export const COACH_VIDEO_LIMITS: VideoLimits = { maxDurationSeconds: COACH_VIDEO_MAX_DURATION_SECONDS, maxSizeBytes: COACH_VIDEO_MAX_SIZE_BYTES };

export function formatVideoSize(bytes: number) {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

const minutes = (seconds: number) => `${seconds / 60} minute${seconds === 60 ? '' : 's'}`;
/** A limit reads as a round figure ("1 GB"), unlike a measured size ("1.0 GB"). */
const limitSize = (bytes: number) => Number.isInteger(bytes / 1024 ** 3) ? `${bytes / 1024 ** 3} GB` : formatVideoSize(bytes);

/** The message to show, or null when the video may be sent. */
export function videoProblem(input: { sizeBytes: number; durationSeconds: number | null }, limits: VideoLimits) {
  if (input.durationSeconds !== null && input.durationSeconds > limits.maxDurationSeconds) {
    return `Videos can be up to ${minutes(limits.maxDurationSeconds)}. Try trimming it${limits === CLIENT_VIDEO_LIMITS ? ' in Photos' : ''}, then send it again.`;
  }
  if (input.sizeBytes > limits.maxSizeBytes) {
    return `This video is ${formatVideoSize(input.sizeBytes)}. Videos can be up to ${limitSize(limits.maxSizeBytes)}. Recording at 1080p keeps files small.`;
  }
  return null;
}

/** A client's form check: two minutes and a gigabyte. */
export function clientVideoProblem(input: { sizeBytes: number; durationSeconds: number | null }) {
  return videoProblem(input, CLIENT_VIDEO_LIMITS);
}
