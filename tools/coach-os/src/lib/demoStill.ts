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
 * The still is the one the client's workout rests on (`prescriptionStill`), read
 * from the client's published workout as the Worker serves it, and signed by the
 * Worker for that client, so it is never a picture the client could not see.
 */

/** What a conversation is about: its workout day and the prescription's occurrence, or only a name for older conversations. */
export type DemoStillTopic = { workoutDate: string | null; occurrenceId: string | null; exerciseName: string | null };

const MAX_BYTES = 25 * 1024 * 1024;
const headers = { 'Cache-Control': 'private, no-store' };
const refuse = (status: number, error: string) => Response.json({ error }, { status, headers });

/** The conversation's prescription: by occurrence on its day, else by name, the latest use winning. */
export function findTopicPrescription(plan: readonly ProgramDay[], topic: DemoStillTopic): Prescription | null {
  const days = topic.workoutDate ? plan.filter(day => day.date === topic.workoutDate) : plan;
  const prescriptions = days.flatMap(day => prescriptionLeaves(day).map(leaf => leaf.prescription));
  const byOccurrence = topic.occurrenceId ? prescriptions.find(prescription => prescription.occurrenceId === topic.occurrenceId) : undefined;
  if (byOccurrence) return byOccurrence;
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

export async function loadDemoStill(email: string, topic: DemoStillTopic, options: { apiUrl?: string; fetchImpl?: typeof fetch } = {}) {
  const apiUrl = options.apiUrl ?? process.env.COACH_OS_LIBRARY_API_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiUrl) return refuse(503, 'Configure the Coach OS service connection to load library stills.');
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
    if (!request) {
      return Response.json(
        {
          error: 'This exercise has no library demo still.',
          ...(prescription?.anatomyDemo?.motionId ? { anatomyDemo: prescription.anatomyDemo } : {}),
        },
        { status: 404, headers },
      );
    }
    const signed = await worker(request.resource, request.query);
    if (signed.status === 404) {
      return Response.json(
        {
          error: 'This exercise has no library demo still.',
          ...(prescription?.anatomyDemo?.motionId ? { anatomyDemo: prescription.anatomyDemo } : {}),
        },
        { status: 404, headers },
      );
    }
    if (!signed.ok) return refuse(502, 'The library still could not be signed. Try again in a moment.');
    const { delivery } = await signed.json() as { delivery?: { url?: string } };
    if (!delivery?.url || !isDemoStillHost(delivery.url, new URL(apiUrl).origin)) return refuse(502, 'The library still could not load.');
    const image = await fetchImpl(delivery.url, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
    const type = image.headers.get('Content-Type') || '';
    if (!image.ok || !type.startsWith('image/')) return refuse(502, 'The library still could not load.');
    const bytes = await image.arrayBuffer();
    if (bytes.byteLength > MAX_BYTES) return refuse(502, 'The library still is too large to compare.');
    const responseHeaders: Record<string, string> = {
      ...headers,
      'Content-Type': type,
      'Content-Length': String(bytes.byteLength),
    };
    if (prescription?.anatomyDemo?.motionId) {
      responseHeaders['X-Anatomy-Demo'] = encodeURIComponent(JSON.stringify(prescription.anatomyDemo));
    }
    return new Response(bytes, { headers: responseHeaders });
  } catch {
    return refuse(502, 'The library still could not load. Try again in a moment.');
  }
}
