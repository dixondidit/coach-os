import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudflareImagesManagementAdapter, STILL_WINDOW_SECONDS, signCloudflareImageStill, stillExpiresAt, stillTransformUrl } from '../src/lib/cloudflareImagesManagement';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { CloudflareImagesDiscoveryAdapter } from '../src/lib/mediaProviders';

test('Cloudflare Images discovery does not download every image in a large catalogue', async () => {
  const imageCount = 274;
  const requests: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.includes('/accounts/e2e-account/images/v2?')) {
      return Response.json({
        success: true,
        result: {
          images: Array.from({ length: imageCount }, (_, index) => ({
            id: `image-${index}`,
            filename: `exercise-${index}.gif`,
            uploaded: '2026-07-15T10:00:00Z',
            requireSignedURLs: true,
            variants: [`https://imagedelivery.net/account-hash/image-${index}/public`],
          })),
        },
      });
    }
    if (url.endsWith('/blob')) return new Response(fakePng(640, 480, 1024));
    throw new Error(`Unexpected request: ${url}`);
  };
  const adapter = new CloudflareImagesDiscoveryAdapter({
    accountId: 'e2e-account',
    apiToken: 'images-read-token',
    fetch: request,
  });

  const assets = await adapter.discover();

  assert.equal(assets.length, imageCount);
  assert.equal(requests.length, 1);
  assert.deepEqual(assets[0], {
    provider: 'cloudflare-images',
    providerAssetId: 'image-0',
    mediaType: 'animation',
    filename: 'exercise-0.gif',
    width: null,
    height: null,
    durationSeconds: null,
    sizeBytes: null,
    createdAt: '2026-07-15T10:00:00Z',
    modifiedAt: null,
    processingState: 'ready',
    accessState: 'signed',
    metadata: { variants: ['https://imagedelivery.net/account-hash/image-0/public'] },
  });
});

test('Cloudflare Images adapter creates a private direct upload, inspects it from details alone, and signs a fixed preview', async () => {
  const requests: Array<{ url: string; method: string; form?: Record<string, string> }> = [];
  const request: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.endsWith('/accounts/e2e-account/images/v2/direct_upload')) {
      const body = init?.body as FormData;
      const form = Object.fromEntries([...body.entries()].map(([key, value]) => [key, String(value)]));
      requests.push({ url, method, form });
      return Response.json({ success: true, result: { id: 'coach-os-asset', uploadURL: 'https://upload.imagedelivery.net/one-time' } });
    }
    if (url.endsWith('/accounts/e2e-account/images/v1/coach-os-asset')) {
      requests.push({ url, method });
      return Response.json({
        success: true,
        result: {
          id: 'coach-os-asset',
          filename: 'squat.png',
          uploaded: '2026-07-13T17:01:00Z',
          requireSignedURLs: true,
          meta: { coachOsStableId: 'media-asset:test', managed: true },
          variants: ['https://imagedelivery.net/account-hash/coach-os-asset/coach-preview'],
        },
      });
    }
    if (url.endsWith('/blob')) {
      requests.push({ url, method });
      // What this account answers (#332).
      return Response.json({ success: false, errors: [{ message: 'Authentication error' }] }, { status: 403 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'images-write-token',
    signingKey: 'test-signing-key',
    fetch: request,
  });

  const upload = await adapter.createDirectUpload({
    expiresAt: '2026-07-13T17:30:00.000Z',
    metadata: { coachOsStableId: 'media-asset:test', managed: true },
  });
  assert.deepEqual(upload, {
    providerAssetId: 'coach-os-asset',
    uploadUrl: 'https://upload.imagedelivery.net/one-time',
  });
  assert.deepEqual(requests[0], {
    url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/images/v2/direct_upload',
    method: 'POST',
    // No `id`: Cloudflare refuses to make a custom-id image private (#326).
    form: {
      expiry: '2026-07-13T17:30:00.000Z',
      metadata: '{"coachOsStableId":"media-asset:test","managed":true}',
      requireSignedURLs: 'true',
    },
  });

  const verified = await adapter.inspectDetails('coach-os-asset');
  assert.deepEqual(verified, {
    providerAssetId: 'coach-os-asset',
    filename: 'squat.png',
    uploadedAt: '2026-07-13T17:01:00Z',
    requireSignedUrls: true,
    draft: false,
    metadata: { coachOsStableId: 'media-asset:test', managed: true },
    deliveryUrl: 'https://imagedelivery.net/account-hash/coach-os-asset/coach-preview',
  });
  assert.equal(requests.some((entry) => entry.url.endsWith('/blob')), false, 'verification must not download the original bytes');
  assert.equal(requests.length, 2);

  assert.deepEqual(await adapter.signPreview(verified.deliveryUrl, 1783972800), {
    url: 'https://imagedelivery.net/account-hash/coach-os-asset/coach-preview?exp=1783972800&sig=292bff6122be18258d8c3a330986ff3202b2c1314b281a0ce1627a3fba20e430',
    expiresAt: 1783972800,
  });
});

test('Cloudflare Images adapter imports a remote image privately and takes the id Cloudflare assigns', async () => {
  const forms: Array<Record<string, string>> = [];
  const request: typeof fetch = async (input, init) => {
    const url = String(input);
    assert.equal(url, 'https://api.cloudflare.com/client/v4/accounts/e2e-account/images/v1');
    assert.equal(init?.method, 'POST');
    const body = init?.body as FormData;
    forms.push(Object.fromEntries([...body.entries()].map(([key, value]) => [key, String(value)])));
    return Response.json({ success: true, result: { id: 'cloudflare-assigned-id', requireSignedURLs: true } });
  };
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'images-write-token',
    signingKey: 'test-signing-key',
    fetch: request,
  });

  const imported = await adapter.importFromUrl({
    sourceUrl: 'https://cdn.example.com/exercises/split-squat.png',
    metadata: { coachOsStableId: 'media-asset:test', managed: true },
  });

  assert.deepEqual(imported, { providerAssetId: 'cloudflare-assigned-id' });
  // No `id`: Cloudflare refuses to make a custom-id image private (#326).
  assert.deepEqual(forms, [{
    url: 'https://cdn.example.com/exercises/split-squat.png',
    metadata: '{"coachOsStableId":"media-asset:test","managed":true}',
    requireSignedURLs: 'true',
  }]);
});

test('byte inspection measures the original where the account permits the download', async () => {
  const png = fakePng(640, 480, 1024);
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'images-write-token',
    signingKey: 'test-signing-key',
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith('/coach-os-asset/blob')) return new Response(png, { headers: { 'Content-Type': 'application/octet-stream' } });
      return Response.json({
        success: true,
        result: {
          id: 'coach-os-asset',
          filename: 'squat.png',
          uploaded: '2026-07-13T17:01:00Z',
          requireSignedURLs: true,
          meta: { coachOsStableId: 'media-asset:test', managed: true },
          variants: ['https://imagedelivery.net/account-hash/coach-os-asset/coach-preview'],
        },
      });
    },
  });

  assert.deepEqual(await adapter.inspectWithBytes('coach-os-asset'), {
    providerAssetId: 'coach-os-asset',
    filename: 'squat.png',
    contentType: 'image/png',
    width: 640,
    height: 480,
    sizeBytes: 1024,
    uploadedAt: '2026-07-13T17:01:00Z',
    requireSignedUrls: true,
    draft: false,
    metadata: { coachOsStableId: 'media-asset:test', managed: true },
    deliveryUrl: 'https://imagedelivery.net/account-hash/coach-os-asset/coach-preview',
    contentFingerprint: 'sha256:c3171cf9abd21a59d545b36490cf3269c0e0a76ca4bd8d77c02ecb5bf3f7df75',
  });
});

test('byte inspection preserves a definitive provider rejection from a raw image response', async () => {
  const request: typeof fetch = async (input, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer images-write-token');
    if (String(input).endsWith('/blob')) {
      return Response.json({ success: false, errors: [{ message: 'Image bytes are no longer available' }] }, { status: 422 });
    }
    return Response.json({
      success: true,
      result: {
        id: 'missing-image-bytes',
        filename: 'missing.png',
        requireSignedURLs: true,
        variants: ['https://imagedelivery.net/account-hash/missing-image-bytes/coach-preview'],
      },
    });
  };
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'images-write-token',
    signingKey: 'test-signing-key',
    fetch: request,
  });

  await assert.rejects(
    adapter.inspectWithBytes('missing-image-bytes'),
    (error: unknown) => error instanceof MediaProviderRequestError
      && error.message === 'Image bytes are no longer available'
      && error.outcome === 'failed'
      && error.status === 422,
  );
});

test('Cloudflare Images adapter classifies a network failure as indeterminate', async () => {
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'images-write-token',
    signingKey: 'test-signing-key',
    fetch: async () => { throw new TypeError('connection reset'); },
  });

  await assert.rejects(
    adapter.createDirectUpload({
      expiresAt: '2026-07-13T17:30:00.000Z',
      metadata: {},
    }),
    (error: unknown) => error instanceof MediaProviderRequestError
      && error.message === 'Cloudflare Images is unavailable'
      && error.outcome === 'indeterminate'
      && error.status === undefined,
  );
});

test('Cloudflare Images adapter freshly inspects and permanently deletes an asset', async () => {
  const requests: Array<{ url: string; method: string }> = [];
  const request: typeof fetch = async (input, init) => {
    const entry = { url: String(input), method: init?.method || 'GET' };
    requests.push(entry);
    if (entry.method === 'DELETE') return Response.json({ success: true, result: null });
    return Response.json({ success: true, result: { id: 'lifecycle-image', requireSignedURLs: true, draft: false } });
  };
  const adapter = new CloudflareImagesManagementAdapter({ accountId: 'e2e-account', apiToken: 'images-write-token', signingKey: 'key', fetch: request });

  assert.deepEqual(await adapter.inspectAsset('lifecycle-image'), {
    providerAssetId: 'lifecycle-image',
    exists: true,
    private: true,
    ready: true,
    scheduledDeletionAt: null,
  });
  await adapter.deleteAsset('lifecycle-image');
  assert.deepEqual(requests, [
    { url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/images/v1/lifecycle-image', method: 'GET' },
    { url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/images/v1/lifecycle-image', method: 'DELETE' },
  ]);
});

function fakePng(width: number, height: number, size: number) {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

test('details inspection reads image details only, and survives a forbidden blob endpoint', async () => {
  const requested: string[] = [];
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'e2e-token',
    signingKey: 'e2e-signing-key',
    fetch: async (input) => {
      const url = String(input);
      requested.push(url);
      // Cloudflare returns 403 here on accounts that cannot download originals.
      if (url.endsWith('/blob')) return new Response(JSON.stringify({ success: false, errors: [{ message: 'Authentication error' }] }), { status: 403 });
      return new Response(JSON.stringify({
        success: true,
        result: {
          id: 'adopted-image',
          filename: 'alternating-hip-hinge.gif',
          uploaded: '2025-01-14T00:00:20.372Z',
          requireSignedURLs: false,
          draft: false,
          meta: { source: 'legacy' },
          variants: ['https://imagedelivery.net/account-key/adopted-image/public'],
        },
      }));
    },
  });

  const facts = await adapter.inspectDetails('adopted-image');

  assert.equal(requested.some((url) => url.endsWith('/blob')), false, 'details inspection must not download the original bytes');
  assert.equal(requested.length, 1);
  assert.deepEqual(facts, {
    providerAssetId: 'adopted-image',
    filename: 'alternating-hip-hinge.gif',
    uploadedAt: '2025-01-14T00:00:20.372Z',
    requireSignedUrls: false,
    draft: false,
    metadata: { source: 'legacy' },
    deliveryUrl: 'https://imagedelivery.net/account-key/adopted-image/public',
  });
});

test('details inspection refuses an image with no Cloudflare delivery variant as a definite failure', async () => {
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'e2e-token',
    signingKey: 'e2e-signing-key',
    fetch: async () => Response.json({
      success: true,
      result: { id: 'no-variant', requireSignedURLs: true, meta: {}, variants: ['https://example.com/no-variant/public'] },
    }),
  });

  await assert.rejects(
    adapter.inspectDetails('no-variant'),
    (error: unknown) => error instanceof MediaProviderRequestError
      && error.message === 'Cloudflare Images did not return a delivery variant'
      && error.outcome === 'failed'
      && error.status === 422,
  );
});

test('setAccessPolicy reports the rotated image id and delivery URL Cloudflare returns', async () => {
  const requested: Array<{ url: string; method?: string }> = [];
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'e2e-token',
    signingKey: 'e2e-signing-key',
    fetch: async (input, init) => {
      requested.push({ url: String(input), method: init?.method });
      // Cloudflare rotates the id when the access policy changes, invalidating
      // every delivery URL built from the old one.
      return new Response(JSON.stringify({
        success: true,
        result: {
          id: 'f9ae767b-2525-4e74-e2f1-db4631ba6801',
          requireSignedURLs: true,
          variants: ['https://imagedelivery.net/account-key/f9ae767b-2525-4e74-e2f1-db4631ba6801/public'],
        },
      }));
    },
  });

  const result = await adapter.setAccessPolicy('2d7b63fe-e0a1-44df-f24b-26db7befa600', 'private');

  assert.equal(requested[0].method, 'PATCH');
  assert.match(requested[0].url, /2d7b63fe-e0a1-44df-f24b-26db7befa600$/, 'the PATCH still addresses the id we hold');
  assert.deepEqual(result, {
    requireSignedUrls: true,
    providerAssetId: 'f9ae767b-2525-4e74-e2f1-db4631ba6801',
    deliveryUrl: 'https://imagedelivery.net/account-key/f9ae767b-2525-4e74-e2f1-db4631ba6801/public',
  });
});

test('setAccessPolicy keeps the requested id when the provider does not rotate it', async () => {
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'e2e-token',
    signingKey: 'e2e-signing-key',
    fetch: async () => new Response(JSON.stringify({ success: true, result: { requireSignedURLs: false } })),
  });

  const result = await adapter.setAccessPolicy('unchanged-image', 'public');

  assert.equal(result.providerAssetId, 'unchanged-image');
  assert.equal(result.deliveryUrl, undefined);
});

test('a resting still is the zone transformation over the signed upload, never a flexible variant', async () => {
  // Cloudflare will not serve a flexible variant of an image that requires a
  // signed URL (403 err=9425, whatever signature is attached), so the signature
  // goes on the upload and the zone's image transformation cuts the frame.
  const upload = 'https://imagedelivery.net/account-hash/144c9fde-4c35-4564-6898-e281de275101/public';
  const still = await signCloudflareImageStill(upload, 'signing-key', 1_000_000, 'https://coaching.example');
  assert.match(still.url, /^https:\/\/coaching\.example\/cdn-cgi\/image\/anim=false,width=640,height=480,fit=scale-down\/https:\/\/coaching\.example\/cdn-cgi\/imagedelivery\/account-hash\/144c9fde-4c35-4564-6898-e281de275101\/public\?exp=\d+&sig=[0-9a-f]{64}$/);
  assert.equal(still.expiresAt, stillExpiresAt(1_000_000));
  // With no zone to transform on, the still is the signed upload itself — degraded, not broken.
  const plain = await signCloudflareImageStill(upload, 'signing-key', 1_000_000);
  assert.match(plain.url, /^https:\/\/imagedelivery\.net\/account-hash\/144c9fde-4c35-4564-6898-e281de275101\/public\?exp=\d+&sig=[0-9a-f]{64}$/);
  assert.equal(plain.expiresAt, still.expiresAt);
  // The signed path and query ride into the zone's own Images path unchanged, so the
  // transformation's fetch carries the very signature Cloudflare issued.
  assert.ok(still.url.endsWith(plain.url.replace('https://imagedelivery.net', 'https://coaching.example/cdn-cgi/imagedelivery')));
  assert.equal(stillTransformUrl(plain.url, 'https://coaching.example/anything'), still.url, 'only the origin of the transform zone is used');
  assert.throws(() => stillTransformUrl('https://example.com/not-cloudflare/public?exp=1&sig=2', 'https://coaching.example'));
});

test('every still signed inside a window lapses at the same moment, two to four hours out', () => {
  const window = STILL_WINDOW_SECONDS;
  const start = 1_000 * window;
  assert.equal(stillExpiresAt(start), start + 2 * window);
  assert.equal(stillExpiresAt(start + window - 1), start + 2 * window, 'the last second of a window still shares its link');
  assert.equal(stillExpiresAt(start + window), start + 3 * window, 'the next window gets its own');
  for (const now of [start, start + 1, start + window / 2, start + window - 1]) {
    const lifetime = stillExpiresAt(now) - now;
    assert.ok(lifetime > window && lifetime <= 2 * window, `a ${lifetime}s link stays inside the four hours of ADR 0009`);
  }
});
