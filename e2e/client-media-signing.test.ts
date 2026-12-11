import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clientMediaEndpoint,
  clientMediaRequestKey,
  resetClientMediaSigning,
  signClientMedia,
  stillRequest,
  type ClientMediaSigner,
} from '../src/lib/clientMediaSigning';

const location = { origin: 'https://dashboard.example.test', href: 'https://dashboard.example.test/dashboard?impersonate=alex%40example.test' };
const identity = (input: string | URL) => String(input);

function signer(answer: (url: string) => Response | Promise<Response>, now = () => 1_000): ClientMediaSigner & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    apiUrl: identity,
    location,
    now,
    fetch: async (input) => { calls.push(String(input)); return answer(String(input)); },
  };
}

test('a resting still asks for the static variant of an image and the authored or opening frame of a video', () => {
  assert.deepEqual(stillRequest({ source: 'signed', endpoint: 'delivery', mediaAssetStableId: 'media-asset:gif' }), { kind: 'delivery', mediaAssetStableId: 'media-asset:gif', variant: 'still' });
  assert.deepEqual(stillRequest({ source: 'signed', endpoint: 'thumbnail', mediaAssetStableId: 'media-asset:clip', timeSeconds: 6.5 }), { kind: 'thumbnail', mediaAssetStableId: 'media-asset:clip', timeSeconds: 6.5 });
  assert.deepEqual(stillRequest({ source: 'signed', endpoint: 'thumbnail', mediaAssetStableId: 'media-asset:clip' }), { kind: 'thumbnail', mediaAssetStableId: 'media-asset:clip', timeSeconds: 0 });
});

test('the endpoint carries the variant, the frame time, the poster and the activation, and the page s impersonation', () => {
  assert.equal(
    clientMediaEndpoint({ kind: 'delivery', mediaAssetStableId: 'media-asset:gif', variant: 'still' }, location).toString(),
    'https://dashboard.example.test/api/media/delivery/media-asset%3Agif?impersonate=alex%40example.test&variant=still',
  );
  assert.equal(
    clientMediaEndpoint({ kind: 'delivery', mediaAssetStableId: 'media-asset:gif' }, { origin: location.origin, href: `${location.origin}/dashboard` }).toString(),
    'https://dashboard.example.test/api/media/delivery/media-asset%3Agif',
  );
  assert.equal(
    clientMediaEndpoint({ kind: 'thumbnail', mediaAssetStableId: 'media-asset:clip', timeSeconds: 0 }, location).searchParams.get('timeSeconds'),
    '0',
  );
  const playback = clientMediaEndpoint({ kind: 'playback', mediaAssetStableId: 'media-asset:clip', posterTimeSeconds: 4.5, autoplay: true }, location);
  assert.equal(playback.pathname, '/api/media/playback/media-asset%3Aclip');
  assert.equal(playback.searchParams.get('posterTimeSeconds'), '4.5');
  assert.equal(playback.searchParams.get('autoplay'), '1');
  assert.equal(clientMediaEndpoint({ kind: 'playback', mediaAssetStableId: 'media-asset:clip' }, location).searchParams.has('autoplay'), false);
});

test('the key tells a full image from its still, a frame from another, and an activated player from a manual one', () => {
  assert.notEqual(
    clientMediaRequestKey({ kind: 'delivery', mediaAssetStableId: 'media-asset:gif' }),
    clientMediaRequestKey({ kind: 'delivery', mediaAssetStableId: 'media-asset:gif', variant: 'still' }),
  );
  assert.notEqual(
    clientMediaRequestKey({ kind: 'thumbnail', mediaAssetStableId: 'media-asset:clip', timeSeconds: 0 }),
    clientMediaRequestKey({ kind: 'thumbnail', mediaAssetStableId: 'media-asset:clip', timeSeconds: 2 }),
  );
  assert.notEqual(
    clientMediaRequestKey({ kind: 'playback', mediaAssetStableId: 'media-asset:clip', autoplay: true }),
    clientMediaRequestKey({ kind: 'playback', mediaAssetStableId: 'media-asset:clip' }),
  );
});

test('every surface on a page shares one signed link per request until it lapses', async () => {
  resetClientMediaSigning();
  let served = 0;
  const page = signer(() => { served += 1; return Response.json({ delivery: { url: `https://imagedelivery.net/signed/${served}`, expiresAt: 1_000 + 4 * 60 * 60 } }); });
  const request = { kind: 'delivery' as const, mediaAssetStableId: 'media-asset:gif', variant: 'still' as const };

  // The row and the print sheet ask at the same moment: one request in flight.
  const [row, sheet] = await Promise.all([signClientMedia(request, page), signClientMedia(request, page)]);
  assert.equal(row.url, 'https://imagedelivery.net/signed/1');
  assert.equal(sheet.url, 'https://imagedelivery.net/signed/1');
  // The open panel asks later and is answered from the same link.
  assert.equal((await signClientMedia(request, page)).url, 'https://imagedelivery.net/signed/1');
  assert.equal(page.calls.length, 1);

  // A different variant is a different link.
  await signClientMedia({ kind: 'delivery', mediaAssetStableId: 'media-asset:gif' }, page);
  assert.equal(page.calls.length, 2);

  // Once the link is about to lapse, the next ask signs again.
  page.now = () => 1_000 + 4 * 60 * 60 - 30;
  assert.equal((await signClientMedia(request, page)).url, 'https://imagedelivery.net/signed/3');
  assert.equal(page.calls.length, 3);
});

test('a failed signing is not remembered, so a retry is a real request', async () => {
  resetClientMediaSigning();
  let attempts = 0;
  const page = signer(() => {
    attempts += 1;
    return attempts === 1
      ? Response.json({ error: 'Media temporarily unavailable', retryable: true }, { status: 503 })
      : Response.json({ delivery: { iframeUrl: 'https://customer.cloudflarestream.com/token/iframe?autoplay=true', expiresAt: 20_000 } });
  });
  const request = { kind: 'playback' as const, mediaAssetStableId: 'media-asset:clip', autoplay: true };

  await assert.rejects(signClientMedia(request, page), /Media unavailable/);
  assert.equal((await signClientMedia(request, page)).iframeUrl, 'https://customer.cloudflarestream.com/token/iframe?autoplay=true');
  assert.equal(page.calls.length, 2);
});
