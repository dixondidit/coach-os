import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { pushPayload } from '../src/lib/pushNotifications';

// Runs public/sw.js in a stand-in worker scope and dispatches the push events
// a phone would, so the handlers are checked without a real push service.
const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const origin = 'https://coaching.example';

type FakeWindow = { url: string; focused: boolean; posted: unknown[]; navigate: (url: string) => Promise<FakeWindow | null>; focus: () => Promise<FakeWindow>; postMessage: (message: unknown) => void };

function fakeWorker(options: { windows?: FakeWindow[]; resubscribe?: { endpoint: string } } = {}) {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Array<{ title: string; options: { tag?: string; data?: { url: string } } }> = [];
  const opened: string[] = [];
  const posts: Array<{ path: string; body: unknown }> = [];
  const subscribeCalls: unknown[] = [];
  const self = {
    location: { origin },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    registration: {
      showNotification: async (title: string, notificationOptions: never) => { shown.push({ title, options: notificationOptions }); },
      pushManager: {
        subscribe: async (subscribeOptions: unknown) => {
          subscribeCalls.push(subscribeOptions);
          const next = options.resubscribe;
          return next ? { endpoint: next.endpoint, toJSON: () => ({ endpoint: next.endpoint, keys: { p256dh: 'p', auth: 'a' } }) } : null;
        },
      },
    },
    clients: {
      matchAll: async () => options.windows ?? [],
      openWindow: async (url: string) => { opened.push(url); return null; },
    },
  };
  const fetch = async (path: string, init: { body: string }) => { posts.push({ path, body: JSON.parse(init.body) }); return new Response('{}'); };
  vm.runInNewContext(source, { self, URL, Response, Request, fetch, caches: {} });

  async function dispatch(type: string, event: Record<string, unknown>) {
    const pending: Promise<unknown>[] = [];
    listeners.get(type)!({ ...event, waitUntil: (promise: Promise<unknown>) => pending.push(promise) });
    await Promise.all(pending);
  }
  return { dispatch, shown, opened, posts, subscribeCalls };
}

function fakeWindow(url: string, navigateTo: 'works' | 'fails' = 'works'): FakeWindow {
  const window: FakeWindow = {
    url,
    focused: false,
    posted: [],
    postMessage: (message) => { window.posted.push(message); },
    navigate: async (next) => { if (navigateTo === 'fails') throw new TypeError('not controlled'); window.url = next; return window; },
    focus: async () => { window.focused = true; return window; },
  };
  return window;
}

const pushData = (value: unknown) => ({ data: { json: () => value } });
const click = (url: unknown) => {
  const notification = { data: { url }, closed: false, close() { notification.closed = true; } };
  return notification;
};

test('each push notice shows its title and remembers its dashboard page', async () => {
  for (const notice of ['message', 'plan', 'recap', 'workout'] as const) {
    const worker = fakeWorker();
    const payload = pushPayload(notice);
    await worker.dispatch('push', pushData(payload));
    // JSON round trip: the notification options are objects from the worker's realm.
    assert.deepEqual(JSON.parse(JSON.stringify(worker.shown)), [{ title: payload.title, options: { icon: '/icons/icon-192.png', tag: payload.url, renotify: true, data: { url: `${origin}${payload.url}` } } }]);
  }
});

test('a push without a usable payload still shows a notification that opens the dashboard', async () => {
  for (const event of [{}, pushData({ title: '', url: 'https://evil.example/dashboard' }), { data: { json: () => { throw new SyntaxError('not JSON'); } } }, pushData({ title: 'Hi', url: '/offline' })]) {
    const worker = fakeWorker();
    await worker.dispatch('push', event);
    assert.equal(worker.shown.length, 1);
    assert.equal(worker.shown[0].options.data?.url, `${origin}/dashboard`);
  }
});

test('tapping a notification with no app window open opens its page', async () => {
  const worker = fakeWorker();
  const notification = click(`${origin}/dashboard/messages`);
  await worker.dispatch('notificationclick', { notification });
  assert.equal(notification.closed, true);
  assert.deepEqual(worker.opened, [`${origin}/dashboard/messages`]);
});

test('tapping a notification focuses the window already on that page and tells it to refresh', async () => {
  const other = fakeWindow(`${origin}/dashboard`);
  const messages = fakeWindow(`${origin}/dashboard/messages`);
  const worker = fakeWorker({ windows: [other, messages] });
  await worker.dispatch('notificationclick', { notification: click(`${origin}/dashboard/messages`) });
  assert.equal(messages.focused, true);
  // JSON round trip: the message is an object from the worker's realm.
  assert.deepEqual(JSON.parse(JSON.stringify(messages.posted)), [{ type: 'notification-refresh' }]);
  assert.equal(other.url, `${origin}/dashboard`);
  assert.deepEqual(other.posted, []);
  assert.deepEqual(worker.opened, []);
});

test('tapping a workout notification reloads an open workout page, which may still show another day', async () => {
  const workout = fakeWindow(`${origin}/dashboard`);
  let navigations = 0;
  const navigate = workout.navigate;
  workout.navigate = async (next) => { navigations += 1; return navigate(next); };
  const worker = fakeWorker({ windows: [workout] });
  await worker.dispatch('notificationclick', { notification: click(`${origin}/dashboard`) });
  assert.equal(navigations, 1);
  assert.equal(workout.focused, true);
  // The reload already reads afresh, so no refresh signal is sent.
  assert.deepEqual(workout.posted, []);
  assert.deepEqual(worker.opened, []);
});

test('tapping a notification moves an open app window to the page, or opens one if it cannot', async () => {
  const open = fakeWindow(`${origin}/dashboard/library`);
  const worker = fakeWorker({ windows: [open] });
  await worker.dispatch('notificationclick', { notification: click(`${origin}/dashboard/messages`) });
  assert.equal(open.url, `${origin}/dashboard/messages`);
  assert.equal(open.focused, true);
  assert.deepEqual(open.posted, []);
  assert.deepEqual(worker.opened, []);

  const uncontrolled = fakeWorker({ windows: [fakeWindow(`${origin}/dashboard/library`, 'fails')] });
  await uncontrolled.dispatch('notificationclick', { notification: click('https://evil.example/') });
  assert.deepEqual(uncontrolled.opened, [`${origin}/dashboard`]);
});

test('a replaced subscription is stored and the old one removed', async () => {
  const oldSubscription = { endpoint: 'https://push.example/old', options: { applicationServerKey: new ArrayBuffer(65) } };
  const newSubscription = { endpoint: 'https://push.example/new', toJSON: () => ({ endpoint: 'https://push.example/new', keys: { p256dh: 'p', auth: 'a' } }) };
  const worker = fakeWorker();
  await worker.dispatch('pushsubscriptionchange', { oldSubscription, newSubscription });
  assert.deepEqual(worker.posts, [
    { path: '/api/push/subscribe', body: { endpoint: 'https://push.example/new', keys: { p256dh: 'p', auth: 'a' } } },
    { path: '/api/push/unsubscribe', body: { endpoint: 'https://push.example/old' } },
  ]);
  assert.deepEqual(worker.subscribeCalls, []);
});

test('an expired subscription is renewed with the same key, or just removed when that fails', async () => {
  const applicationServerKey = new ArrayBuffer(65);
  const oldSubscription = { endpoint: 'https://push.example/old', options: { applicationServerKey } };
  const renewed = fakeWorker({ resubscribe: { endpoint: 'https://push.example/renewed' } });
  await renewed.dispatch('pushsubscriptionchange', { oldSubscription, newSubscription: null });
  // The options object comes from the worker's realm, so compare its fields rather than the object.
  const [options] = renewed.subscribeCalls as Array<{ userVisibleOnly: boolean; applicationServerKey: ArrayBuffer }>;
  assert.equal(renewed.subscribeCalls.length, 1);
  assert.equal(options.userVisibleOnly, true);
  assert.equal(options.applicationServerKey, applicationServerKey);
  assert.deepEqual(renewed.posts.map((post) => post.path), ['/api/push/subscribe', '/api/push/unsubscribe']);

  const failed = fakeWorker();
  await failed.dispatch('pushsubscriptionchange', { oldSubscription, newSubscription: null });
  assert.deepEqual(failed.posts, [{ path: '/api/push/unsubscribe', body: { endpoint: 'https://push.example/old' } }]);
});
