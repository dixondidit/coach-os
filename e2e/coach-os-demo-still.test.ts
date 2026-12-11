import assert from 'node:assert/strict';
import test from 'node:test';
import { demoStillResource, findTopicPrescription, isDemoStillHost, loadDemoStill } from '../tools/coach-os/src/lib/demoStill';
import type { Prescription, ProgramDay } from '../src/lib/programGroups';

// Issue #293: Coach OS hands frame markup the library demo still of a
// conversation's Exercise as same-origin bytes, so it can be drawn into a
// compare still without tainting the canvas.

const media = (mediaType: 'image' | 'video', id: string, thumbnail: unknown = null) => ({
  exerciseMediaStableId: `exercise-media:${id}`, mediaAssetStableId: `media-asset:${id}`, mediaType, isPrimary: true, displayOrder: 0, caption: null, accessibilityDescription: null, thumbnail,
});
const prescription = (occurrenceId: string, name: string, exerciseMedia: unknown[] = []) => ({ kind: 'prescription', occurrenceId, name, uniform: true, perRound: [], notes: '', exerciseMedia }) as unknown as Prescription;
const plan: ProgramDay[] = [
  { date: '2026-09-02', title: 'A', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [prescription('occurrence:old', 'Goblet Squat', [media('image', 'old')])] }] },
  { date: '2026-09-09', title: 'B', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    prescription('occurrence:squat', 'Goblet Squat', [media('image', 'squat')]),
    prescription('occurrence:row', 'Ring Row', [media('video', 'row', { timeSeconds: 2.5 })]),
  ] }] },
] as unknown as ProgramDay[];

test('the conversation finds its prescription by occurrence, else by name with the latest use winning', () => {
  assert.equal(findTopicPrescription(plan, { workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', exerciseName: 'Goblet Squat' })?.occurrenceId, 'occurrence:squat');
  // An older conversation from legacy feedback has only a name.
  assert.equal(findTopicPrescription(plan, { workoutDate: null, occurrenceId: null, exerciseName: ' goblet squat ' })?.occurrenceId, 'occurrence:squat');
  assert.equal(findTopicPrescription(plan, { workoutDate: '2026-09-02', occurrenceId: 'occurrence:gone', exerciseName: 'Goblet Squat' })?.occurrenceId, 'occurrence:old');
  assert.equal(findTopicPrescription(plan, { workoutDate: '2026-09-09', occurrenceId: null, exerciseName: 'Deadlift' }), null);
  assert.equal(findTopicPrescription(plan, { workoutDate: null, occurrenceId: null, exerciseName: null }), null);
});

test('an image is signed in full and a video rests on its thumbnail frame; a bare link is not fetched', () => {
  assert.deepEqual(demoStillResource(prescription('a', 'A', [media('image', 'squat')])), { resource: 'media/delivery/media-asset%3Asquat', query: { variant: 'full' } });
  assert.deepEqual(demoStillResource(prescription('b', 'B', [media('video', 'row', { timeSeconds: 2.5 })])), { resource: 'media/thumbnail/media-asset%3Arow', query: { timeSeconds: '2.5' } });
  assert.equal(demoStillResource({ ...prescription('c', 'C'), demo: { images: ['https://example.com/a.gif'] } } as Prescription), null);
  assert.equal(demoStillResource(prescription('d', 'D')), null);
});

test('only Cloudflare delivery hosts and the Worker zone are fetched', () => {
  const worker = 'https://coaching.example';
  assert.equal(isDemoStillHost('https://imagedelivery.net/hash/id/public?exp=1&sig=2', worker), true);
  assert.equal(isDemoStillHost('https://customer-abc.cloudflarestream.com/token/thumbnails/thumbnail.jpg', worker), true);
  assert.equal(isDemoStillHost('https://coaching.example/cdn-cgi/imagedelivery/hash/id/public', worker), true);
  assert.equal(isDemoStillHost('http://imagedelivery.net/hash/id/public', worker), false);
  assert.equal(isDemoStillHost('https://evil.example/imagedelivery.net', worker), false);
  assert.equal(isDemoStillHost('https://user:pass@imagedelivery.net/x', worker), false);
  assert.equal(isDemoStillHost('https://169.254.169.254/latest', worker), false);
  assert.equal(isDemoStillHost('not a url', worker), false);
});

test('the route reads the workout, has the Worker sign the still for that client, and returns its bytes', async () => {
  const calls: string[] = [];
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const fetchImpl = (async (input: URL | string) => {
    const url = new URL(String(input));
    calls.push(url.origin === 'https://coaching.example' ? `${url.searchParams.get('resource')} ${url.searchParams.get('variant') ?? ''}`.trim() : url.href);
    if (url.searchParams.get('resource') === 'workout') return Response.json({ plan });
    if (url.searchParams.get('resource')?.startsWith('media/')) return Response.json({ delivery: { url: 'https://imagedelivery.net/hash/squat/public?sig=1', expiresAt: 1 } });
    return new Response(png, { headers: { 'Content-Type': 'image/png' } });
  }) as typeof fetch;
  const response = await loadDemoStill('client@example.com', { workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', exerciseName: 'Goblet Squat' }, { apiUrl: 'https://coaching.example', fetchImpl });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), png);
  assert.deepEqual(calls, ['workout', 'media/delivery/media-asset%3Asquat full', 'https://imagedelivery.net/hash/squat/public?sig=1']);

  // No library still: 404, so the picker offers only grabbed frames.
  const none = await loadDemoStill('client@example.com', { workoutDate: '2026-09-09', occurrenceId: null, exerciseName: 'Deadlift' }, { apiUrl: 'https://coaching.example', fetchImpl });
  assert.equal(none.status, 404);
  // A signed link to anywhere else is refused, never fetched.
  const elsewhere = (async (input: URL | string) => {
    const url = new URL(String(input));
    if (url.searchParams.get('resource') === 'workout') return Response.json({ plan });
    if (url.searchParams.get('resource')?.startsWith('media/')) return Response.json({ delivery: { url: 'https://example.com/x.png' } });
    throw new Error(`fetched ${url.href}`);
  }) as typeof fetch;
  assert.equal((await loadDemoStill('client@example.com', { workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', exerciseName: null }, { apiUrl: 'https://coaching.example', fetchImpl: elsewhere })).status, 502);
  // A picture the Worker will not sign for this client is not found.
  const hidden = (async (input: URL | string) => new URL(String(input)).searchParams.get('resource') === 'workout' ? Response.json({ plan }) : Response.json({ error: 'Media not found' }, { status: 404 })) as typeof fetch;
  assert.equal((await loadDemoStill('client@example.com', { workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', exerciseName: null }, { apiUrl: 'https://coaching.example', fetchImpl: hidden })).status, 404);
  assert.equal((await loadDemoStill('client@example.com', { workoutDate: null, occurrenceId: null, exerciseName: 'x' }, { apiUrl: '', fetchImpl })).status, 503);
});
