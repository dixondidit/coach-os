import { coachImagesProblem } from '../../../../src/lib/coachReplyLimits';
import { uploadImage } from '../../../../src/lib/coachReplyUpload';
import type { LiveSessionImageDelivery, LiveSessionImageReservation, ShownMedia } from '../../../../src/lib/realtimeProtocol';
import type { DemoMedia } from './dayLedger';
import type { LibraryExerciseIndex } from './mediaWalkthroughState';

/**
 * The live pane's Show row (#601): find any Exercise Library demo by name or
 * alias, have it signed, or upload an ad hoc image for the call, and hand back
 * a link the `shown-media` message can carry. The pane owns what is shown;
 * these only fetch.
 */

/** An Exercise the Show search can put on the client's screen: active, with a managed primary demo. */
export type ShowableExercise = { name: string; aliases: readonly string[]; demo: DemoMedia };

/** How many matches the Show search lists. */
export const SHOW_RESULTS_MAX = 8;

/** The Exercises with a managed demo, from `GET /api/library-exercise-index`. External links only, or none, are left out. */
export function showableExercises(index: LibraryExerciseIndex): ShowableExercise[] {
  return index.exercises.flatMap((exercise) => (exercise.isActive && exercise.demo ? [{ name: exercise.canonicalName, aliases: exercise.aliases, demo: exercise.demo }] : []));
}

/** Matches for a typed term by name or alias, names starting with it first, then A to Z. Empty for an empty term. */
export function searchShowable(exercises: readonly ShowableExercise[], term: string, max = SHOW_RESULTS_MAX): ShowableExercise[] {
  const wanted = term.trim().toLocaleLowerCase();
  if (!wanted) return [];
  const has = (text: string) => text.toLocaleLowerCase().includes(wanted);
  const starts = (exercise: ShowableExercise) => (exercise.name.toLocaleLowerCase().startsWith(wanted) ? 0 : 1);
  return exercises
    .filter((exercise) => has(exercise.name) || exercise.aliases.some(has))
    .sort((a, b) => starts(a) - starts(b) || a.name.localeCompare(b.name))
    .slice(0, max);
}

async function readJson<T>(response: Response, failure: string): Promise<T> {
  const data = await response.json().catch(() => null) as ({ error?: string } & T) | null;
  if (!response.ok || !data) throw Object.assign(new Error(data?.error || failure), { status: response.status });
  return data;
}

/** The working library's showable Exercises. */
export async function loadShowableExercises(): Promise<ShowableExercise[]> {
  const index = await readJson<LibraryExerciseIndex>(await fetch('/api/library-exercise-index'), 'The library could not load');
  return showableExercises(index);
}

/**
 * A signed link for a library demo, through Coach OS's media proxies: the
 * Stream player for a video, the image itself for an image. A demo that is
 * only staged in Coach OS is not in production, so the Worker cannot sign it.
 */
export async function signedDemoUrl(demo: Extract<DemoMedia, { kind: 'video' | 'image' }>): Promise<string> {
  const id = encodeURIComponent(demo.id);
  try {
    if (demo.kind === 'video') {
      const { playback } = await readJson<{ playback?: { iframeUrl?: string } }>(await fetch(`/api/media-assets/${id}/playback`), '');
      if (playback?.iframeUrl) return playback.iframeUrl;
    } else {
      const { preview } = await readJson<{ preview?: { url?: string } }>(await fetch(`/api/media-assets/${id}/preview`), '');
      if (preview?.url) return preview.url;
    }
  } catch {
    // Every failure reads the same to the coach: the usual cause is a demo not yet published.
  }
  throw new Error('That demo could not load. It may not be published yet.');
}

/**
 * What the coach's live marks land on (#602), given what is shown, whether
 * his stage is on the shown image, and whether the latest show or Hide has
 * reached the client (`settled`): the client's video while nothing is shown,
 * the image once he chose to draw on it, otherwise nothing. Until a change
 * reaches the client, its picture may still show the old media, so nothing.
 * While media is up the client's picture shows it rather than their camera,
 * so marks on the video could not be seen; the pane turns drawing off.
 */
export function drawSurface(shown: ShownMedia, onImage: boolean, settled: boolean): 'video' | 'image' | null {
  if (!settled) return null;
  if (!shown) return 'video';
  return shown.kind === 'image' && onImage ? 'image' : null;
}

/** Why this file cannot be shown on the call, or null: the image types and 10 MB limit coach reply images use. */
export function callImageProblem(file: File): string | null {
  return coachImagesProblem([{ contentType: file.type, sizeBytes: file.size }]);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Uploads an image for the call and returns its signed link: reserve a
 * private direct upload for the session, send the bytes from the browser,
 * then ask for the link, once more after a moment if Cloudflare has not
 * finished taking the bytes. Nothing is posted to Messages.
 */
export async function uploadCallImage(sessionId: string, file: File, upload = uploadImage): Promise<string> {
  const base = `/api/live-sessions/${encodeURIComponent(sessionId)}/images`;
  const reserved = await readJson<LiveSessionImageReservation>(await fetch(base, { method: 'POST' }), 'The image could not be reserved');
  await upload({ url: reserved.uploadUrl, file });
  const signed = async () => readJson<LiveSessionImageDelivery>(await fetch(`${base}/${encodeURIComponent(reserved.imageId)}`), 'The image link could not be made');
  try {
    return (await signed()).url;
  } catch (error) {
    if ((error as { status?: number }).status !== 409) throw error;
    await wait(1000);
    return (await signed()).url;
  }
}
