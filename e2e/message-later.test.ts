import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { mock } from 'node:test';
import { adminAppointments, writeAppointments } from '../src/lib/appointments';
import { CommunicationError, coachInbox } from '../src/lib/clientCommunication';
import { communicationGet, communicationPost } from '../src/lib/communicationRoute';
import { proxyCommunicationAttachment } from '../tools/coach-os/src/lib/communicationProxy';
import { OPEN_CAP, readQueue } from '../tools/coach-os/src/lib/followUpTriage';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import * as appointmentsApi from '../tools/coach-os/src/pages/api/appointments';
import * as communicationApi from '../tools/coach-os/src/pages/api/client-communication';
import * as dashboardApi from '../tools/coach-os/src/pages/api/client-dashboard/[...path]';
import * as followUpsApi from '../tools/coach-os/src/pages/api/follow-ups';
import * as agendaApi from '../tools/coach-os/src/pages/api/session-agenda';
import { migrationFiles } from './support/d1-migrations.mjs';
import { d1 } from './support/transactional-d1';

/**
 * Later on a client message (issue #82), through the Coach OS endpoints the
 * page calls, with the Worker's own code answering behind them.
 */

const origin = 'https://coachos.example.ts.net';
const timeZone = 'America/Chicago';
const service = { identity: { sub: 'service' }, serviceSub: 'service' };
const dataDir = await mkdtemp(join(tmpdir(), 'coach-os-later-test-'));
Object.assign(process.env, {
  COACH_OS_SESSION_DATA_DIR: dataDir, COACH_OS_FOLLOW_UPS_DIR: join(dataDir, 'follow-ups'), COACH_OS_DB_PATH: join(dataDir, 'none.db'),
  COACH_OS_PUBLIC_ORIGIN: origin, COACH_OS_LIBRARY_API_URL: 'https://worker.example.test', COACH_DEFAULT_TIME_ZONE: timeZone, COACH_OS_DEFAULTS_ENV: 'none',
});

const sqlite = new DatabaseSync(':memory:');
for (const file of migrationFiles('db/migrations')) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
const db = d1(sqlite);

/** The Worker, as Coach OS reaches it. `workerDown` stops the conversation writes alone, `appointmentsDown` the booking reads. */
let workerDown = false;
let appointmentsDown = false;
mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit = {}) => {
  const url = new URL(input);
  const email = url.searchParams.get('email') ?? '';
  const body = init.body ? JSON.parse(String(init.body)) : null;
  try {
    if (url.pathname === '/api/admin/appointments') {
      if (!body && url.searchParams.has('id') && appointmentsDown) return Response.json({ error: 'Down' }, { status: 503 });
      return body ? await writeAppointments({ ...service, db, request: new Request(url, { method: 'POST', body: JSON.stringify(body) }) }) : await adminAppointments({ ...service, db, url, timeZone });
    }
    if (url.pathname.endsWith('/uploaded')) return Response.json({ message: await reply(email, conversationOf(decodeURIComponent(url.pathname.split('/').at(-2)!))) });
    if (url.searchParams.get('summary') === 'inbox') return Response.json({ threads: await coachInbox(db, email) });
    assert.equal(url.pathname, '/api/admin/communication');
    if (body && workerDown) return Response.json({ error: 'Down' }, { status: 503 });
    return Response.json(body ? await communicationPost({ db, email, role: 'coach', body }) : await communicationGet(db, email, 'coach', url));
  } catch (error) {
    if (error instanceof CommunicationError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
});

test.beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-03-01T18:00:00Z') });
  sqlite.exec('DELETE FROM session_appointments');
});
test.afterEach(() => { mock.timers.reset(); workerDown = false; appointmentsDown = false; });
test.after(async () => { getSessionStore().close(); await rm(dataDir, { recursive: true, force: true }); });

const uuid = () => crypto.randomUUID();
const conversationOf = (messageId: string) => (sqlite.prepare('SELECT conversation_id FROM client_messages WHERE id = ?').get(messageId) as { conversation_id: string }).conversation_id;
/** Every write moves the clock on, so what came first is never in doubt. */
const tick = (ms = 1000) => mock.timers.tick(ms);
const toDay = (day: string) => mock.timers.setTime(Date.parse(`${day}T18:00:00Z`));

async function call(handler: (context: any) => unknown, path: string, body?: Record<string, unknown>, params = {}): Promise<any> {
  if (body) tick();
  const url = new URL(path, origin);
  const request = new Request(url, body ? { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const response = await handler({ request, url, params }) as Response;
  const payload = await response.json();
  assert.ok(response.ok, `${path} ${JSON.stringify(body)} answered ${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

/** A client with one message in one conversation, and what the coach can do with it. */
async function client() {
  const email = `later-${uuid()}@example.com`;
  sqlite.prepare("INSERT INTO clients (email, name) VALUES (?, 'Client')").run(email);
  const write = (body: string, conversationId?: string) => { tick(); return communicationPost({ db, email, role: 'client', body: { action: 'send', messageId: uuid(), body, ...(conversationId ? { conversationId } : {}) } }) as Promise<any>; };
  const { message } = await write('My knee clicks at the bottom.');
  const conversationId: string = message.conversation_id;
  const messages = (body?: Record<string, unknown>, query = '') => call(body ? communicationApi.POST : communicationApi.GET, `/api/client-communication?email=${email}${query}`, body);
  const agendas = () => getSessionStore().agendas.list(email);
  const book = async (date: string, time = '09:00') => {
    await call(appointmentsApi.POST, '/api/appointments', { action: 'create', requestId: uuid(), email, date, time, minutes: 50, timeZone, count: 1 });
    return (await call(appointmentsApi.GET, `/api/appointments?email=${email}`)).appointments.at(-1) as { id: string; revision: number };
  };
  const bullet = (messageId: string = message.id) => agendas().flatMap((agenda) => agenda.items.map((item) => ({ agenda, item }))).findLast(({ item }) => item.message?.messageId === messageId);
  return {
    email, message, conversationId, write, messages, agendas, book, bullet,
    later: (kind: 'reply' | 'discuss', date: string, over: Record<string, unknown> = {}) =>
      messages({ action: 'later', kind, conversationId, messageId: message.id, through: message.created_at, text: 'Knee click', date, ...over }),
    undo: () => messages({ action: 'undo-later', conversationId, messageId: message.id }),
    toReview: async () => (await messages(undefined, '&filter=review')).conversations.some(({ id }: { id: string }) => id === conversationId) as boolean,
    /** What the message says for itself. */
    state: async (messageId: string = message.id) => (await messages(undefined, `&conversationId=${conversationId}`)).conversation.laters[messageId],
    addressed: () => (sqlite.prepare('SELECT addressed_at FROM client_conversations WHERE id = ?').get(conversationId) as { addressed_at: number | null }).addressed_at !== null,
    followUps: () => readQueue(process.env.COACH_OS_FOLLOW_UPS_DIR!).items.filter((item) => item.email === email),
    check: async (checked: boolean, messageId: string = message.id) => {
      const { agenda, item } = bullet(messageId)!;
      return call(agendaApi.POST, '/api/session-agenda', { action: 'update', email, agendaId: agenda.agendaId, revision: agenda.revision, items: agenda.items.map((entry) => (entry.id === item.id ? { ...entry, checked } : entry)) });
    },
    session: (appointment: { id: string; revision: number }, over: Record<string, unknown>) =>
      call(appointmentsApi.POST, '/api/appointments', { requestId: uuid(), email, id: appointment.id, revision: appointment.revision, scope: 'single', ...over }),
  };
}

async function reply(email: string, conversationId: string) {
  tick();
  return (await communicationPost({ db, email, role: 'coach', body: { action: 'send', messageId: uuid(), conversationId, body: 'Try a slower descent.' } }) as { message: { conversation_id: string; created_at: number } }).message;
}
const moveTo = (date: string) => ({ action: 'move', date, time: '10:00', minutes: 50, timeZone });

test('Reply later waits outside To review until its day passes, and a reply from Messages closes it', async () => {
  const c = await client();
  assert.equal(await c.toReview(), true);
  const { conversation } = await c.later('reply', '2027-03-03');
  assert.deepEqual(conversation.later, { kind: 'reply', state: 'waiting', date: '2027-03-03' });
  assert.equal(await c.toReview(), false);
  assert.deepEqual((await c.messages()).conversations[0].later, conversation.later, 'All still lists it, saying what it waits for');

  toDay('2027-03-03');
  assert.equal(await c.toReview(), false, 'its own day still counts as waiting');
  toDay('2027-03-04');
  assert.equal(await c.toReview(), true);
  assert.equal((await c.state()).state, 'missed');

  await c.messages({ action: 'send', messageId: uuid(), conversationId: c.conversationId, body: 'Try a slower descent.' });
  assert.deepEqual(c.followUps().map(({ state, outcome }) => ({ state, outcome })), [{ state: 'closed', outcome: 'sent' }]);
  assert.equal(await c.toReview(), false);
  assert.equal(await c.state(), undefined);
});

test('a reply with an attachment, as Mark up sends, closes Reply later once it has landed', async () => {
  const c = await client();
  await c.later('reply', '2027-03-03');
  // The stub answers for the message named in the path, so any message of this conversation will do.
  tick();
  await proxyCommunicationAttachment(new Request(`${origin}/x?email=${c.email}`, { method: 'POST', headers: { Origin: origin }, body: '{}' }), { kind: 'images', messageId: c.message.id, action: 'uploaded' });
  assert.equal(c.followUps()[0]!.outcome, 'sent');
  assert.equal(await c.toReview(), false);
});

test('a client message while Later waits brings the conversation back, and only a later reply settles it', async () => {
  for (const kind of ['reply', 'discuss'] as const) {
    const c = await client();
    await c.later(kind, '2027-03-05');
    await c.write('It hurts today too.', c.conversationId);
    assert.equal(await c.toReview(), true, kind);
    assert.equal((await c.state()).state, 'waiting', 'the choice itself stands');
    // Ticking covers only what the coach had seen.
    if (kind === 'discuss') { await c.check(true); assert.equal(await c.toReview(), true); }
    await c.messages({ action: 'send', messageId: uuid(), conversationId: c.conversationId, body: 'Rest it.' });
    assert.equal(await c.toReview(), false, kind);
  }
});

test('Discuss next session: ticking the bullet resolves the message and unticking opens it again', async () => {
  const c = await client();
  const appointment = await c.book('2027-03-04');
  await c.later('discuss', '2027-03-04', { appointmentId: appointment.id, video: true });
  const { agenda, item } = c.bullet()!;
  assert.equal(agenda.scheduledDate, '2027-03-04');
  assert.equal(item.text, 'Knee click');
  assert.equal(item.message!.video, true);
  assert.equal(await c.toReview(), false);

  await c.check(true);
  assert.equal(c.addressed(), true);
  assert.equal((await c.state()).state, 'done');
  await c.check(false);
  assert.equal(c.addressed(), false);
  assert.equal((await c.state()).state, 'waiting');
  assert.equal(await c.toReview(), false, 'it still waits for that session');
  toDay('2027-03-05');
  assert.equal(await c.toReview(), true, 'the session passed with it unticked');
  assert.equal((await c.state()).state, 'missed');
});

test('a moved session takes its bullet along, and a cancelled one returns the message to To review', async () => {
  const c = await client();
  const booked = await c.book('2027-03-04');
  await c.later('discuss', '2027-03-04', { appointmentId: booked.id });
  // The day it moves to has no agenda, so the one prepared for the session goes with it.
  await c.session(booked, moveTo('2027-03-09'));
  assert.deepEqual(c.agendas().map(({ status, scheduledDate }) => ({ status, scheduledDate })), [{ status: 'active', scheduledDate: '2027-03-09' }]);
  assert.deepEqual(await c.state(), { kind: 'discuss', state: 'waiting', date: '2027-03-09' });

  // The next day already has an agenda: only the bullet moves.
  await call(agendaApi.POST, '/api/session-agenda', { action: 'create', email: c.email, agendaId: uuid(), scheduledDate: '2027-03-11', items: [{ id: 'hip', text: 'Recheck the hip', tag: 'check', checked: false }] });
  await c.session({ ...booked, revision: booked.revision + 1 }, moveTo('2027-03-11'));
  assert.equal(c.bullet()!.agenda.scheduledDate, '2027-03-11');
  assert.deepEqual(c.bullet()!.agenda.items.map((item) => item.text), ['Recheck the hip', 'Knee click']);
  assert.equal(await c.toReview(), false);

  await c.session({ ...booked, revision: booked.revision + 2 }, { action: 'cancel' });
  assert.equal(await c.toReview(), true);
  assert.deepEqual(await c.state(), { kind: 'discuss', state: 'missed', date: '2027-03-11', cancelled: true });
  // Choosing again replaces it.
  await c.later('reply', '2027-03-03');
  assert.deepEqual(await c.state(), { kind: 'reply', state: 'waiting', date: '2027-03-03' });
  assert.equal(c.bullet(), undefined);
  assert.equal(await c.toReview(), false);
});

test('an agenda the coach moved by hand stays put when its session is moved', async () => {
  const c = await client();
  const booked = await c.book('2027-03-04');
  await c.later('discuss', '2027-03-04', { appointmentId: booked.id });
  const { agenda } = c.bullet()!;
  await call(agendaApi.POST, '/api/session-agenda', { action: 'update', email: c.email, agendaId: agenda.agendaId, revision: agenda.revision, scheduledDate: '2027-03-06' });
  await c.session(booked, moveTo('2027-03-09'));
  assert.equal(c.bullet()!.agenda.scheduledDate, '2027-03-06');
});

test('undo takes either choice back, and leaves nothing behind', async () => {
  const c = await client();
  await c.later('reply', '2027-03-03');
  await c.undo();
  assert.deepEqual(c.followUps(), []);
  assert.equal(await c.toReview(), true);

  await c.later('discuss', '2027-03-04');
  await c.undo();
  assert.equal(await c.state(), undefined);
  assert.equal(await c.toReview(), true);
  assert.equal(c.agendas().filter((agenda) => agenda.status === 'active').length, 0, 'the agenda it started is gone too');

  // Nothing was needed before Later was chosen, so undo goes back to that.
  await c.messages({ action: 'addressed', conversationId: c.conversationId });
  await c.later('reply', '2027-03-03', { addressed: true });
  assert.equal(c.addressed(), false);
  await c.undo();
  assert.equal(c.addressed(), true);
});

test('changing the choice moves the message instead of leaving two waiting', async () => {
  const c = await client();
  await c.later('reply', '2027-03-03');
  await c.later('discuss', '2027-03-04');
  assert.deepEqual(c.followUps(), []);
  await c.later('discuss', '2027-03-06');
  assert.deepEqual(c.agendas().filter((agenda) => agenda.status === 'active').map((agenda) => agenda.scheduledDate), ['2027-03-06']);
});

test('Nothing needed closes everything still open for the conversation', async () => {
  const c = await client();
  const second = (await c.write('Also my shoulder.', c.conversationId)).message;
  await c.later('reply', '2027-03-03', { through: second.created_at });
  await c.later('discuss', '2027-03-04', { messageId: second.id, through: second.created_at });
  const other = (await c.write('Unrelated.')).message;
  await c.messages({ action: 'later', kind: 'reply', conversationId: other.conversation_id, messageId: other.id, through: other.created_at, text: 'Unrelated', date: '2027-03-03' });

  await c.messages({ action: 'addressed', conversationId: c.conversationId, through: second.created_at });
  assert.equal(c.addressed(), true);
  assert.equal(c.bullet(second.id), undefined);
  assert.deepEqual(c.followUps().map(({ title, state }) => ({ title, state })), [{ title: 'Knee click', state: 'closed' }, { title: 'Unrelated', state: 'open' }]);
});

test('two messages in one conversation: a tick leaves the other waiting, and one missed day is enough to return', async () => {
  const c = await client();
  const second = (await c.write('Also my shoulder.', c.conversationId)).message;
  await c.later('discuss', '2027-03-04', { through: second.created_at });
  await c.later('reply', '2027-03-08', { messageId: second.id, through: second.created_at });
  await c.check(true);
  assert.equal(c.addressed(), false);
  assert.equal(await c.toReview(), false);
  await c.check(false);
  toDay('2027-03-05');
  assert.equal(await c.toReview(), true);
});

test('follow-ups added by hand stay outside the limit, and Done on the Follow-ups page settles the message', async () => {
  const clients = await Promise.all(Array.from({ length: OPEN_CAP + 1 }, client));
  for (const c of clients) await c.later('reply', '2027-03-03');
  const c = clients.at(-1)!;
  const { summary } = await call(followUpsApi.POST, '/api/follow-ups', { action: 'done', key: c.followUps()[0]!.key });
  assert.equal(summary.open, 0);
  assert.equal(summary.room, OPEN_CAP);
  assert.ok(summary.byHand >= OPEN_CAP);
  assert.equal(c.addressed(), true);
});

test('Nothing needed never covers a message the coach has not seen, and then closes nothing', async () => {
  const c = await client();
  await c.later('reply', '2027-03-03');
  await c.write('One more thing.', c.conversationId);
  await assert.rejects(c.messages({ action: 'addressed', conversationId: c.conversationId, through: c.message.created_at }), /409.*written since/);
  assert.equal(c.followUps()[0]!.state, 'open');
  assert.equal(await c.toReview(), true);
});

test('two Laters in one conversation can be finished in either order', async () => {
  for (const newestFirst of [true, false]) {
    const c = await client();
    await c.later('discuss', '2027-03-04');
    const second = (await c.write('Also my shoulder.', c.conversationId)).message;
    await c.later('discuss', '2027-03-04', { messageId: second.id, through: second.created_at });
    const order = newestFirst ? [second.id, c.message.id] : [c.message.id, second.id];
    await c.check(true, order[0]);
    assert.equal(await c.toReview(), false, 'the other one still waits');
    await c.check(true, order[1]);
    assert.equal(c.addressed(), true, `newest first: ${newestFirst}`);
  }
});

test('an overdue reply keeps the conversation in To review when something else in it is ticked, until it is answered', async () => {
  const c = await client();
  const second = (await c.write('Also my shoulder.', c.conversationId)).message;
  await c.later('reply', '2027-03-02', { through: second.created_at });
  await c.later('discuss', '2027-03-04', { messageId: second.id, through: second.created_at });
  toDay('2027-03-03');
  await c.check(true, second.id);
  assert.equal(c.addressed(), false);
  assert.equal(await c.toReview(), true);
  await c.messages({ action: 'send', messageId: uuid(), conversationId: c.conversationId, body: 'Rest it.' });
  assert.equal(await c.toReview(), false);
});

test('a reply settles a missed bullet, so it does not hold a later choice back', async () => {
  const c = await client();
  await c.later('discuss', '2027-03-02');
  toDay('2027-03-03');
  assert.equal((await c.state()).state, 'missed');
  await c.messages({ action: 'send', messageId: uuid(), conversationId: c.conversationId, body: 'Rest it.' });
  assert.equal(await c.state(), undefined);
  const next = (await c.write('Better now.', c.conversationId)).message;
  await c.later('reply', '2027-03-05', { messageId: next.id, through: next.created_at });
  assert.equal(await c.toReview(), false);
});

test('two sessions on one day: moving one takes only its own bullet', async () => {
  const c = await client();
  const second = (await c.write('Also my shoulder.', c.conversationId)).message;
  const morning = await c.book('2027-03-04', '09:00');
  const evening = await c.book('2027-03-04', '17:00');
  await c.later('discuss', '2027-03-04', { appointmentId: morning.id, through: second.created_at });
  await c.later('discuss', '2027-03-04', { messageId: second.id, appointmentId: evening.id, through: second.created_at });
  await c.session(morning, moveTo('2027-03-09'));
  assert.equal(c.bullet()!.agenda.scheduledDate, '2027-03-09');
  assert.equal(c.bullet(second.id)!.agenda.scheduledDate, '2027-03-04');
  await c.session(evening, { action: 'cancel' });
  assert.equal((await c.state(second.id)).cancelled, true);
  assert.equal(await c.toReview(), true);
});

test('an evening session that moves leaves the ticked bullet of the morning one on its day', async () => {
  const c = await client();
  const second = (await c.write('Also my shoulder.', c.conversationId)).message;
  const morning = await c.book('2027-03-04', '09:00');
  const evening = await c.book('2027-03-04', '17:00');
  await c.later('discuss', '2027-03-04', { appointmentId: morning.id, through: second.created_at });
  await c.later('discuss', '2027-03-04', { messageId: second.id, appointmentId: evening.id, through: second.created_at });
  await c.check(true);
  await c.session(evening, moveTo('2027-03-09'));
  assert.deepEqual(await c.state(), { kind: 'discuss', state: 'done', date: '2027-03-04' });
  assert.equal((await c.state(second.id)).date, '2027-03-09');
});

test('a move that could not be read is still caught up with after the old day has passed', async () => {
  const c = await client();
  const booked = await c.book('2027-03-02');
  await c.later('discuss', '2027-03-02', { appointmentId: booked.id });
  appointmentsDown = true;
  await c.session(booked, moveTo('2027-03-09'));
  toDay('2027-03-04');
  assert.equal(await c.toReview(), true);
  appointmentsDown = false;
  assert.equal(await c.toReview(), false);
  assert.equal((await c.state()).date, '2027-03-09');
});

test('the last message out takes the agenda Later started with it', async () => {
  const c = await client();
  const second = (await c.write('Also my shoulder.', c.conversationId)).message;
  const booked = await c.book('2027-03-04');
  await c.later('discuss', '2027-03-04', { appointmentId: booked.id, through: second.created_at });
  await c.later('discuss', '2027-03-04', { messageId: second.id, appointmentId: booked.id, through: second.created_at });
  await c.undo();
  await c.session(booked, { action: 'cancel' });
  assert.equal(c.agendas().filter((agenda) => agenda.status === 'active').length, 0);
});

test('a session cancelled with two messages on it takes the agenda Later started', async () => {
  const c = await client();
  const second = (await c.write('Also my shoulder.', c.conversationId)).message;
  const booked = await c.book('2027-03-04');
  await c.later('discuss', '2027-03-04', { appointmentId: booked.id, through: second.created_at });
  await c.later('discuss', '2027-03-04', { messageId: second.id, appointmentId: booked.id, through: second.created_at });
  await c.session(booked, { action: 'cancel' });
  assert.deepEqual(c.agendas().map((agenda) => agenda.status), ['cancelled']);
  assert.equal((await c.state()).cancelled, true);
  assert.equal((await c.state(second.id)).cancelled, true);
  assert.equal(await c.toReview(), true);
});

test('a bullet ticked before its session moved still follows that session once unticked', async () => {
  const c = await client();
  const second = (await c.write('Also my shoulder.', c.conversationId)).message;
  const booked = await c.book('2027-03-04');
  await c.later('discuss', '2027-03-04', { appointmentId: booked.id, through: second.created_at });
  await c.later('discuss', '2027-03-04', { messageId: second.id, appointmentId: booked.id, through: second.created_at });
  await c.check(true);
  await c.session(booked, moveTo('2027-03-09'));
  await c.check(false);
  await c.session({ ...booked, revision: booked.revision + 1 }, { action: 'cancel' });
  assert.deepEqual(await c.state(), { kind: 'discuss', state: 'missed', date: '2027-03-09', cancelled: true });
  assert.equal(await c.toReview(), true);
});

test('a stale tab ticking something else does not reopen a message already discussed', async () => {
  const c = await client();
  await c.later('discuss', '2027-03-04');
  const stale = c.bullet()!.agenda;
  await c.check(true);
  await assert.rejects(call(agendaApi.POST, '/api/session-agenda', { action: 'update', email: c.email, agendaId: stale.agendaId, revision: stale.revision, items: stale.items }), /409/);
  assert.equal(c.addressed(), true);
});

test('a session change the booking read missed is caught up with when Messages is next read', async () => {
  const c = await client();
  const booked = await c.book('2027-03-04');
  await c.later('discuss', '2027-03-04', { appointmentId: booked.id });
  appointmentsDown = true;
  await c.session(booked, { action: 'cancel' });
  assert.equal(await c.toReview(), false);
  appointmentsDown = false;
  assert.equal(await c.toReview(), true);
  assert.equal(c.agendas().filter((agenda) => agenda.status === 'active').length, 0, 'the agenda started for that session goes with it');
  // A choice made from a dialog opened before the cancellation is corrected at once.
  const { conversation } = await c.later('discuss', '2027-03-04', { appointmentId: booked.id });
  assert.equal(conversation.laters[c.message.id].cancelled, true);
});

test('undo and untick change nothing here until the Worker has answered', async () => {
  const c = await client();
  await c.messages({ action: 'addressed', conversationId: c.conversationId, through: c.message.created_at });
  await c.later('discuss', '2027-03-04', { addressed: true });
  workerDown = true;
  await assert.rejects(c.undo(), /503/);
  workerDown = false;
  assert.equal((await c.state()).state, 'waiting');
  await c.undo();
  assert.equal(c.addressed(), true);

  await c.later('discuss', '2027-03-04');
  await c.check(true);
  workerDown = true;
  await assert.rejects(c.check(false), /502/);
  assert.equal(c.bullet()!.item.checked, true);
  workerDown = false;
  // Undo from a page that has not heard about the tick leaves it settled.
  const { conversation } = await c.undo();
  assert.equal(conversation.laters[c.message.id].state, 'done');
  assert.equal(c.addressed(), true);
});

test('snoozing a Reply later on the Follow-ups page moves its day, and sending from there settles the message', async () => {
  const c = await client();
  await c.later('reply', '2027-03-02');
  const key = c.followUps()[0]!.key;
  toDay('2027-03-03');
  assert.equal(await c.toReview(), true);
  await call(followUpsApi.POST, '/api/follow-ups', { action: 'snooze', key, until: '2027-03-06' });
  assert.deepEqual(await c.state(), { kind: 'reply', state: 'waiting', date: '2027-03-06' });
  assert.equal(await c.toReview(), false);

  // The nightly job's own draft for the conversation, sent from its card, answers it too.
  const draft = { key: `thread:${uuid()}#1`, email: c.email, client: 'Client', kind: 'owed', title: 'Reply about the knee', source: 'Open thread', prepared: { type: 'message', text: 'Slow the descent.', conversationId: c.conversationId } };
  assert.equal((await call(followUpsApi.POST, '/api/follow-ups', { action: 'queue', item: draft })).action, 'queued');
  await call(followUpsApi.POST, '/api/follow-ups', { action: 'send', key: draft.key, text: 'Slow the descent.' });
  assert.deepEqual(c.followUps().map((item) => item.outcome), ['sent', 'sent']);
  assert.equal(await c.toReview(), false);
});

test('a review page of nothing but waiting conversations reads on to the next one', async () => {
  const c = await client();
  const waiting = [];
  for (let n = 0; n < 51; n++) waiting.push((await c.write(`Note ${n}`)).message);
  for (const message of waiting) await c.messages({ action: 'later', kind: 'reply', conversationId: message.conversation_id, messageId: message.id, through: message.created_at, text: 'Note', date: '2027-03-03' });
  const { conversations } = await c.messages(undefined, '&filter=review');
  assert.deepEqual(conversations.map(({ id }: { id: string }) => id), [c.conversationId]);
});

test("Today's inbox drops a waiting conversation's video until it is due", async () => {
  const c = await client();
  sqlite.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, upload_expires_at, created_at, scheduled_deletion_at)
    VALUES (?, ?, ?, 'ready', 100, 1, 1, 9999999999999)`).run(c.message.id, uuid(), c.email);
  await c.messages({ action: 'read', conversationId: c.conversationId, through: c.message.created_at });
  const inbox = async () => (await call(dashboardApi.GET, `/api/client-dashboard/x?summary=inbox`, undefined, { path: `${encodeURIComponent(c.email)}/activity` })).threads.length;
  assert.equal(await inbox(), 1);
  await c.later('reply', '2027-03-03');
  assert.equal(await inbox(), 0);
  toDay('2027-03-04');
  assert.equal(await inbox(), 1);
});

test('when the Worker refuses, nothing is saved here and the message stays in To review', async () => {
  const c = await client();
  workerDown = true;
  await assert.rejects(c.later('reply', '2027-03-03'), /503/);
  assert.deepEqual(c.followUps(), []);
  workerDown = false;
  assert.equal(await c.toReview(), true);
  await assert.rejects(c.later('reply', '2027-02-28'), /today or a later date/);
  const stranger = await client();
  await assert.rejects(c.later('reply', '2027-03-03', { conversationId: stranger.conversationId }), /404/);
  assert.deepEqual(c.followUps(), []);
});
