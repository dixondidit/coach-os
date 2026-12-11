import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveClientFileNote } from '../tools/coach-os/src/lib/clientFileNoteResolve';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('resolving a saved note posts the outcome with the service token and checks production confirmed it (issue #295)', async () => {
  process.env.COACH_OS_SERVICE_ID = 'service-id';
  process.env.COACH_OS_SERVICE_SECRET = 'service-secret';
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), init });
    return json({ fileNote: { note: 'n', state: 'declined', marked_at: 1, resolved_at: 2 } });
  };
  await resolveClientFileNote({ apiUrl: 'https://worker.test', email: 'client@example.com', messageId: 'm-1', outcome: 'declined', fetch: fetchImpl });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://worker.test/api/admin/communication?email=client%40example.com');
  assert.equal(seen[0].init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(seen[0].init?.body)), { action: 'file-note-resolve', messageId: 'm-1', outcome: 'declined' });
  const headers = seen[0].init?.headers as Record<string, string>;
  assert.equal(headers['CF-Access-Client-Id'], 'service-id');
  assert.equal(headers['CF-Access-Client-Secret'], 'service-secret');

  await assert.rejects(
    resolveClientFileNote({ apiUrl: 'https://worker.test', email: 'client@example.com', messageId: 'm-1', outcome: 'approved', fetch: async () => json({ error: 'This note was already declined' }, 409) }),
    /m-1: This note was already declined/,
  );
  await assert.rejects(
    resolveClientFileNote({ apiUrl: 'https://worker.test', email: 'client@example.com', messageId: 'm-1', outcome: 'approved', fetch: async () => new Response('login', { status: 200, headers: { 'Content-Type': 'text/html' } }) }),
    /did not confirm the note as approved/,
  );
});
