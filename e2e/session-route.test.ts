import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { emptySessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { GET, POST, PUT } from '../tools/coach-os/src/pages/api/sessions';
import { GET as AUDIO_GET, POST as AUDIO_POST } from '../tools/coach-os/src/pages/api/session-audio';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';

const origin = 'https://coachos.example.ts.net';
const client = 'client@example.com';
process.env.COACH_OS_SESSION_DATA_DIR = await mkdtemp(join(tmpdir(), 'legacybrand-session-route-test-'));
process.env.COACH_OS_PUBLIC_ORIGIN = origin;

function request(path: string, init: RequestInit = {}) {
  return new Request(`${origin}${path}`, { ...init, headers: { Origin: origin, ...(init.headers || {}) } });
}

function requestWithoutOrigin(path: string, init: RequestInit = {}) {
  return new Request(`${origin}${path}`, init);
}

function context(req: Request) { return { request: req, url: new URL(req.url) } as any; }

test.after(async () => {
  getSessionStore().close();
  await rm(process.env.COACH_OS_SESSION_DATA_DIR!, { recursive: true, force: true });
});

test('session routes enforce same origin for JSON and multipart writes', async () => {
  const body = JSON.stringify({ email: client, date: '2026-09-14', title: 'Origin check' });
  const foreign = await POST(context(request('/api/sessions', { method: 'POST', headers: { Origin: 'https://evil.example' }, body })));
  assert.equal(foreign.status, 403);
  for (const headers of [{}, { Origin: 'null' }, { Origin: 'https://evil.example' }]) {
    const response = await PUT(context(requestWithoutOrigin('/api/sessions', { method: 'PUT', headers: headers as HeadersInit, body })));
    assert.equal(response.status, 403);
  }
  const forwarded = await POST(context(request('/api/sessions', { method: 'POST', headers: { 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'http' }, body })));
  assert.equal(forwarded.status, 201);
});

test('session route creates, lists, reads, saves, and approves a private-safe preview', async () => {
  const createdResponse = await POST(context(request('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: client, date: '2026-09-14', title: 'Route fixture' }) })));
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { session: any };
  const session = created.session;
  const initial = emptySessionDraft(session.date, session.title);
  initial.dictation = { status: 'not_captured', note: 'PRIVATE SHOULD NOT LEAK', reason: 'Synthetic route fixture' };
  initial.recap = { overview: '', topics: [], takeaways: 'Approved takeaway', feedback: 'Client report', nextSteps: 'Agreed next step' };
  const savedResponse = await PUT(context(request(`/api/sessions?email=${client}&id=${session.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: client, id: session.id, revision: session.revision, draft: initial }) })));
  assert.equal(savedResponse.status, 200);
  const saved = await savedResponse.json() as { session: any };
  const malformedSave = await PUT(context(request(`/api/sessions?email=${client}&id=${session.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{not-json' })));
  assert.equal(malformedSave.status, 400);
  const unchanged = await GET(context(request(`/api/sessions?email=${client}&id=${session.id}`)));
  assert.equal((await unchanged.json()).session.recap.takeaways, 'Approved takeaway');
  const approvedResponse = await POST(context(request(`/api/sessions?email=${client}&id=${session.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: client, id: session.id, revision: saved.session.revision, action: 'approve', kind: 'recap' }) })));
  assert.equal(approvedResponse.status, 200);
  const listResponse = await GET(context(request(`/api/sessions?email=${client}`)));
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json() as { sessions: any[] };
  const listed = list.sessions.find((item) => item.id === session.id);
  assert.ok(listed);
  assert.equal('segments' in listed, false);
  assert.equal('notes' in listed, false);
  assert.equal('recap' in listed, false);
  const detailResponse = await GET(context(request(`/api/sessions?email=${client}&id=${session.id}`)));
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json() as { session: any; preview: any };
  assert.equal(detail.preview.recap.takeaways, 'Approved takeaway');
  assert.equal(JSON.stringify(detail.preview).includes('PRIVATE SHOULD NOT LEAK'), false);
  assert.equal(detail.preview.transcript, null);
  const foreignClient = await GET(context(request(`/api/sessions?email=other@example.com&id=${session.id}`)));
  assert.equal(foreignClient.status, 404);
});

test('dictation multipart upload requires recording enabled and audio supports private range reads', async () => {
  const createdResponse = await POST(context(request('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: client, date: '2026-09-15', title: 'Audio fixture' }) })));
  const { session } = await createdResponse.json() as { session: any };
  const form = new FormData();
  form.set('email', client); form.set('id', session.id); form.set('revision', String(session.revision)); form.set('kind', 'dictation');
  form.set('file', new File([Buffer.from('0123456789')], 'coach-private.m4a', { type: 'audio/mp4' }));
  const uploadRequest = request('/api/session-audio', { method: 'POST', body: form });
  const blocked = await AUDIO_POST(context(uploadRequest.clone()));
  assert.equal(blocked.status, 403);
  assert.equal(getSessionStore().audio(client, session.id, 'dictation'), null);
  getSessionStore().setRecordingPreference(client, true, 0);
  const uploaded = await AUDIO_POST(context(uploadRequest));
  assert.equal(uploaded.status, 201);
  const next = await uploaded.json() as { session: any };
  const foreignForm = new FormData();
  foreignForm.set('email', client); foreignForm.set('id', session.id); foreignForm.set('revision', String(next.session.revision)); foreignForm.set('kind', 'dictation');
  foreignForm.set('file', new File([Buffer.from('foreign')], 'foreign.m4a'));
  const rejected = await AUDIO_POST(context(request('/api/session-audio', { method: 'POST', headers: { Origin: 'https://evil.example' }, body: foreignForm })));
  assert.equal(rejected.status, 403);
  const range = await AUDIO_GET(context(request(`/api/session-audio?email=${client}&id=${session.id}&kind=dictation`, { headers: { Range: 'bytes=2-5' } })));
  assert.equal(range.status, 206);
  assert.equal(await range.text(), '2345');
  assert.equal(range.headers.get('Content-Range'), 'bytes 2-5/10');
  const suffix = await AUDIO_GET(context(request(`/api/session-audio?email=${client}&id=${session.id}&kind=dictation`, { headers: { Range: 'bytes=-3' } })));
  assert.equal(suffix.status, 206);
  assert.equal(await suffix.text(), '789');
  const malformed = await AUDIO_GET(context(request(`/api/session-audio?email=${client}&id=${session.id}&kind=dictation`, { headers: { Range: 'bytes=bad' } })));
  assert.equal(malformed.status, 416);
  assert.ok(!malformed.headers.get('Content-Length') || malformed.headers.get('Content-Length') === '0');
  const crossClient = await AUDIO_GET(context(request(`/api/session-audio?email=other@example.com&id=${session.id}&kind=dictation`)));
  assert.equal(crossClient.status, 404);
  const whole = await AUDIO_GET(context(request(`/api/session-audio?email=${client}&id=${session.id}&kind=dictation`)));
  assert.equal(whole.status, 200);
  assert.equal(await whole.text(), '0123456789');
  // A long recording: scrubbing reads only the requested range, never the whole file (#349 A32).
  await truncate(getSessionStore().audio(client, session.id, 'dictation')!.path, 64 * 1024 * 1024);
  const before = process.memoryUsage().arrayBuffers;
  const scrub = await AUDIO_GET(context(request(`/api/session-audio?email=${client}&id=${session.id}&kind=dictation`, { headers: { Range: 'bytes=0-1' } })));
  assert.ok(process.memoryUsage().arrayBuffers - before < 16 * 1024 * 1024, 'a range request does not buffer the recording');
  assert.equal(scrub.headers.get('Content-Range'), `bytes 0-1/${64 * 1024 * 1024}`);
  assert.equal(await scrub.text(), '01');
});
