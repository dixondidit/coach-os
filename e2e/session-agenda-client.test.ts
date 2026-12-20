import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AgendaError, agendaConnection, agendaOutcomes, filePendingAgendaIds, listAgendas, mergeApprovedItems, pendingAgendaKey, pushAgenda,
  type PendingAgendaIds, type PushResult,
} from '../tools/coach-os/src/lib/sessionAgendaClient';
import type { SessionAgenda } from '../tools/coach-os/src/lib/sessionAgendaStore';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { GET, POST } from '../tools/coach-os/src/pages/api/session-agenda';

/**
 * `client:agenda`'s helper (issue #462) against the real `/api/session-agenda`
 * handlers and a private store in a temp directory. Nothing leaves the process.
 */

const origin = 'https://coachos.example.ts.net';
/** Where the server sees requests arrive, which is not the origin a skill names. */
const internal = 'http://127.0.0.1:4322';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const dataDir = await mkdtemp(join(tmpdir(), 'legacybrand-session-agenda-client-test-'));
process.env.COACH_OS_SESSION_DATA_DIR = dataDir;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;

test.after(async () => {
  getSessionStore().close();
  await rm(dataDir, { recursive: true, force: true });
});

type Call = { method: string; origin: string | null; body: Record<string, any> | null };

/** A Coach OS reached through `fetch`, with a log of what was sent and two ways for a write to fail. */
function server(connection = { target: origin, origin }) {
  const log: Array<string | Call> = [];
  const ids = new Map<string, string>();
  const pending: PendingAgendaIds = {
    get: (key) => ids.get(key),
    set: (key, agendaId) => { ids.set(key, agendaId); log.push(`pending.set ${agendaId}`); },
    clear: (key) => { ids.delete(key); },
  };
  let failNextWrite: 'before' | 'after' | 'garbled' | null = null;
  const fakeFetch = (async (url: URL, init: RequestInit = {}) => {
    const request = new Request(`${internal}${url.pathname}${url.search}`, init);
    const method = request.method;
    log.push({ method, origin: request.headers.get('Origin'), body: init.body ? JSON.parse(String(init.body)) : null });
    if (method === 'GET') return GET({ request } as Parameters<typeof GET>[0]);
    const failure = failNextWrite;
    failNextWrite = null;
    if (failure === 'before') throw new TypeError('fetch failed');
    const response = await POST({ request } as Parameters<typeof POST>[0]);
    if (failure === 'after') throw new TypeError('fetch failed');
    if (failure === 'garbled') return new Response('<html>', { status: response.status });
    return response;
  }) as unknown as typeof fetch;
  return {
    deps: { fetch: fakeFetch, connection, pending },
    log, ids,
    writes: () => log.filter((entry): entry is Call => typeof entry !== 'string' && entry.method === 'POST'),
    failNextWrite: (when: 'before' | 'after' | 'garbled') => { failNextWrite = when; },
  };
}

function landed(result: PushResult): SessionAgenda {
  assert.ok(!('dryRun' in result));
  return result.agenda;
}

const APPROVED = ['Recheck left hip internal rotation', { text: 'Ask how the new split squat stance felt', tag: 'talk' }];

test('a first push saves a fresh UUID before its create request and sends the Coach OS origin', async () => {
  const email = 'first@example.com';
  const coachOs = server();
  const agenda = landed(await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }));

  const [lookup, saved, create] = coachOs.log;
  assert.equal(typeof lookup !== 'string' && lookup.method, 'GET');
  assert.equal(saved, `pending.set ${agenda.agendaId}`); // saved before the write below
  assert.ok(typeof create !== 'string');
  assert.equal(create.method, 'POST');
  assert.equal(create.origin, origin);
  assert.equal(create.body?.action, 'create');
  assert.equal(create.body?.agendaId, agenda.agendaId);
  assert.match(agenda.agendaId, UUID);

  assert.deepEqual(agenda.items.map(({ text, tag, checked }) => ({ text, tag, checked })), [
    { text: 'Recheck left hip internal rotation', tag: '', checked: false },
    { text: 'Ask how the new split squat stance felt', tag: 'talk', checked: false },
  ]);
  assert.equal(coachOs.ids.size, 0); // answered, so nothing is left pending
  assert.deepEqual((await listAgendas(coachOs.deps, email)).map((stored) => stored.agendaId), [agenda.agendaId]);
});

test('a retry after a lost response reuses the agenda id and leaves one agenda', async () => {
  const email = 'lost-response@example.com';
  const coachOs = server();
  coachOs.failNextWrite('after'); // the create is stored, its answer never arrives
  await assert.rejects(pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }), /Could not reach Coach OS at https:\/\/coachos\.example\.ts\.net: fetch failed/);
  const sent = coachOs.writes()[0].body?.agendaId as string;
  assert.equal(coachOs.ids.get(pendingAgendaKey(email, '2026-12-01')), sent);

  const preview = await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED, dryRun: true });
  assert.equal(preview.action, 'replay');
  assert.equal(preview.agendaId, sent);

  const retry = await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED });
  assert.equal(retry.action, 'replayed');
  assert.equal(retry.agendaId, sent);
  assert.deepEqual(coachOs.writes().map((write) => write.body?.agendaId), [sent, sent]);
  assert.equal((await listAgendas(coachOs.deps, email)).length, 1);
  assert.equal(coachOs.ids.size, 0);
});

test('a retry after a request that never arrived sends the same agenda id again', async () => {
  const email = 'never-arrived@example.com';
  const coachOs = server();
  coachOs.failNextWrite('before');
  await assert.rejects(pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }), /fetch failed/);
  assert.deepEqual(await listAgendas(coachOs.deps, email), []);

  const preview = await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED, dryRun: true });
  assert.equal(preview.action, 'create');
  assert.equal(preview.agendaId, coachOs.writes()[0].body?.agendaId);

  const retry = await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED });
  assert.equal(retry.action, 'created');
  const [first, second] = coachOs.writes();
  assert.equal(second.body?.agendaId, first.body?.agendaId);
  assert.equal(retry.agendaId, first.body?.agendaId);
  assert.equal((await listAgendas(coachOs.deps, email)).length, 1);
});

test('a later push edits the open agenda in place and keeps its ticks and live note', async () => {
  const email = 'edit@example.com';
  const coachOs = server();
  const first = landed(await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: ['Recheck hip rotation', 'Ask about the stance', 'Film the hinge'] }));
  const [hip, stance] = first.items;
  // Coach ticks one bullet and types a note in Coach OS.
  getSessionStore().agendas.update(email, first.agendaId, first.revision, { items: first.items.map((item) => ({ ...item, checked: item.id === hip.id })), liveNote: 'Hip moved well.' });

  const second = landed(await pushAgenda(coachOs.deps, {
    email, date: '2026-12-01',
    items: [{ id: stance.id, text: 'Ask how the wider stance felt' }, 'Recheck hip rotation', 'Try the tempo squat'],
  }));
  assert.equal(second.agendaId, first.agendaId);
  assert.equal(coachOs.writes().at(-1)?.body?.action, 'update');
  assert.equal(second.liveNote, 'Hip moved well.');
  assert.deepEqual(second.items.map(({ id, text, checked }) => ({ id, text, checked })), [
    { id: stance.id, text: 'Ask how the wider stance felt', checked: false },
    { id: hip.id, text: 'Recheck hip rotation', checked: true },
    { id: second.items[2].id, text: 'Try the tempo squat', checked: false },
  ]);
  assert.equal((await listAgendas(coachOs.deps, email)).length, 1);
});

test('a dry run prints the request and writes nothing', async () => {
  const email = 'dry-run@example.com';
  const coachOs = server();
  const preview = await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED, dryRun: true });
  assert.ok('dryRun' in preview);
  assert.equal(preview.action, 'create');
  assert.equal(preview.agendaId, null);
  assert.equal(preview.request.scheduledDate, '2026-12-01');
  assert.equal(coachOs.writes().length, 0);
  assert.equal(coachOs.ids.size, 0);
  assert.deepEqual(await listAgendas(coachOs.deps, email), []);

  const stored = landed(await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }));
  const edit = await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: ['Only this'], dryRun: true });
  assert.ok('dryRun' in edit);
  assert.equal(edit.action, 'update');
  assert.equal(edit.agendaId, stored.agendaId);
  assert.equal(edit.request.revision, 1);
  assert.equal(coachOs.writes().length, 1);
  assert.equal((await listAgendas(coachOs.deps, email))[0].items.length, 2);
});

test('--agenda-id moves that agenda to the new date, and a closed one is refused', async () => {
  const email = 'move@example.com';
  const coachOs = server();
  const first = landed(await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }));
  const moved = landed(await pushAgenda(coachOs.deps, { email, date: '2026-12-03', items: APPROVED, agendaId: first.agendaId }));
  assert.equal(moved.agendaId, first.agendaId);
  assert.equal(moved.scheduledDate, '2026-12-03');

  getSessionStore().agendas.update(email, moved.agendaId, moved.revision, { status: 'closed' });
  await assert.rejects(pushAgenda(coachOs.deps, { email, date: '2026-12-03', items: APPROVED, agendaId: first.agendaId }), /is closed/);
});

test('a stored create whose answer cannot be read keeps its id for the retry', async () => {
  const email = 'garbled@example.com';
  const coachOs = server();
  coachOs.failNextWrite('garbled'); // 201, but the body is not the agenda
  await assert.rejects(pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }), /HTTP 201/);
  const sent = coachOs.writes()[0].body?.agendaId as string;
  const retry = await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED });
  assert.equal(retry.action, 'replayed');
  assert.equal(retry.agendaId, sent);
  assert.equal((await listAgendas(coachOs.deps, email)).length, 1);
});

test('a retry leaves alone an agenda that was edited or moved after the lost response', async () => {
  const email = 'changed-since@example.com';
  const coachOs = server();
  coachOs.failNextWrite('after');
  await assert.rejects(pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }), /fetch failed/);
  const sent = coachOs.writes()[0].body?.agendaId as string;
  // Before the retry, Coach rewrites the bullets in Coach OS and moves the session.
  const edited = [{ id: 'own', text: 'Coach wrote this one', tag: '', checked: true }];
  getSessionStore().agendas.update(email, sent, 1, { items: edited, scheduledDate: '2026-12-03' });

  const retry = landed(await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }));
  assert.equal(retry.agendaId, sent);
  assert.equal(retry.scheduledDate, '2026-12-03');
  assert.deepEqual(retry.items, edited);
  assert.equal(retry.revision, 2); // nothing written
  assert.equal((await listAgendas(coachOs.deps, email)).length, 1); // and no twin on the old date
  assert.equal(coachOs.ids.size, 0);
});

test('a retry whose first create never arrived edits the agenda that took the date meanwhile', async () => {
  const email = 'date-taken@example.com';
  const coachOs = server();
  coachOs.failNextWrite('before');
  await assert.rejects(pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }), /fetch failed/);
  const other = getSessionStore().agendas.create(email, { agendaId: '11111111-1111-4111-8111-111111111111', scheduledDate: '2026-12-01', items: [{ id: 'x', text: 'Made in Coach OS', tag: '', checked: false }] }).agenda;

  const retry = landed(await pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: APPROVED }));
  assert.equal(retry.agendaId, other.agendaId);
  assert.deepEqual(retry.items.map((item) => item.text), ['Recheck left hip internal rotation', 'Ask how the new split squat stance felt']);
  assert.equal((await listAgendas(coachOs.deps, email)).length, 1);
  assert.equal(coachOs.ids.size, 0);
});

test('a write under another origin is refused, and nothing approved means nothing sent', async () => {
  const email = 'origin@example.com';
  const wrong = server({ target: origin, origin: 'https://elsewhere.example' });
  await assert.rejects(pushAgenda(wrong.deps, { email, date: '2026-12-01', items: APPROVED }), (error: unknown) => error instanceof AgendaError && error.status === 403 && /Origin mismatch/.test(error.message));
  assert.deepEqual(await listAgendas(wrong.deps, email), []);
  assert.equal(wrong.ids.size, 0); // a refusal is an answer: no id is left waiting

  const coachOs = server();
  await assert.rejects(pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: [] }), /No approved items/);
  await assert.rejects(pushAgenda(coachOs.deps, { email, date: '2026-12-01', items: ['  '] }), /text is required/);
  await assert.rejects(pushAgenda(coachOs.deps, { email, date: 'tomorrow', items: APPROVED }), /date/i);
  assert.equal(coachOs.log.length, 1); // only the date lookup for the blank bullet
});

test('agendaConnection targets the VM unless overridden, and sends COACH_OS_PUBLIC_ORIGIN when set', () => {
  const vm = 'https://coachos.example.ts.net';
  assert.deepEqual(agendaConnection({}, vm), { target: vm, origin: vm });
  assert.deepEqual(agendaConnection({ COACH_OS_SESSION_AGENDA_URL: 'http://localhost:4322/anything' }, vm), { target: 'http://localhost:4322', origin: 'http://localhost:4322' });
  assert.deepEqual(agendaConnection({ COACH_OS_SESSION_AGENDA_URL: 'http://localhost:4322' }, vm, 'http://127.0.0.1:4399'), { target: 'http://127.0.0.1:4399', origin: 'http://127.0.0.1:4399' });
  assert.deepEqual(agendaConnection({ COACH_OS_PUBLIC_ORIGIN: vm }, vm, 'http://127.0.0.1:4322'), { target: 'http://127.0.0.1:4322', origin: vm });
});

test('mergeApprovedItems rejects an unknown id and matches named ids before repeated text', () => {
  const stored = [{ id: 'a', text: 'Old wording', tag: 'check', checked: true }, { id: 'b', text: 'Second', tag: '', checked: false }];
  let n = 0;
  const merged = mergeApprovedItems([{ text: 'Old wording' }, { id: 'a', text: 'New wording' }], stored, () => `new${++n}`);
  assert.deepEqual(merged, [{ id: 'new1', text: 'Old wording', tag: '', checked: false }, { id: 'a', text: 'New wording', tag: 'check', checked: true }]);
  assert.throws(() => mergeApprovedItems([{ id: 'zzz', text: 'x' }], stored, () => 'n'), /No stored agenda item has id "zzz"/);
});

test('agendaOutcomes splits what is approved ahead from what past sessions ticked and noted', () => {
  const agenda = (over: Partial<SessionAgenda>): SessionAgenda => ({
    agendaId: 'x', clientEmail: 'a@example.com', scheduledDate: '2026-11-24', revision: 1, status: 'active', linkedSessionId: null,
    exercises: [], items: [{ id: 'a', text: 'Done one', tag: '', checked: true }, { id: 'b', text: 'Left one', tag: '', checked: false }],
    liveNote: '', createdAt: 0, updatedAt: 0, closedAt: null, ...over,
  });
  const outcomes = agendaOutcomes([
    agenda({ agendaId: 'next', scheduledDate: '2026-12-01' }),
    agenda({ agendaId: 'today', scheduledDate: '2026-11-24' }),
    agenda({ agendaId: 'unclosed', scheduledDate: '2026-11-20', liveNote: 'Knee fine.' }),
    agenda({ agendaId: 'closed', scheduledDate: '2026-11-17', status: 'closed' }),
    agenda({ agendaId: 'cancelled-ahead', scheduledDate: '2026-11-28', status: 'cancelled' }),
    agenda({ agendaId: 'cancelled-past', scheduledDate: '2026-11-21', status: 'cancelled' }),
    agenda({ agendaId: 'old', scheduledDate: '2026-10-01', status: 'closed' }),
  ], '2026-11-24');
  assert.deepEqual(outcomes.upcoming.map((entry) => entry.agendaId), ['today', 'next']);
  // A cancelled session never happened, so it is no outcome.
  assert.deepEqual(outcomes.past.map((entry) => entry.agendaId), ['unclosed', 'closed']);
  const unclosed = outcomes.past[0];
  assert.deepEqual(unclosed.ticked.map((item) => item.text), ['Done one']);
  assert.deepEqual(unclosed.unticked.map((item) => item.text), ['Left one']);
  assert.equal(unclosed.liveNote, 'Knee fine.');
});

test('client:agenda refuses a flag with the wrong shape before it picks a server', () => {
  // An unreachable server: a request would fail with "Could not reach", not with the flag error.
  const env = { ...process.env, COACH_OS_SESSION_AGENDA_URL: 'http://127.0.0.1:9', COACH_OS_DB_PATH: join(dataDir, 'no-mirror.db') };
  const cwd = fileURLToPath(new URL('../tools/coach-os', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/session-agenda.ts', ...args], { env, input: '["x"]', encoding: 'utf8', cwd });
  const bareUrl = run('list', '--email', 'anna@example.com', '--url');
  assert.equal(bareUrl.status, 1);
  assert.match(bareUrl.stderr, /--url needs a value/);
  const dryRunValue = run('push', '--email', 'anna@example.com', '--date', '2026-12-01', '--dry-run', 'true');
  assert.equal(dryRunValue.status, 1);
  assert.match(dryRunValue.stderr, /unexpected argument "true"/);
  assert.match(run('list', '--email', 'anna@example.com', '--verbose').stderr, /unexpected argument "--verbose"/);
});

test('filePendingAgendaIds keeps ids in a private file across instances', async () => {
  const path = join(dataDir, 'session-agendas', 'pending.json');
  const key = pendingAgendaKey('Anna@Example.com', '2026-12-01');
  assert.doesNotMatch(key, /anna|example/i);
  assert.equal(key, pendingAgendaKey('anna@example.com', '2026-12-01'));
  filePendingAgendaIds(path).clear(key); // nothing saved yet: no file is made
  await assert.rejects(stat(path));
  filePendingAgendaIds(path).set(key, 'id-1');
  assert.equal(filePendingAgendaIds(path).get(key), 'id-1');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  filePendingAgendaIds(path).clear(key);
  assert.equal(filePendingAgendaIds(path).get(key), undefined);
});
