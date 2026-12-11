import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

const endpoint = 'http://127.0.0.1:4321/api/admin/media/assets/previews';
const headers = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const image = { stableId: 'media-asset:e2e-batch-image', timeSeconds: null };
const video = { stableId: 'media-asset:e2e-batch-video', timeSeconds: 2 };

test('batch preview authorization and strict bounds protect signing', async ({ request }) => {
  const data = { requests: [image] };
  expect((await request.post(endpoint, { data })).status()).toBe(401);
  expect((await request.post('http://127.0.0.1:4323/api/admin/media/assets/previews', { data })).status()).toBe(403);
  for (const requests of [[], Array(25).fill(image), [{ ...image, timeSeconds: -1 }], [{ stableId: '', timeSeconds: null }]]) {
    const response = await request.post(endpoint, { headers, data: { requests } });
    expect(response.status()).toBe(400);
    expect(response.headers()['cache-control']).toContain('no-store');
  }
});

test('Coach batch proxy signs mixed assets and isolates missing or invalid items', async ({ request }) => {
  for (const asset of [
    { stableId: image.stableId, providerAssetId: 'e2e-batch-image', title: 'Batch image' },
    { stableId: video.stableId, providerAssetId: 'e2e-batch-video', title: 'Batch video', provider: 'cloudflare-stream', mediaType: 'video', durationSeconds: 10 },
  ]) {
    expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: asset })).status()).toBe(200);
  }
  const response = await request.post('/api/media-assets/previews', {
    headers: { Origin: 'http://127.0.0.1:4322' },
    data: { requests: [image, video, { stableId: 'media-asset:missing-batch', timeSeconds: null }, { ...video, timeSeconds: 11 }, image] },
  });
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toContain('no-store');
  const { results } = await response.json();
  expect(results).toHaveLength(5);
  expect(results[0].preview.url).toContain('/cdn-cgi/imagedelivery/');
  expect(results[0].preview.url).toContain('sig=');
  expect(results[1].preview.url).toContain('/thumbnails/thumbnail.jpg');
  expect(results[1].preview.expiresAt).toBeGreaterThan(Date.now() / 1000);
  expect(results[2].status).toBe(404);
  expect(results[3].status).toBe(400);
  expect(results[4]).toEqual(results[0]);
});
