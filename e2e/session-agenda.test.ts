import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { eraseLocalClient } from '../tools/coach-os/src/lib/clientErasure';
import { AGENDA_RETENTION_DAYS, pruneSessionAgendas } from '../tools/coach-os/src/lib/sessionRetention';
import { emptySessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';
import { GET, POST } from '../tools/coach-os/src/pages/api/session-agenda';

/**
 * Session Agendas and live notes (issue #460): the store in sessions.sqlite,
 * `/api/session-agenda`, and the erasure and retention that cover it.
 */

const origin = 'https://coachos.example.ts.net';
/** Where the server sees requests arrive, which is not the origin the browser or a skill names. */
const internal = 'http://127.0.0.1:4322';
const DAY = 24 * 60 * 60 * 1000;
const dataDir = await mkdtemp(join(tmpdir(), 'legacybrand-session-agenda-test-'));
process.env.COACH_OS_SESSION_DATA_DIR = dataDir;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;

test.after(async () => {
  getSessionStore().close();
  await rm(dataDir, { recursive: true, force: true });
});

const items = [
  { id: 'a', text: 'Recheck left hip internal rotation', tag: 'check', checked: false },
  { id: 'b', text: 'Ask how the new split squat stance felt', tag: 'talk', checked: false },
];

type Result = { status: number; body: Record<string, any> };

async function post(body: Record<string, unknown>, headers: Record<string, string> = { Origin: origin }): Promise<Result> {
  const request = new Request(`${internal}/api/session-agenda`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const response = await POST({ request } as Parameters<typeof POST>[0]);
  return { status: response.status, body: await response.json() };
}

async function get(query: string): Promise<Result> {
  const response = await GET({ request: new Request(`${internal}/api/session-agenda?${query}`) } as Parameters<typeof GET>[0]);
  return { status: response.status, body: await response.json() };
}

/** Read straight from the private database, independent of the code under test. */
function stored(email: string, directory = dataDir) {
  const db = new DatabaseSync(join(directory, 'sessions.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT agenda_id, scheduled_date, revision, status, linked_session_id, live_note FROM session_agendas WHERE client_email = ? ORDER BY scheduled_date').all(email) as Array<{
      agenda_id: string; scheduled_date: string; revision: number; status: string; linked_session_id: string | null; live_note: string;
    }>;
    // node:sqlite rows have no prototype, which deepEqual would count as a difference.
    return rows.map((row) => ({ ...row }));
  } finally { db.close(); }
}

test('replaying a create after a reschedule and a live note returns the stored agenda and writes nothing', async () => {
  const email = 'replay@example.com';
  const payload = { action: 'create', email, agendaId: randomUUID(), scheduledDate: '2026-12-01', items };
  const created = await post(payload);
  assert.equal(created.status, 201);
  assert.equal(created.body.created, true);
  assert.deepEqual(created.body.agenda.items, items);
  assert.equal(created.body.agenda.revision, 1);

  const moved = await post({ action: 'update', email, agendaId: payload.agendaId, revision: 1, scheduledDate: '2026-12-03', liveNote: 'Hip felt better after the 90/90 work.' });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.agenda.revision, 2);

  const replay = await post(payload);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.created, false);
  assert.deepEqual(replay.body.agenda, moved.body.agenda);
  // The stored row answers whatever the replay carries.
  const bare = await post({ action: 'create', email, agendaId: payload.agendaId });
  assert.equal(bare.status, 200);
  assert.deepEqual(bare.body.agenda, moved.body.agenda);
  assert.deepEqual(stored(email), [{ agenda_id: payload.agendaId, scheduled_date: '2026-12-03', revision: 2, status: 'active', linked_session_id: null, live_note: 'Hip felt better after the 90/90 work.' }]);
});

test('a stale revision is refused with 409 and changes nothing', async () => {
  const email = 'stale@example.com';
  const agendaId = randomUUID();
  await post({ action: 'create', email, agendaId, scheduledDate: '2026-12-01', items });
  const first = await post({ action: 'update', email, agendaId, revision: 1, liveNote: 'First tab' });
  assert.equal(first.status, 200);
  for (const stale of [
    { action: 'update', email, agendaId, revision: 1, liveNote: 'Second tab' },
    { action: 'update', email, agendaId, revision: 1, status: 'closed' },
    { action: 'link', email, agendaId, revision: 1, sessionId: null },
  ]) {
    assert.equal((await post(stale)).status, 409);
  }
  assert.equal((await post({ action: 'update', email, agendaId, liveNote: 'No revision' })).status, 400);
  assert.deepEqual(stored(email).map((row) => [row.revision, row.status, row.live_note]), [[2, 'active', 'First tab']]);
});

test('an agenda is reachable only under its own client email', async () => {
  const owner = 'owner@example.com';
  const other = 'other@example.com';
  const agendaId = randomUUID();
  await post({ action: 'create', email: owner, agendaId, scheduledDate: '2026-12-01', items });

  assert.equal((await get(`email=${other}&id=${agendaId}`)).status, 404);
  assert.deepEqual((await get(`email=${other}`)).body.agendas, []);
  assert.equal((await get(`email=${other}&date=2026-12-01`)).body.agenda, null);
  assert.equal((await post({ action: 'update', email: other, agendaId, revision: 1, liveNote: 'Not mine' })).status, 404);
  assert.equal((await post({ action: 'update', email: other, agendaId, revision: 1, status: 'closed' })).status, 404);
  assert.equal((await post({ action: 'link', email: other, agendaId, revision: 1, sessionId: null })).status, 404);
  // A create under another client's id never returns or overwrites the owner's row.
  const taken = await post({ action: 'create', email: other, agendaId, scheduledDate: '2026-12-09', items: [] });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.agenda, undefined);

  // Linking needs a session of the same client.
  const theirs = getSessionStore().create(other, { date: '2026-12-01', title: 'Another client' });
  assert.equal((await post({ action: 'link', email: owner, agendaId, revision: 1, sessionId: theirs.id })).status, 404);
  assert.equal((await post({ action: 'link', email: owner, agendaId, revision: 1, sessionId: 'no-such-session' })).status, 404);

  assert.deepEqual(stored(owner), [{ agenda_id: agendaId, scheduled_date: '2026-12-01', revision: 1, status: 'active', linked_session_id: null, live_note: '' }]);
  assert.deepEqual(stored(other), []);
});

test('writes need the Coach OS origin', async () => {
  const email = 'origin@example.com';
  const payload = { action: 'create', email, agendaId: randomUUID(), scheduledDate: '2026-12-01', items };
  const foreign: Record<string, string>[] = [{}, { Origin: 'null' }, { Origin: 'https://evil.example' }, { Origin: internal }];
  for (const headers of foreign) {
    assert.equal((await post(payload, headers)).status, 403);
  }
  assert.deepEqual(stored(email), []);
  // The Mac skills send the configured origin explicitly; a forwarded host does not change what is expected.
  assert.equal((await post(payload, { Origin: origin, 'X-Forwarded-Host': 'evil.example' })).status, 201);
  for (const headers of foreign) {
    assert.equal((await post({ action: 'update', email, agendaId: payload.agendaId, revision: 1, status: 'closed' }, headers)).status, 403);
  }
  assert.deepEqual(stored(email).map((row) => row.status), ['active']);
});

test('without COACH_OS_PUBLIC_ORIGIN, local dev accepts only the request\'s own origin', async () => {
  delete process.env.COACH_OS_PUBLIC_ORIGIN;
  try {
    const local = 'http://localhost:4322';
    const send = async (requestOrigin: string) => (await POST({
      request: new Request(`${local}/api/session-agenda`, { method: 'POST', headers: { Origin: requestOrigin }, body: JSON.stringify({ action: 'create', email: 'local@example.com', agendaId: randomUUID(), scheduledDate: '2026-12-01', items: [] }) }),
    } as Parameters<typeof POST>[0])).status;
    assert.equal(await send(origin), 403);
    assert.equal(await send(local), 201);
  } finally {
    process.env.COACH_OS_PUBLIC_ORIGIN = origin;
  }
});

test('an unrecorded agenda is checked off, rescheduled and closed, and the date lookup sees active agendas only', async () => {
  const email = 'unrecorded@example.com';
  const monday = randomUUID();
  const thursday = randomUUID();
  await post({ action: 'create', email, agendaId: monday, scheduledDate: '2026-12-07', items });
  // A second session in the same week is its own agenda.
  assert.equal((await post({ action: 'create', email, agendaId: thursday, scheduledDate: '2026-12-10', items: [] })).status, 201);
  assert.deepEqual((await get(`email=${email}`)).body.agendas.map((agenda: { agendaId: string }) => agenda.agendaId), [monday, thursday]);

  // One active agenda per client per date, by create or by reschedule.
  assert.equal((await post({ action: 'create', email, agendaId: randomUUID(), scheduledDate: '2026-12-07', items: [] })).status, 409);
  assert.equal((await post({ action: 'update', email, agendaId: thursday, revision: 1, scheduledDate: '2026-12-07' })).status, 409);

  const checked = await post({ action: 'update', email, agendaId: monday, revision: 1, items: [{ ...items[0], checked: true }, items[1]] });
  assert.deepEqual(checked.body.agenda.items.map((item: { checked: boolean }) => item.checked), [true, false]);
  const moved = await post({ action: 'update', email, agendaId: monday, revision: 2, scheduledDate: '2026-12-08' });
  assert.equal((await get(`email=${email}&date=2026-12-07`)).body.agenda, null);
  assert.equal((await get(`email=${email}&date=2026-12-08`)).body.agenda.agendaId, monday);

  const closed = await post({ action: 'update', email, agendaId: monday, revision: moved.body.agenda.revision, status: 'closed', liveNote: 'No recording today.' });
  assert.equal(closed.body.agenda.status, 'closed');
  assert.equal(typeof closed.body.agenda.closedAt, 'number');
  assert.equal(closed.body.agenda.linkedSessionId, null);
  assert.equal((await get(`email=${email}&date=2026-12-08`)).body.agenda, null);
  assert.equal((await get(`email=${email}&id=${monday}`)).body.agenda.liveNote, 'No recording today.');
  // The closed date is free for a new agenda, and the closed one still lists after the active ones.
  const again = randomUUID();
  assert.equal((await post({ action: 'create', email, agendaId: again, scheduledDate: '2026-12-08', items: [] })).status, 201);
  assert.deepEqual((await get(`email=${email}`)).body.agendas.map((agenda: { agendaId: string }) => agenda.agendaId), [again, thursday, monday]);
  // Reopening is refused while another active agenda holds the date.
  assert.equal((await post({ action: 'update', email, agendaId: monday, revision: closed.body.agenda.revision, status: 'active' })).status, 409);
  assert.equal(getSessionStore().list(email).length, 0);
});

test('agenda writes never touch the linked session, so a note cannot reopen recap publication', async () => {
  const email = 'linked@example.com';
  const store = getSessionStore();
  const session = store.create(email, { date: '2026-12-01', title: 'Recorded session' });
  const draft = emptySessionDraft(session.date, session.title);
  draft.recap.takeaways = 'Approved takeaway';
  const approved = store.approve(email, session.id, store.save(email, session.id, session.revision, draft).revision, 'recap');

  const agendaId = randomUUID();
  await post({ action: 'create', email, agendaId, scheduledDate: '2026-12-01', items });
  const linked = await post({ action: 'link', email, agendaId, revision: 1, sessionId: session.id });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.agenda.linkedSessionId, session.id);
  assert.equal(linked.body.agenda.revision, 2);
  await post({ action: 'update', email, agendaId, revision: 2, liveNote: 'Added after the recap was approved.', items: [{ ...items[0], checked: true }] });
  await post({ action: 'update', email, agendaId, revision: 3, status: 'closed' });

  const after = store.get(email, session.id)!;
  assert.equal(after.revision, approved.revision);
  assert.equal(after.approvals.recap, approved.approvals.recap);
  assert.equal(after.updatedAt, approved.updatedAt);

  // A closed agenda can still be linked or unlinked, and a deleted session clears its link.
  const second = store.create(email, { date: '2026-12-01', title: 'Uploaded later' });
  const relinked = await post({ action: 'link', email, agendaId, revision: 4, sessionId: second.id });
  assert.equal(relinked.body.agenda.linkedSessionId, second.id);
  store.deleteDraft(email, second.id, second.revision);
  assert.equal(stored(email)[0].linked_session_id, null);
  assert.equal((await post({ action: 'link', email, agendaId, revision: 5, sessionId: session.id })).status, 200);
  // The review workspace finds a closed agenda from its session, and a session links to one agenda only.
  assert.equal((await get(`email=${email}&sessionId=${session.id}`)).body.agenda.agendaId, agendaId);
  assert.equal((await get(`email=other@example.com&sessionId=${session.id}`)).body.agenda, null);
  const rival = randomUUID();
  await post({ action: 'create', email, agendaId: rival, scheduledDate: '2026-12-02', items: [] });
  assert.equal((await post({ action: 'link', email, agendaId: rival, revision: 1, sessionId: session.id })).status, 409);
  assert.equal((await post({ action: 'link', email, agendaId, revision: 6 })).status, 400);
  assert.equal((await post({ action: 'link', email, agendaId, revision: 6, sessionId: null })).body.agenda.linkedSessionId, null);
});

test('malformed agendas are refused', async () => {
  const email = 'invalid@example.com';
  const base = { action: 'create', email, agendaId: randomUUID(), scheduledDate: '2026-12-01', items };
  for (const body of [
    { ...base, agendaId: 'monday-agenda' },
    { ...base, scheduledDate: '2026-02-30' },
    { ...base, items: 'Recheck the hip' },
    { ...base, items: [{ id: 'a', text: '   ' }] },
    { ...base, items: [items[0], items[0]] },
    { ...base, items: [{ ...items[0], checked: 'yes' }] },
    { ...base, liveNote: 7 },
    { ...base, email: 'not-an-email' },
    { ...base, action: 'delete' },
  ]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post(base)).status, 201);
  assert.equal((await post({ action: 'update', email, agendaId: base.agendaId, revision: 1 })).status, 400);
  assert.equal((await post({ action: 'update', email, agendaId: base.agendaId, revision: 1, status: 'done' })).status, 400);
  for (const query of ['id=', 'date=', 'sessionId=', 'date=tomorrow']) {
    assert.equal((await get(`email=${email}&${query}`)).status, 400, query);
  }
  assert.equal(stored(email).length, 1);
});

test('erasing a client removes an approved agenda that never had a recording', async () => {
  const gone = 'gone@example.com';
  const stays = 'stays@example.com';
  // Its own store, closed before the erasure, as `npm run client:erase` runs in its own process.
  const data = await mkdtemp(join(tmpdir(), 'legacybrand-session-agenda-erasure-test-'));
  try {
    const store = new SessionStore(data);
    store.agendas.create(gone, { agendaId: randomUUID(), scheduledDate: '2026-12-01', items, liveNote: 'Private observation' });
    store.agendas.create(stays, { agendaId: randomUUID(), scheduledDate: '2026-12-01', items });
    assert.equal(store.list(gone).length, 0);
    // A recorded client's linked agenda goes with their session.
    const recorded = 'recorded@example.com';
    const session = store.create(recorded, { date: '2026-12-02', title: 'Recorded session' });
    const linked = store.agendas.create(recorded, { agendaId: randomUUID(), scheduledDate: '2026-12-02', items }).agenda;
    store.agendas.linkSession(recorded, linked.agendaId, linked.revision, session.id);
    store.close();

    const locations = { coachDbPath: join(data, 'coach.db'), sessionDataDir: data, clientFilesDir: join(data, 'client-files'), followUpsDir: join(data, 'follow-ups') };
    assert.deepEqual(eraseLocalClient({ ...locations, email: gone, execute: false }), [{ place: 'sessions.sqlite session_agendas', count: 1 }]);
    assert.equal(stored(gone, data).length, 1);
    assert.deepEqual(eraseLocalClient({ ...locations, email: gone, execute: true }), [{ place: 'sessions.sqlite session_agendas', count: 1 }]);
    assert.deepEqual(stored(gone, data), []);
    assert.equal(stored(stays, data).length, 1);
    assert.deepEqual(eraseLocalClient({ ...locations, email: gone, execute: true }), []);

    eraseLocalClient({ ...locations, email: recorded, execute: true });
    assert.deepEqual(stored(recorded, data), []);
    assert.equal(stored(stays, data).length, 1);
  } finally {
    await rm(data, { recursive: true, force: true });
  }
});

test('retention prunes closed, cancelled and abandoned agendas once they are 180 days old', async (t) => {
  const email = 'retention@example.com';
  const data = await mkdtemp(join(tmpdir(), 'legacybrand-session-agenda-retention-test-'));
  const store = new SessionStore(data);
  try {
    const create = (scheduledDate: string) => store.agendas.create(email, { agendaId: randomUUID(), scheduledDate, items }).agenda;
    const closed = create('2026-11-02');
    store.agendas.update(email, closed.agendaId, 1, { status: 'closed' });
    // Its recording session outlives it.
    const session = store.create(email, { date: '2026-11-02', title: 'Recorded session' });
    store.agendas.linkSession(email, closed.agendaId, 2, session.id);
    const cancelled = create('2026-11-03');
    const cancelledAt = store.agendas.update(email, cancelled.agendaId, 1, { status: 'cancelled' }).closedAt;
    // A note added ten days after closing does not restart the clock.
    const tenDaysOn = Date.now() + 10 * DAY;
    const clock = t.mock.method(Date, 'now', () => tenDaysOn);
    assert.equal(store.agendas.update(email, cancelled.agendaId, 2, { liveNote: 'Client was ill.' }).closedAt, cancelledAt);
    clock.mock.restore();
    const abandoned = create(new Date().toISOString().slice(0, 10));
    const upcoming = create(new Date(Date.now() + 365 * DAY).toISOString().slice(0, 10));
    // Never closed and dated long ago, but written today: kept until the write is 180 days old too.
    const lateNote = create('2025-01-06');

    const ids = () => stored(email, data).map((row) => row.agenda_id).sort();
    const all = [closed, cancelled, abandoned, upcoming, lateNote].map((agenda) => agenda.agendaId).sort();
    const before = Date.now() + (AGENDA_RETENTION_DAYS - 1) * DAY;
    const after = Date.now() + (AGENDA_RETENTION_DAYS + 2) * DAY;
    assert.equal(pruneSessionAgendas(store, true), 0);
    assert.equal(pruneSessionAgendas(store, true, before), 0);
    assert.deepEqual(ids(), all);

    // Without execute it only counts.
    assert.equal(pruneSessionAgendas(store, false, after), 4);
    assert.deepEqual(ids(), all);
    assert.equal(pruneSessionAgendas(store, true, after), 4);
    assert.deepEqual(ids(), [upcoming.agendaId]);
    assert.equal(pruneSessionAgendas(store, false, after), 0);
    assert.equal(store.get(email, session.id)?.title, 'Recorded session');
  } finally {
    store.close();
    await rm(data, { recursive: true, force: true });
  }
});
