import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { mock } from 'node:test';
import { CommunicationError } from '../src/lib/clientCommunication';
import { communicationGet, communicationPost } from '../src/lib/communicationRoute';
import { startCoachImagesUpload } from '../src/lib/coachReplyAttachments';
import { startCoachVideoUpload } from '../src/lib/clientMessageVideos';
import { conversationDraftKey, draftQuery, EMPTY_DRAFT, keepStill, keptStill, ReplyDrafts, type ReplyDraft } from '../src/lib/replyDrafts';
import { clearDraft, listDrafts, writeDraft } from '../tools/coach-os/src/lib/clientDraftsClient';
import { eraseLocalClient } from '../tools/coach-os/src/lib/clientErasure';
import { proxyCommunicationAttachment } from '../tools/coach-os/src/lib/communicationProxy';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { buildQueue, type TodayClient } from '../tools/coach-os/src/lib/todayDashboard';
import * as communicationApi from '../tools/coach-os/src/pages/api/client-communication';
import * as draftsApi from '../tools/coach-os/src/pages/api/client-communication/drafts';
import { migrationFiles } from './support/d1-migrations.mjs';
import { d1 } from './support/transactional-d1';

/**
 * Reply drafts (issue #79): two browsers, each the page's own `ReplyDrafts`,
 * against the real Coach OS routes, with the Worker's own code behind them.
 */

const origin = 'https://coachos.example.test';
const dataDir = await mkdtemp(join(tmpdir(), 'reply-drafts-'));
Object.assign(process.env, {
  COACH_OS_SESSION_DATA_DIR: dataDir, COACH_OS_FOLLOW_UPS_DIR: join(dataDir, 'follow-ups'), COACH_OS_DB_PATH: join(dataDir, 'none.db'),
  COACH_OS_PUBLIC_ORIGIN: origin, COACH_OS_LIBRARY_API_URL: 'https://worker.example.test', COACH_OS_DEFAULTS_ENV: 'none',
});
const sqlite = new DatabaseSync(':memory:');
for (const file of migrationFiles('db/migrations')) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
const db = d1(sqlite);
const uuid = () => crypto.randomUUID();

const EARLIER = 'An earlier version of this reply was already sent. Check the conversation. What you have here is kept, and sending it now adds a second reply.';
/** While `deaf`, Coach OS never hears the Worker's answer to a send. */
const worker = { deaf: false };
mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit = {}) => {
  const answer = await workerAnswer(input, init);
  if (worker.deaf && init.body) throw new TypeError('no answer');
  return answer;
});
async function workerAnswer(input: URL | string, init: RequestInit): Promise<Response> {
  const url = new URL(input);
  const email = url.searchParams.get('email') ?? '';
  const body = init.body ? JSON.parse(String(init.body)) : null;
  assert.ok(!url.searchParams.has('draft'), 'a draft is named only to Coach OS');
  try {
    if (!sqlite.prepare('SELECT 1 FROM clients WHERE email = ?').get(email)) throw new CommunicationError('Client not found', 404);
    if (url.pathname.endsWith('/videos')) return Response.json(await startCoachVideoUpload({ db, email, body, stream: { createTusUpload: async () => ({ providerAssetId: uuid(), uploadUrl: 'https://upload.example.test/' }) } as never }));
    if (url.pathname.endsWith('/images')) return Response.json(await startCoachImagesUpload({ db, email, body, images: { createDirectUpload: async () => ({ providerAssetId: uuid(), uploadUrl: 'https://upload.example.test/' }) } as never }));
    assert.equal(url.pathname, '/api/admin/communication');
    return Response.json(body ? await communicationPost({ db, email, role: 'coach', body }) : await communicationGet(db, email, 'coach', url));
  } catch (error) {
    if (error instanceof CommunicationError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
test.after(async () => { mock.restoreAll(); getSessionStore().close(); await rm(dataDir, { recursive: true, force: true }); });

/** Coach OS as a page or the command reaches it. */
async function coachOs(input: URL | string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), origin);
  const request = new Request(url, { method: init.method, body: init.body, headers: { ...init.headers as Record<string, string>, ...(init.body ? { Origin: origin } : {}) } });
  const route = { '/api/client-communication': communicationApi, '/api/client-communication/drafts': draftsApi }[url.pathname];
  if (!route) return proxyCommunicationAttachment(request, { kind: url.pathname.endsWith('/videos') ? 'videos' : 'images' });
  return await (request.method === 'POST' ? route.POST : route.GET)({ request, url } as never);
}

/** A browser with the client's Messages open. `offline` drops requests; `deaf` loses the answers to them; `sent` runs once Coach OS has a write. */
async function browser(email: string) {
  const network = { offline: false, deaf: false, sent: () => undefined as void };
  const send = (async (input: string, init?: RequestInit) => {
    if (network.offline) throw new TypeError('offline');
    const response = await coachOs(input, init);
    if (init?.method === 'POST') network.sent();
    if (network.deaf) throw new TypeError('connection lost');
    return response;
  }) as typeof fetch;
  const drafts = new ReplyDrafts(email, send);
  await drafts.refresh();
  /** As the composer sends: from the saved draft, naming it. */
  const reply = async (draft: ReplyDraft, conversationId: string) => {
    const sent = await draft.beginSend();
    try {
      const response = await send(`/api/client-communication?${new URLSearchParams({ email, ...draftQuery(sent) })}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'send', conversationId, body: sent.content.body, notify: false, messageId: sent.messageId }),
      });
      if (!response.ok) throw Object.assign(new Error((await response.json()).error), { status: response.status });
      draft.finishSend(sent);
      return 'sent';
    } catch (error) { return await draft.failSend(sent, error) ? 'stored' : (error as Error).message; }
  };
  return { drafts, network, send, reply };
}

async function client() {
  const email = `drafts-${uuid()}@example.com`;
  sqlite.prepare("INSERT INTO clients (email, name) VALUES (?, 'Client')").run(email);
  const { message } = await communicationPost({ db, email, role: 'client', body: { action: 'send', messageId: uuid(), body: 'How is my depth?' } }) as { message: { conversation_id: string } };
  const conversationId = message.conversation_id;
  const replies = () => sqlite.prepare("SELECT m.body FROM client_messages m JOIN client_conversations c ON c.id = m.conversation_id WHERE c.client_email = ? AND m.sender = 'coach' ORDER BY m.created_at").all(email).map(row => (row as { body: string }).body);
  return { email, conversationId, key: conversationDraftKey(conversationId), replies, stored: () => getSessionStore().replyDrafts.list(email) };
}
const picture = () => new Blob([crypto.getRandomValues(new Uint8Array(64))], { type: 'image/png' });

test('a reply started in one browser is finished in another, stills and marks included', async () => {
  const c = await client();
  const first = await browser(c.email);
  const [still, left, right] = [picture(), picture(), picture()];
  const angle = { tool: 'angle' as const, colour: '#ff3b30', points: [{ x: 1, y: 2 }, { x: 3.5, y: 4 }, { x: 5, y: 6 }] };
  const frames = [
    { timeMs: 400, width: 90, height: 160, shapes: [angle], image: first.drafts.keepPicture(still), compare: null },
    { timeMs: 900, width: 182, height: 160, shapes: [], image: null, compare: { layout: 'side' as const, panels: [
      { timeMs: 900, label: 'Still at 0:00.9', width: 90, height: 160, image: first.drafts.keepPicture(left) }, { timeMs: null, label: 'Squat demo', width: 90, height: 160, image: first.drafts.keepPicture(right) },
    ] } },
  ];
  const draft = first.drafts.draft(c.key, { conversationId: c.conversationId, title: 'Squat' });
  draft.change({ body: 'Watch the knee.', notify: true, frames });
  await draft.flush();
  assert.equal(draft.view().save, 'saved');

  const second = await browser(c.email);
  const [found] = second.drafts.list();
  assert.deepEqual([found!.key, found!.title, found!.content], [c.key, 'Squat', { ...EMPTY_DRAFT, body: 'Watch the knee.', notify: true, frames }]);
  for (const [id, blob] of [[frames[0]!.image!, still], [frames[1]!.compare!.panels[1]!.image, right]] as const) {
    assert.deepEqual(await (await second.drafts.picture(c.key, id)).bytes(), await blob.bytes());
  }
  const there = second.drafts.draft(c.key);
  there.change({ body: 'Watch the left knee.', frames: [frames[0]!] });
  await there.flush();
  assert.equal(getSessionStore().replyDrafts.picture(c.email, c.key, frames[1]!.compare!.panels[0]!.image), null, 'a removed still takes its pictures along');
  assert.equal(await second.reply(there, c.conversationId), 'sent');
  assert.deepEqual([c.replies(), c.stored()], [['Watch the left knee.'], []]);

  await first.drafts.refresh();
  assert.deepEqual(first.drafts.list(), []);
});

test('an overlay is the same in another browser, and a tab from before overlays cannot open it wrongly', async () => {
  const c = await client();
  const first = await browser(c.email);
  const [bottom, top] = [picture(), picture()];
  const panels = [
    { timeMs: 83, label: 'Still at 0:00.08', width: 90, height: 160, image: first.drafts.keepPicture(bottom), tag: 'Rep 1', tint: true },
    { timeMs: 1016, label: 'Still at 0:01.01', width: 160, height: 90, image: first.drafts.keepPicture(top), tag: '', tint: false, top: { x: -4.5, y: 3, scale: 1.25, flip: true, opacity: 0.35 } },
  ];
  const mark = { tool: 'line' as const, colour: '#ff3b30', from: { x: 1, y: 2 }, to: { x: 30, y: 40 } };
  const overlaid = { timeMs: 83, width: 90, height: 160, shapes: [mark, { ...mark, panel: 1 as const }, { ...mark, panel: 0 as const }], image: null, compare: null, overlay: panels };
  // Another layout keeps what was set for the next overlay.
  const apart = { timeMs: 83, width: 90, height: 160, shapes: [], image: null, compare: { layout: 'side' as const, panels } };
  const draft = first.drafts.draft(c.key, { conversationId: c.conversationId, title: 'Squat' });
  draft.change({ frames: [overlaid, apart] });
  await draft.flush();
  assert.equal(draft.view().save, 'saved');

  const second = await browser(c.email);
  assert.deepEqual(second.drafts.list()[0]!.content.frames, [overlaid, apart]);
  assert.deepEqual(await (await second.drafts.picture(c.key, panels[1]!.image)).bytes(), await top.bytes());
  // The older tab asks for the still's one picture, is told there is none, and so leaves the draft alone.
  assert.equal((await coachOs(`/api/client-communication/drafts?${new URLSearchParams({ email: c.email, key: c.key, picture: 'null' })}`)).status, 404);
  // A still is one thing: never an overlay and a pair at once.
  draft.change({ frames: [{ ...overlaid, compare: apart.compare }] });
  await draft.flush();
  assert.match(draft.view().error!, /Invalid draft/);
});

test('a path is the same in another browser, and a tab from before paths cannot open it or change it', async () => {
  const c = await client();
  const first = await browser(c.email);
  const still = picture();
  const image = first.drafts.keepPicture(still);
  const travelled = { tool: 'path' as const, colour: '#ff3b30', points: [{ x: 1.5, y: 200, timeMs: 17 }, { x: 12, y: 150.5, timeMs: 117 }], drift: true };
  const frame = { timeMs: 17, width: 90, height: 160 };
  const kept = { ...frame, shapes: [travelled], ...keepStill([travelled], { image, compare: null }) };
  const draft = first.drafts.draft(c.key, { conversationId: c.conversationId, title: 'Squat' });
  draft.change({ frames: [kept] });
  await draft.flush();
  assert.equal(draft.view().save, 'saved');

  const second = await browser(c.email);
  const [found] = second.drafts.list()[0]!.content.frames;
  assert.deepEqual([found, keptStill(found!)], [kept, { image, compare: null }]);
  assert.deepEqual(await (await second.drafts.picture(c.key, image)).bytes(), await still.bytes());
  // The older tab looks for the still where it always was, and there is none, so it neither shows, saves nor sends it.
  assert.deepEqual([found!.image, found!.compare], [null, null]);
  // Kept where an older tab would open it, a path is refused.
  draft.change({ frames: [{ ...frame, shapes: [travelled], image, compare: null }] });
  await draft.flush();
  assert.match(draft.view().error!, /Invalid draft/);
  // Without the path, the still is back where every tab finds it.
  draft.change({ frames: [{ ...frame, shapes: [], ...keepStill([], { image, compare: null }) }] });
  await draft.flush();
  assert.deepEqual(c.stored()[0]!.content.frames, [{ ...frame, shapes: [], image, compare: null }]);
});

test('two tabs editing at once: the later save is refused, and both texts survive until the coach picks', async () => {
  const c = await client();
  const [one, two] = [await browser(c.email), await browser(c.email)];
  const [mine, theirs] = [one, two].map(tab => tab!.drafts.draft(c.key, { conversationId: c.conversationId, title: '' })) as [ReplyDraft, ReplyDraft];
  theirs.change({ body: 'From tab two' }); await theirs.flush();
  mine.change({ body: 'From tab one' }); await mine.flush();
  assert.equal(mine.view().save, 'conflict');
  assert.equal(mine.view().other?.draft?.content.body, 'From tab two');
  assert.equal(mine.content.body, 'From tab one');
  await assert.rejects(mine.beginSend(), /Choose which one to keep/);
  assert.equal(c.stored()[0]!.content.body, 'From tab two');

  mine.resolve('mine'); await mine.flush();
  assert.equal(c.stored()[0]!.content.body, 'From tab one');
  // The other tab has nothing unsaved, so it takes the newer one; a send from before that is refused.
  const stale = await theirs.beginSend(); theirs.release();
  assert.equal((await coachOs(`/api/client-communication?${new URLSearchParams({ email: c.email, ...draftQuery(stale) })}`, {
    method: 'POST', body: JSON.stringify({ action: 'send', conversationId: c.conversationId, body: stale.content.body, messageId: stale.messageId }),
  })).status, 409);
  await two.drafts.refresh();
  assert.equal(theirs.content.body, 'From tab one');
  assert.deepEqual(c.replies(), []);

  // A mark being dragged is not replaced under the coach's hand: its save finds the other one.
  mine.change({ body: 'From tab one, meanwhile' }); await mine.flush();
  theirs.inHand = () => true;
  await two.drafts.refresh();
  assert.equal(theirs.content.body, 'From tab one');
  theirs.inHand = null;
  theirs.change({ body: 'From tab two, dragged' }); await theirs.flush();
  assert.equal(theirs.view().save, 'conflict');
  theirs.resolve('theirs');
  mine.change({ body: 'From tab one' }); await mine.flush();
  await two.drafts.refresh();

  // Refused, but only the connection failing is seen: what went was not this tab's version.
  const behind = await theirs.beginSend(); theirs.release();
  mine.change({ body: 'From tab one, better' }); await mine.flush();
  const went = await mine.beginSend();
  getSessionStore().replyDrafts.sent(c.email, went.messageId, went.revision);
  assert.equal(await theirs.failSend(behind, new TypeError('connection lost')), false);
  mine.finishSend(went);
  mine.change({ body: 'From tab one' }); await mine.flush();
  await two.drafts.refresh();

  // One tab sends while the other is still typing.
  theirs.change({ body: 'From tab one, and more' });
  assert.equal(await one.reply(mine, c.conversationId), 'sent');
  await theirs.flush();
  await two.drafts.refresh();
  assert.deepEqual([theirs.view().other, theirs.content.body], [{ draft: null, closed: 'sent' }, 'From tab one, and more']);
  assert.deepEqual(c.stored(), []);
});

test('a connection lost while saving keeps the text, says so, and never conflicts with itself', async () => {
  const c = await client();
  const tab = await browser(c.email);
  const draft = tab.drafts.draft(c.key, { conversationId: c.conversationId, title: '' });
  tab.network.offline = true;
  draft.change({ body: 'Typed offline' }); await draft.flush();
  assert.deepEqual([draft.view().save, draft.content.body, tab.drafts.unsaved], ['retry', 'Typed offline', true]);
  await assert.rejects(draft.beginSend(), /nothing was sent/);
  tab.network.offline = false;
  await draft.flush();
  assert.deepEqual([draft.view().save, c.stored()[0]!.content.body], ['saved', 'Typed offline']);

  // Stored, but the answer never came: the next save goes over it.
  tab.network.deaf = true;
  draft.change({ body: 'Stored unheard' }); await draft.flush();
  assert.equal(draft.view().save, 'retry');
  tab.network.deaf = false;
  draft.change({ body: 'And typed on' }); await draft.flush();
  assert.deepEqual([draft.view().save, c.stored()[0]!.content.body], ['saved', 'And typed on']);

  // The same, but Coach went back to what was last known to be saved.
  tab.network.deaf = true;
  draft.change({ body: 'Changed my mind' }); await draft.flush();
  tab.network.deaf = false;
  draft.change({ body: 'And typed on' }); await draft.flush();
  await tab.drafts.refresh();
  assert.deepEqual([draft.content.body, c.stored()[0]!.content.body], ['And typed on', 'And typed on']);
});

test('a send whose answer is lost stores the reply once, and an edit after it never replaces what went', async () => {
  const c = await client();
  const tab = await browser(c.email);
  const draft = tab.drafts.draft(c.key, { conversationId: c.conversationId, title: '' });
  draft.change({ body: 'Only once' });
  await draft.flush();
  tab.network.deaf = true;
  assert.equal(await tab.reply(draft, c.conversationId), 'connection lost');
  assert.equal(draft.content.body, 'Only once');
  tab.network.deaf = false;
  assert.equal(await tab.reply(draft, c.conversationId), 'sent');
  assert.deepEqual([c.replies(), draft.content.body, c.stored()], [['Only once'], '', []]);

  // What is typed while that send is out is the next reply, not a conflict.
  draft.change({ body: 'Heard late' }); await draft.flush();
  const late = await draft.beginSend();
  draft.change({ body: 'The next reply' });
  await communicationPost({ db, email: c.email, role: 'coach', body: { action: 'send', conversationId: c.conversationId, body: 'Heard late', notify: false, messageId: late.messageId } });
  getSessionStore().replyDrafts.sent(c.email, late.messageId, late.revision);
  assert.equal(await draft.failSend(late, new TypeError('connection lost')), true);
  await draft.flush();
  assert.deepEqual([draft.view().save, c.stored().map(row => row.content.body)], ['saved', ['The next reply']]);
  assert.equal(await draft.discard(), null);

  // The same, but another browser has already started the next one.
  draft.change({ body: 'Third' }); await draft.flush();
  const third = await draft.beginSend();
  getSessionStore().replyDrafts.sent(c.email, third.messageId, third.revision);
  const elsewhere = await browser(c.email);
  const next = elsewhere.drafts.draft(c.key, { conversationId: c.conversationId, title: '' });
  next.change({ body: 'Written elsewhere' }); await next.flush();
  assert.equal(await draft.failSend(third, new TypeError('connection lost')), true);
  assert.deepEqual([draft.content.body, draft.view().save], ['Written elsewhere', 'saved']);

  // A send that failed for good says nothing about a later one from another browser.
  tab.network.offline = true;
  const failed = await draft.beginSend();
  assert.equal(await draft.failSend(failed, new TypeError('offline')), false);
  tab.network.offline = false;
  await elsewhere.drafts.refresh();
  assert.equal(await elsewhere.reply(next, c.conversationId), 'sent');
  draft.change({ body: 'Written elsewhere, edited' }); await draft.flush();
  assert.deepEqual(draft.view().other, { draft: null, closed: 'sent' });
  draft.resolve('theirs');

  // Coach OS lost the Worker's answer, so the draft is still there when it is edited and sent again.
  draft.change({ body: 'Second reply' }); await draft.flush();
  worker.deaf = true;
  assert.notEqual(await tab.reply(draft, c.conversationId), 'sent');
  worker.deaf = false;
  draft.change({ body: 'Second reply, edited' });
  assert.match(await tab.reply(draft, c.conversationId), /earlier version of this reply was already sent/);
  assert.equal(draft.content.body, 'Second reply, edited');
  assert.deepEqual(c.replies(), ['Only once', 'Heard late', 'Written elsewhere', 'Second reply']);
});

test('a mark-up keeps its stills until this browser holds the uploads', async () => {
  const c = await client();
  const tab = await browser(c.email);
  const draft = tab.drafts.draft(`live:${uuid()}`, { conversationId: null, title: 'live session' });
  draft.change({ frames: [{ timeMs: 1, width: 9, height: 16, shapes: [], image: tab.drafts.keepPicture(picture()), compare: null }] });
  let sent = await draft.beginSend();
  const start = async (body = '') => (await tab.send(`/api/client-communication/images?${new URLSearchParams({ email: c.email, ...draftQuery(sent, true) })}`, {
    method: 'POST', body: JSON.stringify({ messageId: sent.messageId, body, notify: false, images: [{ contentType: 'image/jpeg', sizeBytes: 10, width: 9, height: 16 }] }),
  })).json();
  tab.network.deaf = true;
  await assert.rejects(start());
  assert.equal(c.stored().length, 1);
  tab.network.deaf = false;
  const started = await start();
  assert.equal(started.uploads?.length, 1, JSON.stringify(started));
  await tab.drafts.confirmSent(sent);
  draft.finishSend(sent);
  assert.deepEqual([c.stored(), c.replies().length], [[], 1]);

  // Edited after an answer that never came: the Worker still has the first version, so the edit stays as a draft.
  draft.change({ body: 'First version' });
  sent = await draft.beginSend();
  tab.network.deaf = true;
  await assert.rejects(start('First version'));
  tab.network.deaf = false;
  assert.equal(await draft.failSend(sent, new TypeError('connection lost')), false);
  draft.change({ body: 'Edited' });
  sent = await draft.beginSend();
  assert.match((await start('Edited')).error, /earlier version of this reply was already sent/);
  await draft.failSend(sent, { status: 409 });
  assert.deepEqual([c.stored().map(row => row.content.body), draft.content.body, c.replies().at(-1)], [['Edited'], 'Edited', 'First version']);
  assert.notEqual(c.stored()[0]!.messageId, sent.messageId);
});

test('stills changed after their reply was stored go as another reply, and one that ran out of time can be sent again', async () => {
  const c = await client();
  const tab = await browser(c.email);
  const draft = tab.drafts.draft(`live:${uuid()}`, { conversationId: null, title: 'live session' });
  const frame = { timeMs: 1, width: 9, height: 16, shapes: [], image: tab.drafts.keepPicture(picture()), compare: null };
  draft.change({ body: 'Knees', notify: true, frames: [frame] });
  const start = async () => {
    const sent = await draft.beginSend();
    const response = await tab.send(`/api/client-communication/images?${new URLSearchParams({ email: c.email, ...draftQuery(sent, true) })}`, {
      method: 'POST', body: JSON.stringify({ messageId: sent.messageId, body: 'Knees', notify: sent.content.notify, images: [{ contentType: 'image/jpeg', sizeBytes: 10, width: 9, height: 16 }] }),
    });
    await draft.failSend(sent, response);
    return { status: response.status, error: (await response.json()).error as string | undefined, messageId: sent.messageId };
  };
  // Stored, but the browser never says it holds the uploads. Only a drawing changes.
  const first = await start();
  assert.deepEqual([first.status, (await start()).status], [200, 200]);
  draft.change({ frames: [{ ...frame, shapes: [{ tool: 'line', colour: '#ff3b30', from: { x: 1, y: 1 }, to: { x: 5, y: 5 } }] }] });
  assert.match((await start()).error!, /earlier version/);
  assert.equal(draft.content.frames[0]!.shapes.length, 1);

  // The Worker stored it, Coach OS never heard, and the email choice changes. Unchanged, it is the same reply.
  worker.deaf = true;
  assert.equal((await start()).status, 502);
  worker.deaf = false;
  draft.change({ notify: false });
  assert.match((await start()).error!, /earlier version/);
  worker.deaf = true;
  const unheard = await start();
  worker.deaf = false;
  assert.deepEqual(await start(), { ...unheard, status: 200, error: undefined });

  sqlite.prepare('UPDATE client_message_images SET upload_expires_at = 0 WHERE message_id = ?').run(unheard.messageId);
  assert.match((await start()).error!, /ran out of time/);
  assert.deepEqual([draft.content.frames.length, draft.view().save], [1, 'saved']);
  const last = await start();
  assert.equal(last.status, 200);

  // The draft is gone once the uploads are held. A tab that still shows an older drawing cannot send it into them.
  const sent = await draft.beginSend();
  await tab.drafts.confirmSent(sent);
  draft.finishSend(sent);
  const replay = (revision: number) => coachOs(`/api/client-communication/images?${new URLSearchParams({ email: c.email, ...draftQuery({ ...sent, revision }, true) })}`, {
    method: 'POST', body: JSON.stringify({ messageId: sent.messageId, body: 'Knees', notify: false, images: [{ contentType: 'image/jpeg', sizeBytes: 10, width: 9, height: 16 }] }),
  });
  assert.deepEqual([(await replay(sent.revision)).status, (await replay(sent.revision - 1)).status], [200, 409]);
});

test('images or a video whose first try was stored unheard never go again as something else', async () => {
  const c = await client();
  const [one, two] = [await browser(c.email), await browser(c.email)];
  const draft = one.drafts.draft(c.key, { conversationId: c.conversationId, title: '' });
  /** As the composer tries: the first try settles the identity. `lost` loses the answer on its way to the browser. */
  const start = async (messageId: string | null, extra: Record<string, unknown> = {}, lost = false) => {
    let sent = await draft.beginSend();
    if (messageId) sent = await draft.sendAs(sent, messageId);
    const id = sent.messageId;
    const response = await one.send(`/api/client-communication/${extra.durationSeconds ? 'videos' : 'images'}?${new URLSearchParams({ email: c.email, ...draftQuery(sent) })}`, {
      method: 'POST', body: JSON.stringify({ messageId: id, conversationId: c.conversationId, body: sent.content.body, notify: false, ...(extra.durationSeconds ? { sizeBytes: 1000 } : { images: [{ contentType: 'image/jpeg', sizeBytes: 10, width: 9, height: 16 }] }), ...extra }),
    });
    let went = false;
    if (response.ok && !lost) draft.finishSend(sent); else went = await draft.failSend(sent, lost ? new TypeError('connection lost') : response);
    return { id, went, status: response.status, error: (await response.json()).error as string | undefined };
  };
  const unheard = async (extra?: Record<string, unknown>) => { worker.deaf = true; const { id } = await start(null, extra); worker.deaf = false; return id; };

  // The note is deleted, and its draft with it.
  draft.change({ body: 'Not this' }); await draft.flush();
  const cleared = await unheard();
  draft.change({ body: '' }); await draft.flush();
  assert.deepEqual(c.stored(), []);
  assert.match((await start(cleared)).error!, /earlier version/);

  // The note is written after a try without one.
  const bare = await unheard();
  draft.change({ body: 'Added later' }); await draft.flush();
  assert.match((await start(bare)).error!, /earlier version/);
  assert.equal(draft.content.body, 'Added later');

  // Another take under the same words. The same take only finishes.
  const take = await unheard({ durationSeconds: 5 });
  assert.match((await start(take, { durationSeconds: 8 })).error!, /earlier version/);
  const last = await unheard({ durationSeconds: 8 });
  assert.equal((await start(last, { durationSeconds: 8 })).status, 200);
  assert.deepEqual(c.replies(), ['Not this', '', 'Added later', 'Added later']);

  // Asking whether a clip went does not take in what another browser wrote meanwhile, so that is not sent unseen.
  draft.change({ body: 'Seen here' }); await draft.flush();
  await two.drafts.refresh();
  const other = two.drafts.draft(c.key);
  other.change({ body: 'Not seen here' }); await other.flush();
  assert.deepEqual([await one.drafts.wentAlready(last), await one.drafts.wentAlready(c.stored()[0]!.messageId)], [true, false]);
  assert.equal((await start(null, { durationSeconds: 3 })).status, 409);
  assert.equal(c.replies().length, 4);

  // An image tried without text never arrived. Its note, written since, is sent by another browser, so the retry does not send it again.
  const alone = (await draft.beginSend()).messageId; draft.release();
  draft.change({ body: 'Goes once' }); await draft.flush();
  await two.drafts.refresh();
  assert.equal(await two.reply(other, c.conversationId), 'sent');
  // That answer is lost too, and all this browser learns is that the draft went. Its next try still adds nothing.
  assert.deepEqual([(await start(alone, {}, true)), c.replies().slice(4), draft.content.body].flat(), [{ id: alone, went: true, status: 409, error: EARLIER }, 'Goes once', '']);
  assert.equal((await start(alone)).error, EARLIER);
  assert.equal(c.replies().length, 5);

  // The image arrives with its note, but Coach OS never hears. Another browser cannot send the note again by itself.
  const both = (await draft.beginSend()).messageId; draft.release();
  draft.change({ body: 'With the image' }); await draft.flush();
  worker.deaf = true; await start(both); worker.deaf = false;
  await two.drafts.refresh();
  assert.equal(await two.reply(other, c.conversationId), EARLIER);
  assert.equal(await other.discard(), null);

  // The same when the note was deleted and written again, which gives the draft another identity until the next try.
  await one.drafts.refresh();
  draft.change({ body: 'First' }); await draft.flush();
  draft.change({ body: 'First words' }); await draft.flush();
  await two.drafts.refresh();
  const first = c.stored()[0]!.messageId;
  draft.change({ body: '' }); await draft.flush();
  draft.change({ body: 'Other words' }); await draft.flush();
  assert.notEqual(c.stored()[0]!.messageId, first);
  worker.deaf = true; assert.equal((await start(first)).id, first); worker.deaf = false;
  assert.equal(c.stored()[0]!.messageId, first);
  // A tab from before that knows the identity, but not this revision of it.
  other.change({ body: 'First words, edited' }); await other.flush();
  assert.equal(other.view().other?.draft?.content.body, 'Other words');
  other.resolve('theirs');
  assert.equal(await two.reply(other, c.conversationId), EARLIER);
  assert.equal(await other.discard(), null);
  await one.drafts.refresh();
  assert.deepEqual(c.replies().slice(5), ['With the image', 'Other words']);

  // Two photos of one size and shape are still two photos.
  draft.change({ body: 'A photo' }); await draft.flush();
  const photo = await unheard();
  assert.match((await start(photo, { images: [{ contentType: 'image/jpeg', sizeBytes: 11, width: 9, height: 16 }] })).error!, /earlier version/);
});

test('a voice-over without text gets a new identity once its first take is stored', async () => {
  const c = await client();
  const tab = await browser(c.email);
  const draft = tab.drafts.draft(`video:${uuid()}`, { conversationId: c.conversationId, title: 'Squat' });
  const start = async (durationSeconds: number) => {
    const sent = await draft.beginSend();
    const response = await tab.send(`/api/client-communication/videos?${new URLSearchParams({ email: c.email, ...draftQuery(sent, true) })}`, {
      method: 'POST', body: JSON.stringify({ messageId: sent.messageId, conversationId: c.conversationId, body: '', notify: false, sizeBytes: 1000, durationSeconds }),
    });
    if (response.ok) draft.finishSend(sent); else await draft.failSend(sent, response);
    return response.status;
  };
  worker.deaf = true;
  assert.equal(await start(5), 502);
  worker.deaf = false;
  assert.deepEqual([await start(8), await start(8), c.replies().length], [409, 200, 2]);
});

test('a voice-over goes once under its draft, never from a stale tab, and leaves the stills as another reply', async () => {
  const c = await client();
  const [one, two] = [await browser(c.email), await browser(c.email)];
  const key = `live:${uuid()}`;
  const draft = one.drafts.draft(key, { conversationId: c.conversationId, title: 'Squat' });
  draft.change({ body: 'Listen', frames: [{ timeMs: 1, width: 9, height: 16, shapes: [], image: one.drafts.keepPicture(picture()), compare: null }] });
  await draft.flush();
  await two.drafts.refresh();
  const stale = two.drafts.draft(key);
  draft.change({ body: 'Listen to this' }); await draft.flush();
  const start = async (tab: typeof one, from: ReplyDraft, durationSeconds = 5) => {
    const sent = await from.beginSend();
    const response = await tab.send(`/api/client-communication/videos?${new URLSearchParams({ email: c.email, ...draftQuery(sent, true) })}`, {
      method: 'POST', body: JSON.stringify({ messageId: sent.messageId, conversationId: c.conversationId, body: sent.content.body, notify: false, sizeBytes: 1000, durationSeconds }),
    });
    return { sent, status: response.status };
  };
  const refused = await start(two, stale);
  assert.equal(refused.status, 409);
  await stale.failSend(refused.sent, refused);
  assert.deepEqual([stale.content.body, c.replies()], ['Listen to this', []]);

  const { sent, status } = await start(one, draft);
  assert.equal(status, 200);
  await one.drafts.confirmSent(sent, true);
  await draft.finishPart(sent); await draft.flush();
  const [rest] = c.stored();
  assert.deepEqual([c.replies(), rest!.content.body, rest!.content.frames.length, draft.view().save], [['Listen to this'], '', 1, 'saved']);
  assert.notEqual(rest!.messageId, sent.messageId);

  // Another browser writes the next note while a second voice-over goes.
  draft.change({ body: 'Once more' }); await draft.flush();
  await two.drafts.refresh();
  const again = await start(one, draft);
  stale.change({ body: 'For the stills' }); await stale.flush();
  await one.drafts.confirmSent(again.sent, true);
  await draft.finishPart(again.sent); await draft.flush();
  assert.deepEqual([c.stored()[0]!.content.body, draft.content.body], ['For the stills', 'For the stills']);
});

test('discard deletes the draft everywhere, but not a newer one', async () => {
  const c = await client();
  const [one, two] = [await browser(c.email), await browser(c.email)];
  const draft = one.drafts.draft(c.key, { conversationId: c.conversationId, title: '' });
  draft.change({ body: 'First thought' }); await draft.flush();
  await two.drafts.refresh();
  const other = two.drafts.draft(c.key);
  draft.change({ body: 'Better thought' }); await draft.flush();
  assert.match((await other.discard())!, /not discarded/);
  assert.deepEqual([other.content.body, c.stored().length], ['Better thought', 1]);

  assert.equal(await other.discard(), null);
  assert.deepEqual([other.content.body, c.stored()], ['', []]);
  // What the first tab still shows cannot be sent or bring it back.
  assert.match(await one.reply(draft, c.conversationId), /nothing was sent/);
  assert.deepEqual([draft.content.body, c.replies(), c.stored()], ['', [], []]);

  // Asked for while a save is out: what is typed next is not part of it.
  draft.change({ body: 'Never mind' });
  one.network.sent = () => { one.network.sent = () => undefined; draft.change({ body: 'Typed after' }); };
  void draft.flush();
  assert.equal(await draft.discard(), null);
  await draft.flush();
  assert.deepEqual([draft.content.body, c.stored().map(row => row.content.body)], ['Typed after', ['Typed after']]);

  // A failed save goes with the draft it was for.
  one.network.offline = true;
  draft.change({ body: 'Typed after, offline' }); await draft.flush();
  assert.equal(draft.view().save, 'retry');
  one.network.offline = false;
  assert.equal(await draft.discard(), null);
  assert.equal(draft.view().error, null);
  draft.change({ body: 'Typed after' }); await draft.flush();

  // Gone already, from the other browser, while a save was out.
  await two.drafts.refresh();
  one.network.sent = () => { one.network.sent = () => undefined; draft.change({ body: 'Typed after that' }); };
  assert.equal(await other.discard(), null);
  draft.change({ body: 'Never mind again' });
  void draft.flush();
  assert.equal(await draft.discard(), null);
  await draft.flush();
  assert.deepEqual([draft.view().save, c.stored().map(row => row.content.body)], ['saved', ['Typed after that']]);

  // An old browser copy beside a different draft: only the old copy goes.
  let removed = false;
  await two.drafts.refresh();
  other.bring({ ...EMPTY_DRAFT, body: 'From the old browser' }, uuid(), () => { removed = true; });
  assert.equal(other.view().save, 'conflict');
  assert.match((await other.discard())!, /not discarded/);
  assert.deepEqual([removed, other.content.body, c.stored().map(row => row.content.body)], [true, 'Typed after that', ['Typed after that']]);
});

test('an agent can start and update a draft, never over the coach, and never send', async () => {
  const c = await client();
  const deps = { fetch: coachOs as typeof fetch, connection: { target: origin, origin } };
  const ref = { email: c.email, conversationId: c.conversationId };
  await writeDraft(deps, ref, { text: 'Not kept' }, { dryRun: true });
  assert.deepEqual(c.stored(), []);
  await assert.rejects(writeDraft(deps, { email: c.email, conversationId: 'someone-else' }, { text: 'Hi' }), /not found/i);
  assert.equal((await writeDraft(deps, ref, { text: 'Nice depth', notify: false })).draft.revision, 1);
  await assert.rejects(writeDraft(deps, ref, { text: 'Again' }), /already there/);
  // Another agent put a new draft in its place, also at revision 1.
  const seen = (await listDrafts(deps, c.email)).drafts[0]!.saveId;
  await clearDraft(deps, ref);
  const { draft: replacement } = await writeDraft(deps, ref, { text: 'Another', notify: false });
  await assert.rejects(writeDraft(deps, ref, { text: 'Over it' }, { replaces: seen }), /already there/);
  await writeDraft(deps, ref, { text: 'Nice depth today' }, { replaces: replacement.saveId });
  assert.deepEqual((await listDrafts(deps, c.email)).drafts.map(({ writtenBy, content }) => [writtenBy, content.body, content.notify]), [['agent', 'Nice depth today', false]]);

  const tab = await browser(c.email);
  const draft = tab.drafts.draft(c.key);
  assert.equal(draft.view().writtenBy, 'agent');
  draft.change({ body: 'Nice depth today!' }); await draft.flush();
  assert.deepEqual([draft.view().writtenBy, c.stored()[0]!.writtenBy], ['coach', 'coach']);
  await assert.rejects(writeDraft(deps, ref, { text: 'Mine' }, { replaces: c.stored()[0]!.saveId }), /coach has written/);
  await assert.rejects(clearDraft(deps, ref), /coach has written/);
  assert.deepEqual(c.replies(), []);
});

test('Waiting on you counts each unsent reply, and links to where it is finished', () => {
  const who = { email: 'A@example.com', name: 'Avery', status: 'active', week: [], programme: { kind: 'ahead', through: '2027-01-01' }, draft: null, sessions: { toReview: 0, processing: 0, failed: 0 } } as TodayClient;
  const reply = { clientEmail: 'a@example.com', conversationId: 'c1', title: 'Squat', writtenBy: 'coach' as const, updatedAt: 0 };
  const queue = buildQueue([who], [], 0, [], '2026-10-01', [
    { ...reply, key: 'conversation:c1' }, { ...reply, key: 'video:v1', writtenBy: 'agent' }, { ...reply, key: 'live:s1', conversationId: null }, { ...reply, key: 'new', clientEmail: 'archived@example.com' },
  ]);
  assert.deepEqual(queue.map(item => [item.kind, item.href]), [
    ['reply-draft', '/builder/A%40example.com?view=messages&conversation=c1'], ['reply-draft', '/builder/A%40example.com?view=messages&conversation=c1&message=v1'], ['reply-draft', '/builder/A%40example.com'],
  ]);
  assert.match(queue[1]!.what, /by an agent/);
});

test('erasing a client removes their drafts and stills, and an open page cannot bring them back', async () => {
  const [c, kept] = [await client(), await client()];
  const [tab, other] = [await browser(c.email), await browser(kept.email)];
  const draft = tab.drafts.draft(c.key, { conversationId: c.conversationId, title: '' });
  draft.change({ body: 'Private', frames: [{ timeMs: 1, width: 9, height: 16, shapes: [], image: tab.drafts.keepPicture(picture()), compare: null }] });
  await draft.flush();
  getSessionStore().replyDrafts.attempt(c.email, uuid(), { conversationId: c.conversationId, hash: 'tried' });
  const theirs = other.drafts.draft(kept.key, { conversationId: kept.conversationId, title: '' });
  theirs.change({ body: 'Kept' }); await theirs.flush();

  const places = eraseLocalClient({ email: c.email, execute: true, coachDbPath: join(dataDir, 'none.db'), sessionDataDir: dataDir, clientFilesDir: join(dataDir, 'none'), followUpsDir: join(dataDir, 'none') }).map(item => item.place);
  for (const table of ['reply_drafts', 'reply_draft_pictures', 'reply_attempts']) assert.ok(places.includes(`sessions.sqlite ${table}`), table);
  sqlite.prepare('DELETE FROM client_messages WHERE conversation_id = ?').run(c.conversationId);
  sqlite.prepare('DELETE FROM client_conversations WHERE client_email = ?').run(c.email);
  sqlite.prepare('DELETE FROM clients WHERE email = ?').run(c.email);
  draft.change({ body: 'Private, edited' }); await draft.flush();
  draft.resolve('mine'); await draft.flush();
  assert.deepEqual(c.stored(), []);
  await draft.discard();
  await tab.drafts.confirmSent({ messageId: uuid(), revision: 1, content: EMPTY_DRAFT });
  getSessionStore().replyDrafts.sent(c.email, uuid(), 1);
  assert.deepEqual(getSessionStore().replyDrafts.outcomes(c.email), {});
  assert.equal(kept.stored()[0]!.content.body, 'Kept');
});

test('a write from another site is refused', async () => {
  const c = await client();
  const url = new URL(`/api/client-communication/drafts?email=${c.email}`, origin);
  const request = new Request(url, { method: 'POST', headers: { Origin: 'https://elsewhere.example.test', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal((await draftsApi.POST({ request, url } as never) as Response).status, 403);
});
