import type { AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import { prescriptionLeaves, type Prescription, type ProgramDay } from '../../../../src/lib/programGroups';
import { prescriptionStill } from '../../../../src/lib/prescriptionMedia';
import { normalizePrescriptionName } from '../../../../src/lib/prescriptionResolution';
import { libraryServiceHeaders } from './libraryApi';

/**
 * The library demo still of the Exercise a client's video is about, as bytes
 * from Coach OS's own origin (issue #293). Frame markup draws it beside a
 * grabbed frame in one canvas; a signed Cloudflare link is cross-origin and
 * would taint that canvas, so Coach OS fetches the picture itself.
 *
 * For exercises on the client's plan, the still is the one the client's
 * workout rests on (`prescriptionStill`), signed by the Worker for that client.
 * For unscheduled exercises tagged from the Exercise Library, Coach OS falls
 * back to the library exercise's primary managed media preview and/or 3D pose.
 */

/** What a video or conversation is about: its workout day and occurrence, or an exercise name/stable id. */
export type DemoStillTopic = {
  workoutDate: string | null;
  occurrenceId: string | null;
  exerciseName: string | null;
  exerciseStableId?: string | null;
};

/** Local Exercise Library fallback when a tagged video names an exercise not on the client's plan. */
export type LibraryDemoFallback = {
  mediaAssetStableId: string | null;
  mediaType: 'image' | 'animation' | 'video' | null;
  timeSeconds: number | null;
  anatomyDemo?: AnatomyDemoSpec | null;
};

const MAX_BYTES = 25 * 1024 * 1024;
const headers = { 'Cache-Control': 'private, no-store' };
const refuse = (status: number, error: string) => Response.json({ error }, { status, headers });

/** The conversation's prescription: by occurrence on its day, else by stable id or name, the latest use winning. */
export function findTopicPrescription(plan: readonly ProgramDay[], topic: DemoStillTopic): Prescription | null {
  const days = topic.workoutDate ? plan.filter(day => day.date === topic.workoutDate) : plan;
  const prescriptions = days.flatMap(day => prescriptionLeaves(day).map(leaf => leaf.prescription));
  const byOccurrence = topic.occurrenceId ? prescriptions.find(prescription => prescription.occurrenceId === topic.occurrenceId) : undefined;
  if (byOccurrence) return byOccurrence;
  if (topic.exerciseStableId) {
    const byStableId = prescriptions.findLast(prescription => prescription.exerciseStableId === topic.exerciseStableId);
    if (byStableId) return byStableId;
  }
  const name = topic.exerciseName ? normalizePrescriptionName(topic.exerciseName) : '';
  return name ? prescriptions.findLast(prescription => normalizePrescriptionName(prescription.name || '') === name) ?? null : null;
}

/**
 * The Worker resource that signs the still. An image or animation is signed in
 * full, not as the 640 px row still, so it is not much smaller than the client's
 * frame beside it; a video rests on a frame at its thumbnail time. A bare link
 * (a legacy demo or an External Media Reference) is not fetched.
 */
export function demoStillResource(prescription: Prescription): { resource: string; query: Record<string, string> } | null {
  const still = prescriptionStill(prescription);
  if (!still || still.source !== 'signed') return null;
  const id = encodeURIComponent(still.mediaAssetStableId);
  return still.endpoint === 'delivery'
    ? { resource: `media/delivery/${id}`, query: { variant: 'full' } }
    : { resource: `media/thumbnail/${id}`, query: { timeSeconds: String(still.timeSeconds ?? 0) } };
}

/** Only Cloudflare's delivery hosts, or the Worker's own zone, are fetched. */
export function isDemoStillHost(value: string, workerOrigin: string) {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  return url.hostname === 'imagedelivery.net' || url.hostname.endsWith('.cloudflarestream.com') || url.origin === workerOrigin;
}

async function fetchSignedStillBytes(
  fetchImpl: typeof fetch,
  signedUrl: string,
  workerOrigin: string,
  anatomyDemo?: AnatomyDemoSpec | null,
) {
  if (!isDemoStillHost(signedUrl, workerOrigin)) return refuse(502, 'The library still could not load.');
  const image = await fetchImpl(signedUrl, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
  const type = image.headers.get('Content-Type') || '';
  if (!image.ok || !type.startsWith('image/')) return refuse(502, 'The library still could not load.');
  const bytes = await image.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) return refuse(502, 'The library still is too large to compare.');
  const responseHeaders: Record<string, string> = {
    ...headers,
    'Content-Type': type,
    'Content-Length': String(bytes.byteLength),
  };
  if (anatomyDemo?.motionId) {
    responseHeaders['X-Anatomy-Demo'] = encodeURIComponent(JSON.stringify(anatomyDemo));
  }
  return new Response(bytes, { headers: responseHeaders });
}

export async function loadDemoStill(
  email: string,
  topic: DemoStillTopic,
  options: {
    apiUrl?: string;
    fetchImpl?: typeof fetch;
    lookupLibraryExercise?: (topic: DemoStillTopic) => LibraryDemoFallback | null;
  } = {},
) {
  const apiUrl = options.apiUrl ?? process.env.COACH_OS_LIBRARY_API_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiUrl) return refuse(503, 'Configure the Coach OS service connection to load library stills.');
  const workerOrigin = new URL(apiUrl).origin;
  const worker = (resource: string, query: Record<string, string> = {}) => {
    const target = new URL('/api/admin/client-dashboard', apiUrl);
    target.searchParams.set('email', email);
    target.searchParams.set('resource', resource);
    for (const [key, value] of Object.entries(query)) target.searchParams.set(key, value);
    return fetchImpl(target, { headers: libraryServiceHeaders(), signal: AbortSignal.timeout(30_000), redirect: 'error' });
  };
  try {
    const workout = await worker('workout');
    if (!workout.ok) return refuse(502, "The client's workouts could not load.");
    const { plan = [] } = await workout.json() as { plan?: ProgramDay[] };
    const prescription = findTopicPrescription(plan, topic);
    const request = prescription ? demoStillResource(prescription) : null;
    if (request) {
      const signed = await worker(request.resource, request.query);
      if (signed.status !== 404) {
        if (!signed.ok) return refuse(502, 'The library still could not be signed. Try again in a moment.');
        const { delivery } = await signed.json() as { delivery?: { url?: string } };
        if (!delivery?.url) return refuse(502, 'The library still could not load.');
        return fetchSignedStillBytes(fetchImpl, delivery.url, workerOrigin, prescription?.anatomyDemo);
      }
    }

    // Fallback for unscheduled exercises not on the client's plan (or plan prescriptions without a still):
    // check Coach OS's local Exercise Library and sign its managed media preview.
    const fallback = !prescription && options.lookupLibraryExercise ? options.lookupLibraryExercise(topic) : null;
    const anatomyDemo = prescription?.anatomyDemo ?? fallback?.anatomyDemo ?? null;
    if (fallback?.mediaAssetStableId && fallback.mediaType) {
      const previewUrl = new URL(`/api/admin/media/assets/${encodeURIComponent(fallback.mediaAssetStableId)}/preview`, apiUrl);
      if (fallback.mediaType === 'video') previewUrl.searchParams.set('timeSeconds', String(fallback.timeSeconds ?? 0));
      else if (fallback.mediaType === 'animation') previewUrl.searchParams.set('static', '1');
      const signed = await fetchImpl(previewUrl, { headers: libraryServiceHeaders(), signal: AbortSignal.timeout(30_000), redirect: 'error' });
      if (signed.ok) {
        const { preview } = await signed.json() as { preview?: { url?: string } };
        if (preview?.url) return fetchSignedStillBytes(fetchImpl, preview.url, workerOrigin, anatomyDemo);
      } else if (signed.status !== 404) {
        return refuse(502, 'The library still could not be signed. Try again in a moment.');
      }
    }

    return Response.json(
      {
        error: 'This exercise has no library demo still.',
        ...(anatomyDemo?.motionId ? { anatomyDemo } : {}),
      },
      { status: 404, headers },
    );
  } catch {
    return refuse(502, 'The library still could not load. Try again in a moment.');
  }
}
