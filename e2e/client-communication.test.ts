import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { isLibraryServiceIdentity } from '../src/lib/libraryServiceAuth';
import { communicationPost } from '../src/lib/communicationRoute';
import { coachInbox, conversationForWorkout, decodeCommunicationCursor, encodeCommunicationCursor, readCommunication, unreadClientMessageCount, unreadCoachMessageCount, updateConversationState } from '../src/lib/clientCommunication';
import { feedbackAlert } from '../src/lib/coachAlerts';
import { communicationGet } from '../src/lib/communicationRoute';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE feedback (id INTEGER PRIMARY KEY, user_email TEXT, message TEXT, workout_date TEXT, exercise_name TEXT, created_at INTEGER);
    CREATE TABLE client_plans (email TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE client_conversations (id TEXT PRIMARY KEY, client_email TEXT NOT NULL, title TEXT NOT NULL, workout_date TEXT, occurrence_id TEXT, exercise_name TEXT, coach_read_at INTEGER NOT NULL DEFAULT 0, client_read_at INTEGER NOT NULL DEFAULT 0, addressed_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE client_messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, notification_status TEXT NOT NULL DEFAULT 'not_requested', notification_started_at INTEGER, notification_attempt_at INTEGER, notification_error TEXT, send_intent TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS client_message_videos ( message_id TEXT PRIMARY KEY , stream_uid TEXT NOT NULL UNIQUE, client_email TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('uploading', 'processing', 'ready', 'error')), size_bytes INTEGER NOT NULL, duration_seconds REAL, width INTEGER, height INTEGER, upload_url TEXT, upload_expires_at INTEGER NOT NULL, preview_url TEXT, error_message TEXT, created_at INTEGER NOT NULL, ready_at INTEGER, scheduled_deletion_at INTEGER NOT NULL, coach_notified_at INTEGER, archived_at INTEGER, archive_size_bytes INTEGER );
    CREATE TABLE IF NOT EXISTS client_message_images ( message_id TEXT NOT NULL REFERENCES client_messages(id), position INTEGER NOT NULL CHECK (position >= 0 AND position < 4), image_id TEXT NOT NULL UNIQUE, client_email TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'error')), content_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, width INTEGER, height INTEGER, upload_url TEXT, upload_expires_at INTEGER NOT NULL, delivery_url TEXT, error_message TEXT, created_at INTEGER NOT NULL, ready_at INTEGER, announced_at INTEGER, source_video_message_id TEXT, source_time_ms INTEGER, PRIMARY KEY (message_id, position) );
    CREATE TABLE clients (email TEXT PRIMARY KEY, name TEXT NOT NULL, updated_at INTEGER, email_replies_by_default INTEGER NOT NULL DEFAULT 0, rounds_written_out INTEGER NOT NULL DEFAULT 0, auto_rest_timer INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE coach_client_briefs (client_email TEXT PRIMARY KEY, summary TEXT NOT NULL DEFAULT '', private_note TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
    CREATE TABLE client_file_notes (message_id TEXT PRIMARY KEY REFERENCES client_messages(id), client_email TEXT NOT NULL, note TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'approved', 'declined')), marked_at INTEGER NOT NULL, resolved_at INTEGER);
  `);
  const plan = { trainingPlan: [{ date: '2026-09-09', title: 'Lower body strength', nodes: [{ kind: 'group', rounds: 1, children: [{ kind: 'prescription', occurrenceId: 'occurrence:squat', name: 'Split squat', perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '' }] }] }] };
  sqlite.prepare('INSERT INTO client_plans VALUES (?, ?)').run('client@example.com', JSON.stringify(plan));
  const db = d1(sqlite);
  db.sqlite = sqlite;
  return db;
}

function d1(sqlite: DatabaseSync): any {
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => statement.get(...values) || null,
    all: async () => ({ results: statement.all(...values) }),
    run: async () => { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
  });
  return {
    prepare: (sql: string) => wrap(sqlite.prepare(sql)),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => Promise.all(statements.map((statement) => statement.run())),
  };
}

test('Always notify by email is a coach-only, per-client setting that starts off and reaches the coach list (issue #337)', async () => {
  const db = fixture();
  db.sqlite.prepare("INSERT INTO clients (email, name) VALUES ('Client@Example.com', 'Client')").run();
  const settings = (email: string, role: 'coach' | 'client' = 'coach') => communicationGet(db, email, role, new URL('https://example.test/?view=settings'));
  const listed = async (role: 'coach' | 'client' = 'coach') => (await communicationGet(db, 'client@example.com', role, new URL('https://example.test/'))) as { emailRepliesByDefault?: boolean };
  assert.deepEqual(await settings('client@example.com'), { emailRepliesByDefault: false, roundsWrittenOut: false, autoRestTimer: false });
  assert.equal((await listed()).emailRepliesByDefault, false);

  assert.deepEqual(await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'email-replies-default', on: true } }), { emailRepliesByDefault: true });
  assert.deepEqual(await settings('client@example.com'), { emailRepliesByDefault: true, roundsWrittenOut: false, autoRestTimer: false });
  assert.equal((await listed()).emailRepliesByDefault, true);

  // Each reply still decides for itself: one sent with notify off is not emailed, and the setting stays on.
  const send = async () => { throw new Error('no email expected'); };
  const reply = await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'send', messageId: '77777777-7777-4777-8777-777777777777', body: 'Dashboard only', workoutDate: '2026-09-09', notify: false }, resendApiKey: 'test', send: send as typeof fetch });
  assert.equal((reply.message as { notification_status?: string } | undefined)?.notification_status, 'not_requested');
  assert.deepEqual(await settings('client@example.com'), { emailRepliesByDefault: true, roundsWrittenOut: false, autoRestTimer: false });

  // Clients never see or change it, and the client list does not carry it.
  await assert.rejects(() => settings('client@example.com', 'client'), /coach view/);
  await assert.rejects(() => communicationPost({ db, email: 'client@example.com', role: 'client', body: { action: 'email-replies-default', on: false } }), /Only the coach/);
  assert.equal('emailRepliesByDefault' in await listed('client'), false);
  // A client outside the registry reads as off and cannot be turned on.
  assert.deepEqual(await settings('stranger@example.com'), { emailRepliesByDefault: false, roundsWrittenOut: false, autoRestTimer: false });
  await assert.rejects(() => communicationPost({ db, email: 'stranger@example.com', role: 'coach', body: { action: 'email-replies-default', on: true } }), /not in the client registry/);
});

test('Write workouts out round by round is a coach-only, per-client setting that starts off (issue #419)', async () => {
  const db = fixture();
  db.sqlite.prepare("INSERT INTO clients (email, name) VALUES ('Client@Example.com', 'Client')").run();
  const settings = (email: string) => communicationGet(db, email, 'coach', new URL('https://example.test/?view=settings'));
  assert.deepEqual(await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'rounds-written-out', on: true } }), { roundsWrittenOut: true });
  assert.deepEqual(await settings('client@example.com'), { emailRepliesByDefault: false, roundsWrittenOut: true, autoRestTimer: false });
  assert.deepEqual(await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'rounds-written-out', on: false } }), { roundsWrittenOut: false });
  assert.deepEqual(await settings('client@example.com'), { emailRepliesByDefault: false, roundsWrittenOut: false, autoRestTimer: false });
  await assert.rejects(() => communicationPost({ db, email: 'client@example.com', role: 'client', body: { action: 'rounds-written-out', on: true } }), /Only the coach/);
  await assert.rejects(() => communicationPost({ db, email: 'stranger@example.com', role: 'coach', body: { action: 'rounds-written-out', on: true } }), /not in the client registry/);
});

test('Auto-start rest timer is a coach-only, per-client setting that starts off (issue #485)', async () => {
  const db = fixture();
  db.sqlite.prepare("INSERT INTO clients (email, name) VALUES ('Client@Example.com', 'Client')").run();
  const settings = (email: string) => communicationGet(db, email, 'coach', new URL('https://example.test/?view=settings'));
  assert.deepEqual(await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'auto-rest-timer', on: true } }), { autoRestTimer: true });
  assert.deepEqual(await settings('client@example.com'), { emailRepliesByDefault: false, roundsWrittenOut: false, autoRestTimer: true });
  assert.deepEqual(await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'auto-rest-timer', on: false } }), { autoRestTimer: false });
  assert.deepEqual(await settings('client@example.com'), { emailRepliesByDefault: false, roundsWrittenOut: false, autoRestTimer: false });
  await assert.rejects(() => communicationPost({ db, email: 'client@example.com', role: 'client', body: { action: 'auto-rest-timer', on: true } }), /Only the coach/);
  await assert.rejects(() => communicationPost({ db, email: 'stranger@example.com', role: 'coach', body: { action: 'auto-rest-timer', on: true } }), /not in the client registry/);
});

test('same-timestamp cursor is stable and rejects malformed input', () => {
  const encoded = encodeCommunicationCursor({ timestamp: 123, id: 'message:b' });
  assert.deepEqual(decodeCommunicationCursor(encoded), { timestamp: 123, id: 'message:b' });
  assert.throws(() => decodeCommunicationCursor('not-a-cursor'), /Invalid pagination cursor/);
});

test('client send validates owned workout context and is idempotent', async () => {
  const db = fixture();
  const body = { action: 'send' as const, messageId: '11111111-1111-4111-8111-111111111111', body: 'How should this feel?', workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', notify: false };
  const first = await communicationPost({ db, email: 'client@example.com', role: 'client', body });
  const replay = await communicationPost({ db, email: 'client@example.com', role: 'client', body });
  assert.deepEqual(replay, first);
  assert.ok('message' in first && first.message);
  const detail = await readCommunication(db, 'client@example.com', 'client', { conversationId: first.message.conversation_id });
  assert.ok('conversation' in detail && detail.conversation && detail.messages);
  assert.equal(detail.conversation.title, 'Split squat');
  assert.equal(detail.messages.length, 1);
  await assert.rejects(() => communicationPost({ db, email: 'other@example.com', role: 'client', body }), /Workout not found/);
});

test('client payloads never expose the coach private brief or notification internals', async () => {
  const db = fixture();
  await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'brief', summary: 'Public coaching summary', privateNote: 'Coach only' } });
  const clientList = await readCommunication(db, 'client@example.com', 'client');
  assert.equal('brief' in clientList, false);
  assert.equal(JSON.stringify(clientList).includes('Coach only'), false);
  await assert.rejects(() => communicationPost({ db, email: 'client@example.com', role: 'client', body: { action: 'brief', summary: '', privateNote: '' } }), /Only the coach/);
});

test('notification send is mockable, idempotent, and addressed state remains coach-only', async () => {
  const db = fixture();
  let sends = 0;
  const send = async () => { sends += 1; return new Response('{}', { status: 200 }); };
  const body = { action: 'send' as const, messageId: '22222222-2222-4222-8222-222222222222', body: 'New instructions', notify: true };
  const result = await communicationPost({ db, email: 'client@example.com', role: 'coach', body, resendApiKey: 'test', emailFrom: 'notifications@coaching.example', coachName: 'Coach', publicOrigin: 'https://coaching.example', send: send as typeof fetch });
  assert.ok('message' in result && result.message && 'notification_status' in result.message);
  assert.equal(result.message.notification_status, 'sent');
  await communicationPost({ db, email: 'client@example.com', role: 'coach', body, resendApiKey: 'test', emailFrom: 'notifications@coaching.example', coachName: 'Coach', publicOrigin: 'https://coaching.example', send: send as typeof fetch });
  assert.equal(sends, 1);
  await assert.rejects(() => communicationPost({ db, email: 'client@example.com', role: 'client', body: { action: 'addressed', conversationId: result.message.conversation_id } }), /Only the coach/);
});

test('sending does not advance a read watermark and list filtering happens before paging', async () => {
  const db = fixture();
  db.sqlite.prepare(`INSERT INTO client_conversations (id, client_email, title, coach_read_at, client_read_at, updated_at) VALUES ('existing', 'client@example.com', 'Existing', 10, 20, 30)`).run();
  db.sqlite.prepare(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES ('incoming', 'existing', 'client', 'Please review this form', 25)`).run();
  await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'send', messageId: '33333333-3333-4333-8333-333333333333', conversationId: 'existing', body: 'I will check it.', notify: false } });
  const stored = db.sqlite.prepare(`SELECT coach_read_at FROM client_conversations WHERE id = 'existing'`).get() as { coach_read_at: number };
  assert.equal(stored.coach_read_at, 10);
  const unread = await readCommunication(db, 'client@example.com', 'coach', { filter: 'unread' });
  assert.ok('conversations' in unread && unread.conversations);
  assert.equal(unread.conversations.length, 1);
  assert.equal(unread.conversations[0].excerpt, 'I will check it.');
  const clientUnread = await readCommunication(db, 'client@example.com', 'client', { filter: 'unread' });
  assert.ok('conversations' in clientUnread && clientUnread.conversations);
  assert.equal(clientUnread.conversations.length, 1);
  assert.equal(clientUnread.conversations[0].excerpt, 'I will check it.');
  assert.equal('addressed_at' in clientUnread.conversations[0], false);
  assert.equal('coach_read_at' in clientUnread.conversations[0], false);
});

test('explicit notification recovers an expired sending lease with the original idempotency window', async () => {
  const db = fixture();
  const body = { action: 'send' as const, messageId: '44444444-4444-4444-8444-444444444444', body: 'Dashboard first', notify: false };
  await communicationPost({ db, email: 'client@example.com', role: 'coach', body });
  const startedAt = Date.now() - 120_000;
  db.sqlite.prepare(`UPDATE client_messages SET notification_status = 'sending', notification_started_at = ?, notification_attempt_at = ? WHERE id = ?`).run(startedAt, startedAt, body.messageId);
  let sends = 0;
  const send = async (_url: string | URL | Request, init?: RequestInit) => {
    sends += 1;
    assert.equal((init?.headers as Record<string, string>)['Idempotency-Key'], `coach-message/${body.messageId}`);
    return new Response('{}', { status: 200 });
  };
  const result = await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'notify', messageId: body.messageId }, resendApiKey: 'test', emailFrom: 'notifications@coaching.example', coachName: 'Coach', publicOrigin: 'https://coaching.example', send: send as typeof fetch });
  assert.ok('message' in result && result.message && 'notification_status' in result.message && 'notification_started_at' in result.message);
  assert.equal(sends, 1);
  assert.equal(result.message.notification_status, 'sent');
  assert.equal(result.message.notification_started_at, startedAt);
});

test('concurrent identical creation converges on one immutable message', async () => {
  const db = fixture();
  const body = { action: 'send' as const, messageId: '55555555-5555-4555-8555-555555555555', body: 'One request', notify: false };
  const [left, right] = await Promise.all([
    communicationPost({ db, email: 'client@example.com', role: 'client', body }),
    communicationPost({ db, email: 'client@example.com', role: 'client', body }),
  ]);
  assert.deepEqual(left, right);
  assert.equal((db.sqlite.prepare('SELECT COUNT(*) AS count FROM client_messages WHERE id = ?').get(body.messageId) as { count: number }).count, 1);
});

test('fixed-clock sends receive monotonic timestamps and read-through does not consume the next message', async () => {
  const db = fixture();
  db.sqlite.prepare(`INSERT INTO client_conversations (id, client_email, title, updated_at) VALUES ('clock', 'client@example.com', 'Clock', 0)`).run();
  const originalNow = Date.now;
  Date.now = () => 1000;
  try {
    await communicationPost({ db, email: 'client@example.com', role: 'client', body: { action: 'send', messageId: '66666666-6666-4666-8666-666666666666', conversationId: 'clock', body: 'First', notify: false } });
    await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'send', messageId: '77777777-7777-4777-8777-777777777777', conversationId: 'clock', body: 'Second', notify: false } });
  } finally { Date.now = originalNow; }
  const rows = db.sqlite.prepare(`SELECT created_at FROM client_messages WHERE conversation_id = 'clock' ORDER BY created_at`).all() as { created_at: number }[];
  assert.deepEqual(rows.map(row => row.created_at), [1000, 1001]);
  await communicationPost({ db, email: 'client@example.com', role: 'client', body: { action: 'read', conversationId: 'clock', through: 1000 } });
  const list = await readCommunication(db, 'client@example.com', 'client', { filter: 'unread' });
  assert.ok('conversations' in list && list.conversations);
  assert.equal(list.conversations[0]?.unread, 1);
});

test('explicit notify does not change the immutable original send intent', async () => {
  const db = fixture();
  const body = { action: 'send' as const, messageId: '88888888-8888-4888-8888-888888888888', body: 'Notify later', notify: false };
  await communicationPost({ db, email: 'client@example.com', role: 'coach', body });
  await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'notify', messageId: body.messageId }, resendApiKey: 'test', send: (async () => new Response('{}')) as typeof fetch });
  await assert.doesNotReject(() => communicationPost({ db, email: 'client@example.com', role: 'coach', body }));
  await assert.rejects(() => communicationPost({ db, email: 'client@example.com', role: 'coach', body: { ...body, notify: true } }), /different content/);
});

// Middleware verifies JWTs; the admin route must then distinguish service claims
// from ordinary authenticated client identities.
test('a push fires once for a newly stored coach message, never for replays or client messages', async () => {
  const db = fixture();
  let pushes = 0;
  const onCoachMessage = () => { pushes += 1; };
  const coach = { action: 'send' as const, messageId: '44444444-4444-4444-8444-444444444444', body: 'Nice work today', notify: false };
  await communicationPost({ db, email: 'client@example.com', role: 'coach', body: coach, onCoachMessage });
  await communicationPost({ db, email: 'client@example.com', role: 'coach', body: coach, onCoachMessage });
  await communicationPost({ db, email: 'client@example.com', role: 'client', body: { ...coach, messageId: '55555555-5555-4555-8555-555555555555' }, onCoachMessage });
  assert.equal(pushes, 1);
});

test('communication admin identity gate rejects ordinary authenticated clients', () => {
  assert.equal(isLibraryServiceIdentity(undefined), false);
  assert.equal(isLibraryServiceIdentity({ email: 'client@example.com', sub: 'client-sub' }), false);
  assert.equal(isLibraryServiceIdentity({ email: 'client@example.com', sub: 'client-sub', common_name: 'forged.access' }), false);
  assert.equal(isLibraryServiceIdentity({ sub: '', common_name: 'coach.access' }), true);
  assert.equal(isLibraryServiceIdentity({ sub: 'configured-service' }, 'configured-service'), true);
  assert.equal(isLibraryServiceIdentity({ sub: 'another-service' }, 'configured-service'), false);
});

test('a coach reply saved for the client file queues its note until a brief resolves it, coach only (issue #295)', async () => {
  const db = fixture();
  const email = 'client@example.com';
  const coachUrl = (query: string) => new URL(`https://worker.test/api/admin/communication?email=${email}&${query}`);
  const clientAsk = await communicationPost({ db, email, role: 'client', body: { action: 'send', messageId: '51111111-1111-4111-8111-111111111111', body: 'Knee felt odd at the bottom.', notify: false } });
  assert.ok('message' in clientAsk && clientAsk.message);
  const conversationId = clientAsk.message.conversation_id;
  const reply = { action: 'send' as const, messageId: '52222222-2222-4222-8222-222222222222', conversationId, body: 'Compensation spotted: left knee drifts in at the bottom. Slow the descent.', notify: false };
  await communicationPost({ db, email, role: 'coach', body: reply });
  db.sqlite.prepare("INSERT INTO client_message_images (message_id, position, image_id, client_email, status, content_type, size_bytes, upload_expires_at, created_at) VALUES (?, 0, 'img-a', ?, 'ready', 'image/jpeg', 10, 0, 0), (?, 1, 'img-b', ?, 'ready', 'image/jpeg', 10, 0, 0)").run(reply.messageId, email, reply.messageId, email);

  // Only the coach marks, only their own replies, only this client's.
  await assert.rejects(() => communicationPost({ db, email, role: 'client', body: { action: 'file-note', messageId: reply.messageId, note: 'x' } }), /Only the coach/);
  await assert.rejects(() => communicationPost({ db, email, role: 'coach', body: { action: 'file-note', messageId: clientAsk.message.id, note: 'x' } }), /Only your own replies/);
  await assert.rejects(() => communicationPost({ db, email: 'other@example.com', role: 'coach', body: { action: 'file-note', messageId: reply.messageId, note: 'x' } }), /Message not found/);
  await assert.rejects(() => communicationPost({ db, email, role: 'coach', body: { action: 'file-note', messageId: reply.messageId, note: '   ' } }), /Invalid communication action/);

  const marked = await communicationPost({ db, email, role: 'coach', body: { action: 'file-note', messageId: reply.messageId, note: reply.body } });
  assert.ok('fileNote' in marked && marked.fileNote);
  assert.equal(marked.fileNote.state, 'queued');
  const trimmed = await communicationPost({ db, email, role: 'coach', body: { action: 'file-note', messageId: reply.messageId, note: 'Compensation spotted: left knee drifts in at the bottom.' } });
  assert.ok('fileNote' in trimmed && trimmed.fileNote);
  assert.equal(trimmed.fileNote.note, 'Compensation spotted: left knee drifts in at the bottom.', 'marking again while queued edits the note');
  assert.equal(trimmed.fileNote.marked_at, marked.fileNote.marked_at);

  // Coach OS sees the mark on the reply; the client never does.
  const coachDetail = await communicationGet(db, email, 'coach', coachUrl(`conversationId=${encodeURIComponent(conversationId)}`)) as { messages: Array<{ id: string; file_note?: { state: string } }> };
  assert.equal(coachDetail.messages.find(message => message.id === reply.messageId)?.file_note?.state, 'queued');
  assert.equal(coachDetail.messages.find(message => message.id === clientAsk.message.id)?.file_note, undefined);
  const clientDetail = await communicationGet(db, email, 'client', coachUrl(`conversationId=${encodeURIComponent(conversationId)}`));
  assert.equal(JSON.stringify(clientDetail).includes('file_note'), false);
  await assert.rejects(() => communicationGet(db, email, 'client', coachUrl('view=file-notes')), /coach view/);

  // The brief's read: the queue with the reply's date and what stays in the message.
  const queue = await communicationGet(db, email, 'coach', coachUrl('view=file-notes')) as { fileNotes: Array<Record<string, unknown>> };
  assert.equal(queue.fileNotes.length, 1);
  assert.equal(queue.fileNotes[0].message_id, reply.messageId);
  assert.equal(queue.fileNotes[0].note, 'Compensation spotted: left knee drifts in at the bottom.');
  assert.equal(queue.fileNotes[0].title, 'Knee felt odd at the bottom.');
  assert.equal(queue.fileNotes[0].images, 2);
  assert.equal(queue.fileNotes[0].video, false);
  assert.equal(typeof queue.fileNotes[0].message_created_at, 'number');
  const other = await communicationGet(db, 'other@example.com', 'coach', coachUrl('view=file-notes')) as { fileNotes: unknown[] };
  assert.deepEqual(other.fileNotes, []);

  // Resolved notes leave the queue and are never queued again.
  await assert.rejects(() => communicationPost({ db, email, role: 'client', body: { action: 'file-note-resolve', messageId: reply.messageId, outcome: 'approved' } }), /Only the coach/);
  await assert.rejects(() => communicationPost({ db, email, role: 'coach', body: { action: 'file-note-resolve', messageId: clientAsk.message.id, outcome: 'approved' } }), /No saved note/);
  const approved = await communicationPost({ db, email, role: 'coach', body: { action: 'file-note-resolve', messageId: reply.messageId, outcome: 'approved' } });
  assert.ok('fileNote' in approved && approved.fileNote);
  assert.equal(approved.fileNote.state, 'approved');
  assert.ok(approved.fileNote.resolved_at);
  const replay = await communicationPost({ db, email, role: 'coach', body: { action: 'file-note-resolve', messageId: reply.messageId, outcome: 'approved' } });
  assert.ok('fileNote' in replay && replay.fileNote);
  assert.equal(replay.fileNote.resolved_at, approved.fileNote.resolved_at, 'repeating the same answer is a no-op');
  await assert.rejects(() => communicationPost({ db, email, role: 'coach', body: { action: 'file-note-resolve', messageId: reply.messageId, outcome: 'declined' } }), /already approved/);
  await assert.rejects(() => communicationPost({ db, email, role: 'coach', body: { action: 'file-note', messageId: reply.messageId, note: 'Again' } }), /already approved/);
  const after = await communicationGet(db, email, 'coach', coachUrl('view=file-notes')) as { fileNotes: unknown[] };
  assert.deepEqual(after.fileNotes, [], 'an approved note is not proposed again');
  const stored = db.sqlite.prepare('SELECT note, state FROM client_file_notes WHERE message_id = ?').get(reply.messageId);
  assert.deepEqual({ ...stored }, { note: 'Compensation spotted: left knee drifts in at the bottom.', state: 'approved' });
});

test('conversations still load for the coach before the Client File Note table exists', async () => {
  const db = fixture();
  db.sqlite.exec('DROP TABLE client_file_notes');
  const sent = await communicationPost({ db, email: 'client@example.com', role: 'coach', body: { action: 'send', messageId: '53333333-3333-4333-8333-333333333333', body: 'Before the migration', notify: false } });
  assert.ok('message' in sent && sent.message);
  const detail = await communicationGet(db, 'client@example.com', 'coach', new URL(`https://worker.test/?conversationId=${encodeURIComponent(sent.message.conversation_id)}`)) as { messages: unknown[] };
  assert.equal(detail.messages.length, 1);
});

test('Cockpit counts only unread client messages, including legacy feedback, without importing or marking them read', async () => {
  const db = fixture();
  const email = 'client@example.com';
  db.sqlite.prepare('INSERT INTO feedback (id, user_email, message, workout_date, created_at) VALUES (1, ?, ?, ?, ?)').run(email, 'Older note', '2026-09-09', 1_700_000_000);
  db.sqlite.prepare(`INSERT INTO client_conversations (id, client_email, title, coach_read_at, updated_at)
    VALUES ('thread', ?, 'Test', 1000, 3000)`).run(email);
  db.sqlite.exec(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES
    ('old', 'thread', 'client', 'Read', 1000),
    ('new', 'thread', 'client', 'Unread', 2500),
    ('reply', 'thread', 'coach', 'Outgoing', 3000)`);
  db.sqlite.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, upload_expires_at, created_at, scheduled_deletion_at)
    VALUES ('old','test',?,'ready',100,1000,1000,9999999999999)`).run(email);
  db.sqlite.exec('PRAGMA query_only = ON');
  const threads = await coachInbox(db, email);
  assert.equal(threads.length, 2);
  assert.deepEqual({ ...threads.find(t => t.id === 'thread') }, { id: 'thread', title: 'Test', updated_at: 3000, unread: 1, last_client_at: 2500, video: 'old' });
  assert.deepEqual(await coachInbox(db, 'other@example.com'), []);
  db.sqlite.exec('PRAGMA query_only = OFF');
  db.sqlite.exec("UPDATE client_conversations SET addressed_at = 4000, coach_read_at = 4000 WHERE id = 'thread'");
  assert.equal((await coachInbox(db, email)).length, 1);
  db.sqlite.exec("UPDATE client_conversations SET addressed_at = NULL, coach_read_at = 1000 WHERE id = 'thread'");
  db.sqlite.exec('PRAGMA query_only = ON');
  assert.equal(await unreadCoachMessageCount(db, email), 2);
  assert.equal(await unreadCoachMessageCount(db, 'other@example.com'), 0);
  db.sqlite.exec('PRAGMA query_only = OFF');
  await readCommunication(db, email, 'coach');
  assert.equal(await unreadCoachMessageCount(db, email), 2);
});

test('unreadClientMessageCount counts unread coach replies across threads, stays strictly read-only, and drops after read (#488)', async () => {
  const db = fixture();
  const email = 'client@example.com';
  const other = 'other@example.com';

  // Starts at 0 with no conversations, and unimported legacy feedback is neither counted nor imported.
  db.sqlite.prepare('INSERT INTO feedback (id, user_email, message, workout_date, created_at) VALUES (1, ?, ?, ?, ?)').run(email, 'Legacy note', '2026-09-09', 1_700_000_000);
  db.sqlite.exec('PRAGMA query_only = ON');
  assert.equal(await unreadClientMessageCount(db, email), 0);
  assert.equal(await unreadClientMessageCount(db, '   '), 0);
  db.sqlite.exec('PRAGMA query_only = OFF');
  assert.equal((db.sqlite.prepare('SELECT COUNT(*) AS count FROM client_conversations').get() as { count: number }).count, 0);

  // Seed two threads for the client (mix of client and coach messages) plus another client's unread thread.
  // The other client is registered: an unknown address counts nothing (#524 L1).
  db.sqlite.prepare("INSERT INTO clients (email, name) VALUES (?, 'Other')").run(other);
  db.sqlite.prepare(`INSERT INTO client_conversations (id, client_email, title, client_read_at, updated_at) VALUES
    ('thread-a', ?, 'Thread A', 1000, 3000),
    ('thread-b', ?, 'Thread B', 0, 2500),
    ('thread-other', ?, 'Other Client', 0, 4000)`).run(email, email, other);
  db.sqlite.prepare(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES
    ('a-old-coach', 'thread-a', 'coach', 'Already read', 1000),
    ('a-client', 'thread-a', 'client', 'Client question', 1500),
    ('a-coach-1', 'thread-a', 'coach', 'First unread reply', 2000),
    ('a-coach-2', 'thread-a', 'coach', 'Second unread reply', 3000),
    ('b-coach-1', 'thread-b', 'coach', 'Second thread unread', 2500),
    ('other-coach-1', 'thread-other', 'coach', 'Belongs to another client', 4000)`).run();

  // Strictly read-only: succeeds under PRAGMA query_only = ON, does not import feedback or mutate client_read_at.
  db.sqlite.exec('PRAGMA query_only = ON');
  assert.equal(await unreadClientMessageCount(db, email), 3);
  assert.equal(await unreadClientMessageCount(db, '  CLIENT@EXAMPLE.COM '), 3);
  assert.equal(await unreadClientMessageCount(db, other), 1);
  db.sqlite.exec('PRAGMA query_only = OFF');
  assert.equal((db.sqlite.prepare(`SELECT client_read_at FROM client_conversations WHERE id = 'thread-a'`).get() as { client_read_at: number }).client_read_at, 1000);
  assert.equal((db.sqlite.prepare(`SELECT client_read_at FROM client_conversations WHERE id = 'thread-b'`).get() as { client_read_at: number }).client_read_at, 0);
  assert.equal((db.sqlite.prepare(`SELECT COUNT(*) AS count FROM client_conversations WHERE id = 'feedback:1'`).get() as { count: number }).count, 0);

  // Partial read through 2000 leaves a-coach-2 (3000) and b-coach-1 (2500) unread.
  await updateConversationState(db, email, 'thread-a', 'client', 'read', 2000);
  assert.equal(await unreadClientMessageCount(db, email), 2);

  // Reading the rest of thread-a leaves only thread-b unread.
  await updateConversationState(db, email, 'thread-a', 'client', 'read', 3000);
  assert.equal(await unreadClientMessageCount(db, email), 1);

  // Reading thread-b clears the client's unread count without affecting the other client.
  await updateConversationState(db, email, 'thread-b', 'client', 'read', 2500);
  assert.equal(await unreadClientMessageCount(db, email), 0);
  assert.equal(await unreadClientMessageCount(db, other), 1);
});

test('conversationForWorkout resolves latest workout-level thread, post-workout feedback joins it, and coach alert is non-blocking and resilient (#489)', async () => {
  const db = fixture();
  const email = 'client@example.com';

  // Seed an exercise-scoped thread on the same date and another client's workout thread: neither should match.
  db.sqlite.prepare(`INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, updated_at) VALUES
    ('occ-thread', ?, 'Split squat', '2026-09-09', 'occurrence:squat', 'Split squat', 5000),
    ('legacy-ex-thread', ?, 'Split squat', '2026-09-09', NULL, 'Split squat', 6000),
    ('other-workout', 'other@example.com', 'Lower body strength', '2026-09-09', NULL, NULL, 7000)`).run(email, email);
  assert.equal(await conversationForWorkout(db, email, '2026-09-09'), null);

  // First workout-level feedback creates the workout conversation and fires feedbackAlert via waitUntil.
  const sentEmails: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const send = async (url: string | URL | Request, init?: RequestInit) => {
    sentEmails.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response('{}', { status: 200 });
  };
  const background: Promise<unknown>[] = [];
  const firstBody = {
    action: 'send' as const,
    messageId: '91111111-1111-4111-8111-111111111111',
    workoutDate: '2026-09-09',
    body: 'Felt solid today.',
    notify: false,
  };
  const first = await communicationPost({
    db, email, role: 'client', body: firstBody,
    resendApiKey: 're_test', emailFrom: 'notifications@coaching.example', coachAlertEmail: 'coach@example.com',
    send: send as typeof fetch,
    waitUntil: (promise) => { background.push(promise); },
  });
  assert.ok('message' in first && first.message);
  assert.equal(background.length, 1);
  await Promise.all(background);
  assert.equal(sentEmails.length, 1);
  const expectedAlert = feedbackAlert(email, '2026-09-09');
  assert.equal(sentEmails[0].url, 'https://api.resend.com/emails');
  assert.equal(sentEmails[0].headers['Idempotency-Key'], `client-feedback/${firstBody.messageId}`);
  assert.deepEqual(sentEmails[0].body, {
    from: 'notifications@coaching.example',
    to: 'coach@example.com',
    reply_to: email,
    subject: expectedAlert.subject,
    text: expectedAlert.text,
  });

  // conversationForWorkout now resolves to that workout thread.
  const found = await conversationForWorkout(db, email, '2026-09-09');
  assert.equal(found?.id, first.message.conversation_id);

  // Replaying the exact same messageId is idempotent and does NOT fire a duplicate email.
  const replay = await communicationPost({
    db, email, role: 'client', body: firstBody,
    resendApiKey: 're_test', emailFrom: 'notifications@coaching.example', coachAlertEmail: 'coach@example.com',
    send: send as typeof fetch,
    waitUntil: (promise) => { background.push(promise); },
  });
  assert.deepEqual(replay, first);
  assert.equal(background.length, 1);
  assert.equal(sentEmails.length, 1);

  // Second workout-level feedback for the same day joins the existing workout thread rather than creating a duplicate.
  const second = await communicationPost({
    db, email, role: 'client',
    body: { action: 'send', messageId: '92222222-2222-4222-8222-222222222222', workoutDate: '2026-09-09', body: 'Right hip loosened up by round 2.', notify: false },
    resendApiKey: 're_test', emailFrom: 'notifications@coaching.example', coachAlertEmail: 'coach@example.com',
    send: send as typeof fetch,
  });
  assert.ok('message' in second && second.message);
  assert.equal(second.message.conversation_id, first.message.conversation_id);
  assert.equal(sentEmails.length, 2);

  // Explicit workout feedback supplying both conversationId and workoutDate on the workout thread still alerts the coach.
  await communicationPost({
    db, email, role: 'client',
    body: { action: 'send', messageId: '92333333-3333-4333-8333-333333333333', conversationId: first.message.conversation_id, workoutDate: '2026-09-09', body: 'Cooling down felt good too.', notify: false },
    resendApiKey: 're_test', emailFrom: 'notifications@coaching.example', coachAlertEmail: 'coach@example.com',
    send: send as typeof fetch,
  });
  assert.equal(sentEmails.length, 3);

  // The workout thread has all three messages, and the exercise thread stays separate.
  const threadDetail = await readCommunication(db, email, 'client', { conversationId: first.message.conversation_id });
  assert.ok('messages' in threadDetail && threadDetail.messages);
  assert.deepEqual(threadDetail.messages.map((m) => m.body), ['Felt solid today.', 'Right hip loosened up by round 2.', 'Cooling down felt good too.']);
  const workoutThreadCount = db.sqlite.prepare(
    `SELECT COUNT(*) AS count FROM client_conversations WHERE client_email = ? AND workout_date = '2026-09-09' AND occurrence_id IS NULL AND exercise_name IS NULL`,
  ).get(email) as { count: number };
  assert.equal(workoutThreadCount.count, 1);

  // Email failure (HTTP 500 or thrown network error) never fails or loses the saved message.
  const failingHttp = async () => new Response('Provider error', { status: 500 });
  const third = await communicationPost({
    db, email, role: 'client',
    body: { action: 'send', messageId: '93333333-3333-4333-8333-333333333333', workoutDate: '2026-09-09', body: 'Saved even when Resend returns 500.', notify: false },
    resendApiKey: 're_test', send: failingHttp as typeof fetch,
  });
  assert.ok('message' in third && third.message);
  assert.equal(third.message.conversation_id, first.message.conversation_id);

  const failingNetwork = async () => { throw new Error('Network down'); };
  const fourth = await communicationPost({
    db, email, role: 'client',
    body: { action: 'send', messageId: '94444444-4444-4444-8444-444444444444', workoutDate: '2026-09-09', body: 'Saved even when fetch throws.', notify: false },
    resendApiKey: 're_test', send: failingNetwork as typeof fetch,
  });
  assert.ok('message' in fourth && fourth.message);
  assert.equal(fourth.message.conversation_id, first.message.conversation_id);

  // Replies in existing workout threads, exercise-scoped questions, general messages, and coach messages do NOT send feedbackAlert.
  const countBefore = sentEmails.length;
  await communicationPost({
    db, email, role: 'client',
    body: { action: 'send', messageId: '95111111-1111-4111-8111-111111111111', conversationId: first.message.conversation_id, body: 'Reply in existing workout thread', notify: false },
    resendApiKey: 're_test', send: send as typeof fetch,
  });
  await communicationPost({
    db, email, role: 'client',
    body: { action: 'send', messageId: '95222222-2222-4222-8222-222222222222', workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', body: 'Form question on split squat', notify: false },
    resendApiKey: 're_test', send: send as typeof fetch,
  });
  await communicationPost({
    db, email, role: 'client',
    body: { action: 'send', messageId: '95333333-3333-4333-8333-333333333333', conversationId: 'occ-thread', workoutDate: '2026-09-09', body: 'Follow-up on exercise thread', notify: false },
    resendApiKey: 're_test', send: send as typeof fetch,
  });
  await communicationPost({
    db, email, role: 'client',
    body: { action: 'send', messageId: '95555555-5555-4555-8555-555555555555', body: 'General question about scheduling', notify: false },
    resendApiKey: 're_test', send: send as typeof fetch,
  });
  await communicationPost({
    db, email, role: 'coach',
    body: { action: 'send', messageId: '96666666-6666-4666-8666-666666666666', workoutDate: '2026-09-09', body: 'Coach note', notify: false },
    resendApiKey: 're_test', send: send as typeof fetch,
  });
  assert.equal(sentEmails.length, countBefore);
});

test('overlapping first workout feedback sends with distinct messageIds converge onto one workout thread (#489)', async () => {
  const db = fixture();
  const email = 'client@example.com';
  const [left, right] = await Promise.all([
    communicationPost({
      db, email, role: 'client',
      body: { action: 'send', messageId: '97111111-1111-4111-8111-111111111111', workoutDate: '2026-09-09', body: 'First concurrent note', notify: false },
    }),
    communicationPost({
      db, email, role: 'client',
      body: { action: 'send', messageId: '97222222-2222-4222-8222-222222222222', workoutDate: '2026-09-09', body: 'Second concurrent note', notify: false },
    }),
  ]);
  assert.ok('message' in left && left.message && 'message' in right && right.message);
  assert.equal(left.message.conversation_id, right.message.conversation_id);
  const threads = db.sqlite.prepare(
    `SELECT id FROM client_conversations WHERE client_email = ? AND workout_date = '2026-09-09' AND occurrence_id IS NULL AND exercise_name IS NULL`,
  ).all(email) as Array<{ id: string }>;
  assert.equal(threads.length, 1);
  const detail = await readCommunication(db, email, 'client', { conversationId: threads[0].id });
  assert.ok('messages' in detail && detail.messages);
  assert.equal(detail.messages.length, 2);
});

test('a workout whose rows predate occurrence ids stays in the picker and its form check opens the workout thread (#524 L12)', async () => {
  const db = fixture();
  const email = 'client@example.com';
  const legacyDay = { date: '2026-08-01', title: 'Older full body', nodes: [{ kind: 'group', rounds: 1, children: [{ kind: 'prescription', name: 'Goblet squat', perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '' }] }] };
  const plan = JSON.parse(String((db.sqlite.prepare('SELECT data FROM client_plans WHERE email = ?').get(email) as { data: string }).data));
  plan.trainingPlan.push(legacyDay);
  db.sqlite.prepare('UPDATE client_plans SET data = ? WHERE email = ?').run(JSON.stringify(plan), email);

  const list = await communicationGet(db, email, 'client', new URL('https://example.test/api/communication'));
  assert.ok('workouts' in list);
  assert.deepEqual(list.workouts.find(workout => workout.date === '2026-08-01'), { date: '2026-08-01', title: 'Older full body', exercises: [] });

  const lookup = (query: string) => communicationGet(db, email, 'client', new URL(`https://example.test/api/communication?${query}`));
  assert.deepEqual(await lookup('workoutDate=2026-08-01'), { conversation: null, messages: [], hasMore: false, nextCursor: null });
  await communicationPost({ db, email, role: 'client', body: { action: 'send', messageId: '97111111-1111-4111-8111-111111111111', workoutDate: '2026-08-01', body: 'Squat form?', notify: false }, waitUntil: () => {} });
  const opened = await lookup('workoutDate=2026-08-01');
  assert.ok('conversation' in opened && opened.conversation);
  assert.equal(opened.conversation.workout_date, '2026-08-01');
  assert.equal(opened.conversation.occurrence_id, null);
  assert.deepEqual(opened.messages.map(message => message.body), ['Squat form?']);
});
