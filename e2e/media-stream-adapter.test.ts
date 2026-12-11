import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudflareStreamManagementAdapter, verifyStreamWebhookSignature } from '../src/lib/cloudflareStreamManagement';
import { CloudflareManagementTransport, MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { requiresCloudflareAccess } from '../src/lib/accessPolicy';
import { CloudflareStreamDiscoveryAdapter } from '../src/lib/mediaProviders';

test('only the signed Stream webhook bypasses Cloudflare Access in the media route family', () => {
  assert.equal(requiresCloudflareAccess('/api/media/stream/webhook'), false);
  assert.equal(requiresCloudflareAccess('/api/media/playback/media-asset:test'), true);
  assert.equal(requiresCloudflareAccess('/api/admin/media/stream/reservations'), true);
});

test('Cloudflare Stream discovery accepts the counted list response envelope', async () => {
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, '/client/v4/accounts/e2e-account/stream');
    assert.equal(url.searchParams.get('limit'), '1000');
    assert.equal(url.searchParams.get('include_counts'), 'true');
    assert.equal(url.searchParams.get('asc'), 'false');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer stream-read-token');
    return Response.json({
      success: true,
      result: {
        videos: [{
          uid: 'stream-video-id',
          uploaded: '2026-07-15T10:00:00Z',
          modified: '2026-07-15T10:05:00Z',
          duration: 42.5,
          size: 1_500_000,
          input: { width: 1080, height: 1920 },
          meta: { name: 'front-squat.mp4' },
          requireSignedURLs: true,
          readyToStream: true,
          status: { state: 'ready' },
        }],
        total: 1,
        range: 1,
      },
    });
  };
  const adapter = new CloudflareStreamDiscoveryAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-read-token',
    fetch: request,
  });

  assert.deepEqual(await adapter.discover(), [{
    provider: 'cloudflare-stream',
    providerAssetId: 'stream-video-id',
    mediaType: 'video',
    filename: 'front-squat.mp4',
    width: 1080,
    height: 1920,
    durationSeconds: 42.5,
    sizeBytes: 1_500_000,
    createdAt: '2026-07-15T10:00:00Z',
    modifiedAt: '2026-07-15T10:05:00Z',
    processingState: 'ready',
    accessState: 'signed',
    metadata: { name: 'front-squat.mp4' },
  }]);
});

test('Cloudflare Stream adapter reserves a private resumable upload with bounded duration and expiry', async () => {
  const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  const request: typeof fetch = async function (this: unknown, input, init) {
    assert.equal(this, undefined, 'Workers fetch must not be rebound to the management transport');
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    requests.push({ url: String(input), method: init?.method || 'GET', headers });
    return new Response(null, {
      status: 201,
      headers: {
        Location: 'https://upload.videodelivery.net/tus/e2e-upload',
        'stream-media-id': 'stream-video-id',
      },
    });
  };
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    fetch: request,
  });

  const upload = await adapter.createTusUpload({
    filename: 'front-squat.mp4',
    sizeBytes: 1_500_000,
    expiresAt: '2026-07-13T19:30:00.000Z',
    maxDurationSeconds: 600,
    metadata: {
      coachOsStableId: 'media-asset:test',
      coachOsReservationId: 'reservation:test',
    },
  });

  assert.deepEqual(upload, {
    providerAssetId: 'stream-video-id',
    uploadUrl: 'https://upload.videodelivery.net/tus/e2e-upload',
  });
  assert.deepEqual(requests, [{
    url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream?direct_user=true',
    method: 'POST',
    headers: {
      authorization: 'Bearer stream-write-token',
      'tus-resumable': '1.0.0',
      'upload-length': '1500000',
      'upload-metadata': [
        tusMetadata('name', 'front-squat.mp4'),
        'requiresignedurls',
        tusMetadata('expiry', '2026-07-13T19:30:00.000Z'),
        tusMetadata('maxdurationseconds', '600'),
        tusMetadata('coachOsStableId', 'media-asset:test'),
        tusMetadata('coachOsReservationId', 'reservation:test'),
      ].join(','),
    },
  }]);
});

test('Cloudflare Stream adapter normalizes processing facts without treating an unfinished video as ready', async () => {
  const request: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id');
    assert.equal(init?.headers && new Headers(init.headers).get('Authorization'), 'Bearer stream-write-token');
    return Response.json({
      success: true,
      result: {
        uid: 'stream-video-id',
        uploaded: '2026-07-13T17:31:00Z',
        modified: '2026-07-13T17:32:00Z',
        duration: 42.5,
        size: 1_500_000,
        input: { width: 1080, height: 1920 },
        meta: { name: 'front-squat.mp4', coachOsStableId: 'media-asset:test' },
        preview: 'https://customer-e2e.cloudflarestream.com/stream-video-id/watch',
        thumbnail: 'https://customer-e2e.cloudflarestream.com/stream-video-id/thumbnails/thumbnail.jpg',
        requireSignedURLs: true,
        readyToStream: false,
        status: { state: 'inprogress', pctComplete: '37.000000', step: 'encoding' },
      },
    });
  };
  const adapter = new CloudflareStreamManagementAdapter({ accountId: 'e2e-account', apiToken: 'stream-write-token', fetch: request });

  assert.deepEqual(await adapter.inspectVideo('stream-video-id'), {
    providerAssetId: 'stream-video-id',
    filename: 'front-squat.mp4',
    contentType: 'video/mp4',
    width: 1080,
    height: 1920,
    durationSeconds: 42.5,
    sizeBytes: 1_500_000,
    uploadedAt: '2026-07-13T17:31:00Z',
    modifiedAt: '2026-07-13T17:32:00Z',
    requireSignedUrls: true,
    readyToStream: false,
    state: 'processing',
    progressPercent: 37,
    errorCode: null,
    errorMessage: null,
    metadata: { name: 'front-squat.mp4', coachOsStableId: 'media-asset:test' },
    previewUrl: 'https://customer-e2e.cloudflarestream.com/stream-video-id/watch',
    thumbnailUrl: 'https://customer-e2e.cloudflarestream.com/stream-video-id/thumbnails/thumbnail.jpg',
    creator: null,
    scheduledDeletionAt: null,
  });
});

test('Cloudflare Stream adapter lists language-specific caption tracks with normalized origin and status', async () => {
  const request: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id/captions');
    assert.equal(init?.headers && new Headers(init.headers).get('Authorization'), 'Bearer stream-write-token');
    return Response.json({
      success: true,
      result: [
        { language: 'en', label: 'English', generated: true, status: 'inprogress' },
        { language: 'es', label: 'Español', generated: false, status: 'ready' },
        { language: 'fr', label: 'Français', generated: true, status: 'error' },
      ],
    });
  };
  const adapter = new CloudflareStreamManagementAdapter({ accountId: 'e2e-account', apiToken: 'stream-write-token', fetch: request });

  assert.deepEqual(await adapter.listCaptionTracks('stream-video-id'), [
    { language: 'en', label: 'English', origin: 'generated', status: 'processing' },
    { language: 'es', label: 'Español', origin: 'supplied', status: 'ready' },
    { language: 'fr', label: 'Français', origin: 'generated', status: 'error' },
  ]);
});

test('Cloudflare Stream adapter requests English generated captions', async () => {
  const request: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id/captions/en/generate');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.headers && new Headers(init.headers).get('Authorization'), 'Bearer stream-write-token');
    return Response.json({ success: true, result: { language: 'en', label: 'English', generated: true, status: 'inprogress' } });
  };
  const adapter = new CloudflareStreamManagementAdapter({ accountId: 'e2e-account', apiToken: 'stream-write-token', fetch: request });

  assert.deepEqual(await adapter.generateCaptionTrack('stream-video-id', 'en'), {
    language: 'en',
    label: 'English',
    origin: 'generated',
    status: 'processing',
  });
});

test('Cloudflare Stream adapter uploads, inspects, and deletes a supplied WebVTT track', async () => {
  const requests: Array<{ url: string; method: string }> = [];
  const request: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || 'GET';
    requests.push({ url, method });
    assert.equal(init?.headers && new Headers(init.headers).get('Authorization'), 'Bearer stream-write-token');
    if (method === 'PUT') {
      assert.ok(init?.body instanceof FormData);
      const file = init.body.get('file');
      assert.ok(file instanceof Blob);
      assert.equal(await file.text(), 'WEBVTT\n\n00:00.000 --> 00:01.000\nBrace your core.');
      return Response.json({ success: true, result: { language: 'en', label: 'English', generated: false, status: 'ready' } });
    }
    if (url.endsWith('/vtt')) return new Response('WEBVTT\n\n00:00.000 --> 00:01.000\nBrace your core.', { headers: { 'Content-Type': 'text/vtt' } });
    return Response.json({ success: true, result: null });
  };
  const adapter = new CloudflareStreamManagementAdapter({ accountId: 'e2e-account', apiToken: 'stream-write-token', fetch: request });
  const webVtt = new Blob(['WEBVTT\n\n00:00.000 --> 00:01.000\nBrace your core.'], { type: 'text/vtt' });

  assert.deepEqual(await adapter.uploadCaptionTrack('stream-video-id', 'en', webVtt, 'front-squat.en.vtt'), {
    language: 'en', label: 'English', origin: 'supplied', status: 'ready',
  });
  assert.equal(await adapter.inspectCaptionVtt('stream-video-id', 'en'), await webVtt.text());
  await adapter.deleteCaptionTrack('stream-video-id', 'en');
  assert.deepEqual(requests, [
    { url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id/captions/en', method: 'PUT' },
    { url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id/captions/en/vtt', method: 'GET' },
    { url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id/captions/en', method: 'DELETE' },
  ]);
});

test('Cloudflare Stream adapter preserves a definitive provider rejection from a raw Caption Track response', async () => {
  const request: typeof fetch = async (_input, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer stream-write-token');
    return Response.json({ success: false, errors: [{ message: 'Caption Track does not exist' }] }, { status: 404 });
  };
  const adapter = new CloudflareStreamManagementAdapter({ accountId: 'e2e-account', apiToken: 'stream-write-token', fetch: request });

  await assert.rejects(
    adapter.inspectCaptionVtt('stream-video-id', 'en'),
    (error: unknown) => error instanceof MediaProviderRequestError
      && error.message === 'Caption Track does not exist'
      && error.outcome === 'failed'
      && error.status === 404,
  );
});

test('Cloudflare Stream adapter classifies a provider-side JSON failure as indeterminate', async () => {
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    fetch: async () => Response.json({ success: false, errors: [{ message: 'Caption generation status is unknown' }] }, { status: 503 }),
  });

  await assert.rejects(
    adapter.generateCaptionTrack('stream-video-id', 'en'),
    (error: unknown) => error instanceof MediaProviderRequestError
      && error.message === 'Caption generation status is unknown'
      && error.outcome === 'indeterminate'
      && error.status === 503,
  );
});

test('Cloudflare Stream adapter retains its TUS reservation fallback for a definitive non-JSON rejection', async () => {
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    fetch: async () => new Response('invalid TUS metadata', { status: 422 }),
  });

  await assert.rejects(
    adapter.createTusUpload({
      filename: 'invalid.mp4',
      sizeBytes: 512,
      expiresAt: '2026-07-13T19:30:00.000Z',
      maxDurationSeconds: 600,
      metadata: {},
    }),
    (error: unknown) => error instanceof MediaProviderRequestError
      && error.message === 'Cloudflare Stream upload reservation failed (422)'
      && error.outcome === 'failed'
      && error.status === 422,
  );
});

test('Cloudflare Stream adapter exposes scheduled deletion during inspection and permanently deletes explicitly', async () => {
  const requests: Array<{ url: string; method: string }> = [];
  const request: typeof fetch = async (input, init) => {
    const entry = { url: String(input), method: init?.method || 'GET' };
    requests.push(entry);
    if (entry.method === 'DELETE') return Response.json({ success: true, result: null });
    return Response.json({ success: true, result: {
      uid: 'lifecycle-video', requireSignedURLs: true, readyToStream: true,
      scheduledDeletion: '2026-08-01T00:00:00Z', status: { state: 'ready' },
    } });
  };
  const adapter = new CloudflareStreamManagementAdapter({ accountId: 'e2e-account', apiToken: 'stream-write-token', fetch: request });

  assert.deepEqual(await adapter.inspectAsset('lifecycle-video'), {
    providerAssetId: 'lifecycle-video',
    exists: true,
    private: true,
    ready: true,
    scheduledDeletionAt: '2026-08-01T00:00:00Z',
  });
  await adapter.deleteAsset('lifecycle-video');
  assert.deepEqual(requests, [
    { url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/lifecycle-video', method: 'GET' },
    { url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/lifecycle-video', method: 'DELETE' },
  ]);
});

test('Cloudflare Stream webhook verification authenticates the exact body and rejects tampering or stale delivery', async () => {
  const secret = 'e2e-stream-webhook-secret';
  const timestamp = 1_783_978_200;
  const body = '{"uid":"stream-video-id","readyToStream":true}\n';
  const signature = await hmacHex(secret, `${timestamp}.${body}`);
  const signatureHeader = `time=${timestamp},sig1=${signature}`;

  assert.equal(await verifyStreamWebhookSignature({ body, signatureHeader, secret, now: timestamp + 30 }), true);
  assert.equal(await verifyStreamWebhookSignature({ body: body.trim(), signatureHeader, secret, now: timestamp + 30 }), false);
  assert.equal(await verifyStreamWebhookSignature({ body, signatureHeader, secret, now: timestamp + 301 }), false);
  assert.equal(await verifyStreamWebhookSignature({ body, signatureHeader: null, secret, now: timestamp }), false);
});

test('Cloudflare Stream adapter creates a four-hour view-only playback token without download capability', async () => {
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const request: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), method: init?.method || 'GET', body: JSON.parse(String(init?.body)) });
    return Response.json({ success: true, result: { token: 'signed-playback-token' } });
  };
  const adapter = new CloudflareStreamManagementAdapter({ accountId: 'e2e-account', apiToken: 'stream-write-token', fetch: request });

  const playback = await adapter.signPlayback({
    providerAssetId: 'stream-video-id',
    previewUrl: 'https://customer-e2e.cloudflarestream.com/stream-video-id/watch',
    expiresAt: 1_783_992_600,
    posterTimeSeconds: 4.5,
  });
  const iframe = new URL(playback.iframeUrl);
  assert.equal(playback.expiresAt, 1_783_992_600);
  assert.equal(iframe.pathname, '/signed-playback-token/iframe');
  assert.equal(iframe.searchParams.get('autoplay'), 'false');
  assert.equal(iframe.searchParams.get('loop'), 'false');
  assert.equal(iframe.searchParams.get('controls'), 'true');
  assert.match(iframe.searchParams.get('poster') || '', /signed-playback-token\/thumbnails\/thumbnail\.jpg\?time=4\.5s/);
  assert.deepEqual(await adapter.signThumbnail({
    providerAssetId: 'stream-video-id',
    previewUrl: 'https://customer-e2e.cloudflarestream.com/stream-video-id/watch',
    timeSeconds: 8,
    expiresAt: 1_783_992_600,
  }), {
    url: 'https://customer-e2e.cloudflarestream.com/signed-playback-token/thumbnails/thumbnail.jpg?time=8s&width=640&height=480&fit=clip',
    expiresAt: 1_783_992_600,
  });
  assert.deepEqual(requests, [{
    url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id/token',
    method: 'POST',
    body: { exp: 1_783_992_600, downloadable: false },
  }, {
    url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id/token',
    method: 'POST',
    body: { exp: 1_783_992_600, downloadable: false },
  }]);
});

test('Cloudflare Stream adapter signs playback, thumbnail and download tokens locally with a signing key', async () => {
  const keys = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  // Stream's POST /stream/keys hands the JWK back base64-encoded.
  const jwk = btoa(JSON.stringify({ ...await crypto.subtle.exportKey('jwk', keys.privateKey), kid: 'e2e-key-id' }));
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    signingKey: { id: 'e2e-key-id', jwk },
    fetch: async () => { throw new Error('Local signing must not call the /token API'); },
  });
  const target = { providerAssetId: 'stream-video-id', previewUrl: 'https://customer-e2e.cloudflarestream.com/stream-video-id/watch', expiresAt: 1_783_992_600 };
  const before = Math.floor(Date.now() / 1000);

  const playbackToken = new URL((await adapter.signPlayback(target)).iframeUrl).pathname.split('/')[1];
  const thumbnailToken = new URL((await adapter.signThumbnail({ ...target, timeSeconds: 8 })).url).pathname.split('/')[1];
  const download = await adapter.signDownload(target);
  const downloadToken = new URL(download.url).pathname.split('/')[1];
  assert.match(download.url, /\/downloads\/default\.mp4$/);

  for (const token of [playbackToken, thumbnailToken, downloadToken]) {
    const [header, claims, signature] = token.split('.');
    assert.doesNotMatch(token, /[+/=]/, 'token is unpadded base64url');
    assert.deepEqual(decodeSegment(header), { alg: 'RS256', kid: 'e2e-key-id' });
    const verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      keys.publicKey,
      base64UrlBytes(signature),
      new TextEncoder().encode(`${header}.${claims}`),
    );
    assert.equal(verified, true);
    const payload = decodeSegment(claims) as { nbf: number };
    assert.ok(payload.nbf <= before && payload.nbf >= before - 120, 'nbf is just before signing');
    assert.deepEqual(
      { ...payload, nbf: 0 },
      { sub: 'stream-video-id', kid: 'e2e-key-id', exp: 1_783_992_600, nbf: 0, ...(token === downloadToken ? { downloadable: true } : {}) },
    );
  }
});

test('Cloudflare Stream adapter falls back to the /token API when the signing key cannot be read', async () => {
  const requests: string[] = [];
  const request: typeof fetch = async (input) => {
    requests.push(String(input));
    return Response.json({ success: true, result: { token: 'api-token' } });
  };
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    signingKey: { id: 'e2e-key-id', jwk: btoa('{"kty":"RSA"}') },
    fetch: request,
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    const playback = await adapter.signPlayback({ providerAssetId: 'stream-video-id', previewUrl: 'https://customer-e2e.cloudflarestream.com/stream-video-id/watch', expiresAt: 1_783_992_600 });
    assert.equal(new URL(playback.iframeUrl).pathname, '/api-token/iframe');
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(requests, ['https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id/token']);
});

test('Cloudflare management calls that outlast the timeout fail as indeterminate', async (t) => {
  // A stalled provider: no headers, or headers then a body that never finishes.
  // The ref'd timer keeps the event loop alive, since Node's abort timer does not.
  const stalled = (respond: (body: ReadableStream<Uint8Array>) => Response | null): typeof fetch => (_input, init) => new Promise((resolve, reject) => {
    const keepAlive = setTimeout(() => {}, 5_000);
    const signal = init?.signal;
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({ start(controller) { bodyController = controller; controller.enqueue(new TextEncoder().encode('{"succ')); } });
    // As fetch does, the abort fails both the pending response and its body.
    signal?.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); bodyController?.error(signal.reason); });
    const response = respond(body);
    if (response) resolve(response);
  });
  const transport = (request: typeof fetch) => new CloudflareManagementTransport({
    apiToken: 'stream-write-token',
    serviceName: 'Cloudflare Stream',
    timeoutMs: 20,
    fetch: request,
  });
  const url = new URL('https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/stream-video-id');
  const timedOut = (error: unknown) => error instanceof MediaProviderRequestError
    && error.outcome === 'indeterminate'
    && error.message === 'Cloudflare Stream did not answer in time';
  const streamingBody = (status: number) => stalled((body) => new Response(body, { status }));

  await t.test('no headers', () => assert.rejects(transport(stalled(() => null)).json(url, { method: 'POST' }), timedOut));
  // A DELETE answered 200 whose body never arrives is not a confirmed deletion.
  await t.test('json body after 200', () => assert.rejects(transport(streamingBody(200)).json(url, { method: 'DELETE' }), timedOut));
  await t.test('json body after 429', () => assert.rejects(transport(streamingBody(429)).json(url), timedOut));
  await t.test('raw body', () => assert.rejects(transport(streamingBody(200)).raw(url), timedOut));
});

test('Cloudflare Stream playback opens playing only when the client activated it, and muted only when asked', async () => {
  const request: typeof fetch = async () => Response.json({ success: true, result: { token: 'signed-playback-token' } });
  const adapter = new CloudflareStreamManagementAdapter({ accountId: 'e2e-account', apiToken: 'stream-write-token', fetch: request });
  const target = { providerAssetId: 'stream-video-id', previewUrl: 'https://customer-e2e.cloudflarestream.com/stream-video-id/watch', expiresAt: 1_783_992_600 };

  const spoken = new URL((await adapter.signPlayback({ ...target, autoplay: true, muted: false })).iframeUrl);
  assert.equal(spoken.searchParams.get('autoplay'), 'true');
  assert.equal(spoken.searchParams.get('muted'), null);
  assert.equal(spoken.searchParams.get('controls'), 'true');

  const silent = new URL((await adapter.signPlayback({ ...target, autoplay: true, muted: true })).iframeUrl);
  assert.equal(silent.searchParams.get('autoplay'), 'true');
  assert.equal(silent.searchParams.get('muted'), 'true');

  // Muting is a property of autoplay: a player the client opens by hand is never muted for them.
  const manual = new URL((await adapter.signPlayback({ ...target, muted: true })).iframeUrl);
  assert.equal(manual.searchParams.get('autoplay'), 'false');
  assert.equal(manual.searchParams.get('muted'), null);
});

test('Cloudflare Stream adapter builds public playback without requesting a view token', () => {
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    fetch: async () => { throw new Error('Public playback must not call the provider API'); },
  });

  const playback = adapter.publicPlayback({
    providerAssetId: 'public-stream-video-id',
    previewUrl: 'https://customer-e2e.cloudflarestream.com/public-stream-video-id/watch',
    posterTimeSeconds: 3,
  });
  const iframe = new URL(playback.iframeUrl);
  assert.equal(playback.expiresAt, 0);
  assert.equal(iframe.pathname, '/public-stream-video-id/iframe');
  assert.match(iframe.searchParams.get('poster') || '', /public-stream-video-id\/thumbnails\/thumbnail\.jpg\?time=3s/);
});

test('Cloudflare Stream adapter accepts exact-origin loopback mock URLs only when apiBaseUrl matches loopback', async () => {
  const request: typeof fetch = async () => Response.json({ success: true, result: { token: 'demo-stream-playback-token' } });
  const localAdapter = new CloudflareStreamManagementAdapter({
    accountId: 'demo-account',
    apiToken: 'stream-write-token',
    apiBaseUrl: 'http://127.0.0.1:4325',
    fetch: request,
  });

  const playback = await localAdapter.signPlayback({
    providerAssetId: 'demo-stream-rdl',
    previewUrl: 'http://127.0.0.1:4325/demo-stream-rdl/watch',
    expiresAt: 1_783_992_600,
  });
  const iframe = new URL(playback.iframeUrl);
  assert.equal(iframe.origin, 'http://127.0.0.1:4325');
  assert.equal(iframe.pathname, '/demo-stream-playback-token/iframe');

  await assert.rejects(
    localAdapter.signPlayback({
      providerAssetId: 'demo-stream-rdl',
      previewUrl: 'http://127.0.0.1:9999/demo-stream-rdl/watch',
      expiresAt: 1_783_992_600,
    }),
    /Cloudflare Stream playback host is invalid/,
  );

  await assert.rejects(
    localAdapter.signPlayback({
      providerAssetId: 'demo-stream-rdl',
      previewUrl: 'http://example.invalid/demo-stream-rdl/watch',
      expiresAt: 1_783_992_600,
    }),
    /Cloudflare Stream playback host is invalid/,
  );

  const remoteAdapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    apiBaseUrl: 'https://api.cloudflare.example',
    fetch: request,
  });
  await assert.rejects(
    remoteAdapter.signPlayback({
      providerAssetId: 'demo-stream-rdl',
      previewUrl: 'http://127.0.0.1:4325/demo-stream-rdl/watch',
      expiresAt: 1_783_992_600,
    }),
    /Cloudflare Stream playback host is invalid/,
  );
});

function tusMetadata(key: string, value: string) {
  return `${key} ${Buffer.from(value).toString('base64')}`;
}

async function hmacHex(secret: string, message: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
  return [...signature].map((value) => value.toString(16).padStart(2, '0')).join('');
}

function base64UrlBytes(segment: string) {
  return Uint8Array.from(atob(segment.replace(/-/g, '+').replace(/_/g, '/')), (character) => character.charCodeAt(0));
}

function decodeSegment(segment: string): unknown {
  return JSON.parse(new TextDecoder().decode(base64UrlBytes(segment)));
}
