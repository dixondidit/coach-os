import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { eraseLocalClient } from '../tools/coach-os/src/lib/clientErasure';
import { coachDay } from '../tools/coach-os/src/lib/dateKeys';
import { OPEN_CAP, emptyQueue, queueItem, readQueue, settle, writeQueue, type QueueResult } from '../tools/coach-os/src/lib/followUpTriage';
import { handleTriageGet, handleTriagePost } from '../tools/coach-os/src/lib/followUpTriageRoute';
import { detectPromises, differentDays, holdsPassage, promiseSimilarity } from '../tools/coach-os/src/lib/sessionPromises';
import { PROMISE_RETENTION_DAYS, pruneSessionPromises } from '../tools/coach-os/src/lib/sessionRetention';
import { emptySessionDraft, type SessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { queuePromise } from '../tools/coach-os/src/lib/sessionCloseout';
import { workshopSnippet } from '../tools/coach-os/src/lib/sessionCloseoutSnippet';
import { sessionClientDisplayName } from '../tools/coach-os/src/lib/sessionClientRegistry';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';
import { GET as agendaGET, POST as agendaPOST } from '../tools/coach-os/src/pages/api/session-agenda';
import { GET as closeoutGET, POST as closeoutPOST } from '../tools/coach-os/src/pages/api/session-closeout';

/**
 * The post-session closeout (issue #465): durable promise records in
 * sessions.sqlite, `/api/session-closeout`, and the follow-ups triage queue,
 * all against the real Core route handlers and stores. Synthetic clients only.
 */

const origin = 'https://coachos.example.test';
const internal = 'http://127.0.0.1:4322';
const DAY = 24 * 60 * 60 * 1000;
const root = mkdtempSync(join(tmpdir(), 'coach-os-closeout-test-'));
const dataDir = join(root, 'session-data');
const followUpsDir = join(dataDir, 'follow-ups');
const coachDb = join(root, 'coach.db');
process.env.COACH_OS_SESSION_DATA_DIR = dataDir;
process.env.COACH_OS_FOLLOW_UPS_DIR = followUpsDir;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;
process.env.COACH_OS_DB_PATH = coachDb;
process.env.COACH_DISPLAY_NAME = 'Coach';

const ANNA = 'anna@example.com';
const BEN = 'ben@example.com';
const CARA = 'cara@example.com';
const today = coachDay();

{
  const db = new DatabaseSync(coachDb);
  db.exec(`CREATE TABLE clients(email TEXT, name TEXT, status TEXT, display_order INTEGER);
    CREATE TABLE workout_checks(client_email TEXT, workout_date TEXT, checked INTEGER);
    CREATE TABLE client_activity(client_email TEXT, createdAt INTEGER);
    CREATE TABLE client_resources(client_email TEXT, title TEXT, created_at INTEGER);`);
  const insert = db.prepare('INSERT INTO clients VALUES (?,?,?,?)');
  insert.run(ANNA, 'Anna', 'active', 1);
  insert.run(BEN, 'Ben', 'active', 2);
  insert.run(CARA, 'Cara', 'active', 3);
  for (const [n, name] of ['Dee', 'Eve', 'Fay', 'Gus', 'Hal', 'Ivy', 'Kit', 'Erase'].entries()) insert.run(`${name.toLowerCase()}@example.com`, name, 'active', 10 + n);
  db.close();
}

test.after(() => {
  getSessionStore().close();
  rmSync(root, { recursive: true, force: true });
});

type Result = { status: number; body: Record<string, any> };

/** Coach OS reached through fetch: the agenda, closeout and follow-ups routes, nothing else. Every URL is logged. */
const calls: string[] = [];
const coachOs = (async (url: URL | string, init: RequestInit = {}) => {
  const target = new URL(String(url));
  calls.push(`${init.method ?? 'GET'} ${target.origin}${target.pathname}`);
  assert.equal(target.origin, origin, `only Coach OS is called, not ${target.origin}`);
  const request = new Request(`${internal}${target.pathname}${target.search}`, init);
  const post = request.method === 'POST';
  switch (target.pathname) {
    case '/api/session-agenda': return post ? agendaPOST({ request } as Parameters<typeof agendaPOST>[0]) : agendaGET({ request } as Parameters<typeof agendaGET>[0]);
    case '/api/session-closeout': return post ? closeoutPOST({ request } as Parameters<typeof closeoutPOST>[0]) : closeoutGET({ request } as Parameters<typeof closeoutGET>[0]);
    case '/api/follow-ups': {
      const deps = { dir: followUpsDir, apiUrl: null, publicOrigin: origin, sessions: getSessionStore };
      return post ? handleTriagePost(request, deps) : handleTriageGet(request, deps);
    }
    default: throw new Error(`unexpected call to ${target}`);
  }
}) as unknown as typeof fetch;

async function closeout(body: Record<string, unknown>): Promise<Result> {
  const response = await coachOs(new URL('/api/session-closeout', origin), { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

async function agenda(body: Record<string, unknown>): Promise<Result> {
  const response = await coachOs(new URL('/api/session-agenda', origin), { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

function draft(plan: string, nextSteps = 'Practise the hinge drill three times this week.'): SessionDraft {
  const base = emptySessionDraft(today, 'Strength');
  return { ...base, notes: { ...base.notes, plan }, recap: { ...base.recap, overview: 'We worked on the hinge.', takeaways: 'Hips lead.', nextSteps } };
}

function approveAndPublish(email: string, id: string) {
  const store = getSessionStore();
  const { revision } = store.approve(email, id, store.get(email, id)!.revision, 'recap');
  const payload = store.preparePublication(email, id, revision);
  store.confirmPublication(payload, { publicationId: payload.publicationId, sessionId: id, clientEmail: email, revision, publishedAt: Date.now() });
}

async function triagePost(body: Record<string, unknown>): Promise<QueueResult> {
  const response = await coachOs(new URL('/api/follow-ups', origin), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  });
  const payload = await response.json() as QueueResult & { error?: string };
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload;
}

const statuses = (promises: Array<{ text: string; status: string }>) => promises.map((promise) => [promise.text, promise.status]);

test('Closeout edits, declines and restores proposals, and a full queue holds a promise without losing it', async () => {
  const store = getSessionStore();
  const session = store.create(CARA, { date: today, title: 'Mobility', draft: draft('I will film the ankle drill. Coach will text the gym times.') });
  const read = await closeout({ action: 'detect', email: CARA, sessionId: session.id });
  const [film, gym] = read.body.closeout.promises;
  assert.deepEqual(statuses(read.body.closeout.promises), [['I will film the ankle drill', 'proposed'], ['Coach will text the gym times', 'proposed']]);

  const edited = await closeout({ action: 'edit', email: CARA, promiseId: film.promiseId, revision: film.revision, text: 'Film the ankle drill from the side' });
  assert.equal(edited.body.promise.text, 'Film the ankle drill from the side');
  assert.equal((await closeout({ action: 'edit', email: CARA, promiseId: film.promiseId, revision: film.revision, text: 'stale' })).status, 409);
  // Its first wording still matches the recap, so it is not proposed twice.
  assert.equal((await closeout({ action: 'detect', email: CARA, sessionId: session.id })).body.closeout.promises.length, 2);

  const declined = await closeout({ action: 'decline', email: CARA, promiseId: gym.promiseId, revision: gym.revision });
  assert.equal((await closeout({ action: 'queue', email: CARA, promiseId: gym.promiseId })).body.result.action, 'declined');
  const restored = await closeout({ action: 'restore', email: CARA, promiseId: gym.promiseId, revision: declined.body.promise.revision });
  assert.equal(restored.body.promise.status, 'proposed');

  // Fill the open cap with other items.
  const filled = readQueue(followUpsDir);
  let queue = filled;
  for (let n = 0; queue.items.filter((entry) => entry.state === 'open').length < OPEN_CAP; n += 1) {
    queue = queueItem(queue, { key: `thread:filler:${n}#1`, email: 'filler@example.com', client: 'Filler', kind: 'proposed', title: 'Filler', source: 'test', prepared: { type: 'none' } }, today).queue;
  }
  writeQueue(followUpsDir, queue);
  const held = await closeout({ action: 'queue', email: CARA, promiseId: edited.body.promise.promiseId });
  assert.equal(held.body.result.action, 'held');
  assert.equal(held.body.promise.status, 'proposed', 'a held promise stays proposed, ready to queue later');
  const view = await coachOs(new URL(`/api/session-closeout?email=${CARA}&sessionId=${session.id}`, origin));
  const body = await view.json() as { closeout: { triage: { room: number }; promises: Array<{ status: string }> } };
  assert.equal(body.closeout.triage.room, 0);
  writeQueue(followUpsDir, { ...queue, items: queue.items.filter((entry) => entry.email !== 'filler@example.com') });
});

test('a promise is found only under its own client, and a bad anchor is refused', async () => {
  const store = getSessionStore();
  const session = store.create(CARA, { date: today, title: 'Other', draft: draft('Coach will send the stretch list.') });
  assert.equal((await closeout({ action: 'detect', email: BEN, sessionId: session.id })).status, 404);
  assert.equal((await closeout({ action: 'detect', email: CARA })).status, 400);
  const promise = (await closeout({ action: 'detect', email: CARA, sessionId: session.id })).body.closeout.promises[0];
  assert.equal((await closeout({ action: 'decline', email: BEN, promiseId: promise.promiseId, revision: 1 })).status, 404);
  const item = { key: `promise:${promise.promiseId}#1`, email: BEN, client: 'Ben', kind: 'owed', title: 'x', source: 'x', prepared: { type: 'none' } };
  await assert.rejects(triagePost({ action: 'queue', item }), /no promise/);
  const response = await coachOs(new URL('/api/session-closeout', origin), { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ action: 'detect', email: CARA, sessionId: session.id }) });
  assert.equal(response.status, 403);
});

test('detection reads commitments from notes and quick live-note lines, and skips client actions', () => {
  const found = detectPromises({
    plan: 'Anna will do three hinge sessions.\nCoach follow-ups: send the hinge video; none',
    nextSteps: '- Walk 20 minutes daily\n- Coach will share the travel workout',
    dictation: "I'll look into a physio for the knee.",
    liveNote: '#2 ✓ knee fine\nbook the January sessions\nhips tight',
  });
  assert.deepEqual(found.map((candidate) => [candidate.source, candidate.text]), [
    ['notes', 'send the hinge video'],
    ['dictation', "I'll look into a physio for the knee"],
    ['recap', 'Coach will share the travel workout'],
    ['live_note', 'book the January sessions'],
  ]);
  assert.ok(promiseSimilarity('Coach will send the hinge drill video', 'send Anna the hinge drill video') >= 0.6);
  assert.ok(promiseSimilarity('send the hinge video', 'send the squat video') < 0.6);
  assert.equal(promiseSimilarity('The coach will email James the plan', "I'll email you this plan", new Set(['james'])), 1);
  // Neutral Coach subject works even without a custom coachName override.
  assert.deepEqual(
    detectPromises({ nextSteps: 'Coach will send the mobility video', coachName: 'Coach' }).map((candidate) => candidate.text),
    ['Coach will send the mobility video'],
  );
});

// ---------- council findings (issue #465 review) ----------

const DEE = 'dee@example.com';
const EVE = 'eve@example.com';
const FAY = 'fay@example.com';
const GUS = 'gus@example.com';
const HAL = 'hal@example.com';
const IVY = 'ivy@example.com';
const KIT = 'kit@example.com';

async function detect(email: string, ids: { sessionId?: string; agendaId?: string }) {
  const result = await closeout({ action: 'detect', email, ...ids });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.closeout as { promises: Array<Record<string, any>>; passages: Record<string, any>; anchors: Record<string, any>; fileNotes: Array<{ text: string; appliedOn?: string }> };
}

async function closedAgenda(email: string, liveNote: string) {
  const agendaId = randomUUID();
  await agenda({ action: 'create', email, agendaId, scheduledDate: today, items: [{ id: 'a', text: 'Check in', tag: '', checked: true }] });
  const closed = await agenda({ action: 'update', email, agendaId, revision: 1, status: 'closed', liveNote });
  return { agendaId, revision: closed.body.agenda.revision as number };
}

test('different promises never merge, and one promise worded for the plan and for the recap stays one', async () => {
  const store = getSessionStore();
  const session = store.create(DEE, { date: today, title: 'Hinge', draft: draft('Coach will send Dee the Monday hinge drill video.') });
  const [monday] = (await detect(DEE, { sessionId: session.id })).promises;
  await closeout({ action: 'decline', email: DEE, promiseId: monday.promiseId, revision: monday.revision });
  store.save(DEE, session.id, store.get(DEE, session.id)!.revision,
    draft('Coach will send Dee the Monday hinge drill video. Coach will send Dee the Friday hinge drill video. Coach will send Dee the squat video.'));
  const regenerated = (await detect(DEE, { sessionId: session.id })).promises;
  assert.deepEqual(regenerated.map((promise) => [promise.text, promise.status]), [
    ['Coach will send Dee the Monday hinge drill video', 'declined'],
    ['Coach will send Dee the Friday hinge drill video', 'proposed'],
    ['Coach will send Dee the squat video', 'proposed'],
  ]);

  // A regenerated recap that swaps the declined promise for a similar new one: the new one is proposed, not swallowed.
  const swap = store.create(DEE, { date: today, title: 'Swap', draft: draft('Coach will send Dee the Monday hinge drill video.') });
  const [declined] = (await detect(DEE, { sessionId: swap.id })).promises;
  await closeout({ action: 'decline', email: DEE, promiseId: declined.promiseId, revision: declined.revision });
  store.save(DEE, swap.id, store.get(DEE, swap.id)!.revision, draft('Coach will send Dee the Friday hinge drill video.'));
  assert.deepEqual((await detect(DEE, { sessionId: swap.id })).promises.map((promise) => promise.status), ['declined', 'proposed']);

  // A drafted list is not one of its items: the typed "send squat vid" doesn't swallow "the squat and hinge videos".
  const list = await closedAgenda(DEE, 'send squat vid');
  const [squat] = (await detect(DEE, { agendaId: list.agendaId })).promises;
  await closeout({ action: 'decline', email: DEE, promiseId: squat.promiseId, revision: squat.revision });
  const both = store.create(DEE, { date: today, title: 'List', draft: draft("I'll send the squat and hinge videos.") });
  await agenda({ action: 'link', email: DEE, agendaId: list.agendaId, revision: list.revision, sessionId: both.id });
  assert.deepEqual((await detect(DEE, { sessionId: both.id })).promises.map((promise) => [promise.source, promise.status]), [['live_note', 'declined'], ['notes', 'proposed']]);

  // Different days are different promises, however long the shared words; an exact wording keeps its own record.
  const days = store.create(DEE, { date: today, title: 'Days', draft: draft('Coach will send the assisted single leg hinge drill video Monday.') });
  const [longMonday] = (await detect(DEE, { sessionId: days.id })).promises;
  await closeout({ action: 'decline', email: DEE, promiseId: longMonday.promiseId, revision: longMonday.revision });
  store.save(DEE, days.id, store.get(DEE, days.id)!.revision, draft('Coach will send the assisted single leg hinge drill video Friday. Coach will send the assisted single leg hinge drill video Monday.'));
  assert.deepEqual((await detect(DEE, { sessionId: days.id })).promises.map((promise) => [promise.promiseId === longMonday.promiseId, promise.status]), [[true, 'declined'], [false, 'proposed']]);

  // Different calendar dates are different promises too (#522); the same date written another way is the same promise.
  const dated = store.create(DEE, { date: today, title: 'Dates', draft: draft('Coach will send the assisted single leg hinge drill video on December 2.') });
  const [december2] = (await detect(DEE, { sessionId: dated.id })).promises;
  await closeout({ action: 'decline', email: DEE, promiseId: december2.promiseId, revision: december2.revision });
  store.save(DEE, dated.id, store.get(DEE, dated.id)!.revision, draft('Coach will send the assisted single leg hinge drill video on December 3.'));
  const redated = (await detect(DEE, { sessionId: dated.id })).promises;
  assert.deepEqual(redated.map((promise) => [promise.promiseId === december2.promiseId, promise.status]), [[true, 'declined'], [false, 'proposed']]);
  const december3 = redated[1];
  await closeout({ action: 'decline', email: DEE, promiseId: december3.promiseId, revision: december3.revision });
  store.save(DEE, dated.id, store.get(DEE, dated.id)!.revision, draft('Coach will send the assisted single leg hinge drill video on Dec. 3rd.'));
  assert.deepEqual((await detect(DEE, { sessionId: dated.id })).promises.map((promise) => [promise.promiseId, promise.status]),
    [[december2.promiseId, 'declined'], [december3.promiseId, 'declined']]);
  assert.ok(differentDays('film the hinge drill on 2026-12-02', 'film the hinge drill on the 3rd of December'));
  assert.ok(!differentDays('film the hinge drill on 3 Dec', 'film the hinge drill on 2026-12-03'));
  assert.ok(!differentDays('film the hinge drill on 12/2', 'film the hinge drill on 12/3'), 'numeric dates read differently by country');
  assert.equal(promiseSimilarity('send the hinge drill plan on December 3, 2026', 'send the hinge drill plan on 3 Dec. 2026'), 1, 'a year is part of the date');
  assert.ok(promiseSimilarity('send the hinge drill plan', 'send the hinge drill plan by December 3') < 0.75, 'a date added to an undated promise is a new promise');

  const worded = store.create(DEE, { date: today, title: 'Plan', draft: draft('The coach will email Dee the plan.', "- I'll email you the plan") });
  assert.equal((await detect(DEE, { sessionId: worded.id })).promises.length, 1);
});

test('linking an agenda keeps a promise both sides found once, with its decision', async () => {
  const store = getSessionStore();
  const session = store.create(EVE, { date: today, title: 'Hinge', draft: draft('Coach will send the hinge drill video.') });
  const [video] = (await detect(EVE, { sessionId: session.id })).promises;
  assert.equal((await closeout({ action: 'queue', email: EVE, promiseId: video.promiseId })).body.result.action, 'queued');
  const { agendaId, revision } = await closedAgenda(EVE, 'send Eve the hinge drill vid');
  assert.equal((await detect(EVE, { agendaId })).promises[0].status, 'proposed', 'unlinked, the agenda is its own closeout');

  await agenda({ action: 'link', email: EVE, agendaId, revision, sessionId: session.id });
  const linked = await detect(EVE, { sessionId: session.id });
  assert.deepEqual(linked.promises.map((promise) => [promise.promiseId, promise.status]), [[video.promiseId, 'queued']]);
});

test('a queued promise is never queued again once its item ages out, and a queue interrupted before the mark is finished', async () => {
  const store = getSessionStore();
  const session = store.create(FAY, { date: today, title: 'Ages', draft: draft('Coach will text the gym address. Coach will find a hotel gym near the airport.') });
  const [gym, hotel] = (await detect(FAY, { sessionId: session.id })).promises;
  assert.equal((await closeout({ action: 'queue', email: FAY, promiseId: gym.promiseId })).body.result.action, 'queued');

  // Its item aged out of the triage history: the decision stands, nothing is queued again.
  const queue = readQueue(followUpsDir);
  writeQueue(followUpsDir, { ...queue, items: queue.items.filter((entry) => entry.key !== gym.key) });
  assert.deepEqual((await closeout({ action: 'queue', email: FAY, promiseId: gym.promiseId })).body.result, { action: 'exists', key: gym.key, state: 'closed' });
  assert.ok(!readQueue(followUpsDir).items.some((entry) => entry.key === gym.key));
  assert.equal((await closeout({ action: 'decline', email: FAY, promiseId: gym.promiseId, revision: store.promises.get(FAY, gym.promiseId)!.revision })).status, 409);

  // Interrupted after the item was written, before the promise was marked: a decline is refused and marks it instead.
  writeQueue(followUpsDir, queueItem(readQueue(followUpsDir), { key: hotel.key, email: FAY, client: 'Fay', kind: 'owed', title: 'Find a hotel gym', source: 'test', prepared: { type: 'none' } }, today).queue);
  assert.equal(store.promises.get(FAY, hotel.promiseId)!.status, 'proposed');
  assert.equal((await closeout({ action: 'decline', email: FAY, promiseId: hotel.promiseId, revision: hotel.revision })).status, 409);
  assert.equal(store.promises.get(FAY, hotel.promiseId)!.status, 'queued');
  const cleaned = readQueue(followUpsDir);
  writeQueue(followUpsDir, { ...cleaned, items: cleaned.items.filter((entry) => entry.email !== FAY) });
});

test('a new promise said once is never hidden behind a record another line claimed, and linking drops a detected duplicate of a queued promise', async () => {
  const store = getSessionStore();
  // The recap repeats the declined single-leg video verbatim; the plan adds a double-leg one.
  const session = store.create(IVY, { date: today, title: 'Legs', draft: draft('Coach will send the assisted single leg hinge drill video.') });
  const [single] = (await detect(IVY, { sessionId: session.id })).promises;
  await closeout({ action: 'decline', email: IVY, promiseId: single.promiseId, revision: single.revision });
  store.save(IVY, session.id, store.get(IVY, session.id)!.revision,
    draft('Coach will send the assisted double leg hinge drill video.', '- Coach will send the assisted single leg hinge drill video'));
  assert.deepEqual((await detect(IVY, { sessionId: session.id })).promises.map((promise) => [promise.promiseId === single.promiseId, promise.status]), [[true, 'declined'], [false, 'proposed']]);

  // Two live-note lines and one queued recording promise: linking keeps the second line.
  const recording = store.create(IVY, { date: today, title: 'Hinge', draft: draft('Coach will send the hinge drill video.') });
  const [video] = (await detect(IVY, { sessionId: recording.id })).promises;
  await closeout({ action: 'queue', email: IVY, promiseId: video.promiseId });
  const notes = await closedAgenda(IVY, 'send the hinge drill video\nsend the hinge drill video for Friday\'s session');
  const onAgenda = (await detect(IVY, { agendaId: notes.agendaId })).promises;
  assert.equal(onAgenda.length, 2);
  // Naming the agenda's line again by hand finds the stored one.
  const manual = await closeout({ action: 'propose', email: IVY, agendaId: notes.agendaId, text: 'Send Ivy the hinge drill video' });
  assert.equal(manual.status, 200, 'the agenda already holds it');
  await agenda({ action: 'link', email: IVY, agendaId: notes.agendaId, revision: notes.revision, sessionId: recording.id });
  const linked = (await detect(IVY, { sessionId: recording.id })).promises;
  assert.deepEqual(linked.map((promise) => [promise.text, promise.status]), [
    ['Coach will send the hinge drill video', 'queued'],
    ["send the hinge drill video for Friday's session", 'proposed'],
  ]);
  const queue = readQueue(followUpsDir);
  writeQueue(followUpsDir, { ...queue, items: queue.items.filter((entry) => entry.email !== IVY) });
});

test('a hand-added or edited copy survives a link to a recording with the same promise, and keeps its own decision', async () => {
  const store = getSessionStore();
  const { agendaId, revision } = await closedAgenda(GUS, 'send the band video');
  const manual = await closeout({ action: 'propose', email: GUS, agendaId, text: 'Order the resistance bands' });
  assert.equal(manual.status, 201);
  // Coach rewords the detected live-note line into something else entirely.
  const [band] = (await detect(GUS, { agendaId })).promises.filter((promise) => promise.source === 'live_note');
  await closeout({ action: 'edit', email: GUS, promiseId: band.promiseId, revision: band.revision, text: 'Send the warmup PDF' });

  const recording = store.create(GUS, { date: today, title: 'Bands', draft: draft('Coach will order the resistance bands. Coach will send the band video.') });
  const [bands, video] = (await detect(GUS, { sessionId: recording.id })).promises;
  await closeout({ action: 'decline', email: GUS, promiseId: bands.promiseId, revision: bands.revision });
  await closeout({ action: 'queue', email: GUS, promiseId: video.promiseId });
  await agenda({ action: 'link', email: GUS, agendaId, revision, sessionId: recording.id });
  const linked = (await detect(GUS, { sessionId: recording.id })).promises;
  assert.deepEqual(linked.map((promise) => [promise.text, promise.status]).sort(), [
    ['Coach will order the resistance bands', 'declined'],
    ['Coach will send the band video', 'queued'],
    ['Order the resistance bands', 'proposed'],
    ['Send the warmup PDF', 'proposed'],
  ]);
  // Unlinked again, the agenda still holds Coach's own lines.
  const relinked = store.agendas.get(GUS, agendaId)!;
  await agenda({ action: 'link', email: GUS, agendaId, revision: relinked.revision, sessionId: null });
  assert.deepEqual((await detect(GUS, { agendaId })).promises.map((promise) => promise.text).sort(), ['Order the resistance bands', 'Send the warmup PDF']);
});

test('repeated reads keep every id, whichever order the lines come in, and a vocative comma is not a list', async () => {
  const store = getSessionStore();
  for (const liveNote of ["send the hinge drill video\nsend the hinge drill video for Friday's session", "send the hinge drill video for Friday's session\nsend the hinge drill video"]) {
    const recording = store.create(KIT, { date: today, title: 'Order', draft: draft('Coach will send the hinge drill video.') });
    const [video] = (await detect(KIT, { sessionId: recording.id })).promises;
    await closeout({ action: 'queue', email: KIT, promiseId: video.promiseId });
    const notes = await closedAgenda(KIT, liveNote);
    await agenda({ action: 'link', email: KIT, agendaId: notes.agendaId, revision: notes.revision, sessionId: recording.id });
    const first = (await detect(KIT, { sessionId: recording.id })).promises;
    const second = (await detect(KIT, { sessionId: recording.id })).promises;
    assert.deepEqual(first.map((promise) => [promise.text, promise.status]).sort(), [
      ['Coach will send the hinge drill video', 'queued'],
      ["send the hinge drill video for Friday's session", 'proposed'],
    ], liveNote);
    assert.deepEqual(second.map((promise) => promise.promiseId), first.map((promise) => promise.promiseId), 'the same ids on every read');
  }

  const vocative = store.create(KIT, { date: today, title: 'Vocative', draft: draft('Coach will send Kit the knee rehab video.') });
  const [knee] = (await detect(KIT, { sessionId: vocative.id })).promises;
  await closeout({ action: 'decline', email: KIT, promiseId: knee.promiseId, revision: knee.revision });
  store.save(KIT, vocative.id, store.get(KIT, vocative.id)!.revision, draft("Kit, I'll send you the knee rehab video."));
  assert.deepEqual((await detect(KIT, { sessionId: vocative.id })).promises.map((promise) => promise.status), ['declined']);
  const queue = readQueue(followUpsDir);
  writeQueue(followUpsDir, { ...queue, items: queue.items.filter((entry) => entry.email !== KIT) });
});

test('a close typed line is one promise with its sentence, an ambiguous pair stays two, and a restore holds after linking', async () => {
  const store = getSessionStore();
  // 0.8 alike and contained: one promise, first read or linked later.
  const notes = await closedAgenda(KIT, 'foam roller video link');
  const recording = store.create(KIT, { date: today, title: 'Close', draft: draft("I'll send you the foam roller video link tonight.") });
  await agenda({ action: 'link', email: KIT, agendaId: notes.agendaId, revision: notes.revision, sessionId: recording.id });
  const close = (await detect(KIT, { sessionId: recording.id })).promises;
  assert.equal(close.length, 1);
  assert.deepEqual((await detect(KIT, { sessionId: recording.id })).promises.map((promise) => promise.promiseId), close.map((promise) => promise.promiseId));

  // Two typed lines both inside one sentence: neither is merged away, and every read keeps the ids.
  const ankle = store.create(KIT, { date: today, title: 'Ankle', draft: draft('Coach will send the ankle mobility drill video.') });
  const [drill] = (await detect(KIT, { sessionId: ankle.id })).promises;
  await closeout({ action: 'queue', email: KIT, promiseId: drill.promiseId });
  const lines = await closedAgenda(KIT, 'send the ankle video\nsend the mobility video');
  await detect(KIT, { agendaId: lines.agendaId });
  await agenda({ action: 'link', email: KIT, agendaId: lines.agendaId, revision: lines.revision, sessionId: ankle.id });
  const once = (await detect(KIT, { sessionId: ankle.id })).promises;
  const twice = (await detect(KIT, { sessionId: ankle.id })).promises;
  assert.equal(once.length, 3);
  assert.deepEqual(twice.map((promise) => promise.promiseId), once.map((promise) => promise.promiseId));

  // Declined on both sides before linking; restoring one after the link keeps it.
  const band = await closedAgenda(KIT, 'send the band link');
  const [bandNote] = (await detect(KIT, { agendaId: band.agendaId })).promises;
  await closeout({ action: 'decline', email: KIT, promiseId: bandNote.promiseId, revision: bandNote.revision });
  const bandRecording = store.create(KIT, { date: today, title: 'Band', draft: draft('Coach will send the band link.') });
  const [bandLine] = (await detect(KIT, { sessionId: bandRecording.id })).promises;
  await closeout({ action: 'decline', email: KIT, promiseId: bandLine.promiseId, revision: bandLine.revision });
  await agenda({ action: 'link', email: KIT, agendaId: band.agendaId, revision: band.revision, sessionId: bandRecording.id });
  const restored = await closeout({ action: 'restore', email: KIT, promiseId: bandNote.promiseId, revision: store.promises.get(KIT, bandNote.promiseId)!.revision });
  assert.equal(restored.body.promise.status, 'proposed');
  await detect(KIT, { sessionId: bandRecording.id });
  assert.equal(store.promises.get(KIT, bandNote.promiseId)?.status, 'proposed', 'the restore holds');

  // Punctuation alone never revives a decline, and possessive weekdays still tell days apart.
  const commas = store.create(KIT, { date: today, title: 'Commas', draft: draft("Kit, I'll send you the knee rehab video, too.") });
  const [knee] = (await detect(KIT, { sessionId: commas.id })).promises;
  await closeout({ action: 'decline', email: KIT, promiseId: knee.promiseId, revision: knee.revision });
  store.save(KIT, commas.id, store.get(KIT, commas.id)!.revision, draft("Kit I'll send you the knee rehab video too."));
  assert.deepEqual((await detect(KIT, { sessionId: commas.id })).promises.map((promise) => promise.status), ['declined']);
  const days = store.create(KIT, { date: today, title: 'Possessive', draft: draft("Coach will send the hinge drill video for Monday's session.") });
  const [monday] = (await detect(KIT, { sessionId: days.id })).promises;
  await closeout({ action: 'decline', email: KIT, promiseId: monday.promiseId, revision: monday.revision });
  store.save(KIT, days.id, store.get(KIT, days.id)!.revision, draft("Coach will send the hinge drill video for Friday's session."));
  assert.deepEqual((await detect(KIT, { sessionId: days.id })).promises.map((promise) => promise.status), ['declined', 'proposed']);
  const queue = readQueue(followUpsDir);
  writeQueue(followUpsDir, { ...queue, items: queue.items.filter((entry) => entry.email !== KIT) });
});

test('a client-file line from Closeout waits on the private note queue until the nightly job writes it', async () => {
  const store = getSessionStore();
  const session = store.create(KIT, { date: today, title: 'File', draft: draft('Kit agreed to walk daily.') });
  const line = { action: 'note', email: KIT, sessionId: session.id, text: 'Knee: stairs pain-free since the step-down work', section: 'Body' };
  const noted = await closeout(line);
  assert.deepEqual([noted.status, noted.body.action], [201, 'noted']);
  assert.equal((await closeout(line)).body.action, 'exists');
  const item = readQueue(followUpsDir).items.find((entry) => entry.key === noted.body.key)!;
  assert.deepEqual([item.state, item.outcome, item.note, item.prepared.type], ['closed', 'noted', { text: line.text, section: 'Body' }, 'note']);
  assert.match(item.key, new RegExp(`^note:session:${session.id}:[0-9a-f]{10}#1$`));
  assert.deepEqual((await detect(KIT, { sessionId: session.id })).fileNotes.map((note) => [note.text, note.appliedOn ?? null]), [[line.text, null]]);

  // The nightly job writes the line into the file and says so, as for any noted item.
  await triagePost({ action: 'applied', key: noted.body.key });
  assert.equal((await detect(KIT, { sessionId: session.id })).fileNotes[0].appliedOn, today);
  assert.equal((await closeout({ ...line, section: '' })).status, 400);
  assert.equal((await closeout({ ...line, section: 'Health' })).status, 400, 'only the client file\'s own headings');

  // Queued on an agenda with no recording, then the recording is linked: the same line is not queued twice.
  const { agendaId, revision } = await closedAgenda(KIT, 'check in');
  const onAgenda = await closeout({ action: 'note', email: KIT, agendaId, text: 'Travels most of December', section: 'Background' });
  assert.match(onAgenda.body.key, new RegExp(`^note:agenda:${agendaId}:`));
  const recording = store.create(KIT, { date: today, title: 'Linked file', draft: draft('') });
  await agenda({ action: 'link', email: KIT, agendaId, revision, sessionId: recording.id });
  const again = await closeout({ action: 'note', email: KIT, sessionId: recording.id, text: 'Travels most of December', section: 'Background' });
  assert.deepEqual([again.body.action, again.body.key], ['exists', onAgenda.body.key]);
  assert.equal((await detect(KIT, { sessionId: recording.id })).fileNotes.length, 1);

  // Queued on both sides before they were linked: one line once linked.
  const both = await closedAgenda(KIT, 'both sides');
  const bothRecording = store.create(KIT, { date: today, title: 'Both', draft: draft('') });
  const twice = { text: 'Prefers morning sessions', section: 'Preferences and setup' };
  await closeout({ action: 'note', email: KIT, agendaId: both.agendaId, ...twice });
  await closeout({ action: 'note', email: KIT, sessionId: bothRecording.id, ...twice });
  await agenda({ action: 'link', email: KIT, agendaId: both.agendaId, revision: both.revision, sessionId: bothRecording.id });
  assert.deepEqual((await detect(KIT, { sessionId: bothRecording.id })).fileNotes.map((note) => note.text), ['Prefers morning sessions']);
  // Both records stay, so the nightly job can still acknowledge whichever it picked up; only one is left to write.
  const copies = readQueue(followUpsDir).items.filter((entry) => entry.email === KIT && entry.note?.text === 'Prefers morning sessions');
  assert.deepEqual(copies.map((entry) => Boolean(entry.note?.appliedOn)).sort(), [false, true]);
  for (const copy of copies) await triagePost({ action: 'applied', key: copy.key });

  // Closeout's picker links only an agenda on the session's saved day.
  const otherDay = store.create(KIT, { date: '2026-01-05', title: 'Moved', draft: { ...draft(''), date: '2026-01-05' } });
  const dayAgenda = await closedAgenda(KIT, 'other day');
  const refused = await agenda({ action: 'link', email: KIT, agendaId: dayAgenda.agendaId, revision: dayAgenda.revision, sessionId: otherDay.id, sameDay: true });
  assert.equal(refused.status, 409);

  // A line applied long after it was queued is kept for the usual time after it went in.
  const late = settle({ version: 1, items: [{ ...item, closedOn: '2026-01-01', note: { text: 'x', section: 'Body', appliedOn: today } }] }, today);
  assert.equal(late.queue.items.length, 1);
  const queue = readQueue(followUpsDir);
  writeQueue(followUpsDir, { ...queue, items: queue.items.filter((entry) => entry.email !== KIT) });
});

test('the workshop snippet says what the session covered and where its promises stand', () => {
  const text = workshopSnippet({
    clientName: 'Anna Smith', clientEmail: ANNA, date: '2026-11-26', sessionTitle: 'Strength',
    items: [{ id: 'a', text: 'Recheck hinge', tag: '', checked: true }, { id: 'b', text: 'Try split squat', tag: '', checked: false }],
    liveNote: 'hinge better', promises: [{ text: 'Send the video', status: 'queued' }, { text: 'Book physio', status: 'declined' }, { text: 'Email plan', status: 'proposed' }],
  });
  assert.equal(text, [
    'Workshop Anna: the session on 2026-11-26, Strength.',
    'Agenda covered: Recheck hinge.',
    'Not reached: Try split squat.',
    'Live note: hinge better',
    'Already on the follow-ups page: Send the video.',
    'Still to decide: Email plan.',
    'Declined: Book physio.',
    `Use the client-workshop skill for ${ANNA}: it reads the client file, the workshop notes and recent sessions first.`,
  ].join('\n'));
});

test('the transcript passage behind a promise is found on each read', async () => {
  const store = getSessionStore();
  const base = draft('Coach will send the hinge drill video.');
  const segments = [
    { id: 'seg-0', start: 2, end: 4, speaker: 'Client', text: 'Will you send me the hinge drill video?', reviewed: true },
    { id: 'seg-1', start: 5, end: 9, speaker: 'Client', text: 'My hips felt tight on the stairs.', reviewed: true },
    { id: 'seg-2', start: 61, end: 66, speaker: 'Coach', text: "I'll send you that hinge drill video tonight. Sound good?", reviewed: true },
  ];
  const session = store.create(GUS, { date: today, title: 'Passages', draft: { ...base, segments } });
  const read = await detect(GUS, { sessionId: session.id });
  assert.equal(read.passages[read.promises[0].promiseId].segmentId, 'seg-2');
});

test('decisions outlive a deleted draft and a pruned agenda by moving to the other side', async () => {
  const store = getSessionStore();
  // Draft deleted: its promises move to the linked agenda.
  const { agendaId, revision } = await closedAgenda(HAL, 'check in Friday');
  const draftSession = store.create(HAL, { date: today, title: 'Draft', draft: draft('Coach will order the resistance bands.') });
  await agenda({ action: 'link', email: HAL, agendaId, revision, sessionId: draftSession.id });
  const [bands] = (await detect(HAL, { sessionId: draftSession.id })).promises;
  await closeout({ action: 'decline', email: HAL, promiseId: bands.promiseId, revision: bands.revision });
  store.deleteDraft(HAL, draftSession.id, store.get(HAL, draftSession.id)!.revision);
  const kept = store.promises.get(HAL, bands.promiseId)!;
  assert.deepEqual([kept.status, kept.agendaId, kept.sessionId], ['declined', agendaId, null]);

  // Agenda pruned: its promises move to the linked recording.
  const gus = await closedAgenda(GUS, 'email Gus the band link');
  const [link] = (await detect(GUS, { agendaId: gus.agendaId })).promises;
  await closeout({ action: 'decline', email: GUS, promiseId: link.promiseId, revision: link.revision });
  const recording = store.create(GUS, { date: today, title: 'Recorded', draft: draft('Coach will email the band link to Gus tonight.') });
  await agenda({ action: 'link', email: GUS, agendaId: gus.agendaId, revision: gus.revision, sessionId: recording.id });
  assert.ok(store.agendas.prune(Date.now() + 1000 * DAY, true) >= 1);
  assert.equal(store.agendas.get(GUS, gus.agendaId), null);
  const after = await detect(GUS, { sessionId: recording.id });
  assert.deepEqual(after.promises.map((promise) => [promise.promiseId, promise.status, promise.sessionId]), [[link.promiseId, 'declined', recording.id]]);
});

test('the notes hold a passage only when they hold every character that matters in it', () => {
  assert.ok(holdsPassage(['Plan: I’ll  film a box squat for you. Then check in.'], "I'll film a box squat for you."), 'spacing and curly quotation marks may differ');
  assert.ok(!holdsPassage(['Ask about the squat.'], 'Ask 李娜 about the squat.'), 'a name in another script matters');
  assert.ok(!holdsPassage(['My shoulder gets to 10°.'], 'My shoulder gets to −10°.'), 'a sign matters');
  assert.ok(!holdsPassage(['Add 5 kg next week.'], 'Add .5 kg next week.'), 'a decimal point matters');
  assert.ok(!holdsPassage(['Set the box to 18 for step-ups.'], 'Set the box to 18" for step-ups.'), 'a unit matters');
  assert.ok(!holdsPassage(["I'll send the video?"], "I'll send the video."), 'a question is not the promise');
  assert.ok(!holdsPassage(['Box squat'], ''), 'an empty passage is never held');
});

test('evidence supplied to a recorded closeout goes with the recording unless the notes hold it, and the decision stays', async () => {
  const store = getSessionStore();
  const segments = [
    { id: 'seg-0', start: 3, end: 7, speaker: 'Client', text: 'My left hip pinches at the bottom of the squat.', reviewed: true },
    { id: 'seg-1', start: 8, end: 12, speaker: 'Coach', text: "I'll film a box squat for you. Try it before Friday.", reviewed: true },
  ];
  const plan = 'Box squat to depth, left hip pinch at the bottom. Try it before Friday.';
  const created = store.create(KIT, { date: today, title: 'Squat', draft: { ...draft(plan), segments: [{ ...segments[0], text: 'My left hip pinches when I sit into the squat.' }, segments[1]] } });
  // The transcript is corrected after a quote was copied from it.
  const session = store.save(KIT, created.id, created.revision, { ...draft(plan), segments });
  const propose = async (text: string, evidence: string, source = 'manual') => {
    const result = await closeout({ action: 'propose', email: KIT, sessionId: session.id, text, evidence, source });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.promise.promiseId as string;
  };
  const quoted = await propose('Film a box squat for Kit', 'pinches at the bottom of the squat. I’ll film a box squat for you');
  const early = await propose('Send Kit a sit-to-stand progression', 'pinches when I sit into the squat');
  const cited = await propose('Book the gym rack', "Coach at 0:08: 'I’ll film a box squat for you. Try it before Friday.'");
  const noted = await propose('Look up hip pinch regressions', plan, 'agent');
  const echoed = await propose('Text Kit a reminder on Thursday', 'Try it before Friday.', 'agent');
  const film = store.promises.get(KIT, quoted)!;
  assert.equal((await closeout({ action: 'decline', email: KIT, promiseId: quoted, revision: film.revision })).status, 200);
  // Another closeout keeps its own evidence, whatever words it shares with this recording.
  const other = store.create(KIT, { date: today, title: 'Other', draft: draft('') });
  const elsewhere = (await closeout({ action: 'propose', email: KIT, sessionId: other.id, text: 'Find Kit a squat wedge', evidence: 'I’ll film a box squat for you.' })).body.promise.promiseId as string;

  store.deleteRecording(KIT, session.id, store.get(KIT, session.id)!.revision);
  const after = store.get(KIT, session.id)!;
  assert.deepEqual([after.segments, after.notes.plan], [[], plan], 'the transcript is gone and the notes stay');
  const evidence = (id: string) => store.promises.get(KIT, id)!.evidence;
  const declined = store.promises.get(KIT, quoted)!;
  assert.deepEqual([declined.text, declined.status, declined.evidence], ['Film a box squat for Kit', 'declined', ''], 'the extract is cleared and the decision kept');
  assert.equal(evidence(early), '', 'a quote of an earlier wording goes too');
  assert.equal(evidence(cited), '', 'a citation the notes hold only part of goes');
  assert.deepEqual([evidence(noted), evidence(echoed)], [plan, 'Try it before Friday.'], 'lines the notes still hold stay');
  assert.equal(evidence(elsewhere), 'I’ll film a box squat for you.');

  // Deleting a draft linked to an agenda moves its promises there without any extract, its notes' lines included.
  const { agendaId, revision } = await closedAgenda(KIT, 'check in Monday');
  const linkedDraft = store.create(KIT, { date: today, title: 'Draft', draft: { ...draft('Hip pinch: sit back into the box.'), segments } });
  await agenda({ action: 'link', email: KIT, agendaId, revision, sessionId: linkedDraft.id });
  const moved = (await closeout({ action: 'propose', email: KIT, sessionId: linkedDraft.id, text: 'Send Kit the hip pinch notes', evidence: 'Coach at 0:03: “My left hip pinches.” Hip pinch: sit back into the box.' })).body.promise.promiseId as string;
  store.deleteDraft(KIT, linkedDraft.id, store.get(KIT, linkedDraft.id)!.revision);
  const kept = store.promises.get(KIT, moved)!;
  assert.deepEqual([kept.agendaId, kept.status, kept.evidence], [agendaId, 'proposed', '']);
});

// ---------- erasure and retention, last: their node:sqlite writes hide later writes on the shared store ----------

test('erasing a client removes their promises and their promise and agenda keys in the ledger', async () => {
  const email = 'erase@example.com';
  const store = getSessionStore();
  const session = store.create(email, { date: today, title: 'Erase', draft: draft('Coach will send the plan.') });
  const agendaId = randomUUID();
  await agenda({ action: 'create', email, agendaId, scheduledDate: today, items: [{ id: 'a', text: 'x', tag: '', checked: false }], liveNote: 'email the notes' });
  const promise = (await closeout({ action: 'detect', email, sessionId: session.id })).body.closeout.promises[0];
  await closeout({ action: 'detect', email, agendaId });
  assert.equal((await closeout({ action: 'note', email, sessionId: session.id, text: 'A private line', section: 'Body' })).status, 201);
  const ledger = {
    version: 1,
    items: {
      [`promise:${promise.promiseId}#1`]: { kind: 'owed', email: 'someone-else@example.com', taskId: null, status: 'queued', content: 'x', at: today },
    },
    seen: {
      [`agenda:${agendaId}`]: 'rev1',
      'agenda:00000000-0000-4000-8000-000000000000': 'rev1',
    },
  };
  mkdirSync(followUpsDir, { recursive: true });
  writeFileSync(join(followUpsDir, 'ledger.json'), JSON.stringify(ledger));

  const options = { coachDbPath: coachDb, sessionDataDir: dataDir, clientFilesDir: join(root, 'client-files'), followUpsDir, email };
  const listed = eraseLocalClient({ ...options, execute: false });
  assert.deepEqual(listed.find((item) => item.place === 'sessions.sqlite session_promises'), { place: 'sessions.sqlite session_promises', count: 2 });
  assert.equal(listed.find((item) => item.place === 'follow-ups ledger entries')?.count, 2);
  eraseLocalClient({ ...options, execute: true });
  assert.equal(store.promises.listForClient(email).length, 0);
  const left = JSON.parse(readFileSync(join(followUpsDir, 'ledger.json'), 'utf8'));
  assert.deepEqual(Object.keys(left.items), []);
  assert.deepEqual(Object.keys(left.seen), ['agenda:00000000-0000-4000-8000-000000000000']);
  assert.equal(readQueue(followUpsDir).items.filter((item) => item.email === email).length, 0, 'its closeout file line went too');
});

test('retention deletes stale proposals, clears old evidence on decided promises and keeps the decision', async () => {
  const email = 'retain@example.com';
  const store = getSessionStore();
  const session = store.create(email, { date: today, title: 'Old', draft: draft('Coach will send the old video. Coach will email the old plan.') });
  const [kept, stale] = (await closeout({ action: 'detect', email, sessionId: session.id })).body.closeout.promises;
  await closeout({ action: 'decline', email, promiseId: kept.promiseId, revision: kept.revision });
  // Run the sweep as if a little over 180 days had passed. Every earlier test's promises are that old too.
  const later = Date.now() + (PROMISE_RETENTION_DAYS + 1) * DAY;
  assert.deepEqual(pruneSessionPromises(store, false, Date.now()), { deleted: 0, cleared: 0 });
  const due = pruneSessionPromises(store, false, later);
  assert.ok(due.deleted >= 1 && due.cleared >= 1);
  assert.equal(store.promises.listForClient(email).length, 2, 'counting changes nothing');
  pruneSessionPromises(store, true, later);
  const left = store.promises.listForClient(email);
  assert.deepEqual(left.map((promise) => [promise.promiseId, promise.status, promise.evidence, promise.detectedText]), [[kept.promiseId, 'declined', '', '']]);
  assert.equal(store.promises.get(email, stale.promiseId), null);
  // The tombstone still answers a regenerated recap: the declined promise is not proposed again.
  const again = (await closeout({ action: 'detect', email, sessionId: session.id })).body.closeout.promises;
  assert.deepEqual(again.map((promise: any) => [promise.promiseId === kept.promiseId, promise.status]), [[true, 'declined'], [false, 'proposed']]);
});

test('erasing a client leaves another client\'s keys alone when their ids collide', async () => {
  // Its own data directory: node:sqlite writes to the shared one hide the route store's later writes from other connections.
  const own = join(root, 'collide');
  const ownFollowUps = join(own, 'follow-ups');
  const store = new SessionStore(own);
  const shared = randomUUID();
  const email = 'collide@example.com';
  store.create(email, { date: today, title: 'Collide', draft: draft('') }, shared);
  store.agendas.create(EVE, { agendaId: shared, scheduledDate: '2026-12-30', items: [{ id: 'a', text: 'x', tag: '', checked: false }] });
  store.close();
  mkdirSync(ownFollowUps, { recursive: true });
  writeFileSync(join(ownFollowUps, 'ledger.json'), JSON.stringify({
    version: 1,
    items: {},
    seen: {
      [`agenda:${shared}`]: 'rev1',
      [`session:${shared}`]: 'rev1',
    },
  }));
  eraseLocalClient({ coachDbPath: coachDb, sessionDataDir: own, clientFilesDir: join(root, 'client-files'), followUpsDir: ownFollowUps, email, execute: true });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(ownFollowUps, 'ledger.json'), 'utf8')).seen), [`agenda:${shared}`]);
});
