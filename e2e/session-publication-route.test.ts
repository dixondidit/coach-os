import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { emptySessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { GET, POST } from '../tools/coach-os/src/pages/api/session-publication';
const origin = 'https://coach.example.test';
process.env.COACH_OS_SESSION_DATA_DIR = await mkdtemp(join(tmpdir(), 'session-publish-route-'));
process.env.COACH_OS_PUBLIC_ORIGIN = origin;
const context = (request: Request) => ({ request }) as Parameters<typeof GET>[0];
test.after(async () => { getSessionStore().close(); await rm(process.env.COACH_OS_SESSION_DATA_DIR!, { recursive: true, force: true }); });

test('private publication route rejects foreign/missing/null origins and cross-client lookup', async () => {
  const draft = emptySessionDraft('2026-09-16', 'Synthetic');
  draft.recap.overview = 'Synthetic overview'; draft.recap.takeaways = 'Synthetic takeaway';
  draft.dictation = { status: 'not_captured', note: '', reason: 'Fixture' };
  let session = getSessionStore().create('client@example.com', draft);
  session = getSessionStore().approve(session.clientEmail, session.id, session.revision, 'recap');
  const body = JSON.stringify({ email: session.clientEmail, id: session.id, revision: session.revision, action: 'publish' });
  for (const value of [null, 'null', 'https://foreign.example.test']) {
    const response = await POST(context(new Request(`${origin}/api/session-publication`, { method: 'POST', headers: value ? { Origin: value } : {}, body })));
    assert.equal(response.status, 403);
  }
  const foreign = await GET(context(new Request(`${origin}/api/session-publication?email=other@example.com&id=${session.id}`)));
  assert.equal(foreign.status, 404);
  const read = await GET(context(new Request(`${origin}/api/session-publication?email=${session.clientEmail}&id=${session.id}`)));
  assert.equal(read.headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await read.json()).publication.state, 'unpublished');
  delete process.env.COACH_OS_LIBRARY_API_URL;
  const unconfigured = await POST(context(new Request(`${origin}/api/session-publication`, { method: 'POST', headers: { Origin: origin }, body })));
  assert.equal(unconfigured.status, 503);
  assert.equal(getSessionStore().publicationStatus(session.clientEmail, session.id).state, 'unpublished');
});

test('publication endpoint loads the approved server snapshot and ignores browser-supplied content', async () => {
  const draft = emptySessionDraft('2026-09-16', 'PRIVATE title');
  draft.recap.overview = 'Approved overview'; draft.recap.takeaways = 'Approved takeaway';
  draft.dictation = { status: 'not_captured', note: 'PRIVATE dictation', reason: 'Fixture' };
  let session = getSessionStore().create('client@example.com', draft);
  session = getSessionStore().approve(session.clientEmail, session.id, session.revision, 'recap');
  process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.example.test';
  process.env.COACH_OS_SERVICE_ID = 'synthetic-id'; process.env.COACH_OS_SERVICE_SECRET = 'synthetic-secret';
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    calls++;
    assert.equal(String(input), 'https://worker.example.test/api/admin/session-recaps');
    const sent = JSON.parse(String(init?.body));
    assert.equal(sent.overview, 'Approved overview');
    assert.equal(sent.recap.takeaways, 'Approved takeaway');
    assert.equal(JSON.stringify(sent).includes('PRIVATE'), false);
    assert.equal(JSON.stringify(sent).includes('Injected'), false);
    return Response.json({ receipt: { publicationId: sent.publicationId, sessionId: sent.sessionId, clientEmail: sent.clientEmail, revision: sent.revision, publishedAt: Date.now() } });
  };
  try {
    const body = { email: session.clientEmail, id: session.id, revision: session.revision, action: 'publish', overview: 'Injected browser content', recap: { takeaways: 'Injected' } };
    const post = (data: unknown) => POST(context(new Request(`${origin}/api/session-publication`, { method: 'POST', headers: { Origin: origin }, body: JSON.stringify(data) })));
    assert.equal((await post({ ...body, email: 'other@example.com' })).status, 404);
    assert.equal((await post({ ...body, revision: session.revision - 1 })).status, 409);
    assert.equal(calls, 0);
    const published = await post(body);
    assert.equal(published.status, 200);
    assert.equal((await published.json()).publication.state, 'published');
    await post(body);
    assert.equal(calls, 1, 'Duplicate browser action returns durable status without another send');
  } finally { globalThis.fetch = originalFetch; }
});
