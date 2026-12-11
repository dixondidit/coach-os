import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';
import { emptySessionDraft, validateSessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { deliverSessionPublication, type PublicationTransport } from '../tools/coach-os/src/lib/sessionPublicationDelivery';
import { latestPublishedRecapsQuery, restorePublishedRecaps, type PublishedRecapRow } from '../tools/coach-os/src/lib/sessionPublicationRestore';
import type { SessionPublicationPayload, SessionPublicationReceipt } from '../src/lib/sessionPublication';

const email = 'fictional@example.com';
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'session-publication-'));
  const store = new SessionStore(dir);
  t.after(async () => { try { store.close(); } catch {} await rm(dir, { recursive: true, force: true }); });
  const draft = emptySessionDraft('2026-09-16', 'PRIVATE narrative title');
  draft.recap = { overview: 'We practiced a comfortable setup.', topics: ['Balance'], takeaways: 'Slow the setup.', feedback: 'You felt steadier.', nextSteps: 'Repeat the agreed practice.' };
  draft.notes.assessment = 'PRIVATE coaching assessment';
  draft.dictation = { status: 'not_captured', note: 'PRIVATE dictation', reason: 'Synthetic fixture only' };
  draft.segments = [{ id: 's1', start: 0, end: 1, speaker: 'coach', text: 'PRIVATE transcript', reviewed: false }];
  const session = store.create(email, draft);
  return { dir, store, session, draft };
}
function receipt(p: SessionPublicationPayload): SessionPublicationReceipt {
  return { publicationId: p.publicationId, sessionId: p.sessionId, clientEmail: p.clientEmail, revision: p.revision, publishedAt: Date.now() };
}
const success: PublicationTransport = async (p) => Response.json({ receipt: receipt(p) });

test('publication requires exact saved approval, scopes the session, and allowlists immutable content', async (t) => {
  const { store, session, draft } = await fixture(t);
  assert.throws(() => store.preparePublication(email, session.id, session.revision), /Approve/);
  const approved = store.approve(email, session.id, session.revision, 'recap');
  assert.throws(() => store.preparePublication('other@example.com', session.id, approved.revision), /not found/);
  assert.throws(() => store.preparePublication(email, session.id, session.revision), /changed/);
  const payload = store.preparePublication(email, session.id, approved.revision);
  assert.equal(JSON.stringify(payload).includes('PRIVATE'), false);
  assert.deepEqual(Object.keys(payload).sort(), ['clientEmail', 'date', 'overview', 'publicationId', 'recap', 'revision', 'sessionId', 'topics'].sort());
  assert.deepEqual(Object.keys(payload.recap).sort(), ['feedback', 'nextSteps', 'takeaways']);
  const edited = store.save(email, session.id, approved.revision, { ...draft, recap: { ...draft.recap, overview: 'Later draft' } });
  assert.equal(edited.approvals.recap, null);
  assert.equal(store.reconciliationPayload(email, session.id).overview, draft.recap.overview);
  assert.equal(store.publicationStatus(email, session.id).pendingRevision, approved.revision);
});

test('lost response survives restart and receipt reconciliation does not send twice or overwrite edits', async (t) => {
  const { dir, store, session, draft } = await fixture(t);
  const approved = store.approve(email, session.id, session.revision, 'recap');
  let remote: SessionPublicationReceipt | null = null;
  let sends = 0;
  const lost: PublicationTransport = async (p, lookup) => {
    if (lookup) return Response.json({ receipt: remote });
    sends += 1; remote = receipt(p); throw new Error('Response lost after commit');
  };
  assert.equal((await deliverSessionPublication(store, email, session.id, approved.revision, 'publish', lost)).state, 'unknown');
  const edited = store.save(email, session.id, approved.revision, { ...draft, recap: { ...draft.recap, topics: ['New draft topic'] } });
  store.close();
  const reopened = new SessionStore(dir);
  try {
    const status = await deliverSessionPublication(reopened, email, session.id, edited.revision, 'reconcile', lost);
    assert.equal(status.state, 'unpublished');
    assert.equal(status.lastPublishedRevision, approved.revision);
    assert.equal(status.pendingRevision, null);
    assert.equal(sends, 1);
    assert.deepEqual(reopened.get(email, session.id)?.recap.topics, ['New draft topic']);
    assert.throws(() => reopened.preparePublication(email, session.id, edited.revision), /Approve/);
    const next = reopened.approve(email, session.id, edited.revision, 'recap');
    assert.equal((await deliverSessionPublication(reopened, email, session.id, next.revision, 'publish', success)).state, 'published');
  } finally { reopened.close(); }
});

test('unknown absent receipt replays the same identity and snapshot; unresolved attempt blocks a new version', async (t) => {
  const { store, session, draft } = await fixture(t);
  const approved = store.approve(email, session.id, session.revision, 'recap');
  let first: SessionPublicationPayload | null = null;
  await deliverSessionPublication(store, email, session.id, approved.revision, 'publish', async (p) => { first = p; throw new Error('connection lost'); });
  let newer = store.save(email, session.id, approved.revision, { ...draft, recap: { ...draft.recap, takeaways: 'New takeaway' } });
  newer = store.approve(email, session.id, newer.revision, 'recap');
  assert.throws(() => store.preparePublication(email, session.id, newer.revision), /Reconcile/);
  let lookups = 0;
  await deliverSessionPublication(store, email, session.id, newer.revision, 'reconcile', async (p, lookup) => {
    assert.deepEqual(p, first);
    if (lookup) { lookups++; return Response.json({ receipt: null }); }
    return Response.json({ receipt: receipt(p) });
  });
  assert.equal(lookups, 1);
  assert.equal(store.publicationStatus(email, session.id).lastPublishedRevision, approved.revision);
  const next = store.preparePublication(email, session.id, newer.revision);
  assert.notEqual(next.publicationId, first!.publicationId);
  assert.equal(next.recap.takeaways, 'New takeaway');
});

test('failed retries retain identity; malformed/mismatched receipts remain unknown; late failures cannot erase success', async (t) => {
  const { store, session } = await fixture(t);
  const approved = store.approve(email, session.id, session.revision, 'recap');
  const failed = await deliverSessionPublication(store, email, session.id, approved.revision, 'publish', async () => new Response('', { status: 403 }));
  assert.equal(failed.state, 'failed');
  const unknown = await deliverSessionPublication(store, email, session.id, approved.revision, 'publish', async (p) => Response.json({ receipt: { ...receipt(p), clientEmail: 'other@example.com' } }));
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.publicationId, failed.publicationId);
  const done = await deliverSessionPublication(store, email, session.id, approved.revision, 'reconcile', success);
  assert.equal(done.state, 'published');
  store.markPublication(done.publicationId!, 'unknown', 'late timeout');
  assert.equal(store.publicationStatus(email, session.id).state, 'published');
  let calls = 0;
  await deliverSessionPublication(store, email, session.id, approved.revision, 'publish', async () => { calls++; throw new Error('should not send'); });
  assert.equal(calls, 0);
});

test('legacy recaps get empty editable metadata; changes version and invalidate approval', async (t) => {
  const { store, session, draft } = await fixture(t);
  const legacy = JSON.parse(JSON.stringify(draft)); delete legacy.recap.overview; delete legacy.recap.topics;
  assert.equal(validateSessionDraft(legacy).recap.overview, '');
  assert.deepEqual(validateSessionDraft(legacy).recap.topics, []);
  for (const recap of [{ ...draft.recap, overview: 'a'.repeat(501) }, { ...draft.recap, topics: ['a'.repeat(61)] }, { ...draft.recap, topics: Array(13).fill('A') }]) {
    assert.throws(() => validateSessionDraft({ ...draft, recap }));
  }
  const approved = store.approve(email, session.id, session.revision, 'recap');
  const saved = store.save(email, session.id, approved.revision, { ...draft, recap: { ...draft.recap, topics: ['Changed'] } });
  assert.equal(saved.revision, approved.revision + 1);
  assert.equal(saved.approvals.recap, null);
});


test('interrupted publishing becomes unknown and the additive table migration preserves legacy sessions', async (t) => {
  const { store, dir, session } = await fixture(t);
  const approved = store.approve(email, session.id, session.revision, 'recap');
  const payload = store.preparePublication(email, session.id, approved.revision);
  store.close();
  const database = new DatabaseSync(join(dir, 'sessions.sqlite'));
  database.prepare('UPDATE session_publication_attempts SET updated_at = ?').run(Date.now() - 60_000);
  database.close();
  let reopened = new SessionStore(dir);
  assert.equal(reopened.publicationStatus(email, session.id).state, 'unknown');
  assert.deepEqual(reopened.reconciliationPayload(email, session.id), payload);
  reopened.close();
  // Simulate the pre-publication schema using this synthetic database only.
  const legacy = new DatabaseSync(join(dir, 'sessions.sqlite'));
  legacy.exec('DROP TABLE session_publication_attempts');
  legacy.close();
  reopened = new SessionStore(dir);
  try {
    assert.equal(reopened.get(email, session.id)?.approvals.recap, approved.revision);
    assert.equal(reopened.get(email, session.id)?.notes.assessment, 'PRIVATE coaching assessment');
    assert.equal(reopened.publicationStatus(email, session.id).state, 'unpublished');
  } finally { reopened.close(); }
});

test('a published recap rebuilds a lost private session, and later edits continue the same revision chain', async (t) => {
  const { store, session, draft } = await fixture(t);
  const approved = store.approve(email, session.id, session.revision, 'recap');
  let remote: SessionPublicationReceipt | null = null;
  const remember: PublicationTransport = async (p) => { remote = receipt(p); return Response.json({ receipt: remote }); };
  assert.equal((await deliverSessionPublication(store, email, session.id, approved.revision, 'publish', remember)).state, 'published');
  const payload = store.reconciliationPayload(email, session.id);
  const row: PublishedRecapRow = { publication_id: payload.publicationId, session_id: payload.sessionId, client_email: payload.clientEmail, revision: payload.revision, payload: JSON.stringify(payload), published_at: remote!.publishedAt };

  // The private database is gone; only production D1 still has the recap.
  const freshDir = await mkdtemp(join(tmpdir(), 'session-restore-'));
  const fresh = new SessionStore(freshDir);
  t.after(async () => { try { fresh.close(); } catch {} await rm(freshDir, { recursive: true, force: true }); });
  assert.deepEqual(restorePublishedRecaps(fresh, [row], { dryRun: true }).map((outcome) => outcome.status), ['would-restore']);
  assert.equal(fresh.get(email, session.id), null, 'a dry run writes nothing');
  assert.deepEqual(restorePublishedRecaps(fresh, [row]).map((outcome) => outcome.status), ['restored']);

  const restored = fresh.get(email, session.id)!;
  assert.equal(restored.revision, approved.revision);
  assert.equal(restored.approvals.recap, approved.revision);
  assert.deepEqual(restored.recap, draft.recap);
  assert.equal(JSON.stringify(restored).includes('PRIVATE'), false, 'private notes, dictation, and transcript are not recoverable from a publication');
  assert.equal(restored.dictation.status, 'needed');
  const status = fresh.publicationStatus(email, session.id);
  assert.equal(status.state, 'published');
  assert.equal(status.lastPublishedRevision, approved.revision);
  assert.equal(status.publicationId, payload.publicationId);
  assert.deepEqual(fresh.preparePublication(email, session.id, restored.revision), payload, 'the restored revision keeps its original publication identity');
  assert.equal(fresh.publicationStatus(email, session.id).state, 'published');

  const current = { date: restored.date, title: restored.title, notes: restored.notes, recap: restored.recap, segments: restored.segments, checklist: restored.checklist, dictation: restored.dictation };
  const edited = fresh.save(email, session.id, restored.revision, { ...current, recap: { ...current.recap, overview: 'Edited after restore' } });
  assert.deepEqual(restorePublishedRecaps(fresh, [row]).map((outcome) => outcome.status), ['exists']);
  assert.equal(fresh.get(email, session.id)?.recap.overview, 'Edited after restore', 'restoring again never overwrites local work');
  const reapproved = fresh.approve(email, session.id, edited.revision, 'recap');
  const next = fresh.preparePublication(email, session.id, reapproved.revision);
  assert.ok(next.revision > payload.revision, 'a later publication stays above the revision production already holds');
  assert.notEqual(next.publicationId, payload.publicationId);
});

test('restore reports unreadable or mismatched publications, keeps going, and refuses a session id owned by another client', async (t) => {
  const { store } = await fixture(t);
  const good = { publicationId: '33333333-3333-4333-8333-333333333333', sessionId: 'restored-session', clientEmail: 'restored@example.com', revision: 4, date: '2026-10-01', overview: 'We kept things steady today.', topics: ['Legacy topic'], recap: { takeaways: '- Slow the setup down', feedback: '', nextSteps: '- Repeat the setup twice this week' } };
  const row = (payload: object, overrides: Partial<PublishedRecapRow> = {}): PublishedRecapRow => ({ publication_id: good.publicationId, session_id: good.sessionId, client_email: good.clientEmail, revision: good.revision, payload: JSON.stringify(payload), published_at: 1_700_000_000_000, ...overrides });
  const outcomes = restorePublishedRecaps(store, [
    row(good, { payload: '{not json' }),
    row({ ...good, clientEmail: 'other@example.com' }),
    row({ ...good, recap: { takeaways: 1 } }),
    row({ ...good, publicationId: 'not-a-uuid' }, { publication_id: 'not-a-uuid' }),
    row(good, { published_at: 0 }),
    row(good),
  ]);
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ['error', 'error', 'error', 'error', 'error', 'restored']);
  assert.ok(outcomes.slice(0, 5).every((outcome) => outcome.detail));
  const restored = store.get(good.clientEmail, good.sessionId)!;
  assert.equal(restored.title, 'Restored from published recap');
  assert.equal(restored.date, good.date);
  assert.deepEqual(restored.recap, { ...good.recap, overview: good.overview, topics: good.topics });
  assert.throws(() => store.restorePublication({ ...good, clientEmail: 'intruder@example.com' }, 1_700_000_000_000), /another client/);
  assert.equal(store.get('intruder@example.com', good.sessionId), null);

  const scoped = latestPublishedRecapsQuery('Restored@Example.com');
  assert.match(scoped.sql, /AND p\.client_email = \?/);
  assert.deepEqual(scoped.params, ['restored@example.com']);
  assert.deepEqual(latestPublishedRecapsQuery().params, []);
  assert.doesNotMatch(latestPublishedRecapsQuery().sql, /client_email = \?/);
});
