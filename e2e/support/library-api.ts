import type { D1Database } from '@cloudflare/workers-types';
import { serviceIdentity } from './service-identity';

interface Env {
  DB: D1Database;
  E2E_MAIN_APP_URL: string;
}

let failNextSnapshot = false;
let providerMutationCount = 0;
let failNextImageInspection: { providerAssetId: string | null; status: number } | null = null;
let failNextImageUpload = false;
let blockImageInspectionId: string | null = null;
let imageInspectionBlocked = false;
let releaseBlockedImageInspection = false;
let blockNextImageCreation = false;
let imageCreationBlocked = false;
let releaseBlockedImageCreation = false;
let failNextStreamInspection = false;
let failNextStreamPatch = false;
let readyNextStreamUpload = false;
let omitNextStreamFacts = false;
let blockNextStreamInspection = false;
let streamInspectionBlocked = false;
let releaseBlockedStreamInspection = false;
let blockNextStreamCreation = false;
let streamCreationBlocked = false;
let releaseBlockedStreamCreation = false;
const fixedImageAccess = new Map<string, boolean>([
  ['image-coach-squat', true],
  ['image-site-logo', false],
]);
const fixedStreamAccess = new Map<string, boolean>([
  ['video-coach-row', false],
  ['video-home-hero', false],
]);
const failCaptionGenerationIds = new Set<string>();
const indeterminateCaptionGenerationIds = new Set<string>();
const acceptedIndeterminateCaptionGenerationIds = new Set<string>();
const directImageUploads = new Map<string, {
  id: string;
  expiry: string;
  metadata: Record<string, unknown>;
  requireSignedURLs: boolean;
  bytes?: Uint8Array;
  filename?: string;
  contentType?: string;
  uploadedAt?: string;
}>();
const directStreamUploads = new Map<string, {
  id: string;
  length: number;
  offset: number;
  metadata: Record<string, string>;
  bytes: Uint8Array;
  ready: boolean;
  error: boolean;
  uploadedAt: string;
}>();
const streamCaptions = new Map<string, Map<string, {
  language: string;
  label: string;
  generated: boolean;
  status: 'ready' | 'inprogress' | 'error';
  vtt: string;
}>>();

// The main app's dev servers share this local D1 file from other processes. A
// page left loading by the previous test can still be writing when the next
// test reads, and local D1 then fails the read with SQLITE_BUSY ("Failed to get
// session commit token"). A fixture read is safe to repeat once the lock clears.
async function readWhileLocked<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= 20 || !/SQLITE_BUSY|database is locked|session commit token/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({ status: 'ok' });
    }

    const meetings = '/test/realtime/client/v4/accounts/e2e-account/realtime/kit/e2e-app/meetings';
    if (url.pathname === meetings && request.method === 'POST') {
      return Response.json({ data: { id: 'test-room' } });
    }
    if (url.pathname === `${meetings}/test-room/participants` && request.method === 'POST') {
      return Response.json({ data: { token: 'test-participant' } });
    }

    if (url.pathname === '/test/fail-next-snapshot' && request.method === 'POST') {
      failNextSnapshot = true;
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/provider-mutations' && request.method === 'GET') {
      return Response.json({ count: providerMutationCount });
    }

    if (url.pathname === '/test/age-media-reservation' && request.method === 'POST') {
      const body = await request.json() as { id?: string; commandKey?: string; status?: string; abandonSecondsAgo?: number; updatedSecondsAgo?: number; clearProviderAssetId?: boolean };
      if (!body.id && !body.commandKey) return Response.json({ error: 'Reservation identity is required' }, { status: 400 });
      await env.DB.prepare(`
        UPDATE media_upload_reservations
        SET status = COALESCE(?, status),
            provider_asset_id = CASE WHEN ? = 1 THEN NULL ELSE provider_asset_id END,
            abandon_after = CASE WHEN ? IS NULL THEN abandon_after ELSE unixepoch() - ? END,
            updated_at = CASE WHEN ? IS NULL THEN updated_at ELSE unixepoch() - ? END
        WHERE id = ? OR command_key = ?
      `).bind(
        body.status || null,
        body.clearProviderAssetId ? 1 : 0,
        body.abandonSecondsAgo ?? null,
        body.abandonSecondsAgo ?? null,
        body.updatedSecondsAgo ?? null,
        body.updatedSecondsAgo ?? null,
        body.id || '',
        body.commandKey || '',
      ).run();
      const reservation = await env.DB.prepare(`
        SELECT id, status FROM media_upload_reservations WHERE id = ? OR command_key = ? LIMIT 1
      `).bind(body.id || '', body.commandKey || '').first<{ id: string; status: string }>();
      return reservation ? Response.json({ status: 'aged', reservation }) : Response.json({ error: 'Reservation not found' }, { status: 404 });
    }

    if (url.pathname === '/test/age-media-reconciliation' && request.method === 'POST') {
      const body = await request.json() as { successfulSecondsAgo?: number };
      if (typeof body.successfulSecondsAgo !== 'number') return Response.json({ error: 'Age is required' }, { status: 400 });
      await env.DB.prepare(`
        UPDATE media_reconciliation_runs
        SET completed_at = unixepoch() - ?
        WHERE status = 'succeeded'
      `).bind(body.successfulSecondsAgo).run();
      return Response.json({ status: 'aged' });
    }

    const mediaAction = url.pathname.match(/^\/test\/media-action\/(.+)$/);
    if (mediaAction && request.method === 'GET') {
      const row = await env.DB.prepare(`
        SELECT status, before_json AS beforeJson
        FROM media_action_records
        WHERE command_key = ?
        LIMIT 1
      `).bind(decodeURIComponent(mediaAction[1])).first<{ status: string; beforeJson: string }>();
      return row ? Response.json(row) : Response.json({ error: 'Media Action not found' }, { status: 404 });
    }

    if (url.pathname === '/test/remote-source') {
      const sourceUrl = new URL(url.searchParams.get('url') || 'https://invalid.example/');
      const image = sourceUrl.pathname.endsWith('.png');
      const video = sourceUrl.pathname.endsWith('.mp4');
      const bytes = image ? fakePng(640, 480, 2048) : new Uint8Array(4096);
      const headers = {
        'Content-Type': image ? 'image/png' : video ? 'video/mp4' : 'text/html',
        'Content-Length': String(bytes.byteLength),
      };
      return request.method === 'HEAD' ? new Response(null, { headers }) : new Response(bytes, { headers });
    }

    if (url.pathname === '/test/legacy-media-reference' && request.method === 'POST') {
      const body = await request.json() as { exerciseName?: string; url?: string };
      if (!body.exerciseName || !body.url) return Response.json({ error: 'Invalid legacy media fixture' }, { status: 400 });
      const exercise = await env.DB.prepare('SELECT id FROM exercises WHERE name = ? LIMIT 1').bind(body.exerciseName).first<{ id: number }>();
      if (!exercise) return Response.json({ error: 'Exercise not found' }, { status: 404 });
      await env.DB.batch([
        env.DB.prepare(`
          UPDATE exercise_media_details
          SET media_asset_id = NULL, updated_at = unixepoch()
          WHERE exercise_media_id = (SELECT id FROM exercise_media WHERE exercise_id = ? AND is_primary = 1)
        `).bind(exercise.id),
        env.DB.prepare(`UPDATE exercise_media SET url = ?, media_type = 'external' WHERE exercise_id = ? AND is_primary = 1`).bind(body.url, exercise.id),
      ]);
      return Response.json({ status: 'updated' });
    }

    if (url.pathname === '/test/raw-media-consumer' && request.method === 'POST') {
      const body = await request.json() as { email?: string; url?: string };
      if (!body.email || !body.url) return Response.json({ error: 'Invalid raw media consumer fixture' }, { status: 400 });
      await env.DB.prepare(`INSERT OR IGNORE INTO clients (email, name, status) VALUES (?, ?, 'active')`)
        .bind(body.email, body.email.split('@')[0]).run();
      await env.DB.prepare(`
        INSERT INTO client_plans (email, data) VALUES (?, ?)
        ON CONFLICT(email) DO UPDATE SET data = excluded.data
      `).bind(body.email, JSON.stringify({ trainingPlan: [{ exercises: [{ demoUrl: body.url }] }] })).run();
      return Response.json({ status: 'created' });
    }
    if (url.pathname === '/test/raw-media-consumer' && request.method === 'DELETE') {
      await env.DB.prepare('DELETE FROM client_plans WHERE email = ?').bind(url.searchParams.get('email') || '').run();
      return Response.json({ status: 'deleted' });
    }

    if (url.pathname === '/test/reset-media-adoption' && request.method === 'POST') {
      const fixtureNames = Array.from({ length: 7 }, (_, index) => String(index + 43).padStart(2, '0'));
      await env.DB.batch([
        env.DB.prepare(`
          UPDATE exercise_media_details SET media_asset_id = NULL, updated_at = unixepoch()
          WHERE media_asset_id IN (
            SELECT id FROM media_assets
            WHERE provider_asset_id LIKE 'image-coach-squat%' OR provider_asset_id LIKE 'image-site-logo%'
               OR provider_asset_id LIKE 'video-coach-row%' OR provider_asset_id LIKE 'video-home-hero%'
          )
        `),
        ...fixtureNames.map((suffix) => env.DB.prepare(`
          UPDATE exercise_media
          SET url = ?, media_type = 'external'
          WHERE exercise_id = (SELECT id FROM exercises WHERE name = ?)
        `).bind(`https://imagedelivery.net/e2e-account/e2e-generated-${suffix}/public`, `E2E Z Generated ${suffix}`)),
        env.DB.prepare('DELETE FROM media_migration_evidence'),
        env.DB.prepare(`DELETE FROM media_action_records WHERE action_type LIKE 'adopt-media-%' OR action_type = 'leave-media-discovered'`),
        // Adopting an image rotates its provider id, so the fixture is cleared by
        // prefix rather than exact match — otherwise a rotated row survives the
        // reset and leaks into every later spec.
        env.DB.prepare(`DELETE FROM media_assets WHERE provider_asset_id LIKE 'image-coach-squat%' OR provider_asset_id LIKE 'image-site-logo%' OR provider_asset_id LIKE 'video-coach-row%' OR provider_asset_id LIKE 'video-home-hero%'`),
        env.DB.prepare(`DELETE FROM client_exercises WHERE client_email IN ('adoption-client@example.com', 'adoption-plan@example.com', 'raw-media@example.com')`),
        env.DB.prepare(`DELETE FROM client_plans WHERE email IN ('adoption-client@example.com', 'adoption-plan@example.com', 'raw-media@example.com')`),
        env.DB.prepare(`DELETE FROM clients WHERE email IN ('adoption-client@example.com', 'adoption-plan@example.com', 'raw-media@example.com')`),
      ]);
      for (const key of [...fixedImageAccess.keys()]) if (key.includes('-rotated') || key.endsWith('01')) fixedImageAccess.delete(key);
      for (const key of [...directImageUploads.keys()]) if (key.includes('-rotated') || key.endsWith('01')) directImageUploads.delete(key);
      fixedImageAccess.set('image-coach-squat', true);
      fixedImageAccess.set('image-site-logo', false);
      fixedStreamAccess.set('video-coach-row', false);
      fixedStreamAccess.set('video-home-hero', false);
      providerMutationCount = 0;
      return Response.json({ status: 'reset' });
    }

    if (url.pathname === '/test/fail-next-image-inspection' && request.method === 'POST') {
      failNextImageInspection = {
        providerAssetId: url.searchParams.get('providerAssetId'),
        status: Number(url.searchParams.get('status')) || 503,
      };
      return Response.json({ status: 'armed' });
    }

    // Changes what Cloudflare's details report for an uploaded image — the only
    // thing verification can check — to drive a definite verification failure.
    if (url.pathname === '/test/image-details' && request.method === 'POST') {
      const body = await request.json() as { providerAssetId?: string; metadata?: Record<string, unknown>; requireSignedURLs?: boolean };
      const uploaded = body.providerAssetId ? directImageUploads.get(body.providerAssetId) : undefined;
      if (!uploaded) return Response.json({ error: 'Image not found' }, { status: 404 });
      if (body.metadata) uploaded.metadata = body.metadata;
      if (typeof body.requireSignedURLs === 'boolean') uploaded.requireSignedURLs = body.requireSignedURLs;
      return Response.json({ status: 'changed' });
    }

    if (url.pathname === '/test/fail-next-image-upload' && request.method === 'POST') {
      failNextImageUpload = true;
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/block-image-inspection' && request.method === 'POST') {
      blockImageInspectionId = url.searchParams.get('providerAssetId');
      releaseBlockedImageInspection = false;
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/image-inspection-blocked' && request.method === 'GET') {
      return Response.json({ blocked: imageInspectionBlocked });
    }

    if (url.pathname === '/test/release-image-inspection' && request.method === 'POST') {
      releaseBlockedImageInspection = true;
      return Response.json({ status: 'released' });
    }

    if (url.pathname === '/test/block-next-image-creation' && request.method === 'POST') {
      blockNextImageCreation = true;
      releaseBlockedImageCreation = false;
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/image-creation-blocked' && request.method === 'GET') {
      return Response.json({ blocked: imageCreationBlocked });
    }

    if (url.pathname === '/test/release-image-creation' && request.method === 'POST') {
      releaseBlockedImageCreation = true;
      return Response.json({ status: 'released' });
    }

    if (url.pathname === '/test/fail-next-stream-inspection' && request.method === 'POST') {
      failNextStreamInspection = true;
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/fail-next-stream-patch' && request.method === 'POST') {
      failNextStreamPatch = true;
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/ready-next-stream-upload' && request.method === 'POST') {
      readyNextStreamUpload = true;
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/omit-next-stream-facts' && request.method === 'POST') {
      omitNextStreamFacts = true;
      return Response.json({ status: 'armed' });
    }

    const readyCaption = url.pathname.match(/^\/test\/caption-ready\/([^/]+)\/([^/]+)$/);
    if (readyCaption && request.method === 'POST') {
      const track = streamCaptions.get(decodeURIComponent(readyCaption[1]))?.get(decodeURIComponent(readyCaption[2]));
      if (!track) return Response.json({ error: 'Caption not found' }, { status: 404 });
      track.status = 'ready';
      track.vtt = 'WEBVTT\n\n00:00.000 --> 00:01.000\nGenerated caption.';
      return Response.json({ status: 'ready' });
    }

    const failCaptionGeneration = url.pathname.match(/^\/test\/fail-caption-generation\/([^/]+)$/);
    if (failCaptionGeneration && request.method === 'POST') {
      failCaptionGenerationIds.add(decodeURIComponent(failCaptionGeneration[1]));
      return Response.json({ status: 'armed' });
    }

    const indeterminateCaptionGeneration = url.pathname.match(/^\/test\/indeterminate-caption-generation\/([^/]+)$/);
    if (indeterminateCaptionGeneration && request.method === 'POST') {
      indeterminateCaptionGenerationIds.add(decodeURIComponent(indeterminateCaptionGeneration[1]));
      return Response.json({ status: 'armed' });
    }

    const acceptedIndeterminateCaptionGeneration = url.pathname.match(/^\/test\/accepted-indeterminate-caption-generation\/([^/]+)$/);
    if (acceptedIndeterminateCaptionGeneration && request.method === 'POST') {
      acceptedIndeterminateCaptionGenerationIds.add(decodeURIComponent(acceptedIndeterminateCaptionGeneration[1]));
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/block-next-stream-inspection' && request.method === 'POST') {
      blockNextStreamInspection = true;
      releaseBlockedStreamInspection = false;
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/stream-inspection-blocked' && request.method === 'GET') {
      return Response.json({ blocked: streamInspectionBlocked });
    }

    if (url.pathname === '/test/release-stream-inspection' && request.method === 'POST') {
      releaseBlockedStreamInspection = true;
      return Response.json({ status: 'released' });
    }

    if (url.pathname === '/test/block-next-stream-creation' && request.method === 'POST') {
      blockNextStreamCreation = true;
      releaseBlockedStreamCreation = false;
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/stream-creation-blocked' && request.method === 'GET') {
      return Response.json({ blocked: streamCreationBlocked });
    }

    if (url.pathname === '/test/release-stream-creation' && request.method === 'POST') {
      releaseBlockedStreamCreation = true;
      return Response.json({ status: 'released' });
    }

    if (url.pathname.startsWith('/test/cloudflare/') && !['GET', 'OPTIONS'].includes(request.method)) {
      providerMutationCount += 1;
    }

    if (url.pathname.startsWith('/test/cloudflare/upload/') && request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (url.pathname === '/test/cloudflare/accounts/e2e-account/images/v2/direct_upload' && request.method === 'POST') {
      if (blockNextImageCreation) {
        blockNextImageCreation = false;
        imageCreationBlocked = true;
        await waitUntil(() => releaseBlockedImageCreation);
        imageCreationBlocked = false;
        releaseBlockedImageCreation = false;
      }
      const form = await request.formData();
      const refused = refuseCustomIdPrivateImage(form);
      if (refused) return refused;
      const id = String(form.get('id') || '') || `image-${crypto.randomUUID()}`;
      const metadata = parseObject(String(form.get('metadata') || '{}'));
      directImageUploads.set(id, {
        id,
        expiry: String(form.get('expiry') || ''),
        metadata,
        requireSignedURLs: form.get('requireSignedURLs') === 'true',
      });
      return Response.json({
        success: true,
        result: { id, uploadURL: `http://127.0.0.1:4321/test/cloudflare/upload/${encodeURIComponent(id)}` },
      });
    }

    if (url.pathname === '/test/cloudflare/accounts/e2e-account/images/v1' && request.method === 'POST') {
      const form = await request.formData();
      const refused = refuseCustomIdPrivateImage(form);
      if (refused) return refused;
      const id = String(form.get('id') || '') || `image-${crypto.randomUUID()}`;
      const sourceUrl = String(form.get('url') || '');
      if (!sourceUrl) return Response.json({ success: false, errors: [{ message: 'Image URL is required' }] }, { status: 400 });
      directImageUploads.set(id, {
        id,
        expiry: '',
        metadata: parseObject(String(form.get('metadata') || '{}')),
        requireSignedURLs: form.get('requireSignedURLs') === 'true',
        bytes: fakePng(640, 480, 2048),
        filename: new URL(sourceUrl).pathname.split('/').at(-1) || 'remote-image.png',
        contentType: 'image/png',
        uploadedAt: new Date().toISOString(),
      });
      return Response.json({ success: true, result: { id } });
    }

    if (url.pathname === '/test/cloudflare/accounts/e2e-account/stream'
      && url.searchParams.get('direct_user') === 'true'
      && request.method === 'POST') {
      if (blockNextStreamCreation) {
        blockNextStreamCreation = false;
        streamCreationBlocked = true;
        await waitUntil(() => releaseBlockedStreamCreation);
        streamCreationBlocked = false;
        releaseBlockedStreamCreation = false;
      }
      if (request.headers.get('Tus-Resumable') !== '1.0.0') return new Response('Tus-Resumable is required', { status: 412 });
      const length = Number(request.headers.get('Upload-Length'));
      if (!Number.isSafeInteger(length) || length <= 0) return new Response('Upload-Length is invalid', { status: 400 });
      const id = `stream-${crypto.randomUUID()}`;
      directStreamUploads.set(id, {
        id,
        length,
        offset: 0,
        metadata: parseTusMetadata(request.headers.get('Upload-Metadata') || ''),
        bytes: new Uint8Array(length),
        ready: readyNextStreamUpload,
        error: false,
        uploadedAt: new Date().toISOString(),
      });
      readyNextStreamUpload = false;
      return new Response(null, {
        status: 201,
        headers: {
          Location: `http://127.0.0.1:4321/test/cloudflare/stream-upload/${encodeURIComponent(id)}`,
          'stream-media-id': id,
          'Tus-Resumable': '1.0.0',
        },
      });
    }

    if (url.pathname === '/test/cloudflare/accounts/e2e-account/stream/copy' && request.method === 'POST') {
      const body = await request.json() as { input?: string; requireSignedURLs?: boolean; maxDurationSeconds?: number; meta?: Record<string, string> };
      if (!body.input || body.requireSignedURLs !== true) {
        return Response.json({ success: false, errors: [{ message: 'Private Stream source URL is required' }] }, { status: 400 });
      }
      const id = `stream-${crypto.randomUUID()}`;
      const metadata = {
        ...(body.meta || {}),
        name: new URL(body.input).pathname.split('/').at(-1) || 'remote-video.mp4',
        requiresignedurls: '',
        coachOsExpectedDurationSeconds: String(body.maxDurationSeconds || 600),
      };
      directStreamUploads.set(id, {
        id,
        length: 4096,
        offset: 4096,
        metadata,
        bytes: new Uint8Array(4096),
        ready: false,
        error: false,
        uploadedAt: new Date().toISOString(),
      });
      return Response.json({ success: true, result: { uid: id, status: { state: 'downloading' }, requireSignedURLs: true, meta: metadata } });
    }

    const directStreamUpload = url.pathname.match(/^\/test\/cloudflare\/stream-upload\/([^/]+)$/);
    // The client dashboard (4323) uploads client message videos straight to Stream too.
    const uploadOrigin = request.headers.get('Origin');
    if (directStreamUpload && request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders('Tus-Resumable, Upload-Offset, Content-Type', uploadOrigin) });
    }
    if (directStreamUpload && request.method === 'HEAD') {
      const upload = directStreamUploads.get(decodeURIComponent(directStreamUpload[1]));
      if (!upload) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(upload.offset),
          'Upload-Length': String(upload.length),
          'Cache-Control': 'no-store',
          ...corsHeaders('Tus-Resumable, Upload-Offset, Content-Type', uploadOrigin),
        },
      });
    }

    if (directStreamUpload && request.method === 'PATCH') {
      const upload = directStreamUploads.get(decodeURIComponent(directStreamUpload[1]));
      if (!upload) return new Response(null, { status: 404 });
      if (failNextStreamPatch) {
        failNextStreamPatch = false;
        return new Response('E2E interrupted Stream upload', { status: 503, headers: corsHeaders('Tus-Resumable, Upload-Offset, Content-Type', uploadOrigin) });
      }
      const offset = Number(request.headers.get('Upload-Offset'));
      if (request.headers.get('Tus-Resumable') !== '1.0.0' || offset !== upload.offset) {
        return new Response(null, { status: 409, headers: { 'Upload-Offset': String(upload.offset), 'Tus-Resumable': '1.0.0' } });
      }
      const chunk = new Uint8Array(await request.arrayBuffer());
      if (offset + chunk.byteLength > upload.length) return new Response('Upload exceeds reserved length', { status: 413 });
      upload.bytes.set(chunk, offset);
      upload.offset += chunk.byteLength;
      return new Response(null, {
        status: 204,
        headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': String(upload.offset), ...corsHeaders('Tus-Resumable, Upload-Offset, Content-Type', uploadOrigin) },
      });
    }

    const readyStream = url.pathname.match(/^\/test\/stream-ready\/([^/]+)$/);
    if (readyStream && request.method === 'POST') {
      const upload = directStreamUploads.get(decodeURIComponent(readyStream[1]));
      if (!upload) return Response.json({ error: 'Stream upload not found' }, { status: 404 });
      upload.ready = true;
      return Response.json({ status: 'ready' });
    }

    const errorStream = url.pathname.match(/^\/test\/stream-error\/([^/]+)$/);
    if (errorStream && request.method === 'POST') {
      const upload = directStreamUploads.get(decodeURIComponent(errorStream[1]));
      if (!upload) return Response.json({ error: 'Stream upload not found' }, { status: 404 });
      upload.error = true;
      return Response.json({ status: 'error' });
    }

    const directImageUpload = url.pathname.match(/^\/test\/cloudflare\/upload\/([^/]+)$/);
    if (directImageUpload && request.method === 'POST') {
      if (failNextImageUpload) {
        failNextImageUpload = false;
        return Response.json({ success: false, errors: [{ message: 'E2E interrupted upload' }] }, { status: 503, headers: corsHeaders() });
      }
      const id = decodeURIComponent(directImageUpload[1]);
      const draft = directImageUploads.get(id);
      if (!draft) return Response.json({ success: false, errors: [{ message: 'Upload reservation not found' }] }, { status: 404, headers: corsHeaders() });
      const form = await request.formData();
      const file = form.get('file');
      if (!(file instanceof File)) return Response.json({ success: false, errors: [{ message: 'Image file is required' }] }, { status: 400, headers: corsHeaders() });
      draft.bytes = new Uint8Array(await file.arrayBuffer());
      draft.filename = file.name;
      draft.contentType = file.type;
      draft.uploadedAt = new Date().toISOString();
      return Response.json({ success: true, result: { id } }, { headers: corsHeaders() });
    }

    if (url.pathname === '/test/rename-exercise' && request.method === 'POST') {
      const body = await request.json() as { id?: number; name?: string };
      if (!body.id || !body.name) return Response.json({ error: 'Invalid test mutation' }, { status: 400 });
      await env.DB.prepare('UPDATE exercises SET name = ? WHERE id = ?').bind(body.name, body.id).run();
      return Response.json({ status: 'renamed' });
    }

    if (url.pathname === '/test/malformed-exercise' && request.method === 'POST') {
      await env.DB.prepare(`UPDATE exercises SET tags = '[""]', modality = '' WHERE id = 9149`).run();
      return Response.json({ status: 'malformed' });
    }

    if (url.pathname === '/test/media-asset' && request.method === 'POST') {
      const body = await request.json() as { stableId?: string; provider?: 'cloudflare-images' | 'cloudflare-stream'; providerAssetId?: string; mediaType?: 'image' | 'animation' | 'video'; title?: string; description?: string; sourceNote?: string; originalFilename?: string; durationSeconds?: number; sizeBytes?: number; attachExerciseName?: string; thumbnailTimeSeconds?: number; managementStatus?: 'managed' | 'discovered'; accessPolicy?: 'private' | 'public'; lifecycleStatus?: 'active' | 'retired'; providerStatus?: string; requireSignedURLs?: boolean; deliveryUrl?: string; previewUrl?: string; providerDiscoverable?: boolean; containsSpokenInstruction?: boolean; contentFingerprint?: string; providerStableId?: string; providerManaged?: boolean };
      if (!body.stableId || !body.providerAssetId || !body.title) return Response.json({ error: 'Invalid Media Asset fixture' }, { status: 400 });
      await env.DB.prepare(`
        INSERT INTO media_assets (
          stable_id, provider, provider_asset_id, media_type, management_status,
          access_policy, lifecycle_status, title, description, source_note, original_filename, duration_seconds, size_bytes, provider_status,
          contains_spoken_instruction, provider_metadata_json, content_fingerprint
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        body.stableId,
        body.provider || 'cloudflare-images',
        body.providerAssetId,
        body.mediaType || 'image',
        body.managementStatus || 'managed',
        body.accessPolicy || 'private',
        body.lifecycleStatus || 'active',
        body.title,
        body.description || null,
        body.sourceNote || null,
        body.originalFilename || null,
        body.durationSeconds ?? null,
        body.sizeBytes ?? null,
        body.providerStatus || 'ready',
        body.containsSpokenInstruction ?? (body.provider === 'cloudflare-stream') ? 1 : 0,
        JSON.stringify((body.provider || 'cloudflare-images') === 'cloudflare-stream'
          ? {
              requireSignedURLs: body.requireSignedURLs ?? true,
              previewUrl: body.previewUrl || `https://customer-e2e.cloudflarestream.com/${body.providerAssetId}/watch`,
            }
          : {
              requireSignedURLs: body.requireSignedURLs ?? true,
              deliveryUrl: body.deliveryUrl || `https://imagedelivery.net/e2e-account-hash/${body.providerAssetId}/coach-preview`,
            }),
        body.contentFingerprint || null,
      ).run();
      if (body.providerDiscoverable && (body.provider || 'cloudflare-images') === 'cloudflare-images') {
        directImageUploads.set(body.providerAssetId, {
          id: body.providerAssetId,
          expiry: new Date(Date.now() + 60_000).toISOString(),
          metadata: {
            coachOsStableId: body.providerStableId ?? body.stableId,
            managed: body.providerManaged ?? true,
          },
          requireSignedURLs: body.requireSignedURLs ?? true,
          bytes: fakePng(1200, 900, 512),
          filename: `${body.providerAssetId}.png`,
          contentType: 'image/png',
          uploadedAt: new Date().toISOString(),
        });
      } else if (body.providerDiscoverable) {
        const length = 512;
        directStreamUploads.set(body.providerAssetId, {
          id: body.providerAssetId,
          length,
          offset: length,
          metadata: {
            requiresignedurls: 'true',
            coachOsStableId: body.providerStableId ?? body.stableId,
            coachOsExpectedDurationSeconds: String(body.durationSeconds ?? 30),
          },
          bytes: new Uint8Array(length),
          ready: true,
          error: false,
          uploadedAt: new Date().toISOString(),
        });
      }
      if (body.attachExerciseName) {
        await env.DB.prepare(`
          UPDATE exercise_media_details
          SET media_asset_id = NULL, updated_at = unixepoch()
          WHERE exercise_media_id = (
            SELECT exercise_media.id
            FROM exercise_media
            JOIN exercises ON exercises.id = exercise_media.exercise_id
            WHERE exercises.name = ?
            ORDER BY exercise_media.is_primary DESC, exercise_media.display_order
            LIMIT 1
          )
        `).bind(body.attachExerciseName).run();
        await env.DB.prepare(`
          UPDATE exercise_media
          SET url = ?, media_type = ?
          WHERE id = (
            SELECT exercise_media.id
            FROM exercise_media
            JOIN exercises ON exercises.id = exercise_media.exercise_id
            WHERE exercises.name = ?
            ORDER BY exercise_media.is_primary DESC, exercise_media.display_order
            LIMIT 1
          )
        `).bind(`urn:${body.stableId}`, body.mediaType || 'image', body.attachExerciseName).run();
        await env.DB.prepare(`
          UPDATE exercise_media_details
          SET media_asset_id = (SELECT id FROM media_assets WHERE stable_id = ?),
              thumbnail_time_seconds = ?
          WHERE exercise_media_id = (
            SELECT exercise_media.id
            FROM exercise_media
            JOIN exercises ON exercises.id = exercise_media.exercise_id
            WHERE exercises.name = ?
            ORDER BY exercise_media.is_primary DESC, exercise_media.display_order
            LIMIT 1
          )
        `).bind(body.stableId, body.thumbnailTimeSeconds ?? null, body.attachExerciseName).run();
        await env.DB.prepare('UPDATE media_assets SET ever_published_at = COALESCE(ever_published_at, unixepoch()) WHERE stable_id = ?').bind(body.stableId).run();
      }
      return Response.json({ status: 'created' });
    }

    if (url.pathname === '/test/cloudflare/accounts/e2e-account/images/v2' && request.method === 'GET') {
      const uploadedImages = [...directImageUploads.values()].filter((image) => image.bytes).map((image) => ({
        id: image.id,
        filename: image.filename,
        uploaded: image.uploadedAt,
        requireSignedURLs: image.requireSignedURLs,
        meta: image.metadata,
        variants: [`https://imagedelivery.net/e2e-account-hash/${image.id}/coach-preview`],
      }));
      return Response.json({
        success: true,
        result: {
          images: [
            { id: 'image-coach-squat', filename: 'coach-squat.png', uploaded: '2026-07-01T12:00:00Z', requireSignedURLs: true, meta: {}, variants: ['https://imagedelivery.net/e2e-account-hash/image-coach-squat/coach-preview'] },
            { id: 'image-site-logo', filename: 'site-logo.png', uploaded: '2026-06-01T12:00:00Z', requireSignedURLs: false, meta: {}, variants: ['https://imagedelivery.net/e2e-account-hash/image-site-logo/coach-preview'] },
            ...uploadedImages,
          ],
        },
      });
    }

    const imageBlob = url.pathname.match(/^\/test\/cloudflare\/accounts\/e2e-account\/images\/v1\/([^/]+)\/blob$/);
    if (imageBlob && request.method === 'GET') {
      // The production account refuses the original-bytes download outright.
      // A double that served it is how upload and import verification shipped
      // depending on it, passing here and failing every real upload (#332).
      return Response.json({ success: false, errors: [{ message: 'Authentication error' }] }, { status: 403 });
    }

    const imageDetails = url.pathname.match(/^\/test\/cloudflare\/accounts\/e2e-account\/images\/v1\/([^/]+)$/);
    if (imageDetails && request.method === 'PATCH') {
      const providerAssetId = decodeURIComponent(imageDetails[1]);
      const uploaded = directImageUploads.get(providerAssetId);
      if (!uploaded && !fixedImageAccess.has(providerAssetId)) return Response.json({ success: false, errors: [{ message: 'Image not found' }] }, { status: 404 });
      const body = await request.json() as { requireSignedURLs?: boolean };
      if (typeof body.requireSignedURLs !== 'boolean') return Response.json({ success: false, errors: [{ message: 'Access policy is required' }] }, { status: 400 });
      // Rotation follows a *change* of access policy, not every write: setting
      // the value it already has leaves the id alone.
      const previousAccess = uploaded ? uploaded.requireSignedURLs : fixedImageAccess.get(providerAssetId);
      const accessChanged = previousAccess !== body.requireSignedURLs;
      if (uploaded) uploaded.requireSignedURLs = body.requireSignedURLs;
      else fixedImageAccess.set(providerAssetId, body.requireSignedURLs);
      // Cloudflare rotates the image id when the access policy changes, so every
      // delivery URL built from the old id stops resolving. Modelled here
      // because a double that keeps the id is how that shipped unnoticed and
      // took every adopted image offline in production.
      const rotatedId = accessChanged ? rotateImageId(providerAssetId) : providerAssetId;
      if (uploaded) directImageUploads.set(rotatedId, { ...uploaded, id: rotatedId });
      fixedImageAccess.set(rotatedId, body.requireSignedURLs);
      return Response.json({
        success: true,
        result: {
          id: rotatedId,
          requireSignedURLs: body.requireSignedURLs,
          variants: [`https://imagedelivery.net/e2e-account-hash/${rotatedId}/public`],
        },
      });
    }
    if (imageDetails && request.method === 'GET') {
      const providerAssetId = decodeURIComponent(imageDetails[1]);
      if (blockImageInspectionId === providerAssetId) {
        blockImageInspectionId = null;
        imageInspectionBlocked = true;
        await waitUntil(() => releaseBlockedImageInspection);
        imageInspectionBlocked = false;
        releaseBlockedImageInspection = false;
      }
      if (failNextImageInspection && (!failNextImageInspection.providerAssetId || failNextImageInspection.providerAssetId === providerAssetId)) {
        const failure = failNextImageInspection;
        failNextImageInspection = null;
        return Response.json(
          { success: false, errors: [{ message: 'E2E image inspection unavailable' }] },
          { status: failure.status },
        );
      }
      const uploaded = directImageUploads.get(providerAssetId);
      if (!uploaded && !fixedImageAccess.has(providerAssetId)) return Response.json({ success: false, errors: [{ message: 'Image not found' }] }, { status: 404 });
      return Response.json({
        success: true,
        result: {
          id: providerAssetId,
          filename: uploaded?.filename || (providerAssetId === 'image-coach-squat' ? 'coach-squat.png' : 'site-logo.png'),
          uploaded: uploaded?.uploadedAt || '2026-07-01T12:00:00Z',
          requireSignedURLs: uploaded?.requireSignedURLs ?? fixedImageAccess.get(providerAssetId),
          ...(uploaded && !uploaded.bytes ? { draft: true } : {}),
          meta: uploaded?.metadata || {},
          variants: [`https://imagedelivery.net/e2e-account-hash/${providerAssetId}/coach-preview`],
        },
      });
    }
    if (imageDetails && request.method === 'DELETE') {
      const providerAssetId = decodeURIComponent(imageDetails[1]);
      if (!directImageUploads.delete(providerAssetId) && !fixedImageAccess.delete(providerAssetId)) return Response.json({ success: false, errors: [{ message: 'Image not found' }] }, { status: 404 });
      return Response.json({ success: true, result: null });
    }

    if (url.pathname === '/test/cloudflare/accounts/e2e-account/stream' && request.method === 'GET') {
      const uploadedStreams = [...directStreamUploads.values()].map((upload) => ({
        uid: upload.id,
        uploaded: upload.uploadedAt,
        modified: new Date().toISOString(),
        duration: Number(upload.metadata.coachOsExpectedDurationSeconds || upload.metadata.legacybrandExpectedDurationSeconds) || 30,
        input: { width: 1080, height: 1920 },
        size: upload.length,
        meta: upload.metadata,
        status: { state: upload.ready && upload.offset === upload.length ? 'ready' : 'inprogress' },
        readyToStream: upload.ready && upload.offset === upload.length,
        requireSignedURLs: Object.hasOwn(upload.metadata, 'requiresignedurls'),
      }));
      return Response.json({
        success: true,
        result: [
          { uid: 'video-coach-row', uploaded: '2026-07-02T12:00:00Z', modified: '2026-07-02T12:05:00Z', duration: 42.5, input: { width: 1920, height: 1080 }, size: 4190963, meta: { name: 'coach-row.mp4' }, status: { state: 'ready' }, readyToStream: true, requireSignedURLs: false },
          { uid: 'video-home-hero', uploaded: '2026-06-02T12:00:00Z', duration: 10, input: { width: 1280, height: 720 }, size: 2000000, meta: { name: 'home-hero.mp4' }, status: { state: 'ready' }, readyToStream: true, requireSignedURLs: false },
          ...uploadedStreams,
        ],
      });
    }

    const generateCaption = url.pathname.match(/^\/test\/cloudflare\/accounts\/e2e-account\/stream\/([^/]+)\/captions\/([^/]+)\/generate$/);
    if (generateCaption && request.method === 'POST') {
      const providerAssetId = decodeURIComponent(generateCaption[1]);
      const language = decodeURIComponent(generateCaption[2]);
      if (failCaptionGenerationIds.delete(providerAssetId)) {
        return Response.json({ success: false, errors: [{ message: 'E2E caption generation failed' }] }, { status: 422 });
      }
      if (indeterminateCaptionGenerationIds.delete(providerAssetId)) {
        return Response.json({ success: false, errors: [{ message: 'E2E caption generation outcome is unknown' }] }, { status: 503 });
      }
      if (acceptedIndeterminateCaptionGenerationIds.delete(providerAssetId)) {
        const track = { language, label: language === 'en' ? 'English' : language, generated: true, status: 'inprogress' as const, vtt: '' };
        const tracks = streamCaptions.get(providerAssetId) || new Map();
        tracks.set(language, track);
        streamCaptions.set(providerAssetId, tracks);
        return Response.json({ success: false, errors: [{ message: 'E2E accepted caption response was lost' }] }, { status: 503 });
      }
      if (!directStreamUploads.has(providerAssetId)) return Response.json({ success: false, errors: [{ message: 'Video not found' }] }, { status: 404 });
      const track = { language, label: language === 'en' ? 'English' : language, generated: true, status: 'inprogress' as const, vtt: '' };
      const tracks = streamCaptions.get(providerAssetId) || new Map();
      tracks.set(language, track);
      streamCaptions.set(providerAssetId, tracks);
      return Response.json({ success: true, result: track });
    }

    const captionVtt = url.pathname.match(/^\/test\/cloudflare\/accounts\/e2e-account\/stream\/([^/]+)\/captions\/([^/]+)\/vtt$/);
    if (captionVtt && request.method === 'GET') {
      const track = streamCaptions.get(decodeURIComponent(captionVtt[1]))?.get(decodeURIComponent(captionVtt[2]));
      if (!track) return Response.json({ success: false, errors: [{ message: 'Caption not found' }] }, { status: 404 });
      return new Response(track.vtt, { headers: { 'Content-Type': 'text/vtt' } });
    }

    const captionTrack = url.pathname.match(/^\/test\/cloudflare\/accounts\/e2e-account\/stream\/([^/]+)\/captions\/([^/]+)$/);
    if (captionTrack && request.method === 'PUT') {
      const providerAssetId = decodeURIComponent(captionTrack[1]);
      const language = decodeURIComponent(captionTrack[2]);
      if (!directStreamUploads.has(providerAssetId)) return Response.json({ success: false, errors: [{ message: 'Video not found' }] }, { status: 404 });
      const form = await request.formData();
      const file = form.get('file');
      if (!(file instanceof File)) return Response.json({ success: false, errors: [{ message: 'WebVTT file is required' }] }, { status: 400 });
      const track = { language, label: language === 'en' ? 'English' : language, generated: false, status: 'ready' as const, vtt: await file.text() };
      const tracks = streamCaptions.get(providerAssetId) || new Map();
      tracks.set(language, track);
      streamCaptions.set(providerAssetId, tracks);
      return Response.json({ success: true, result: track });
    }
    if (captionTrack && request.method === 'DELETE') {
      streamCaptions.get(decodeURIComponent(captionTrack[1]))?.delete(decodeURIComponent(captionTrack[2]));
      return Response.json({ success: true, result: null });
    }

    const listCaptions = url.pathname.match(/^\/test\/cloudflare\/accounts\/e2e-account\/stream\/([^/]+)\/captions$/);
    if (listCaptions && request.method === 'GET') {
      return Response.json({ success: true, result: [...(streamCaptions.get(decodeURIComponent(listCaptions[1]))?.values() || [])] });
    }

    const streamDetails = url.pathname.match(/^\/test\/cloudflare\/accounts\/e2e-account\/stream\/([^/]+)$/);
    if (streamDetails && request.method === 'POST') {
      const providerAssetId = decodeURIComponent(streamDetails[1]);
      const upload = directStreamUploads.get(providerAssetId);
      if (!upload && !fixedStreamAccess.has(providerAssetId)) return Response.json({ success: false, errors: [{ message: 'Video not found' }] }, { status: 404 });
      const body = await request.json() as { requireSignedURLs?: boolean };
      if (typeof body.requireSignedURLs !== 'boolean') return Response.json({ success: false, errors: [{ message: 'Access policy is required' }] }, { status: 400 });
      if (upload) body.requireSignedURLs ? upload.metadata.requiresignedurls = '' : delete upload.metadata.requiresignedurls;
      else fixedStreamAccess.set(providerAssetId, body.requireSignedURLs);
      return Response.json({ success: true, result: { uid: providerAssetId, requireSignedURLs: body.requireSignedURLs } });
    }
    if (streamDetails && request.method === 'GET') {
      if (blockNextStreamInspection) {
        blockNextStreamInspection = false;
        streamInspectionBlocked = true;
        await waitUntil(() => releaseBlockedStreamInspection);
        streamInspectionBlocked = false;
        releaseBlockedStreamInspection = false;
        return Response.json({ success: false, errors: [{ message: 'E2E delayed Stream timeout' }] }, { status: 503 });
      }
      if (failNextStreamInspection) {
        failNextStreamInspection = false;
        return Response.json({ success: false, errors: [{ message: 'E2E Stream inspection unavailable' }] }, { status: 503 });
      }
      const upload = directStreamUploads.get(decodeURIComponent(streamDetails[1]));
      const providerAssetId = decodeURIComponent(streamDetails[1]);
      if (!upload && !fixedStreamAccess.has(providerAssetId)) return Response.json({ success: false, errors: [{ message: 'Video not found' }] }, { status: 404 });
      if (!upload) return Response.json({
        success: true,
        result: {
          uid: providerAssetId,
          uploaded: '2026-07-02T12:00:00Z',
          modified: '2026-07-02T12:05:00Z',
          duration: providerAssetId === 'video-coach-row' ? 42.5 : 10,
          size: providerAssetId === 'video-coach-row' ? 4190963 : 2000000,
          input: { width: 1920, height: 1080 },
          meta: { name: providerAssetId === 'video-coach-row' ? 'coach-row.mp4' : 'home-hero.mp4' },
          preview: `https://customer-e2e.cloudflarestream.com/${providerAssetId}/watch`,
          thumbnail: `https://customer-e2e.cloudflarestream.com/${providerAssetId}/thumbnails/thumbnail.jpg`,
          requireSignedURLs: fixedStreamAccess.get(providerAssetId),
          readyToStream: true,
          status: { state: 'ready', pctComplete: '100' },
        },
      });
      const complete = upload.offset === upload.length;
      const ready = complete && upload.ready;
      const omitFacts = omitNextStreamFacts;
      omitNextStreamFacts = false;
      return Response.json({
        success: true,
        result: {
          uid: upload.id,
          uploaded: upload.uploadedAt,
          modified: new Date().toISOString(),
          ...(omitFacts ? {} : {
            duration: Number(upload.metadata.coachOsExpectedDurationSeconds || upload.metadata.legacybrandExpectedDurationSeconds) || 30,
            size: upload.length,
          }),
          input: { width: 1080, height: 1920 },
          meta: upload.metadata,
          preview: `https://customer-e2e.cloudflarestream.com/${upload.id}/watch`,
          thumbnail: `https://customer-e2e.cloudflarestream.com/${upload.id}/thumbnails/thumbnail.jpg`,
          requireSignedURLs: Object.hasOwn(upload.metadata, 'requiresignedurls'),
          // Stream applies a `scheduleddeletion` upload metadata key as the video's deletion time.
          scheduledDeletion: upload.metadata.scheduleddeletion || null,
          readyToStream: ready,
          status: upload.error
            ? { state: 'error', pctComplete: '50', errorReasonCode: 'ERR_MALFORMED_VIDEO', errorReasonText: 'The video was malformed' }
            : ready
            ? { state: 'ready', pctComplete: '100' }
            : { state: complete ? 'inprogress' : 'pendingupload', pctComplete: complete ? '50' : String(upload.offset / upload.length * 10), step: complete ? 'encoding' : 'uploading' },
        },
      });
    }
    if (streamDetails && request.method === 'DELETE') {
      const providerAssetId = decodeURIComponent(streamDetails[1]);
      const deleted = directStreamUploads.delete(providerAssetId) || fixedStreamAccess.delete(providerAssetId);
      if (!deleted) return Response.json({ success: false, errors: [{ message: 'Video not found' }] }, { status: 404 });
      streamCaptions.delete(providerAssetId);
      return Response.json({ success: true, result: null });
    }

    const streamToken = url.pathname.match(/^\/test\/cloudflare\/accounts\/e2e-account\/stream\/([^/]+)\/token$/);
    if (streamToken && request.method === 'POST') {
      const body = await request.json() as { exp?: number; downloadable?: boolean };
      if (body.downloadable !== false || typeof body.exp !== 'number') return Response.json({ success: false, errors: [{ message: 'View-only token required' }] }, { status: 400 });
      return Response.json({ success: true, result: { token: `e2e-signed-token-${decodeURIComponent(streamToken[1])}` } });
    }

    if (url.pathname === '/test/client-plan' && request.method === 'GET') {
      const email = url.searchParams.get('email') || 'coach@example.com';
      const row = await readWhileLocked(() => env.DB.prepare('SELECT data FROM client_plans WHERE email = ?').bind(email).first<{ data: string }>());
      return Response.json({ data: row?.data || null });
    }

    if (url.pathname === '/test/client-exercise' && request.method === 'POST') {
      const body = await request.json() as { email?: string; exerciseName?: string };
      if (!body.email || !body.exerciseName) return Response.json({ error: 'Invalid Client Exercise fixture' }, { status: 400 });
      await env.DB.prepare(`INSERT OR IGNORE INTO clients (email, name, status) VALUES (?, ?, 'active')`)
        .bind(body.email, body.email.split('@')[0]).run();
      await env.DB.prepare(`
        INSERT OR IGNORE INTO client_exercises (client_email, exercise_id)
        SELECT ?, id FROM exercises WHERE name = ?
      `).bind(body.email, body.exerciseName).run();
      return Response.json({ status: 'assigned' });
    }

    if (url.pathname === '/test/fail-next-publication' && request.method === 'POST') {
      await env.DB.prepare(`
        CREATE TRIGGER IF NOT EXISTS e2e_fail_publication_alias
        BEFORE INSERT ON exercise_aliases
        WHEN NEW.alias = 'E2E Split Squat Published'
        BEGIN SELECT RAISE(ABORT, 'E2E publication failure'); END
      `).run();
      return Response.json({ status: 'armed' });
    }

    if (url.pathname === '/test/retire-media-during-publication' && request.method === 'POST') {
      // Simulates a Media Asset retired at the moment its exercise_media row is
      // written. Adopting a legacy raw-URL demo migrates the existing row in
      // place, so the write is an UPDATE rather than an INSERT — both are armed
      // so the injected retirement lands whichever path publication takes.
      await env.DB.prepare(`
        CREATE TRIGGER IF NOT EXISTS e2e_retire_media_during_publication
        AFTER INSERT ON exercise_media
        WHEN NEW.url = 'urn:media-asset:e2e-atomic-readiness-race'
        BEGIN
          UPDATE media_assets
          SET lifecycle_status = 'retired'
          WHERE stable_id = 'media-asset:e2e-atomic-readiness-race';
        END
      `).run();
      await env.DB.prepare(`
        CREATE TRIGGER IF NOT EXISTS e2e_retire_media_during_publication_update
        AFTER UPDATE ON exercise_media
        WHEN NEW.url = 'urn:media-asset:e2e-atomic-readiness-race'
        BEGIN
          UPDATE media_assets
          SET lifecycle_status = 'retired'
          WHERE stable_id = 'media-asset:e2e-atomic-readiness-race';
        END
      `).run();
      return Response.json({ status: 'armed' });
    }

    const forwardedRoutes = new Set([
      '/api/admin/library/snapshot',
      '/api/admin/library/publish',
      '/api/admin/library/publications',
      '/api/admin/instruction-vocabulary/snapshot',
      '/api/admin/instruction-vocabulary/publish',
      '/api/admin/instruction-vocabulary/publications',
      '/api/admin/media/catalogue',
      '/api/admin/media/contract-readiness',
      '/api/admin/media/reconciliations',
      '/api/admin/media/reuse-candidates',
      '/api/admin/client-plan',
      '/api/admin/client-dashboard',
      '/api/admin/appointments',
      '/api/admin/live-sessions',
      '/api/admin/communication',
      '/api/admin/reminders',
      '/api/admin/habits',
      '/api/admin/runs',
      '/api/admin/save-plan',
    ]);
    if (url.pathname === '/api/media/stream/webhook') {
      const target = new URL(url.pathname, env.E2E_MAIN_APP_URL);
      const headers = new Headers(request.headers);
      headers.set('Origin', target.origin);
      return fetch(target, { method: request.method, headers, body: request.body });
    }
    if (!forwardedRoutes.has(url.pathname)
      && !url.pathname.startsWith('/api/admin/media/imports')
      && !url.pathname.startsWith('/api/admin/media/images/')
      && !url.pathname.startsWith('/api/admin/media/stream/')
      && !url.pathname.startsWith('/api/admin/media/captions/')
      && !url.pathname.startsWith('/api/admin/media/migrations/')
      && !url.pathname.startsWith('/api/admin/media/adoption')
      && !url.pathname.startsWith('/api/admin/media/reservations/')
      && !url.pathname.startsWith('/api/admin/media/assets/')
      // Message attachments (#278, #287): the collection routes and every per-message route.
      && !url.pathname.startsWith('/api/admin/communication/')) {
      return new Response('Not found', { status: 404 });
    }

    const serviceId = request.headers.get('CF-Access-Client-Id');
    const serviceSecret = request.headers.get('CF-Access-Client-Secret');

    if (serviceId !== serviceIdentity.id || serviceSecret !== serviceIdentity.secret) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (url.pathname === '/api/admin/library/snapshot' && failNextSnapshot) {
      failNextSnapshot = false;
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const target = new URL(url.pathname, env.E2E_MAIN_APP_URL);
    target.search = url.search;
    // Astro 7's CSRF origin check rejects form-like or content-type-less
    // requests without a matching Origin; state it explicitly on the forward.
    const forwardHeaders = new Headers(request.headers);
    forwardHeaders.set('Origin', target.origin);
    return fetch(target, {
      method: request.method,
      headers: forwardHeaders,
      body: request.method === 'GET' ? undefined : request.body,
    });
  },
};

function fakePng(width: number, height: number, size: number) {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

/**
 * Production Cloudflare Images refuses a custom id on a private image (issue
 * #326), so the fake refuses it too: an upload or import that sends one fails
 * here as it does in production.
 */
function refuseCustomIdPrivateImage(form: FormData) {
  if (!form.get('id') || form.get('requireSignedURLs') !== 'true') return null;
  return Response.json({
    success: false,
    errors: [{ message: 'The image contains a custom ID and cannot be set to private. To make the image private, delete and upload the image again using a regular ID.' }],
  }, { status: 400 });
}

function parseObject(value: string) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseTusMetadata(value: string) {
  return Object.fromEntries(value.split(',').filter(Boolean).map((entry) => {
    const [key, encoded = ''] = entry.split(' ', 2);
    return [key, encoded ? atob(encoded) : ''];
  }));
}

function corsHeaders(allowHeaders = 'Content-Type', origin?: string | null) {
  return {
    'Access-Control-Allow-Origin': origin === 'http://127.0.0.1:4323' ? origin : 'http://127.0.0.1:4322',
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'POST, HEAD, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': allowHeaders,
    'Access-Control-Expose-Headers': 'Upload-Offset, Upload-Length, Tus-Resumable',
  };
}

async function waitUntil(predicate: () => boolean) {
  while (!predicate()) await new Promise((resolve) => setTimeout(resolve, 5));
}

/**
 * Cloudflare Images issues a fresh id when an image's access policy changes.
 * Real ids end `00` before rotation and `01` after; this mirrors that shape so
 * a caller that assumes the id is stable fails here rather than in production.
 */
function rotateImageId(providerAssetId: string) {
  return providerAssetId.endsWith('00') ? `${providerAssetId.slice(0, -2)}01` : `${providerAssetId}-rotated`;
}
