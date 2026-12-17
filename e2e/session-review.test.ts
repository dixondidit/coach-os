import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';
import { emptySessionDraft } from '../tools/coach-os/src/lib/sessionReview';

const testDirectories: string[] = [];

async function isolatedStore() {
  const directory = await mkdtemp(join(tmpdir(), 'legacybrand-session-test-'));
  testDirectories.push(directory);
  const store = new SessionStore(directory);
  return { directory, store };
}

test.after(async () => {
  await Promise.all(testDirectories.map((directory) => rm(directory, { recursive: true, force: true })));
});

function draft(date = '2026-09-14') {
  const value = emptySessionDraft(date, 'Hip and ankle review');
  value.notes.subjective = 'Client reports stiffness after travel.';
  value.notes.objective = 'Coach recorded a supported split squat setup.';
  value.notes.assessment = 'Needs a slower setup review.';
  value.notes.plan = 'Repeat the agreed setup next session.';
  value.recap = {
    overview: '', topics: [],
    takeaways: 'We reviewed the supported split squat setup.',
    feedback: 'You reported stiffness after travel.',
    nextSteps: 'Repeat the agreed setup next session.',
  };
  value.segments = [{ id: 's1', start: 0, end: 4, speaker: 'coach', text: 'Let us slow the setup down.', reviewed: true }];
  value.checklist.identify_session = true;
  return value;
}

test('session review survives close and reopen, while lookup stays client scoped', async () => {
  const { directory, store } = await isolatedStore();
  try {
    const created = await store.create('Client@Example.com', { date: '2026-09-14', title: 'Hip and ankle review' });
    const saved = await store.save('client@example.com', created.id, created.revision, draft());
    await store.attachAudio('client@example.com', created.id, 'session', 'session.m4a', Buffer.from('synthetic-session-audio'), saved.revision);
    const attached = await store.get('client@example.com', created.id);
    assert.ok(attached, 'The session remains available after attaching audio');
    assert.equal(attached.audio.session, true);
    assert.equal(attached.audio.dictation, false);
    assert.equal(attached.dictation.status, 'needed');
    assert.equal(store.get('other@example.com', created.id), null);
    store.close();

    const reopened = new SessionStore(directory);
    try {
      const persisted = await reopened.get('client@example.com', created.id);
      assert.ok(persisted, 'The saved session survives reopening the database');
      assert.equal(persisted.title, 'Hip and ankle review');
      assert.equal(persisted.notes.subjective, 'Client reports stiffness after travel.');
      assert.equal(persisted.audio.session, true);
      assert.deepEqual(reopened.searchHistory('client@example.com', 'ANKLE'), [created.id]);
      assert.deepEqual(reopened.searchHistory('client@example.com', 'slow the setup'), [created.id]);
      assert.deepEqual(reopened.searchHistory('other@example.com', 'slow the setup'), []);
      assert.deepEqual(reopened.searchHistory('client@example.com', 'after travel'), []);
      assert.equal(reopened.listSummaries('client@example.com')[0]!.publicationState, 'unpublished');
      assert.deepEqual((await reopened.list('other@example.com')), []);
    } finally { reopened.close(); }
  } finally {
    // Store close is intentionally idempotent for setup failures.
    try { store.close(); } catch { /* already closed after the reopen check */ }
  }
});
test('stale revisions cannot overwrite a newer draft, and corrected content clears its approval', async () => {
  const { store } = await isolatedStore();
  try {
    const created = await store.create('client@example.com', { date: '2026-09-14', title: 'Review' });
    const saved = await store.save('client@example.com', created.id, created.revision, draft());
    const withDictation = await store.attachAudio('client@example.com', created.id, 'dictation', 'coach-private.m4a', Buffer.from('synthetic-dictation'), saved.revision);
    const dictation = { ...withDictation, dictation: { ...withDictation.dictation, status: 'reviewed' as const, note: 'Private observation.', reason: '' } };
    const reviewed = await store.save('client@example.com', created.id, withDictation.revision, {
      date: dictation.date, title: dictation.title, notes: dictation.notes, recap: dictation.recap, segments: dictation.segments, checklist: dictation.checklist, dictation: dictation.dictation,
    });
    const approved = await store.approve('client@example.com', created.id, reviewed.revision, 'recap');
    assert.equal(approved.approvals.recap, approved.revision);
    assert.throws(() => store.save('client@example.com', created.id, reviewed.revision, draft()), /changed|revision|stale|conflict/i);

    const corrected = await store.save('client@example.com', created.id, approved.revision, { ...draft(), dictation: approved.dictation });
    assert.equal(corrected.approvals.recap, null);
    assert.equal(corrected.approvals.transcript, null);
  } finally { store.close(); }
});

test('recap approval does not wait for a private coach note, while transcript approval still requires reviewed passages', async () => {
  const { store } = await isolatedStore();
  try {
    const created = await store.create('client@example.com', { date: '2026-09-14', title: 'Approval gates' });
    let current = await store.save('client@example.com', created.id, created.revision, draft());
    assert.equal(current.dictation.status, 'needed');
    current = store.approve('client@example.com', created.id, current.revision, 'recap');
    assert.equal(current.approvals.recap, current.revision, 'The private coach note is optional for approval');
    assert.equal(current.dictation.status, 'needed', 'Approval does not alter the optional note status');

    current = await store.save('client@example.com', created.id, current.revision, { ...draft(), segments: draft().segments.map(segment => ({ ...segment, reviewed: false })), dictation: { status: 'needed', note: '', reason: '' } });
    assert.throws(() => store.approve('client@example.com', created.id, current.revision, 'transcript'), /review|segment/i);
    current = store.approve('client@example.com', created.id, current.revision, 'recap');
    assert.equal(current.approvals.recap, current.revision, 'Recap approval does not require reviewing transcript passages');
    assert.equal(store.clientPreview('client@example.com', created.id)?.transcript, null, 'Unreviewed transcript stays private');
    current = await store.save('client@example.com', created.id, current.revision, { ...draft(), segments: draft().segments.map(segment => ({ ...segment, reviewed: true })), dictation: current.dictation });
    const approved = await store.approve('client@example.com', created.id, current.revision, 'transcript');
    assert.equal(approved.approvals.transcript, approved.revision);
  } finally { store.close(); }
});

test('recap and transcript approvals retain independent reviewed versions across revision changes', async () => {
  const { store } = await isolatedStore();
  try {
    const created = store.create('client@example.com', { date: '2026-09-16', title: 'Independent approvals' });
    let current = store.save('client@example.com', created.id, created.revision, {
      ...draft('2026-09-16'),
      dictation: { status: 'not_captured', note: '', reason: 'Synthetic fixture has no private dictation.' },
    });
    current = store.approve('client@example.com', created.id, current.revision, 'recap');
    const approvedRecap = current.recap.takeaways;
    current = store.approve('client@example.com', created.id, current.revision, 'transcript');
    assert.equal(current.approvals.recap, current.revision - 1);
    assert.equal(current.approvals.transcript, current.revision);
    const preview = store.clientPreview('client@example.com', created.id)!;
    assert.equal(preview.recap?.takeaways, approvedRecap);
    assert.equal(preview.transcript?.[0]?.text, 'Let us slow the setup down.');
  } finally { store.close(); }
});

test('reviewed dictation needs audio or typed content, and an empty transcript cannot be approved', async () => {
  const { store } = await isolatedStore();
  try {
    const created = store.create('client@example.com', { date: '2026-09-17', title: 'Required evidence' });
    let current = store.save('client@example.com', created.id, created.revision, {
      ...draft('2026-09-17'),
      dictation: { status: 'reviewed', note: '', reason: '' },
    });
    assert.throws(() => store.approve('client@example.com', created.id, current.revision, 'recap'), /audio|typed|dictation/i);
    current = store.save('client@example.com', created.id, current.revision, {
      ...draft('2026-09-17'),
      segments: [],
      dictation: { status: 'not_captured', note: '', reason: 'No private note was captured.' },
    });
    assert.throws(() => store.approve('client@example.com', created.id, current.revision, 'transcript'), /transcript|segment/i);
  } finally { store.close(); }
});

test('invalid calendar dates and replacing dictation invalidate review state and approvals', async () => {
  const { store } = await isolatedStore();
  try {
    assert.throws(() => store.create('client@example.com', { date: '2026-02-31', title: 'Invalid date' }), /date/i);
    const created = store.create('client@example.com', { date: '2026-09-18', title: 'Replacement' });
    let current = store.save('client@example.com', created.id, created.revision, {
      ...draft('2026-09-18'),
      dictation: { status: 'not_captured', note: '', reason: 'Temporary synthetic reason.' },
    });
    current = store.attachAudio('client@example.com', created.id, 'dictation', 'first.m4a', Buffer.from('first'), current.revision);
    current = store.save('client@example.com', created.id, current.revision, {
      ...draft('2026-09-18'),
      dictation: { status: 'reviewed', note: 'Typed private observation.', reason: '' },
    });
    current = store.approve('client@example.com', created.id, current.revision, 'recap');
    current = store.attachAudio('client@example.com', created.id, 'dictation', 'second.m4a', Buffer.from('second'), current.revision);
    assert.equal(current.dictation.status, 'attached');
    assert.equal(current.approvals.recap, null);
    assert.equal(await readFile(store.audio('client@example.com', created.id, 'dictation')!.path, 'utf8'), 'second');
  } finally { store.close(); }
});
