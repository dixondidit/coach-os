import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { onRequest } from '../tools/coach-os/src/middleware';

const payload = JSON.stringify({ workouts: ['Café', 'Lunge × 8'].join(' ').repeat(300) });

function read(encoding: string | null, path = '/api/client-workspace', response = new Response(payload, {
  headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store', vary: 'Origin', 'content-length': String(Buffer.byteLength(payload)) },
})) {
  const url = new URL(path, 'http://localhost');
  const request = new Request(url, { headers: encoding === null ? {} : { 'accept-encoding': encoding } });
  return onRequest({ request, url } as any, async () => response);
}

test('Studio negotiates gzip for workspace JSON and keeps response privacy and existing variance', async () => {
  for (const encoding of ['br, gzip, deflate', 'GZip; q=0.5', '*']) {
    const res = await read(encoding);
    assert.equal(res.headers.get('content-encoding'), 'gzip');
    assert.equal(res.headers.get('content-length'), null);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('vary'), 'Origin, Accept-Encoding');
    assert.equal(gunzipSync(await res.arrayBuffer()).toString(), payload);
  }
  for (const encoding of [null, 'br', 'gzip;q=0, *;q=1', '*;q=0', 'gzip;q=0.2, identity;q=1']) {
    const res = await read(encoding);
    assert.equal(res.headers.get('content-encoding'), null);
    assert.match(res.headers.get('vary')!, /Accept-Encoding/);
    assert.equal(await res.text(), payload);
  }
});

test('compression leaves other routes, media, encoded data and errors alone', async () => {
  const other = Response.json({ payload });
  assert.equal(await read('gzip', '/api/session-audio', other), other);
  for (const res of [
    new Response(payload, { headers: { 'content-type': 'video/mp4' } }),
    Response.json({ payload }, { headers: { 'content-encoding': 'br' } }),
    Response.json({ payload }, { headers: { 'cache-control': 'no-transform' } }),
    Response.json({ payload }, { status: 400 }),
  ]) assert.equal(await read('gzip', '/api/client-communication', res), res);
});
