import type { MotionEntry } from 'anatomy-rig-viewer/registry';
import { coachImagesProblem } from '../../../../src/lib/coachReplyLimits';
import { uploadImage } from '../../../../src/lib/coachReplyUpload';
import type { LiveSessionImageDelivery, LiveSessionImageReservation, ShownMedia } from '../../../../src/lib/realtimeProtocol';
import type { DemoMedia } from './dayLedger';
import type { LibraryExerciseIndex } from './mediaWalkthroughState';

/** A library demo or standalone Anatomy Rig motion the coach can show on a call. */
export type ShowableExercise = { name: string; aliases: readonly string[]; demo: DemoMedia };

/** Any Exercise the run sheet can swap in, with or without a demo. */
export type LibraryExercise = Omit<ShowableExercise, 'demo'> & { tags: readonly string[]; demo: DemoMedia | null };

/** How many matches the Show search lists. */
export const SHOW_RESULTS_MAX = 8;

/** The Exercises with a managed demo, from `GET /api/library-exercise-index`. External links only, or none, are left out. */
export function showableExercises(index: LibraryExerciseIndex): ShowableExercise[] {
  return index.exercises.flatMap((exercise) => (exercise.isActive && exercise.demo ? [{ name: exercise.canonicalName, aliases: exercise.aliases, demo: exercise.demo }] : []));
}

/** Every active Exercise, for swapping one in mid-session: a movement needs no demo to be coached. */
export function libraryExercises(index: LibraryExerciseIndex): LibraryExercise[] {
  return index.exercises.flatMap((exercise) => (exercise.isActive ? [{ name: exercise.canonicalName, aliases: exercise.aliases, tags: exercise.tags, demo: exercise.demo ?? null }] : []));
}

/**
 * The Exercises most like the one named, by the library tags they share. A
 * tag few Exercises carry says more than a common one, so it counts for more.
 */
export function similarExercises(exercises: readonly LibraryExercise[], name: string, max = 5): LibraryExercise[] {
  const wanted = searchText(name);
  const source = exercises.find((exercise) => [exercise.name, ...exercise.aliases].some((field) => searchText(field) === wanted));
  if (!source?.tags.length) return [];
  const carriers = new Map<string, number>();
  for (const { tags } of exercises) for (const tag of tags) carriers.set(tag, (carriers.get(tag) ?? 0) + 1);
  return exercises
    .flatMap((exercise) => {
      if (exercise === source) return [];
      const score = exercise.tags.reduce((sum, tag) => sum + (source.tags.includes(tag) ? 1 / carriers.get(tag)! : 0), 0);
      return score ? [{ exercise, score }] : [];
    })
    .sort((a, b) => b.score - a.score || a.exercise.name.localeCompare(b.exercise.name))
    .slice(0, max)
    .map(({ exercise }) => exercise);
}

/** Keep the coach's framing and aliases for linked motions. A same-name video remains a separate choice. */
export function withAnatomyMotions<T extends Omit<ShowableExercise, 'demo'> & { demo: DemoMedia | null }>(
  exercises: readonly T[],
  motions: readonly Pick<MotionEntry, 'id' | 'name' | 'recommended_views'>[],
): (T | ShowableExercise)[] {
  const available = new Map(motions.map((motion) => [motion.id, motion]));
  const combined: (T | ShowableExercise)[] = exercises.map((exercise) => {
    if (exercise.demo?.kind !== 'anatomy') return exercise;
    const motion = available.get(exercise.demo.motionId);
    if (!motion) return exercise;
    available.delete(motion.id);
    return { ...exercise, aliases: [...exercise.aliases, motion.name, motion.id] };
  });
  for (const motion of available.values()) {
    combined.push({
      name: motion.name,
      aliases: [motion.id],
      demo: { kind: 'anatomy', motionId: motion.id, cameraPreset: motion.recommended_views[0] },
    });
  }
  return combined;
}

const searchText = (text: string) => text.toLocaleLowerCase().replace(/[-\s]+/g, ' ').trim();

/** Match names, aliases and motion IDs. Exact matches stay reachable even in a large catalog. */
export function searchShowable<T extends Pick<ShowableExercise, 'name' | 'aliases'>>(exercises: readonly T[], term: string, max = SHOW_RESULTS_MAX): T[] {
  const wanted = searchText(term);
  if (!wanted) return [];
  const words = wanted.split(' ');
  return exercises
    .flatMap((exercise) => {
      const name = searchText(exercise.name);
      const fields = [name, ...exercise.aliases.map(searchText)];
      if (!fields.some((field) => words.every((word) => field.includes(word)))) return [];
      const rank = fields.includes(wanted) ? 0 : name.startsWith(wanted) ? 1 : 2;
      return [{ exercise, rank }];
    })
    .sort((a, b) => a.rank - b.rank || a.exercise.name.localeCompare(b.exercise.name, undefined, { sensitivity: 'base' }))
    .slice(0, max)
    .map(({ exercise }) => exercise);
}

async function readJson<T>(response: Response, failure: string): Promise<T> {
  const data = await response.json().catch(() => null) as ({ error?: string } & T) | null;
  if (!response.ok || !data) throw Object.assign(new Error(data?.error || failure), { status: response.status });
  return data;
}

const loadLibraryIndex = async () => readJson<LibraryExerciseIndex>(await fetch('/api/library-exercise-index'), 'The library could not load');

/** The working library's showable Exercises. */
export const loadShowableExercises = async (): Promise<ShowableExercise[]> => showableExercises(await loadLibraryIndex());

/** The working library's active Exercises. */
export const loadLibraryExercises = async (): Promise<LibraryExercise[]> => libraryExercises(await loadLibraryIndex());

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
