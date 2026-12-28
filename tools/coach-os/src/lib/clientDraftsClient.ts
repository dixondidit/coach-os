/**
 * The caller's side of `client:drafts` (issue #79): what an agent uses to write
 * a reply for the coach to finish. Nothing here can send one. `fetch` is passed
 * in, so tests run it against the real route handlers with no network.
 */
import { randomUUID } from 'node:crypto';
import { conversationDraftKey, EMPTY_DRAFT, markupDraftKey, type ReplyDraftFrame, type StoredReplyDraft } from '../../../../src/lib/replyDrafts';
import type { AgendaConnection } from './sessionAgendaClient';

export type DraftsDeps = { fetch: typeof fetch; connection: AgendaConnection };
/** Whose reply, and to what: a conversation, or one client video. */
export type DraftRef = { email: string } & ({ conversationId: string } | { videoMessageId: string });
/** Stills for a video's mark-up, and their pictures by id. `grabStills` makes them. */
export type DraftStills = { frames: ReplyDraftFrame[]; pictures: Map<string, Blob> };

async function request<T>(deps: DraftsDeps, query: Record<string, string>, body?: object, pictures?: Map<string, Blob>): Promise<T> {
  const url = new URL(`/api/client-communication/drafts?${new URLSearchParams(query)}`, deps.connection.target);
  const form = pictures?.size ? new FormData() : null;
  form?.set('draft', JSON.stringify(body));
  pictures?.forEach((picture, id) => form!.set(id, picture));
  const response = await deps.fetch(url, {
    ...(body ? { method: 'POST', headers: { ...(form ? {} : { 'Content-Type': 'application/json' }), Origin: deps.connection.origin }, body: form ?? JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(form ? 180_000 : 30_000), redirect: 'error',
  }).catch((error: unknown) => {
    throw new Error(`Could not reach Coach OS at ${deps.connection.target}: ${error instanceof Error ? error.message : String(error)}`);
  });
  const payload = await response.json().catch(() => null) as (T & { error?: unknown }) | null;
  if (response.ok && payload) return payload;
  throw new Error(typeof payload?.error === 'string' ? payload.error : `The drafts route answered ${response.status}`);
}

const keyOf = (ref: DraftRef) => 'conversationId' in ref ? conversationDraftKey(ref.conversationId) : markupDraftKey(ref.videoMessageId);
const current = async (deps: DraftsDeps, ref: DraftRef) => (await request<{ draft: StoredReplyDraft | null }>(deps, { email: ref.email, key: keyOf(ref) })).draft;

/** A client's unsent replies, newest first. */
export const listDrafts = (deps: DraftsDeps, email: string) => request<{ drafts: StoredReplyDraft[] }>(deps, { email });

/**
 * Writes the reply's text, email choice and stills. What is left out stays as
 * it was, and stills given replace the ones there. Refused where the coach has
 * written. An agent's own draft is replaced only when `replaces` is
 * the `saveId` that `list` shows, so two agents never write over each other unseen.
 */
export async function writeDraft(deps: DraftsDeps, ref: DraftRef, reply: { text?: string; notify?: boolean; stills?: DraftStills }, options: { replaces?: string; dryRun?: boolean } = {}) {
  const existing = await current(deps, ref);
  if (existing?.writtenBy === 'agent' && options.replaces !== existing.saveId) throw new Error('An agent\'s draft is already there. Read it with `list`, then pass its saveId as --replaces.');
  if (!existing && options.replaces) throw new Error('The draft to replace is gone. Leave out --replaces to start one.');
  const { draft } = await request<{ draft: StoredReplyDraft }>(deps, { email: ref.email }, {
    action: 'save', writtenBy: 'agent', dryRun: options.dryRun === true, key: keyOf(ref), saveId: randomUUID(),
    messageId: existing?.messageId ?? randomUUID(), revision: existing?.revision ?? 0,
    conversationId: existing?.conversationId ?? ('conversationId' in ref ? ref.conversationId : null), title: existing?.title ?? '',
    content: {
      ...(existing?.content ?? EMPTY_DRAFT), ...(reply.text === undefined ? {} : { body: reply.text }),
      ...(reply.notify === undefined ? {} : { notify: reply.notify }), ...(reply.stills ? { frames: reply.stills.frames } : {}),
    },
  }, reply.stills?.pictures);
  return { action: existing ? 'update' as const : 'create' as const, email: ref.email, draft, ...(options.dryRun ? { dryRun: true } : {}) };
}

/** Removes an agent's draft. Refused where the coach has written. */
export async function clearDraft(deps: DraftsDeps, ref: DraftRef, dryRun = false) {
  const existing = await current(deps, ref);
  if (existing) await request(deps, { email: ref.email }, { action: 'discard', writtenBy: 'agent', dryRun, key: existing.key, messageId: existing.messageId, revision: existing.revision });
  return { action: existing ? 'clear' as const : 'none' as const, email: ref.email, ...(dryRun ? { dryRun: true } : {}) };
}
