import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Runs public/sw.js against an in-memory Cache Storage and loads the dashboard
// a few times, the way the installed app would, to check what it writes.
const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const origin = 'https://coaching.example';
const keyOf = (request: Request | string) => typeof request === 'string' ? new URL(request, origin).href : request.url;

class FakeCache {
  entries = new Map<string, { request: Request; body: ArrayBuffer; init: ResponseInit }>();
  puts: string[] = [];
  async match(request: Request | string) {
    const entry = this.entries.get(keyOf(request));
    return entry ? new Response(entry.body, entry.init) : undefined;
  }
  async put(request: Request | string, response: Response) {
    const url = keyOf(request);
    this.puts.push(new URL(url).pathname);
    this.entries.set(url, { request: new Request(url), body: await response.arrayBuffer(), init: { status: response.status, headers: response.headers } });
  }
  async delete(request: Request | string) { return this.entries.delete(keyOf(request)); }
  async keys() { return [...this.entries.values()].map((entry) => entry.request); }
}

function fakeWorker() {
  const listeners = new Map<string, (event: unknown) => void>();
  const stores = new Map<string, FakeCache>();
  const open = (name: string) => { if (!stores.has(name)) stores.set(name, new FakeCache()); return stores.get(name)!; };
  const clock = { now: 0 };
  const self = {
    location: { origin },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    clients: { get: async () => ({ url: `${origin}/dashboard` }) },
  };
  const caches = { open: async (name: string) => open(name), keys: async () => [...stores.keys()] };
  // Same-origin responses, and their clones, are `basic` in a real worker.
  const basic = (body: string, contentType: string): Response => {
    const response = new Response(body, { headers: { 'content-type': contentType } });
    return Object.defineProperties(response, { type: { value: 'basic' }, clone: { value: () => basic(body, contentType) } });
  };
  const fetch = async (request: Request) => new URL(request.url).pathname === '/dashboard'
    ? basic('<html><body data-signed-in-as="client@example.com"></body></html>', 'text/html')
    : basic('console.log(1)', 'text/javascript');
  vm.runInNewContext(source, { self, URL, Response, Request, Headers, fetch, caches, Date: { now: () => clock.now } });

  async function dispatch(path: string, init: { mode?: string; destination?: string }) {
    const request = new Request(`${origin}${path}`);
    Object.defineProperties(request, { mode: { value: init.mode ?? 'no-cors' }, destination: { value: init.destination ?? '' } });
    let responded: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    listeners.get('fetch')!({ request, clientId: 'dashboard-tab', respondWith: (promise: Promise<Response>) => { responded = promise; }, waitUntil: (promise: Promise<unknown>) => waits.push(promise) });
    await responded;
    await Promise.all(waits);
  }

  // One dashboard load at `at`: the page, then the build files it uses.
  async function load(at: number, files: string[]) {
    clock.now = at;
    await dispatch('/dashboard', { mode: 'navigate' });
    clock.now = at + 10;
    for (const file of files) await dispatch(file, { destination: 'script' });
  }

  return { load, dashboardCache: () => open('dashboard-v4') };
}

test('a dashboard load stamps an already stored build file instead of writing it again, and old files are still pruned', async () => {
  const worker = fakeWorker();
  await worker.load(100, ['/_astro/kept.abc.js', '/_astro/old.def.js']);
  await worker.load(200, ['/_astro/kept.abc.js']);
  await worker.load(300, ['/_astro/kept.abc.js']);

  const cache = worker.dashboardCache();
  assert.deepEqual(cache.puts.filter((path) => path === '/_astro/kept.abc.js'), ['/_astro/kept.abc.js']);
  assert.deepEqual([...cache.entries.keys()].map((url) => new URL(url).pathname).sort(), ['/_astro/kept.abc.js', '/dashboard']);
});

test('a dashboard load treats /_coach/ hashed assets as immutable build files alongside /_astro/', async () => {
  const worker = fakeWorker();
  await worker.load(100, ['/_coach/kept.abc.js', '/_coach/old.def.js']);
  await worker.load(200, ['/_coach/kept.abc.js']);
  await worker.load(300, ['/_coach/kept.abc.js']);

  const cache = worker.dashboardCache();
  assert.deepEqual(cache.puts.filter((path) => path === '/_coach/kept.abc.js'), ['/_coach/kept.abc.js']);
  assert.deepEqual([...cache.entries.keys()].map((url) => new URL(url).pathname).sort(), ['/_coach/kept.abc.js', '/dashboard']);
});
