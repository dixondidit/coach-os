import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const origin = 'https://coaching.example';
const configuredAssetBase = 'https://anatomy-assets.example/v0.2.0';
const rollingAssetBase = 'https://anatomy-assets.example/latest';

class FakeCache {
  readonly entries = new Map<string, Response>();
  async match(request: string | Request): Promise<Response | undefined> {
    const key = typeof request === 'string' ? request : request.url;
    const hit = this.entries.get(key);
    return hit ? hit.clone() : undefined;
  }
  async put(request: string | Request, response: Response): Promise<void> {
    const key = typeof request === 'string' ? request : request.url;
    this.entries.set(key, response.clone());
  }
  async addAll(): Promise<void> {}
  async keys(): Promise<Request[]> {
    return [...this.entries.keys()].map((url) => new Request(url));
  }
}

function createSwHarness(options: { fetchImpl?: (input: RequestInfo | URL) => Promise<Response> } = {}) {
  const listeners = new Map<string, (event: unknown) => void>();
  const store = new Map<string, FakeCache>();
  const caches = {
    open: async (name: string) => {
      let cache = store.get(name);
      if (!cache) {
        cache = new FakeCache();
        store.set(name, cache);
      }
      return cache;
    },
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  };
  const self = {
    location: { origin },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    clients: { matchAll: async () => [], openWindow: async () => null },
    registration: { showNotification: async () => {} },
  };
  const fetchCalls: string[] = [];
  const fetchMock = async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push(url);
    if (options.fetchImpl) return options.fetchImpl(input);
    return new Response(`body:${url}`, { status: 200 });
  };

  vm.runInNewContext(source, { self, URL, Response, Request, fetch: fetchMock, caches });

  function postMessage(data: unknown) {
    listeners.get('message')?.({ data });
  }

  async function dispatchFetch(url: string, method = 'GET'): Promise<Response | null> {
    const request = new Request(url, { method });
    let respondedWith: Promise<Response> | null = null;
    const pending: Promise<unknown>[] = [];
    listeners.get('fetch')?.({
      request,
      respondWith: (promise: Promise<Response>) => { respondedWith = promise; },
      waitUntil: (promise: Promise<unknown>) => { pending.push(promise); },
    });
    if (!respondedWith) return null;
    const response = await (respondedWith as Promise<Response>);
    await Promise.all(pending);
    return response;
  }

  return { postMessage, dispatchFetch, fetchCalls, store };
}

test('sw.js caches .glb and muscle-mask.png cache-first after configure-anatomy-assets', async () => {
  const harness = createSwHarness();
  const glbUrl = `${configuredAssetBase}/motions/squat/model.glb`;
  const maskUrl = `${configuredAssetBase}/muscle-mask.png`;

  // Before configuration, external asset URL is passed through without writing to anatomy-assets-v1.
  const unconfiguredResponse = await harness.dispatchFetch(glbUrl);
  assert.ok(unconfiguredResponse);
  assert.equal(harness.fetchCalls.length, 1);
  assert.equal(harness.store.get('anatomy-assets-v1')?.entries.size ?? 0, 0);

  harness.postMessage({ type: 'configure-anatomy-assets', assetBaseUrl: configuredAssetBase });

  const first = await harness.dispatchFetch(glbUrl);
  assert.ok(first);
  assert.equal(await first.text(), `body:${glbUrl}`);
  assert.equal(harness.fetchCalls.length, 2);

  // Second request hits cache without hitting network fetch.
  const second = await harness.dispatchFetch(glbUrl);
  assert.ok(second);
  assert.equal(await second.text(), `body:${glbUrl}`);
  assert.equal(harness.fetchCalls.length, 2);

  const maskResponse = await harness.dispatchFetch(maskUrl);
  assert.ok(maskResponse);
  assert.equal(harness.fetchCalls.length, 3);
  assert.ok(harness.store.get('anatomy-assets-v1')?.entries.has(glbUrl));
  assert.ok(harness.store.get('anatomy-assets-v1')?.entries.has(maskUrl));
});

test('sw.js handles manifest.json and /latest/ network-first with cached offline fallback, and isolates origins', async () => {
  let failNetwork = false;
  const harness = createSwHarness({
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (failNetwork) throw new Error('offline');
      return new Response(JSON.stringify({ source: url }), { status: 200 });
    },
  });

  harness.postMessage({ type: 'configure-anatomy-assets', assetBaseUrl: rollingAssetBase });
  const manifestUrl = `${rollingAssetBase}/motions/manifest.json`;
  const rollingGlb = `${rollingAssetBase}/motions/hinge/model.glb`;

  // Unconfigured third-party origin is never intercepted.
  assert.equal(await harness.dispatchFetch('https://unconfigured.invalid/v0.2.0/motions/x.glb'), null);

  // Manifest is fetched network-first and cached.
  const liveManifest = await harness.dispatchFetch(manifestUrl);
  assert.ok(liveManifest);
  assert.equal(JSON.parse(await liveManifest.text()).source, manifestUrl);

  // Rolling /latest/ glb goes network-first and caches.
  const liveGlb = await harness.dispatchFetch(rollingGlb);
  assert.ok(liveGlb);

  // Offline: serves previously cached responses seamlessly.
  failNetwork = true;
  const cachedManifest = await harness.dispatchFetch(manifestUrl);
  assert.ok(cachedManifest);
  assert.equal(JSON.parse(await cachedManifest.text()).source, manifestUrl);

  const cachedRollingGlb = await harness.dispatchFetch(rollingGlb);
  assert.ok(cachedRollingGlb);
  assert.equal(cachedRollingGlb.status, 200);
});
