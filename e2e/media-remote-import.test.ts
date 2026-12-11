import assert from 'node:assert/strict';
import test from 'node:test';
import { validateVerifiedImagePolicy } from '../src/lib/mediaImageWorkflow';
import { inspectRemoteMediaSource, MediaRemoteImportError } from '../src/lib/mediaRemoteImport';

test('remote-source inspection accepts a direct HTTPS image and fingerprints its bytes', async () => {
  const requests: string[] = [];
  const source = await inspectRemoteMediaSource({
    url: 'https://cdn.example.com/exercises/split-squat.png',
    fetch: async (input, init) => {
      requests.push(`${init?.method || 'GET'} ${String(input)}`);
      if (init?.method === 'HEAD') {
        return new Response(null, {
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': '3',
          },
        });
      }
      return new Response(new TextEncoder().encode('abc'), {
        headers: { 'Content-Type': 'image/png' },
      });
    },
  });

  assert.deepEqual(source, {
    url: 'https://cdn.example.com/exercises/split-squat.png',
    mediaType: 'image',
    filename: 'split-squat.png',
    contentType: 'image/png',
    sizeBytes: 3,
    durationSeconds: null,
    contentFingerprint: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  });
  assert.deepEqual(requests, [
    'HEAD https://cdn.example.com/exercises/split-squat.png',
    'GET https://cdn.example.com/exercises/split-squat.png',
  ]);
});

test('remote-source inspection rejects unsafe URLs before copying content', async () => {
  const rejected = [
    ['http://cdn.example.com/demo.png', 'Remote media must use HTTPS'],
    ['https://coach:secret@cdn.example.com/demo.png', 'Credential-bearing remote URLs are not allowed'],
    ['https://cdn.example.com/demo.png?token=secret', 'Credential-bearing remote URLs are not allowed'],
    ['https://www.youtube.com/watch?v=exercise', 'Webpage and social-platform URLs must remain External Media References'],
  ] as const;
  let requestCount = 0;

  for (const [url, message] of rejected) {
    await assert.rejects(
      inspectRemoteMediaSource({
        url,
        fetch: async () => {
          requestCount += 1;
          return new Response(null);
        },
      }),
      (error) => error instanceof MediaRemoteImportError && error.message === message,
    );
  }
  assert.equal(requestCount, 0);
});

test('remote-source inspection rejects webpages returned by an HTTPS URL', async () => {
  await assert.rejects(
    inspectRemoteMediaSource({
      url: 'https://example.com/exercises/split-squat',
      fetch: async () => new Response(null, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': '1234',
        },
      }),
    }),
    (error) => error instanceof MediaRemoteImportError
      && error.message === 'Remote URL must point directly to a supported image or video file',
  );
});

test('remote-source inspection rejects an empty file', async () => {
  await assert.rejects(
    inspectRemoteMediaSource({
      url: 'https://cdn.example.com/exercises/empty.png',
      fetch: async () => new Response(null, {
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': '0',
        },
      }),
    }),
    (error) => error instanceof MediaRemoteImportError
      && error.message === 'Remote media file is empty',
  );
});

test('remote images share the verified-image dimension policy with local uploads', () => {
  assert.throws(
    () => validateVerifiedImagePolicy({
      contentType: 'image/avif',
      width: 1201,
      height: 800,
      sizeBytes: 1024,
      requireSignedUrls: true,
    }, 'Imported'),
    /Imported AVIF exceeds the 1,200 pixel dimension limit/,
  );
});
