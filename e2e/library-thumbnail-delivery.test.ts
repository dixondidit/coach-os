import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createThumbnailDelivery,
  THUMBNAIL_CACHE_TTL_SECONDS,
  thumbnailDeliveryKey,
} from '../tools/coach-os/src/lib/thumbnailDelivery';

type Request = { stableId: string; timeSeconds: number | null };

function memoryStorage(initial: Record<string, string> = {}) {
  const entries = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
    value: (key: string) => entries.get(key),
  };
}

function response(results: unknown[]) {
  return { ok: true, json: async () => ({ results }) } as Response;
}

test('batches duplicate, static, and zero-frame thumbnail requests without conflating their identities', async () => {
  const calls: Request[][] = [];
  const delivery = createThumbnailDelivery({
    now: () => 1_000,
    schedule: () => {},
    fetch: async (_url, init) => {
      const requests = JSON.parse(String(init?.body)).requests as Request[];
      calls.push(requests);
      return response(requests.map((request) => ({
        ...request,
        preview: { url: `https://preview.test/${request.stableId}/${request.timeSeconds}`, expiresAt: 1_500 },
      })));
    },
  });

  const sameFrame = delivery.request('asset:video', 0);
  const duplicateFrame = delivery.request('asset:video', 0);
  const staticImage = delivery.request('asset:video', null);
  await delivery.flush();

  const [first, second, staticEntry] = await Promise.all([sameFrame, duplicateFrame, staticImage]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    { stableId: 'asset:video', timeSeconds: 0 },
    { stableId: 'asset:video', timeSeconds: null },
  ]);
  assert.equal(first.url, second.url);
  assert.notEqual(first.url, staticEntry.url);
  assert.notEqual(thumbnailDeliveryKey('asset:video', 0), thumbnailDeliveryKey('asset:video', null));
});

test('never opens more than two preview batches while draining an oversized queue', async () => {
  const calls: Request[][] = [];
  const complete: Array<(value: Response) => void> = [];
  const delivery = createThumbnailDelivery({
    now: () => 1_000,
    schedule: () => {},
    fetch: async (_url, init) => {
      const requests = JSON.parse(String(init?.body)).requests as Request[];
      calls.push(requests);
      return new Promise<Response>((resolve) => complete.push(resolve));
    },
  });
  const previews = Array.from({ length: 25 }, (_, index) => delivery.request(`asset:${index}`, null));
  await delivery.flush();

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((batch) => batch.length), [24, 1]);

  for (let index = 0; index < complete.length; index += 1) {
    complete[index](response(calls[index].map((request) => ({
      ...request,
      preview: { url: `https://preview.test/${request.stableId}`, expiresAt: 1_500 },
    }))));
  }
  await Promise.all(previews);
});

test('deduplicates a matching request that arrives while its batch is in flight', async () => {
  let calls = 0;
  let complete: ((value: Response) => void) | undefined;
  const delivery = createThumbnailDelivery({
    now: () => 1_000,
    schedule: () => {},
    fetch: async () => {
      calls += 1;
      return new Promise<Response>((resolve) => { complete = resolve; });
    },
  });
  const first = delivery.request('asset:in-flight', 3);
  await delivery.flush();
  const duplicate = delivery.request('asset:in-flight', 3);
  assert.equal(calls, 1);

  complete?.(response([{ stableId: 'asset:in-flight', timeSeconds: 3, preview: { url: 'https://preview.test/in-flight', expiresAt: 1_500 } }]));
  assert.deepEqual(await Promise.all([first, duplicate]), [
    { url: 'https://preview.test/in-flight', expiresAt: 1_300, cachedAt: 1_000 },
    { url: 'https://preview.test/in-flight', expiresAt: 1_300, cachedAt: 1_000 },
  ]);
});

test('removes an abandoned queued card before it can delay the next navigation', async () => {
  let calls = 0;
  const delivery = createThumbnailDelivery({
    now: () => 1_000,
    schedule: () => {},
    fetch: async () => { calls += 1; return response([]); },
  });
  const cancellation = new AbortController();
  const abandoned = delivery.request('asset:abandoned', null, cancellation.signal);
  cancellation.abort();
  await assert.rejects(abandoned, /Thumbnail delivery cancelled/);
  await delivery.flush();
  assert.equal(calls, 0);
});

test('uses a bounded signed expiry and safely reuses a valid session cache on a later navigation', async () => {
  let now = 2_000;
  const storage = memoryStorage();
  let firstCalls = 0;
  const firstDelivery = createThumbnailDelivery({
    now: () => now,
    storage,
    schedule: () => {},
    fetch: async () => {
      firstCalls += 1;
      return response([{ stableId: 'asset:image', timeSeconds: null, preview: { url: 'https://preview.test/image', expiresAt: 9_999 } }]);
    },
  });

  const first = firstDelivery.request('asset:image', null);
  await firstDelivery.flush();
  assert.equal((await first).expiresAt, now + THUMBNAIL_CACHE_TTL_SECONDS);
  assert.equal(firstCalls, 1);

  let secondCalls = 0;
  const secondDelivery = createThumbnailDelivery({
    now: () => now + 20,
    storage,
    schedule: () => {},
    fetch: async () => { secondCalls += 1; return response([]); },
  });
  const reused = await secondDelivery.request('asset:image', null);
  assert.equal(reused.url, 'https://preview.test/image');
  assert.equal(secondCalls, 0);
});

test('discards expired or unsafe storage entries and keeps successful cards when a batch has partial failures', async () => {
  const storage = memoryStorage({
    'coach-os.thumbnail-delivery.v1': JSON.stringify({ entries: [
      [thumbnailDeliveryKey('asset:expired', null), { url: 'https://preview.test/expired', expiresAt: 1_020, cachedAt: 1_000 }],
      [thumbnailDeliveryKey('asset:unsafe', null), { url: 'javascript:alert(1)', expiresAt: 2_000, cachedAt: 1_000 }],
    ] }),
  });
  const calls: Request[][] = [];
  const delivery = createThumbnailDelivery({
    now: () => 1_000,
    storage,
    schedule: () => {},
    fetch: async (_url, init) => {
      const requests = JSON.parse(String(init?.body)).requests as Request[];
      calls.push(requests);
      return response([
        { stableId: 'asset:expired', timeSeconds: null, preview: { url: 'https://preview.test/fresh', expiresAt: 1_400 } },
        { stableId: 'asset:unsafe', timeSeconds: null, error: 'unavailable', status: 403 },
      ]);
    },
  });

  const good = delivery.request('asset:expired', null);
  const bad = delivery.request('asset:unsafe', null);
  await delivery.flush();
  assert.equal((await good).url, 'https://preview.test/fresh');
  await assert.rejects(bad, /Thumbnail unavailable/);
  assert.deepEqual(calls[0], [
    { stableId: 'asset:expired', timeSeconds: null },
    { stableId: 'asset:unsafe', timeSeconds: null },
  ]);
  assert.match(storage.value('coach-os.thumbnail-delivery.v1') || '', /fresh/);
  assert.doesNotMatch(storage.value('coach-os.thumbnail-delivery.v1') || '', /javascript/);
});

test('does not rehydrate a cache entry beyond its original local TTL or accept a response within expiry skew', async () => {
  const storage = memoryStorage({
    'coach-os.thumbnail-delivery.v1': JSON.stringify({ entries: [
      [thumbnailDeliveryKey('asset:old', null), { url: 'https://preview.test/old', expiresAt: 9_999, cachedAt: 1_000 }],
      [thumbnailDeliveryKey('asset:future', null), { url: 'https://preview.test/future', expiresAt: 9_999, cachedAt: 2_000 }],
    ] }),
  });
  const delivery = createThumbnailDelivery({
    now: () => 1_400,
    storage,
    schedule: () => {},
    fetch: async (_url, init) => {
      const [{ stableId, timeSeconds }] = JSON.parse(String(init?.body)).requests as Request[];
      return response([{ stableId, timeSeconds, preview: { url: 'https://preview.test/too-soon', expiresAt: 1_430 } }]);
    },
  });
  const old = delivery.request('asset:old', null);
  await delivery.flush();
  await assert.rejects(old, /Thumbnail unavailable/);
  assert.equal(delivery.cacheSize(), 0);
});
