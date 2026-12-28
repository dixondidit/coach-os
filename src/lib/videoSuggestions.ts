/**
 * Stills an agent suggests for a client's video (issue #84): only when they
 * are and why, never a picture. Coach OS keeps them in its own private store,
 * apart from the reply draft, and only its own pages receive them. A leaf
 * module the browser imports.
 */
export type VideoSuggestion = {
  /** Its times, so the same suggestion made again is the same one. */
  id: string;
  /** One still, or two to compare, earliest first. Each is the middle of its frame, in milliseconds. */
  timesMs: [number] | [number, number];
  /** Why, for the coach alone. It never enters a reply. */
  reason: string;
  /** How long one frame of the video lasts, so the coach can step before the browser has measured it. */
  frameSeconds: number;
};

/** The most stills an agent suggests for one video. A pair counts as two. */
export const MAX_SUGGESTED_STILLS = 8;
export const MAX_SUGGESTION_REASON = 200;

export const suggestionId = (timesMs: readonly number[]) => timesMs.join('-');
export const suggestedStillCount = (suggestions: readonly Pick<VideoSuggestion, 'timesMs'>[]) => suggestions.reduce((sum, { timesMs }) => sum + timesMs.length, 0);

/** How far the coach may step from a suggestion and still be adding it. */
const STEPPED_MS = 250;

/**
 * The still that came from the suggestion at `timeMs`, or null. The coach may
 * step a few frames first, so it is the nearest one within a quarter of a second,
 * unless that still is nearer to another suggestion. Read from the stills
 * themselves, so it holds after a reload and in another browser.
 */
export function stillFromSuggestion(timeMs: number, suggestedMs: readonly number[], stillsMs: readonly number[]): number | null {
  const nearest = (to: number, times: readonly number[]) => times.reduce<number | null>((best, time) => best === null || Math.abs(time - to) < Math.abs(best - to) ? time : best, null);
  return nearest(timeMs, stillsMs.filter(still => Math.abs(still - timeMs) <= STEPPED_MS && nearest(still, suggestedMs) === timeMs));
}
