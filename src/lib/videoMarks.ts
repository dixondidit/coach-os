/**
 * Where the movement starts, and optionally ends, in a client's message video
 * (issue #78). Coach OS keeps these in its own private store and only it ever
 * sends them, to the coach's own pages. A leaf module the browser imports.
 */
export type VideoMarks = {
  /** Null once the coach has cleared the marks: an agent does not set them again. */
  startMs: number | null;
  endMs: number | null;
  setBy: 'coach' | 'agent';
  setAt: number;
};

/** What a write may replace. An omitted field is left as it is. */
export type VideoMarkChange = { startMs?: number; endMs?: number | null };

/** Playback begins this long before the movement, so its first frame is not missed. */
const LEAD_IN_MS = 1000;
/** Too short a wait to be worth skipping. */
const LEAST_SKIP_MS = 500;

/**
 * How far in playback should begin, in milliseconds. 0 means play as usual:
 * no mark, a mark too near the opening to skip anything, or one past the end.
 */
export function playbackStart(marks: VideoMarks | null | undefined, durationSeconds: number | null): number {
  if (!marks || marks.startMs === null) return 0;
  if (durationSeconds !== null && Number.isFinite(durationSeconds) && marks.startMs >= durationSeconds * 1000) return 0;
  const from = marks.startMs - LEAD_IN_MS;
  return from < LEAST_SKIP_MS ? 0 : from;
}

/** The frame a resting video shows, in milliseconds: the movement start the coach set, never an agent's suggestion. */
export function posterTime(marks: VideoMarks | null | undefined, durationSeconds: number | null): number {
  if (marks?.setBy !== 'coach' || marks.startMs === null) return 0;
  return durationSeconds !== null && Number.isFinite(durationSeconds) && marks.startMs >= durationSeconds * 1000 ? 0 : marks.startMs;
}

/** `m:ss.t`, precise enough to tell two corrections apart. */
export function markTime(ms: number): string {
  const tenths = Math.round(ms / 100);
  return `${Math.floor(tenths / 600)}:${(tenths % 600 / 10).toFixed(1).padStart(4, '0')}`;
}
