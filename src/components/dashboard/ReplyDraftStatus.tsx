import { useEffect, useSyncExternalStore } from 'react';
import { draftIsEmpty, replyDrafts, type ReplyDraft, type ReplyDraftContent, type ReplyDrafts } from '../../lib/replyDrafts';

const never = () => () => undefined;
const zero = () => 0;

/** A client's unsent replies in Coach OS (issue #79), read as this opens. Null without an email, as in the client's own app. */
export function useReplyDrafts(email: string | null): ReplyDrafts | null {
  const drafts = email ? replyDrafts(email) : null;
  useSyncExternalStore(drafts?.subscribe ?? never, drafts?.snapshot ?? zero, zero);
  useEffect(() => { void drafts?.refresh(); }, [drafts]);
  return drafts;
}

const stillCount = (count: number) => `${count} ${count === 1 ? 'still' : 'stills'}`;
/** "Unsent mark-up on Squat: 2 stills." */
export function unsentMarkup(title: string, content: ReplyDraftContent) {
  return content.frames.length ? `Unsent mark-up on ${title}: ${stillCount(content.frames.length)}.` : `Unsent reply on ${title}.`;
}
export const draftText = (writtenBy: 'coach' | 'agent') => writtenBy === 'agent' ? 'Draft by an agent' : 'Draft';

/** Drafts that could not be saved and are no longer on screen, other than `shown`. */
export function UnsavedDrafts({ drafts, shown }: { drafts: ReplyDrafts; shown: (string | null | undefined)[] }) {
  return <>{drafts.list().filter(({ key, save }) => (save === 'retry' || save === 'conflict') && !shown.includes(key))
    .map(({ key, title }) => <div key={key}><strong>{title || 'Unsent message'}</strong><ReplyDraftStatus draft={drafts.draft(key)} /></div>)}</>;
}

/** Whether a draft is saved, who wrote it, and the choice when it also changed somewhere else. */
export default function ReplyDraftStatus({ draft }: { draft: ReplyDraft }) {
  const { content, save, error, other, writtenBy } = draft.view();
  if (other) {
    const { draft: newer, closed } = other;
    return <div role="alert" className="comm-error comm-draft-conflict">
      <p>{newer ? `${newer.writtenBy === 'agent' ? 'An agent changed this draft' : 'This draft changed in another tab or browser'}. Yours is not saved. The other one says:`
        : closed === 'sent' ? 'This reply was already sent from another tab or browser. What you have here is not saved.'
          : 'This draft was discarded in another tab or browser. What you have here is not saved.'}</p>
      {newer && <blockquote>{newer.content.body || 'No text.'}{newer.content.frames.length > 0 && ` (${stillCount(newer.content.frames.length)})`}</blockquote>}
      <button type="button" onClick={() => draft.resolve('mine')}>{newer ? 'Keep mine' : 'Keep mine as a new draft'}</button>{' '}
      <button type="button" onClick={() => draft.resolve('theirs')}>{newer ? 'Use the other one' : 'Drop mine'}</button>
    </div>;
  }
  if (error) return <div role="alert" className="comm-error">Draft not saved. {error} It is still here; keep this page open. <button type="button" onClick={() => void draft.flush()}>Try again</button></div>;
  if (draftIsEmpty(content)) return null;
  return <p className="comm-muted comm-draft-status" data-agent={writtenBy === 'agent' || undefined}>
    {writtenBy === 'agent' && <strong>Written by an agent. Check it before you send it. </strong>}
    {save === 'saved' ? 'Draft saved' : 'Saving draft…'}
  </p>;
}
