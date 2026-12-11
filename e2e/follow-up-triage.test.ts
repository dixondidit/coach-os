import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OPEN_CAP, beginSend, decide, emptyQueue, finishSend, parseTriageInput, queueItem, settle, snoozeChoices, summarize,
  type TriageInput, type TriageItem, type TriageQueue,
} from '../tools/coach-os/src/lib/followUpTriage';
import { handleTriageGet, handleTriagePost, type TriageDeps } from '../tools/coach-os/src/lib/followUpTriageRoute';

// Synthetic clients only (example.com). Monday 17 Nov 2026 in Chicago.
const TODAY = '2026-11-17';
const NOW = new Date('2026-11-17T18:00:00Z');
const ORIGIN = 'https://coachos.example.test';

function input(over: Partial<TriageInput> = {}): TriageInput {
  return {
    key: 'session:abc#1', email: 'anna@example.com', client: 'Anna', kind: 'owed', title: 'Send the hinge drill video',
    source: 'You said it in session Wed 12 Nov', prepared: { type: 'message', text: 'Hi Anna, here is the hinge drill.' }, ...over,
  };
}

function queueWith(...inputs: Partial<TriageInput>[]): TriageQueue {
  return inputs.reduce((queue, over) => queueItem(queue, input(over), TODAY).queue, emptyQueue());
}

const only = (queue: TriageQueue): TriageItem => queue.items[0]!;

// ---------- defaults on silence ----------

test('an untouched proposed or quiet item drops the day after its deadline', () => {
  const queue = queueWith({ kind: 'proposed', deadline: '2026-11-18' }, { key: 'quiet:h:2026-W47#1', kind: 'quiet', deadline: '2026-11-18' });
  assert.equal(settle(queue, '2026-11-18').changed, false);
  const after = settle(queue, '2026-11-19').queue;
  assert.deepEqual(after.items.map((item) => [item.state, item.outcome]), [['closed', 'lapsed'], ['closed', 'lapsed']]);
});

test('an untouched owed item comes back once, then moves to the weekly list', () => {
  const queue = queueWith({ deadline: '2026-11-18' });
  const back = settle(queue, '2026-11-19').queue;
  assert.equal(only(back).state, 'open');
  assert.equal(only(back).returned, true);
  assert.equal(only(back).deadline, '2026-11-21');
  const weekly = settle(back, '2026-11-22').queue;
  assert.equal(only(weekly).state, 'weekly');
  assert.equal(summarize(weekly).room, OPEN_CAP, 'the weekly list does not count against the cap');
});

test('a snoozed item reopens on its day with a fresh deadline', () => {
  const snoozed = decide(queueWith({}), 'session:abc#1', { action: 'snooze', until: '2026-11-20' }, TODAY);
  assert.equal(settle(snoozed, '2026-11-19').changed, false);
  const back = only(settle(snoozed, '2026-11-20').queue);
  assert.equal(back.state, 'open');
  assert.equal(back.snoozedUntil, undefined);
  assert.equal(back.deadline, '2026-11-22');
});

test('closed items are pruned after 30 days, except a note the job has not written into the client file yet', () => {
  let queue = queueWith({}, { key: 'thread:h:n#1', kind: 'proposed', prepared: { type: 'note', text: 'Prefers 7am sessions.', section: 'Preferences' } });
  queue = decide(queue, 'session:abc#1', { action: 'done' }, TODAY);
  queue = decide(queue, 'thread:h:n#1', { action: 'note', text: 'Prefers 7am sessions.' }, TODAY);
  const later = settle(queue, '2026-12-18').queue;
  assert.deepEqual(later.items.map((item) => item.key), ['thread:h:n#1']);
});

// ---------- cap, input and decisions ----------

test('the queue holds new items once seven are open or snoozed, and a repeat key is reported, not added', () => {
  let queue = emptyQueue();
  for (let i = 0; i < OPEN_CAP; i++) queue = queueItem(queue, input({ key: `session:s${i}#1` }), TODAY).queue;
  assert.equal(queueItem(queue, input({ key: 'session:extra#1' }), TODAY).result.action, 'held');
  assert.equal(queueItem(queue, input({ key: 'session:s0#1' }), TODAY).result.action, 'exists');
  queue = decide(queue, 'session:s0#1', { action: 'drop' }, TODAY);
  assert.equal(queueItem(queue, input({ key: 'session:extra#1' }), TODAY).result.action, 'queued');
});

test('snoozing a weekly-list item back onto the list needs room under the cap', () => {
  let queue = settle(settle(queueWith({ key: 'session:weekly#1', deadline: TODAY }), '2026-11-18').queue, '2026-11-21').queue;
  assert.equal(queue.items[0]!.state, 'weekly');
  for (let i = 0; i < OPEN_CAP; i++) queue = queueItem(queue, input({ key: `session:s${i}#1` }), '2026-11-21').queue;
  assert.throws(() => decide(queue, 'session:weekly#1', { action: 'snooze', until: '2026-11-24' }, '2026-11-21'), /already open or snoozed/);
  queue = decide(queue, 'session:s0#1', { action: 'done' }, '2026-11-21');
  assert.equal(decide(queue, 'session:weekly#1', { action: 'snooze', until: '2026-11-24' }, '2026-11-21').items[0]!.state, 'snoozed');
});

test('a queued item gets its kind\'s default deadline', () => {
  assert.equal(only(queueWith({ kind: 'proposed' })).deadline, '2026-11-20');
});

test('parseTriageInput names every problem with an item from the job and blocks origin escapes', () => {
  assert.throws(() => parseTriageInput({ ...input(), key: 'nope', kind: 'session', deadline: '2026-11-01', prepared: { type: 'link', text: 'Open', href: 'https://evil.example/x' } }, TODAY), (error: Error) =>
    ['key "nope"', 'kind must be', 'deadline must be', 'prepared.href'].every((part) => error.message.includes(part)));
  for (const unsafe of [
    '/\\evil.example',
    '\\\\evil.example',
    '//evil.example',
    'javascript:alert(1)',
    'https://user@coachos.example.test/clients/anna',
    'https://evil.example/clients/anna',
  ]) {
    assert.throws(() => parseTriageInput({ ...input(), link: unsafe }, TODAY, ORIGIN), /Coach OS URL or path/);
    assert.throws(() => parseTriageInput({ ...input(), prepared: { type: 'link', text: 'Open', href: unsafe } }, TODAY, ORIGIN), /prepared\.href/);
  }
  const safeRelative = parseTriageInput({ ...input(), link: '/clients/anna?tab=messages' }, TODAY, ORIGIN);
  assert.equal(safeRelative.link, '/clients/anna?tab=messages');
  const safeOrigin = parseTriageInput({ ...input(), link: `${ORIGIN}/clients/anna`, prepared: { type: 'link', text: 'Open', href: `${ORIGIN}/sessions` } }, TODAY, ORIGIN);
  assert.equal(safeOrigin.link, `${ORIGIN}/clients/anna`);
  assert.equal(parseTriageInput({ ...input(), email: ' Anna@Example.com ' }, TODAY).email, 'anna@example.com');
});

test('snooze offers tomorrow, the next session when it is later, and a week', () => {
  assert.deepEqual(snoozeChoices({ nextSession: '2026-11-20' }, TODAY).map((choice) => [choice.label, choice.until]), [['Tomorrow', '2026-11-18'], ['Next session', '2026-11-20'], ['1 week', '2026-11-24']]);
  assert.deepEqual(snoozeChoices({ nextSession: '2026-11-18' }, TODAY).map((choice) => choice.label), ['Tomorrow', '1 week']);
  assert.throws(() => decide(queueWith({}), 'session:abc#1', { action: 'snooze', until: TODAY }, TODAY), /from tomorrow/);
});

test('a retried send of the same text reuses its message id; edited text gets a new one', () => {
  let ids = 0;
  const newId = () => `id-${++ids}`;
  const first = beginSend(queueWith({}), 'session:abc#1', 'Hi Anna', newId);
  assert.equal(beginSend(first.queue, 'session:abc#1', ' Hi Anna ', newId).messageId, 'id-1');
  const edited = beginSend(first.queue, 'session:abc#1', 'Hi Anna, edited', newId);
  assert.equal(edited.messageId, 'id-2');
  assert.throws(() => finishSend(edited.queue, 'session:abc#1', 'id-1', TODAY), /different message/);
  const sent = finishSend(edited.queue, 'session:abc#1', 'id-2', TODAY);
  assert.equal(only(sent).outcome, 'sent');
  assert.throws(() => decide(sent, 'session:abc#1', { action: 'drop' }, TODAY), /already sent/);
});

// ---------- the route ----------

type Call = { url: string; method: string; body: Record<string, unknown> | null };

function routeSetup(t: test.TestContext, options: { failSend?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'follow-up-triage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: Call[] = [];
  let failSend = options.failSend ?? false;
  const fakeFetch = (async (url: URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    calls.push({ url: String(url), method: init?.method ?? 'GET', body });
    if (url.searchParams.get('view') === 'settings') return Response.json({ emailRepliesByDefault: true });
    if (failSend) { failSend = false; throw new TypeError('fetch failed'); }
    return Response.json({ message: { id: body?.messageId } });
  }) as unknown as typeof fetch;
  const deps: TriageDeps = { dir, apiUrl: 'https://worker.example.test', publicOrigin: ORIGIN, now: () => NOW, fetch: fakeFetch };
  const post = async (body: Record<string, unknown>, origin: string | null = ORIGIN) => {
    const response = await handleTriagePost(new Request(`${ORIGIN}/api/follow-ups`, { method: 'POST', headers: origin ? { Origin: origin } : {}, body: JSON.stringify(body) }), deps);
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const get = async (query = '') => (await handleTriageGet(new Request(`${ORIGIN}/api/follow-ups${query}`), deps).json()) as Record<string, any>;
  return { dir, calls, post, get };
}

test('writes need the Coach OS origin', async (t) => {
  const { post } = routeSetup(t);
  for (const origin of [null, 'null', 'https://evil.example']) assert.equal((await post({ action: 'queue', item: input() }, origin)).status, 403);
});

test('the job queues an item and reads it back with its default and snooze choices', async (t) => {
  const { post, get } = routeSetup(t);
  assert.equal((await post({ action: 'queue', item: { ...input(), nextSession: '2026-11-20' } })).body.action, 'queued');
  assert.equal((await post({ action: 'queue', item: input() })).body.action, 'exists');
  const view = await get();
  assert.equal(view.summary.open, 1);
  assert.equal(view.items[0].silence, 'Back once with 2 more days, then the weekly list');
  assert.deepEqual(view.items[0].snooze.map((choice: { label: string }) => choice.label), ['Tomorrow', 'Next session', '1 week']);
  assert.equal((await get('?email=other@example.com')).items.length, 0);
});

test('Send posts the edited draft to the client\'s thread under their email setting, and a retry after a failure sends once', async (t) => {
  const { post, calls } = routeSetup(t, { failSend: true });
  await post({ action: 'queue', item: input({ prepared: { type: 'message', text: 'Draft', conversationId: 'message:abc' } }) });
  const failed = await post({ action: 'send', key: 'session:abc#1', text: 'Hi Anna, edited' });
  assert.equal(failed.status, 502);
  const sent = await post({ action: 'send', key: 'session:abc#1', text: 'Hi Anna, edited' });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.item.outcome, 'sent');
  const sends = calls.filter((call) => call.method === 'POST');
  assert.equal(sends.length, 2);
  assert.equal(sends[0]!.body!.messageId, sends[1]!.body!.messageId, 'the retry replays the same message');
  assert.deepEqual({ ...sends[1]!.body, messageId: 'x' }, { action: 'send', messageId: 'x', body: 'Hi Anna, edited', notify: true, conversationId: 'message:abc' });
  assert.ok(sends[1]!.url.endsWith('/api/admin/communication?email=anna%40example.com'));
});

test('Done, Drop, Snooze and Queue note write back to the queue file', async (t) => {
  const { post, dir } = routeSetup(t);
  await post({ action: 'queue', item: input() });
  await post({ action: 'queue', item: input({ key: 'session:b#1' }) });
  await post({ action: 'queue', item: input({ key: 'thread:h:n#1', kind: 'proposed', prepared: { type: 'note', text: 'Prefers 7am.', section: 'Preferences' } }) });
  assert.equal((await post({ action: 'done', key: 'session:abc#1' })).body.item.outcome, 'done');
  const snoozed = await post({ action: 'snooze', key: 'session:b#1', until: '2026-11-24' });
  assert.equal(snoozed.body.item.state, 'snoozed');
  assert.equal(snoozed.body.summary.snoozed, 1);
  assert.equal((await post({ action: 'note', key: 'thread:h:n#1', text: 'Prefers 7am sessions.' })).body.item.note.text, 'Prefers 7am sessions.');
  assert.equal((await post({ action: 'drop', key: 'session:abc#1' })).status, 409, 'a decided item stays decided');
  const saved = JSON.parse(readFileSync(join(dir, 'triage.json'), 'utf8')) as TriageQueue;
  assert.deepEqual(saved.items.map((item) => [item.key, item.state, item.outcome ?? null]), [
    ['session:abc#1', 'closed', 'done'], ['session:b#1', 'snoozed', null], ['thread:h:n#1', 'closed', 'noted'],
  ]);
  assert.equal((await post({ action: 'applied', key: 'thread:h:n#1' })).body.item.note.appliedOn, TODAY);
  assert.equal((await post({ action: 'applied', key: 'session:abc#1' })).status, 409);
});

test('the job\'s looks-done hint lands once', async (t) => {
  const { post, get } = routeSetup(t);
  await post({ action: 'queue', item: input() });
  assert.equal((await post({ action: 'hint', key: 'session:abc#1', text: 'Video sent 2026-11-16' })).body.action, 'hinted');
  assert.equal((await post({ action: 'hint', key: 'session:abc#1', text: 'Again' })).body.action, 'exists');
  assert.equal((await get()).items[0].hint, 'Video sent 2026-11-16');
});
