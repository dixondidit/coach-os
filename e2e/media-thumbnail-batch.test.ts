import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MEDIA_PREVIEW_BATCH_LIMIT,
  mediaPreviewBatchSchema,
  signMediaPreviewBatch,
} from '../src/lib/mediaPreviewBatch';
import { MediaWorkflowError } from '../src/lib/mediaImageWorkflow';
import { proxyMediaManagement } from '../tools/coach-os/src/lib/mediaManagementProxy';

test('thumbnail batch validation rejects malformed items and more than the raw request cap', () => {
  for (const input of [
    {},
    { requests: [] },
    { requests: [{ stableId: '', timeSeconds: null }] },
    { requests: [{ stableId: 'asset', timeSeconds: -1 }] },
    { requests: [{ stableId: 'asset', timeSeconds: Number.POSITIVE_INFINITY }] },
    { requests: Array.from({ length: MEDIA_PREVIEW_BATCH_LIMIT + 1 }, (_, index) => ({ stableId: `asset-${index}`, timeSeconds: null })) },
  ]) {
    assert.equal(mediaPreviewBatchSchema.safeParse(input).success, false);
  }
});

test('thumbnail batches deduplicate signing but return an ordered result for every request', async () => {
  const calls: string[] = [];
  const requests = [
    { stableId: 'media-asset:image', timeSeconds: null },
    { stableId: 'media-asset:video', timeSeconds: 3.5 },
    { stableId: 'media-asset:image', timeSeconds: null },
  ];
  const results = await signMediaPreviewBatch(requests, async (request) => {
    calls.push(`${request.stableId}:${request.timeSeconds}`);
    return { url: `https://preview.example/${calls.length}`, expiresAt: 1000 };
  });

  assert.deepEqual(calls, ['media-asset:image:null', 'media-asset:video:3.5']);
  assert.deepEqual(results.map((result) => result.stableId), requests.map((request) => request.stableId));
  assert.equal(results[0].preview?.url, results[2].preview?.url);
});

test('thumbnail batch keeps an item failure isolated and caps concurrent signing', async () => {
  let active = 0;
  let peak = 0;
  const results = await signMediaPreviewBatch(
    Array.from({ length: 9 }, (_, index) => ({ stableId: `media-asset:${index}`, timeSeconds: null })),
    async (request) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      if (request.stableId === 'media-asset:4') throw new MediaWorkflowError(404, 'Managed Media Asset not found');
      return { url: `https://preview.example/${request.stableId}`, expiresAt: 1000 };
    },
    3,
  );

  assert.ok(peak <= 3, `signed ${peak} previews at once`);
  assert.deepEqual(results[4], {
    stableId: 'media-asset:4', timeSeconds: null, error: 'Managed Media Asset not found', status: 404,
  });
  assert.equal(results.filter((result) => result.preview).length, 8);
});

test('Coach OS proxy sets private no-store for normal and early-error thumbnail responses', async () => {
  const originalFetch = globalThis.fetch;
  const originalApiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  try {
    delete process.env.COACH_OS_LIBRARY_API_URL;
    const unconfigured = await proxyMediaManagement(
      new Request('https://coach.example.test/api/media-assets/previews', { method: 'POST' }),
      '/api/admin/media/assets/previews',
    );
    assert.equal(unconfigured.status, 503);
    assert.equal(unconfigured.headers.get('Cache-Control'), 'private, no-store');

    process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.example.test';
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), 'https://worker.example.test/api/admin/media/assets/previews');
      assert.equal(new Headers(init?.headers).get('Origin'), 'https://worker.example.test');
      return Response.json({ results: [] }, { headers: { 'Cache-Control': 'public, max-age=3600' } });
    };
    const response = await proxyMediaManagement(
      new Request('https://coach.example.test/api/media-assets/previews', { method: 'POST', body: JSON.stringify({ requests: [] }) }),
      '/api/admin/media/assets/previews',
    );
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiUrl === undefined) delete process.env.COACH_OS_LIBRARY_API_URL;
    else process.env.COACH_OS_LIBRARY_API_URL = originalApiUrl;
  }
});
