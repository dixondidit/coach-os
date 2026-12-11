import assert from 'node:assert/strict';
import test from 'node:test';
import { POST } from '../tools/coach-os/src/pages/api/client-communication';

test('communication accepts the configured HTTPS ingress and rejects other origins', async () => {
  const previous = { origin: process.env.COACH_OS_PUBLIC_ORIGIN, api: process.env.COACH_OS_LIBRARY_API_URL, fetch: globalThis.fetch };
  process.env.COACH_OS_PUBLIC_ORIGIN = 'https://coachos.example.ts.net';
  process.env.COACH_OS_LIBRARY_API_URL = 'https://service.example.test';
  let forwarded = 0;
  globalThis.fetch = async () => { forwarded++; return Response.json({ error: 'Missing email' }, { status: 400 }); };
  const post = (origin?: string, forwardedOrigin?: string) => POST({ request: new Request('http://coachos.example.ts.net/api/client-communication', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...(forwardedOrigin ? { 'X-Forwarded-Host': forwardedOrigin, 'X-Forwarded-Proto': 'https' } : {}) }, body: '{}',
  }) } as any);
  try {
    assert.equal((await post('https://coachos.example.ts.net')).status, 400);
    assert.equal(forwarded, 1);
    for (const origin of [undefined, 'null', 'https://evil.test', 'http://coachos.example.ts.net']) {
      assert.equal((await post(origin, 'evil.test')).status, 403);
    }
    assert.equal(forwarded, 1);
    delete process.env.COACH_OS_PUBLIC_ORIGIN;
    assert.equal((await post('http://coachos.example.ts.net')).status, 400);
    assert.equal((await post('https://evil.test', 'evil.test')).status, 403);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of [['COACH_OS_PUBLIC_ORIGIN', previous.origin], ['COACH_OS_LIBRARY_API_URL', previous.api]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  }
});
