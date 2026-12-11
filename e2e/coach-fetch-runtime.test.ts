import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { GET, POST } from '../tools/coach-os/src/pages/api/client-communication';

test('Coach service fetch keeps authentication and origin checks; timed abort closes a stalled request', async () => {
  const received: Array<{ path: string; id: string | undefined; secret: string | undefined; body: string }> = [];
  const server = createServer(async (request, response) => {
    if (request.url?.includes('filter=slow')) return;
    let body = '';
    for await (const chunk of request) body += String(chunk);
    received.push({
      path: request.url || '',
      id: request.headers['cf-access-client-id'] as string | undefined,
      secret: request.headers['cf-access-client-secret'] as string | undefined,
      body,
    });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"ok":true}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const upstream = `http://127.0.0.1:${address.port}`;
  const saved = Object.fromEntries(['COACH_OS_LIBRARY_API_URL', 'COACH_OS_SERVICE_ID', 'COACH_OS_SERVICE_SECRET', 'COACH_OS_PUBLIC_ORIGIN'].map((key) => [key, process.env[key]]));
  process.env.COACH_OS_LIBRARY_API_URL = upstream;
  process.env.COACH_OS_SERVICE_ID = 'synthetic-id';
  process.env.COACH_OS_SERVICE_SECRET = 'synthetic-secret';
  process.env.COACH_OS_PUBLIC_ORIGIN = 'https://coach.example';
  try {
    const get = await GET({ request: new Request('https://coach.example/api/client-communication?email=synthetic@example.invalid') } as Parameters<typeof GET>[0]);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('Cache-Control'), 'private, no-store');
    assert.deepEqual(await get.json(), { ok: true });
    assert.equal(received[0].path, '/api/admin/communication?email=synthetic%40example.invalid');
    assert.equal(received[0].id, 'synthetic-id');
    assert.equal(received[0].secret, 'synthetic-secret');

    const forbidden = await POST({ request: new Request('https://coach.example/api/client-communication', { method: 'POST', headers: { Origin: 'https://foreign.example' }, body: '{}' }) } as Parameters<typeof POST>[0]);
    assert.equal(forbidden.status, 403);
    assert.equal(received.length, 1);

    const accepted = await POST({ request: new Request('https://coach.example/api/client-communication', { method: 'POST', headers: { Origin: 'https://coach.example' }, body: '{"action":"read"}' }) } as Parameters<typeof POST>[0]);
    assert.equal(accepted.status, 200);
    assert.equal(received[1].body, '{"action":"read"}');

    const originalTimeout = AbortSignal.timeout;
    try {
      AbortSignal.timeout = ((milliseconds: number) => originalTimeout(Math.min(milliseconds, 50))) as typeof AbortSignal.timeout;
      const timedOut = await GET({ request: new Request('https://coach.example/api/client-communication?filter=slow') } as Parameters<typeof GET>[0]);
      assert.equal(timedOut.status, 502);
      assert.equal(timedOut.headers.get('Cache-Control'), 'private, no-store');
      assert.equal(JSON.stringify(await timedOut.json()).includes('synthetic-secret'), false);
    } finally {
      AbortSignal.timeout = originalTimeout;
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
