import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientDashboardProxy, parseClientDashboardPath } from '../tools/coach-os/src/lib/clientDashboardProxy';

const originalFetch = globalThis.fetch;
const originalEnv = {
  url: process.env.COACH_OS_LIBRARY_API_URL,
  id: process.env.COACH_OS_SERVICE_ID,
  secret: process.env.COACH_OS_SERVICE_SECRET,
};

function configure(url = 'https://worker.example.test/base/path') {
  process.env.COACH_OS_LIBRARY_API_URL = url;
  process.env.COACH_OS_SERVICE_ID = 'service-id-test';
  process.env.COACH_OS_SERVICE_SECRET = 'service-secret-test';
}

function restore() {
  globalThis.fetch = originalFetch;
  if (originalEnv.url === undefined) delete process.env.COACH_OS_LIBRARY_API_URL;
  else process.env.COACH_OS_LIBRARY_API_URL = originalEnv.url;
  if (originalEnv.id === undefined) delete process.env.COACH_OS_SERVICE_ID;
  else process.env.COACH_OS_SERVICE_ID = originalEnv.id;
  if (originalEnv.secret === undefined) delete process.env.COACH_OS_SERVICE_SECRET;
  else process.env.COACH_OS_SERVICE_SECRET = originalEnv.secret;
}

test('path parsing binds an allowlisted resource to a normalized encoded client email', () => {
  assert.deepEqual(parseClientDashboardPath('Alex%40Example.test/workout'), { email: 'alex@example.test', resource: 'workout' });
  assert.deepEqual(parseClientDashboardPath('alex%40example.test/activity'), { email: 'alex@example.test', resource: 'activity' });
  assert.deepEqual(parseClientDashboardPath('alex%40example.test/media/playback/media-asset%3Aabc'), { email: 'alex@example.test', resource: 'media/playback/media-asset%3Aabc' });
  assert.equal(parseClientDashboardPath('alex%40example.test/admin'), null);
  assert.equal(parseClientDashboardPath('alex%40example.test/media/upload/media-asset%3Aabc'), null);
  assert.equal(parseClientDashboardPath('alex%40example.test/media/playback/a/b'), null);
  assert.equal(parseClientDashboardPath('bad%ZZ/workout'), null);
});

test('path parsing allows a message video playback resource by message id only', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(parseClientDashboardPath(`alex%40example.test/communication/videos/${id}/playback`), { email: 'alex@example.test', resource: `communication/videos/${id}/playback` });
  assert.equal(parseClientDashboardPath(`alex%40example.test/communication/videos/${id}/archive-source`), null);
  assert.equal(parseClientDashboardPath(`alex%40example.test/communication/videos/${id}/archived`), null);
  assert.equal(parseClientDashboardPath('alex%40example.test/communication/videos/not-a-uuid/playback'), null);
  // A coach reply's images are read the same way (issue #287).
  assert.deepEqual(parseClientDashboardPath(`alex%40example.test/communication/images/${id}/delivery`), { email: 'alex@example.test', resource: `communication/images/${id}/delivery` });
  assert.equal(parseClientDashboardPath('alex%40example.test/communication/images/not-a-uuid/delivery'), null);
  assert.equal(parseClientDashboardPath(`alex%40example.test/communication/videos/${id}/playback/x`), null);
});

test('a message video keeps its expired and processing answers in the preview', async () => {
  configure();
  const id = '11111111-1111-4111-8111-111111111111';
  try {
    for (const [status, error] of [[410, 'This video has expired'], [409, 'This video is still processing']] as const) {
      globalThis.fetch = async () => Response.json({ error }, { status });
      const response = await clientDashboardProxy(`alex%40example.test/communication/videos/${id}/playback`, new URL('https://coach-os.example.test/'));
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { error });
    }
    globalThis.fetch = async () => Response.json({ error: 'internal provider detail' }, { status: 410 });
    const masked = await clientDashboardProxy(`alex%40example.test/communication/videos/${id}/playback`, new URL('https://coach-os.example.test/'));
    assert.notEqual((await masked.json()).error, 'internal provider detail');
  } finally { restore(); }
});

test('proxy binds email and resource from route path and sends service headers server-side', async () => {
  configure();
  let calledUrl: URL | undefined;
  let calledOptions: RequestInit | undefined;
  globalThis.fetch = async (input, init) => {
    calledUrl = new URL(String(input)); calledOptions = init;
    return Response.json({ ok: true });
  };
  try {
    const requestUrl = new URL('https://coach-os.example.test/api/client-dashboard/alex?email=attacker%40example.test&resource=admin&impersonate=attacker%40example.test&conversationId=thread-1&filter=unread');
    const response = await clientDashboardProxy('Alex%40Example.test/communication', requestUrl);
    assert.equal(response.status, 200);
    assert.equal(calledUrl?.origin, 'https://worker.example.test');
    assert.equal(calledUrl?.pathname, '/api/admin/client-dashboard');
    assert.equal(calledUrl?.searchParams.get('email'), 'alex@example.test');
    assert.equal(calledUrl?.searchParams.get('resource'), 'communication');
    assert.equal(calledUrl?.searchParams.get('conversationId'), 'thread-1');
    assert.equal(calledUrl?.searchParams.get('filter'), 'unread');
    assert.equal(calledUrl?.searchParams.has('impersonate'), false);
    assert.equal(calledUrl?.searchParams.has('cursor'), false);
    assert.deepEqual(calledOptions?.headers, {
      'CF-Access-Client-Id': 'service-id-test',
      'CF-Access-Client-Secret': 'service-secret-test',
    });
    assert.equal(calledOptions?.redirect, 'error');
    assert.ok(calledOptions?.signal);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  } finally { restore(); }
});

test('route path rejects unapproved resources before making an upstream request', async () => {
  configure();
  let requested = false;
  globalThis.fetch = async () => { requested = true; return Response.json({ ok: true }); };
  try {
    const response = await clientDashboardProxy('alex%40example.test/admin', new URL('https://coach-os.example.test/?resource=workout'));
    assert.equal(response.status, 400);
    assert.equal(requested, false);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  } finally { restore(); }
});

test('invalid service URL and transport errors return no-store errors without leaking config', async () => {
  configure('not a valid URL containing service-secret-test');
  globalThis.fetch = async () => { throw new Error('unexpected fetch'); };
  try {
    const invalid = await clientDashboardProxy('alex%40example.test/workout', new URL('https://coach-os.example.test/'));
    assert.equal(invalid.status, 502);
    assert.equal(invalid.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(await invalid.text(), /service-secret-test|not a valid URL/);

    configure();
    globalThis.fetch = async () => { throw new Error('service-secret-test at https://internal.example.test'); };
    const failed = await clientDashboardProxy('alex%40example.test/workout', new URL('https://coach-os.example.test/'));
    assert.equal(failed.status, 502);
    assert.equal(failed.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(await failed.text(), /service-secret-test|internal\.example\.test/);
  } finally { restore(); }
});

test('JSON client/media/conversation 404 responses stay 404, while upstream HTML 404 is a service error', async () => {
  configure();
  try {
    globalThis.fetch = async () => Response.json({ error: 'Media not found' }, { status: 404 });
    const notFound = await clientDashboardProxy('alex%40example.test/media/playback/media-asset%3Aabc', new URL('https://coach-os.example.test/'));
    assert.equal(notFound.status, 404);
    assert.deepEqual(await notFound.json(), { error: 'Media not found' });
    assert.equal(notFound.headers.get('Cache-Control'), 'private, no-store');

    globalThis.fetch = async () => Response.json({ error: 'worker-secret internal path' }, { status: 404 });
    const sanitized = await clientDashboardProxy('alex%40example.test/workout', new URL('https://coach-os.example.test/'));
    assert.equal(sanitized.status, 404);
    assert.doesNotMatch(await sanitized.text(), /worker-secret|internal path/);

    globalThis.fetch = async () => new Response('<html>not found</html>', { status: 404, headers: { 'Content-Type': 'text/html' } });
    const oldService = await clientDashboardProxy('alex%40example.test/workout', new URL('https://coach-os.example.test/'));
    assert.equal(oldService.status, 502);
    assert.equal(oldService.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(await oldService.text(), /<html>|worker\.example/);
  } finally { restore(); }
});

test('redirect rejection and upstream failures do not expose upstream details', async () => {
  configure();
  try {
    globalThis.fetch = async (_input, init) => {
      assert.equal(init?.redirect, 'error');
      throw new TypeError('redirect to https://internal.example.test with service-secret-test');
    };
    const redirected = await clientDashboardProxy('alex%40example.test/workout', new URL('https://coach-os.example.test/'));
    assert.equal(redirected.status, 502);
    assert.equal(redirected.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(await redirected.text(), /internal\.example|service-secret-test/);

    globalThis.fetch = async () => Response.json({ error: 'internal service-secret-test' }, { status: 503 });
    const upstreamError = await clientDashboardProxy('alex%40example.test/workout', new URL('https://coach-os.example.test/'));
    assert.equal(upstreamError.status, 503);
    assert.equal(upstreamError.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(await upstreamError.text(), /internal|service-secret-test/);
  } finally { restore(); }
});

test('the preview forwards a Progress exercise read with its key, as the client\'s own fetch path (#524 L9)', async () => {
  configure();
  let calledUrl: URL | undefined;
  globalThis.fetch = async (input) => { calledUrl = new URL(String(input)); return Response.json({ clientEmail: 'alex@example.test', exercise: {} }); };
  try {
    const response = await clientDashboardProxy('alex%40example.test/feedback/progress-exercise', new URL('https://coach-os.example.test/?exercise=id%3Aex-row&impersonate=attacker%40example.test'));
    assert.equal(response.status, 200);
    assert.equal(calledUrl?.searchParams.get('resource'), 'feedback/progress-exercise');
    assert.equal(calledUrl?.searchParams.get('exercise'), 'id:ex-row');
    assert.equal(calledUrl?.searchParams.get('impersonate'), null);
    assert.equal(parseClientDashboardPath('alex%40example.test/feedback/plan-days'), null, 'only the Progress read under feedback/');
  } finally { restore(); }
});

test('the Worker read waits 30 seconds by default and as long as the caller asks otherwise', async () => {
  configure();
  const originalTimeout = AbortSignal.timeout;
  const waits: number[] = [];
  AbortSignal.timeout = (ms) => { waits.push(ms); return originalTimeout.call(AbortSignal, ms); };
  globalThis.fetch = async () => Response.json({ ok: true });
  try {
    await clientDashboardProxy('alex%40example.test/workout', new URL('https://coach-os.example.test/'));
    await clientDashboardProxy('alex%40example.test/workout', new URL('https://coach-os.example.test/'), { timeoutMs: 4_000 });
    assert.deepEqual(waits, [30_000, 4_000]);
  } finally { AbortSignal.timeout = originalTimeout; restore(); }
});

test('a short timeout gives up on a Worker that does not answer', async () => {
  configure();
  // A Worker that never answers: the request ends only when its signal aborts.
  globalThis.fetch = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
  try {
    const started = Date.now();
    const response = await clientDashboardProxy('alex%40example.test/workout', new URL('https://coach-os.example.test/'), { timeoutMs: 50 });
    assert.equal(response.status, 502);
    assert.ok(Date.now() - started < 5_000);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  } finally { restore(); }
});
