import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { agendaForSession, agendaReference, agendaTransport, LiveAgenda, NOTE_SAVE_DELAY_MS, pickAgenda, REQUEST_TIMEOUT_MS, RETRY_DELAYS_MS, type AgendaTransport } from '../tools/coach-os/src/lib/liveAgenda';
import type { SessionAgenda } from '../tools/coach-os/src/lib/sessionAgendaStore';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { GET, POST } from '../tools/coach-os/src/pages/api/session-agenda';

/**
 * The Cockpit's side of a Session Agenda (issue #463): check-offs and the one
 * autosaving live note, driven against the real `/api/session-agenda` route
 * and its store. Only the network between them is faked.
 */

const origin = 'https://coachos.example.ts.net';
const dataDir = await mkdtemp(join(tmpdir(), 'legacybrand-live-agenda-test-'));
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

async function call(handler: typeof GET, request: Request) {
  const response = await handler({ request } as Parameters<typeof GET>[0]);
  return { status: response.status, body: await response.json() };
}

/** The route, reached as the browser reaches it, with switches for a server that does not answer. */
function network() {
  const state = {
    /** Writes that throw before reaching the server. */
    down: 0,
    /** Writes that reach the server and lose their answer. */
    loseAnswer: 0,
    /** While set, a write waits here before it reaches the server. */
    hold: null as Promise<void> | null,
    /** Writes that are stored and answered 200 with no readable body. */
    loseBody: 0,
    /** Writes that never settle and ignore their abort signal: `before` never reaches the server, `after` is stored and its answer never arrives. */
    stall: [] as Array<'before' | 'after'>,
    /** The abort signal each write was sent with. */
    signals: [] as Array<AbortSignal | undefined>,
    writes: [] as Array<Record<string, unknown>>,
  };
  const never = () => new Promise<never>(() => {});
  const transport: AgendaTransport = {
    async post(body, options) {
      state.signals.push(options?.signal);
      if (state.down > 0) { state.down -= 1; throw new TypeError('fetch failed'); }
      const stall = state.stall.shift();
      if (stall === 'before') return never();
      if (state.hold) await state.hold;
      state.writes.push(body);
      const answer = await call(POST, new Request('http://127.0.0.1:4322/api/session-agenda', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) }));
      if (stall === 'after') return never();
      if (state.loseAnswer > 0) { state.loseAnswer -= 1; throw new TypeError('fetch failed'); }
      if (state.loseBody > 0) { state.loseBody -= 1; return { status: answer.status, body: {} }; }
      return answer;
    },
    get: (email, agendaId) => call(GET, new Request(`http://127.0.0.1:4322/api/session-agenda?${new URLSearchParams({ email, id: agendaId })}`)),
  };
  return { state, transport };
}

async function create(email: string, scheduledDate = '2026-12-01'): Promise<SessionAgenda> {
  return getSessionStore().agendas.create(email, { agendaId: randomUUID(), scheduledDate, items }).agenda;
}

const stored = (agenda: SessionAgenda) => getSessionStore().agendas.get(agenda.clientEmail, agenda.agendaId)!;

/** Lets the debounce and retry timers be stepped by hand. */
function fakeTimers(t: { after: (fn: () => void) => void }) {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
}

test('a check-off is stored at once and unchecking stores again', async () => {
  const { state, transport } = network();
  const live = new LiveAgenda(await create('check@example.com'), transport);

  live.toggle('b');
  assert.equal(live.view().agenda.items[1]!.checked, true, 'the tick shows before the server answers');
  assert.equal(live.view().save, 'saving');
  await live.flush();

  assert.deepEqual(stored(live.view().agenda).items.map((item) => item.checked), [false, true]);
  assert.deepEqual(live.view(), { agenda: stored(live.view().agenda), save: 'saved', error: null, otherNote: null, dirty: false });

  live.toggle('b');
  await live.flush();
  assert.deepEqual(stored(live.view().agenda).items.map((item) => item.checked), [false, false]);
  assert.equal(state.writes.length, 2);
  assert.equal(stored(live.view().agenda).revision, 3);
});

test('the live note saves once typing pauses, and a reload reads it back', async (t) => {
  fakeTimers(t);
  const { state, transport } = network();
  const agenda = await create('note@example.com');
  const live = new LiveAgenda(agenda, transport);

  live.setNote('Hip');
  live.setNote('Hip felt');
  assert.equal(live.view().save, 'unsaved');
  assert.equal(live.view().dirty, true);
  mock.timers.tick(NOTE_SAVE_DELAY_MS - 1);
  assert.equal(state.writes.length, 0, 'nothing is written while the coach is still typing');

  mock.timers.tick(1);
  assert.equal(live.view().save, 'saving');
  // Typed while the write is in the air: it goes in a second write, not lost and not sent stale.
  live.setNote('Hip felt better after the 90/90 work.');
  await live.flush();

  assert.equal(state.writes.length, 2);
  assert.deepEqual(state.writes.map((write) => write.liveNote), ['Hip felt', 'Hip felt better after the 90/90 work.']);
  assert.deepEqual([live.view().save, live.view().dirty], ['saved', false]);

  const reloaded = new LiveAgenda(stored(agenda), transport);
  assert.equal(reloaded.view().agenda.liveNote, 'Hip felt better after the 90/90 work.');
  assert.equal(reloaded.view().save, 'saved');
});

test('a write the server never answered shows retry, keeps the text, and goes through on the next try', async (t) => {
  fakeTimers(t);
  const { state, transport } = network();
  const agenda = await create('retry@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.down = 2;
  live.setNote('Left knee tracked well today.');
  await live.flush();
  assert.deepEqual([live.view().save, live.view().dirty, live.view().error], ['retry', true, 'Coach OS did not answer.']);
  assert.equal(live.view().agenda.liveNote, 'Left knee tracked well today.', 'the typed note stays on screen');
  assert.equal(stored(agenda).liveNote, '');

  // The first automatic retry also fails; the second wait is longer.
  mock.timers.tick(RETRY_DELAYS_MS[0]!);
  await live.flush();
  assert.equal(live.view().save, 'retry');
  mock.timers.tick(RETRY_DELAYS_MS[1]! - 1);
  assert.equal(state.writes.length, 0);
  mock.timers.tick(1);
  await live.flush();
  assert.deepEqual([live.view().save, live.view().dirty, live.view().error], ['saved', false, null]);
  assert.equal(stored(agenda).liveNote, 'Left knee tracked well today.');

  // The Retry button does not wait for the timer.
  state.down = 1;
  live.setNote('Left knee tracked well today. Add tempo next week.');
  await live.flush();
  assert.equal(live.view().save, 'retry');
  await live.retry();
  assert.equal(live.view().save, 'saved');
  assert.equal(stored(agenda).liveNote, 'Left knee tracked well today. Add tempo next week.');
});

test('a write that never settles leaves Saving at its deadline, keeps the note, and its retry finds it stored', async (t) => {
  fakeTimers(t);
  const { state, transport } = network();
  const agenda = await create('stalled-stored@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.stall = ['after'];
  live.setNote('Stored, answer never came.');
  mock.timers.tick(NOTE_SAVE_DELAY_MS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stored(agenda).liveNote, 'Stored, answer never came.', 'the server did store it');
  mock.timers.tick(REQUEST_TIMEOUT_MS - 1);
  assert.equal(live.view().save, 'saving');
  mock.timers.tick(1);
  await live.flush();
  assert.deepEqual([live.view().save, live.view().dirty, live.view().error], ['retry', true, 'Coach OS did not answer.']);
  assert.equal(live.view().agenda.liveNote, 'Stored, answer never came.', 'the note stays on screen, still unsaved');
  assert.equal(state.signals[0]?.aborted, true, 'the real request is aborted, body read included');

  await live.retry();
  assert.deepEqual([live.view().save, live.view().dirty], ['saved', false]);
  assert.equal(stored(agenda).revision, 2, 'the retry re-read, found the note stored and wrote nothing more');
  assert.equal(stored(agenda).liveNote, 'Stored, answer never came.');
});

test('the real transport stops reading an answer whose body never arrives, and drops the connection', { timeout: 5_000 }, async (t) => {
  fakeTimers(t);
  // Sends the headers of a 200 and then nothing, so only the body read can hang.
  let dropped = () => {};
  const closed = new Promise<void>((resolve) => { dropped = resolve; });
  const server = createServer((_request, response) => {
    response.on('close', dropped);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.flushHeaders();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as { port: number };
  const realFetch = globalThis.fetch;
  let answered: Response | undefined;
  let headersIn = () => {};
  const headers = new Promise<void>((resolve) => { headersIn = resolve; });
  globalThis.fetch = async (url, init) => { answered = await realFetch(`http://127.0.0.1:${port}${url}`, init); headersIn(); return answered; };
  t.after(() => { globalThis.fetch = realFetch; });
  const agenda = await create('stalled-body@example.com');
  const live = new LiveAgenda(agenda, agendaTransport);

  live.setNote('Answer headers came, body never did.');
  const saving = live.flush();
  await headers;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answered?.bodyUsed, true, 'the deadline lands while the body is being read');
  mock.timers.tick(REQUEST_TIMEOUT_MS);
  await saving;
  assert.deepEqual([live.view().save, live.view().dirty, live.view().agenda.liveNote], ['retry', true, 'Answer headers came, body never did.']);
  await closed;
});

test('a write that never reached the server is stored by its retry once the deadline passes', async (t) => {
  fakeTimers(t);
  const { state, transport } = network();
  const agenda = await create('stalled-unsent@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.stall = ['before'];
  live.setNote('Never arrived.');
  const saving = live.flush();
  mock.timers.tick(REQUEST_TIMEOUT_MS);
  await saving;
  assert.deepEqual([live.view().save, live.view().dirty, stored(agenda).liveNote], ['retry', true, '']);
  mock.timers.tick(RETRY_DELAYS_MS[0]!);
  await live.flush();
  assert.deepEqual([live.view().save, live.view().dirty, stored(agenda).liveNote], ['saved', false, 'Never arrived.']);
});

test('a close waits out a write that never settles, then carries its note', async (t) => {
  fakeTimers(t);
  const { state, transport } = network();
  const agenda = await create('stalled-close@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.stall = ['after'];
  live.setNote('Typed before closing.');
  void live.flush();
  const closing = live.change({ status: 'closed' });
  await new Promise((resolve) => setImmediate(resolve));
  mock.timers.tick(REQUEST_TIMEOUT_MS);
  assert.equal(await closing, null);
  assert.deepEqual([live.view().save, live.view().dirty], ['saved', false]);
  assert.deepEqual([stored(agenda).status, stored(agenda).liveNote], ['closed', 'Typed before closing.']);
});

test('a reschedule that never settles is refused at its deadline and keeps the note for the autosave', async (t) => {
  fakeTimers(t);
  const { state, transport } = network();
  const agenda = await create('stalled-move@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.stall = ['before'];
  live.setNote('Typed before the move.');
  const moving = live.change({ scheduledDate: '2026-12-09' });
  mock.timers.tick(REQUEST_TIMEOUT_MS);
  assert.equal(await moving, 'Coach OS did not answer.');
  assert.deepEqual([live.view().agenda.scheduledDate, live.view().dirty, live.view().save], ['2026-12-01', true, 'unsaved']);
  mock.timers.tick(NOTE_SAVE_DELAY_MS);
  await live.flush();
  assert.deepEqual([stored(agenda).liveNote, stored(agenda).scheduledDate, live.view().save], ['Typed before the move.', '2026-12-01', 'saved']);
});

test('a write that landed but lost its answer is not written twice', async () => {
  const { state, transport } = network();
  const agenda = await create('lost@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.loseAnswer = 1;
  live.setNote('Stored, answer lost.');
  live.toggle('a');
  await live.flush();
  assert.equal(live.view().save, 'retry');
  assert.equal(stored(agenda).revision, 2, 'the server did store it');

  await live.retry();
  assert.deepEqual([live.view().save, live.view().dirty], ['saved', false]);
  assert.equal(stored(agenda).revision, 2, 'the retry found its edits stored and wrote nothing more');
  assert.equal(live.view().agenda.revision, 2);
  assert.equal(stored(agenda).liveNote, 'Stored, answer lost.');
  assert.equal(stored(agenda).items[0]!.checked, true);
});

test('typing on after a write lost its answer saves the newer text, with no conflict against its own write', async () => {
  const { state, transport } = network();
  const agenda = await create('lost-then-typed@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.loseAnswer = 1;
  live.setNote('First thought.');
  await live.flush();
  assert.equal(stored(agenda).liveNote, 'First thought.');
  live.setNote('First thought. And a second.');
  await live.retry();
  assert.deepEqual([live.view().save, live.view().dirty], ['saved', false]);
  assert.equal(stored(agenda).liveNote, 'First thought. And a second.');
});

test('a write stored with its answer cut off after the headers is retried, and typing on raises no conflict', async (t) => {
  fakeTimers(t);
  const { state, transport } = network();
  const agenda = await create('lost-body@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.loseBody = 1;
  live.setNote('Stored, body lost.');
  await live.flush();
  assert.deepEqual([live.view().save, live.view().dirty, stored(agenda).liveNote], ['retry', true, 'Stored, body lost.']);
  live.setNote('Stored, body lost. Typed on.');
  mock.timers.tick(NOTE_SAVE_DELAY_MS);
  await live.flush();
  assert.deepEqual([live.view().save, live.view().dirty, stored(agenda).liveNote], ['saved', false, 'Stored, body lost. Typed on.']);
});

test('a page restored after its last write carries on with no conflict against that write', async () => {
  const { transport } = network();
  const agenda = await create('restored@example.com');
  const live = new LiveAgenda(agenda, transport);

  live.setNote('Typed, then navigated away.');
  live.leave();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stored(agenda).liveNote, 'Typed, then navigated away.');
  // Back from the back/forward cache: the page still holds revision 1.
  live.setNote('Typed, then navigated away. And came back.');
  await live.flush();
  assert.deepEqual([live.view().save, stored(agenda).liveNote], ['saved', 'Typed, then navigated away. And came back.']);
});

test('undoing a note whose write lost its answer still stores the undo', async () => {
  const { state, transport } = network();
  const agenda = await create('lost-then-undone@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.loseAnswer = 1;
  live.setNote('Typed in the wrong client.');
  await live.flush();
  assert.equal(stored(agenda).liveNote, 'Typed in the wrong client.');
  // Back to the text the page loaded with: the server no longer holds that, so it is still an edit.
  live.setNote('');
  assert.equal(live.view().dirty, true);
  await live.retry();
  assert.deepEqual([live.view().save, live.view().dirty], ['saved', false]);
  assert.equal(stored(agenda).liveNote, '');
});

test('edits made while a reschedule is in the air are stored once it lands', async (t) => {
  fakeTimers(t);
  const { state, transport } = network();
  const agenda = await create('during-move@example.com');
  const live = new LiveAgenda(agenda, transport);

  let release = () => {};
  state.hold = new Promise<void>((resolve) => { release = resolve; });
  const moving = live.change({ scheduledDate: '2026-12-08' });
  live.toggle('a');
  live.setNote('Typed while the move was saving.');
  mock.timers.tick(NOTE_SAVE_DELAY_MS);
  state.hold = null;
  release();
  assert.equal(await moving, null);
  // Nothing here asks for the follow-up save: the move itself must start it.
  for (let turn = 0; turn < 50 && live.view().dirty; turn += 1) await new Promise((resolve) => setImmediate(resolve));

  const after = stored(agenda);
  assert.deepEqual([after.scheduledDate, after.items[0]!.checked, after.liveNote], ['2026-12-08', true, 'Typed while the move was saving.']);
  assert.deepEqual([live.view().save, live.view().dirty], ['saved', false]);
});

test('edits replay onto an agenda that changed elsewhere, without undoing that change', async () => {
  const { transport } = network();
  const agenda = await create('stale@example.com');
  const live = new LiveAgenda(agenda, transport);

  // Chat re-approves the bullets while the Cockpit holds revision 1.
  const reworded = [{ ...items[0]!, text: 'Recheck both hips, internal rotation' }, items[1]!, { id: 'c', text: 'Plan the deload week', tag: 'talk', checked: false }];
  getSessionStore().agendas.update(agenda.clientEmail, agenda.agendaId, 1, { items: reworded });

  live.toggle('a');
  live.setNote('Right side is the tighter one.');
  await live.flush();

  const after = stored(agenda);
  assert.deepEqual(after.items, [{ ...reworded[0]!, checked: true }, reworded[1], reworded[2]], 'the tick lands on the reworded bullet and the new bullet stays');
  assert.equal(after.liveNote, 'Right side is the tighter one.');
  assert.deepEqual([live.view().save, live.view().agenda.revision], ['saved', after.revision]);
});

test('a note changed in another window is never overwritten without a choice', async () => {
  const { state, transport } = network();
  const agenda = await create('conflict@example.com');
  const mine = new LiveAgenda(agenda, transport);
  const theirs = new LiveAgenda(agenda, transport);

  theirs.setNote('Typed in the other window.');
  await theirs.flush();
  mine.setNote('Typed here.');
  await mine.flush();

  assert.deepEqual([mine.view().save, mine.view().dirty, mine.view().otherNote], ['conflict', true, 'Typed in the other window.']);
  assert.equal(mine.view().agenda.liveNote, 'Typed here.', 'the coach still sees what they typed');
  assert.equal(stored(agenda).liveNote, 'Typed in the other window.');

  // A check-off still saves while the note waits for a choice.
  mine.toggle('a');
  await mine.flush();
  assert.equal(stored(agenda).items[0]!.checked, true);
  assert.equal(stored(agenda).liveNote, 'Typed in the other window.');
  assert.equal(mine.view().save, 'conflict');

  mine.resolve('mine');
  await mine.flush();
  assert.equal(stored(agenda).liveNote, 'Typed here.');
  assert.deepEqual([mine.view().save, mine.view().dirty], ['saved', false]);

  // The other way round: dropping the typed note shows the stored one and writes nothing.
  theirs.setNote('Second thought.');
  await theirs.flush();
  assert.equal(theirs.view().save, 'conflict');
  const writes = state.writes.length;
  theirs.resolve('theirs');
  await theirs.flush();
  assert.equal(theirs.view().agenda.liveNote, 'Typed here.');
  assert.deepEqual([theirs.view().save, theirs.view().dirty, state.writes.length], ['saved', false, writes]);
});

test('rescheduling moves the agenda with its unsaved note, and a taken date is refused and changes nothing', async () => {
  const { transport } = network();
  const email = 'reschedule@example.com';
  const agenda = await create(email, '2026-12-01');
  await create(email, '2026-12-04');
  const live = new LiveAgenda(agenda, transport);

  live.setNote('Moved to Wednesday, travel.');
  assert.equal(await live.change({ scheduledDate: '2026-12-02' }), null);
  assert.deepEqual([stored(agenda).scheduledDate, stored(agenda).liveNote], ['2026-12-02', 'Moved to Wednesday, travel.']);
  assert.deepEqual([live.view().agenda.scheduledDate, live.view().save], ['2026-12-02', 'saved']);

  live.setNote('Moved to Wednesday, travel. Then Friday?');
  assert.equal(await live.change({ scheduledDate: '2026-12-04' }), 'This client already has an active agenda on that date');
  assert.equal(stored(agenda).scheduledDate, '2026-12-02');
  assert.equal(live.view().agenda.scheduledDate, '2026-12-02');
  // The note that rode along with the refused move is still saved by the autosave.
  await live.flush();
  assert.equal(stored(agenda).liveNote, 'Moved to Wednesday, travel. Then Friday?');
  assert.equal(live.view().save, 'saved');
});

test('an unrecorded agenda closes with no recording session, and reopens', async () => {
  const { transport } = network();
  const agenda = await create('close@example.com');
  const live = new LiveAgenda(agenda, transport);

  live.toggle('a');
  assert.equal(await live.change({ status: 'closed' }), null);
  const closed = stored(agenda);
  assert.deepEqual([closed.status, closed.linkedSessionId, closed.items[0]!.checked], ['closed', null, true]);
  assert.ok(closed.closedAt);
  assert.equal(getSessionStore().agendas.activeOn(agenda.clientEmail, agenda.scheduledDate), null);
  assert.equal(getSessionStore().list(agenda.clientEmail).length, 0, 'closing made no session record');

  // A note can still be added after closing, and Reopen brings the agenda back.
  live.setNote('Added after the session.');
  await live.flush();
  assert.equal(await live.change({ status: 'active' }), null);
  assert.deepEqual([stored(agenda).status, stored(agenda).liveNote], ['active', 'Added after the session.']);
});

test('a close that carries a note the autosave could not store ends the failed state', async () => {
  const { state, transport } = network();
  const agenda = await create('close-after-failure@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.down = 1;
  live.setNote('Typed while Coach OS was away.');
  await live.flush();
  assert.equal(live.view().save, 'retry');
  assert.equal(await live.change({ status: 'closed' }), null);
  assert.deepEqual([live.view().save, live.view().error, live.view().dirty], ['saved', null, false]);
  assert.deepEqual([stored(agenda).status, stored(agenda).liveNote], ['closed', 'Typed while Coach OS was away.']);
});

test('an unreachable server refuses a reschedule and keeps the note for the autosave', async (t) => {
  fakeTimers(t);
  const { state, transport } = network();
  const agenda = await create('offline@example.com');
  const live = new LiveAgenda(agenda, transport);

  state.down = 1;
  live.setNote('Typed just before the move.');
  assert.equal(await live.change({ scheduledDate: '2026-12-09' }), 'Coach OS did not answer.');
  assert.equal(live.view().agenda.scheduledDate, '2026-12-01');
  assert.equal(live.view().dirty, true);
  mock.timers.tick(NOTE_SAVE_DELAY_MS);
  await live.flush();
  assert.deepEqual([stored(agenda).liveNote, stored(agenda).scheduledDate, live.view().save], ['Typed just before the move.', '2026-12-01', 'saved']);
});

test('a newer copy from the list is adopted under unsaved edits', async () => {
  const { state, transport } = network();
  const agenda = await create('adopt@example.com');
  const live = new LiveAgenda(agenda, transport);
  const newer = getSessionStore().agendas.update(agenda.clientEmail, agenda.agendaId, 1, { scheduledDate: '2026-12-05' });

  // Coach OS is away, so the note and the tick are still unsaved when the newer copy arrives.
  state.down = 1;
  live.setNote('Typed before the list was read again.');
  live.toggle('a');
  await live.flush();
  live.adopt(newer);
  const view = live.view();
  assert.deepEqual([view.agenda.scheduledDate, view.agenda.revision, view.agenda.liveNote, view.agenda.items[0]!.checked, view.dirty], ['2026-12-05', 2, 'Typed before the list was read again.', true, true]);
  live.adopt(agenda);
  assert.equal(live.view().agenda.revision, 2, 'an older copy is ignored');
  await live.retry();
  assert.deepEqual([stored(agenda).scheduledDate, stored(agenda).liveNote, stored(agenda).items[0]!.checked, live.view().save], ['2026-12-05', 'Typed before the list was read again.', true, 'saved']);
});

test('the failed state ends when the edit settles without a write', async () => {
  const { state, transport } = network();
  const agenda = await create('settles@example.com');
  const live = new LiveAgenda(agenda, transport);

  // Typed back to the stored text after a save the server refused outright.
  live.setNote('x'.repeat(20_001));
  await live.flush();
  assert.deepEqual([live.view().save, live.view().error], ['retry', 'liveNote is too long']);
  live.setNote('');
  assert.deepEqual([live.view().save, live.view().error, live.view().dirty], ['saved', null, false]);

  // Dropped for the other window's note.
  state.down = 1;
  live.setNote('Mine.');
  await live.flush();
  getSessionStore().agendas.update(agenda.clientEmail, agenda.agendaId, 1, { liveNote: 'Theirs.' });
  await live.retry();
  assert.equal(live.view().save, 'conflict');
  live.resolve('theirs');
  assert.deepEqual([live.view().save, live.view().error, live.view().agenda.liveNote], ['saved', null, 'Theirs.']);
});

test('a page on its way out sends one last write, even over a write still in the air', async () => {
  const { state, transport } = network();
  const agenda = await create('leaving@example.com');
  const live = new LiveAgenda(agenda, transport);
  const kept: Array<boolean | undefined> = [];
  const post = transport.post;
  transport.post = (body, options) => { kept.push(options?.keepalive); return post(body, options); };

  let release = () => {};
  state.hold = new Promise<void>((resolve) => { release = resolve; });
  live.setNote('Typed, then the tab');
  void live.flush();
  live.setNote('Typed, then the tab was closed.');
  state.hold = null;
  live.leave();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(kept, [undefined, true]);
  assert.equal(stored(agenda).liveNote, 'Typed, then the tab was closed.', 'the last write carried the newest text');
  release();
  await live.flush();
  assert.equal(stored(agenda).liveNote, 'Typed, then the tab was closed.', 'the cut-off write, landing late, is refused as stale and the autosave settles');
  assert.equal(live.view().save, 'saved');
});

test('the date lookup for Session Review returns closed agendas too, however many have closed since', async () => {
  const email = 'on-date@example.com';
  const agendas = getSessionStore().agendas;
  const old = await create(email, '2026-06-01');
  agendas.update(email, old.agendaId, 1, { status: 'closed', liveNote: 'An old session.' });
  // More closed agendas than the general list returns.
  for (let day = 1; day <= 22; day += 1) {
    const later = await create(email, `2026-07-${String(day).padStart(2, '0')}`);
    agendas.update(email, later.agendaId, 1, { status: 'closed' });
  }
  const listed = await call(GET, new Request(`http://127.0.0.1:4322/api/session-agenda?${new URLSearchParams({ email })}`));
  assert.equal(listed.body.agendas.some((agenda: SessionAgenda) => agenda.agendaId === old.agendaId), false, 'the general list has dropped it');

  const onDate = await call(GET, new Request(`http://127.0.0.1:4322/api/session-agenda?${new URLSearchParams({ email, on: '2026-06-01' })}`));
  assert.equal(onDate.status, 200);
  assert.deepEqual(onDate.body.agendas.map((agenda: SessionAgenda) => [agenda.agendaId, agenda.status, agenda.liveNote]), [[old.agendaId, 'closed', 'An old session.']]);
  assert.equal(agendaForSession(onDate.body.agendas, { id: 'session-1', date: '2026-06-01' })?.agendaId, old.agendaId);
  assert.equal((await call(GET, new Request(`http://127.0.0.1:4322/api/session-agenda?${new URLSearchParams({ email: 'someone-else@example.com', on: '2026-06-01' })}`))).body.agendas.length, 0);
  assert.equal((await call(GET, new Request(`http://127.0.0.1:4322/api/session-agenda?${new URLSearchParams({ email, on: 'June 1' })}`))).status, 400);
});

test('the Cockpit opens on the agenda for the day, else the next one, else the latest past one', () => {
  const on = (scheduledDate: string) => ({ scheduledDate }) as SessionAgenda;
  const active = [on('2026-11-20'), on('2026-11-24'), on('2026-11-27')];
  assert.equal(pickAgenda(active, '2026-11-24'), active[1]);
  assert.equal(pickAgenda(active, '2026-11-25'), active[2]);
  assert.equal(pickAgenda(active, '2026-12-01'), active[2]);
  assert.equal(pickAgenda([], '2026-11-24'), null);
});

test('Session Review finds the linked agenda, else the one scheduled that day', () => {
  const agenda = (agendaId: string, scheduledDate: string, status: SessionAgenda['status'], linkedSessionId: string | null = null) => ({ agendaId, scheduledDate, status, linkedSessionId }) as SessionAgenda;
  const linkedElsewhere = agenda('linked', '2026-11-24', 'closed', 'session-other');
  const closed = agenda('closed', '2026-11-24', 'closed');
  const active = agenda('active', '2026-11-24', 'active');
  const cancelled = agenda('cancelled', '2026-11-26', 'cancelled');
  const moved = agenda('moved', '2026-11-30', 'closed', 'session-1');
  const all = [active, linkedElsewhere, closed, cancelled, moved];

  assert.equal(agendaForSession(all, { id: 'session-1', date: '2026-11-24' }), moved, 'a link wins over the date');
  assert.equal(agendaForSession(all, { id: 'session-2', date: '2026-11-24' }), active, 'an agenda linked to another session is not offered');
  assert.equal(agendaForSession([linkedElsewhere, closed], { id: 'session-2', date: '2026-11-24' }), closed);
  assert.equal(agendaForSession(all, { id: 'session-3', date: '2026-11-26' }), null, 'a cancelled agenda matches only by link');
  assert.equal(agendaForSession(all, { id: 'session-3', date: '2026-11-25' }), null);
});

test('the bullet reference reads #2 ✓', () => {
  assert.equal(agendaReference(2), '#2 ✓ ');
});

test('exercise edits survive concurrent notes, reordering, lost answers and a remote removal', async () => {
  const original = await create('queue@example.com');
  const { transport, state } = network();
  const live = new LiveAgenda(original, transport);
  const other = new LiveAgenda(original, network().transport);
  const squat = { id: 'a', name: 'Squat', demo: { kind: 'video' as const, id: 'media-asset:squat' }, shown: false, done: false };
  const curl = { ...squat, id: 'b', name: 'Curl', demo: { kind: 'anatomy' as const, motionId: 'curl', cameraPreset: 'front' as const, defaultPhase: null } };
  state.loseAnswer = 1;
  live.addExercise(squat);
  await live.flush();
  assert.equal(live.view().save, 'retry');
  other.setNote('Keep me');
  other.addExercise(curl);
  await other.flush();
  await live.retry();
  assert.deepEqual(stored(original).exercises, [squat, curl]);
  assert.equal(stored(original).liveNote, 'Keep me');

  live.moveExercise('b', -1);
  live.markExercise('a', { shown: true });
  other.markExercise('a', { done: true });
  await Promise.all([live.flush(), other.flush()]);
  assert.deepEqual(stored(original).exercises, [curl, { ...squat, shown: true, done: true }]);
  other.removeExercise('a');
  await other.flush();
  live.markExercise('a', { done: false });
  await live.flush();
  assert.deepEqual(stored(original).exercises, [curl]);
  assert.equal(live.view().dirty, false);
  live.moveExercise('a', 1);
  assert.equal(live.view().dirty, false, 'a removed exercise cannot be moved');
  const invalid = { action: 'update', email: original.clientEmail, agendaId: original.agendaId, revision: stored(original).revision };
  for (const exercises of [[curl, curl], [{ ...curl, demo: { kind: 'video', id: '../bad' } }], [{ ...curl, done: 'yes' }]]) {
    assert.equal((await transport.post({ ...invalid, exercises })).status, 400);
  }
});
