import type { ProgramDay } from './programGroups';
import { publishSessions } from './planBuilderDraft';

// Compare only the dates this publication touches, using the same normalization as the request.
export function reviewPublication(sessions: ProgramDay[], originals: ProgramDay[]) {
    const dates = new Set(sessions.map(day => day.date));
    const before = new Map(publishSessions(originals.filter(day => dates.has(day.date))).map(day => [day.date, day]));
    const after = new Map(publishSessions(sessions).map(day => [day.date, day]));
    return [...dates].sort().flatMap(date => {
        const old = before.get(date);
        const next = after.get(date);
        if (JSON.stringify(old) === JSON.stringify(next)) return [];
        return [{ date, title: next?.title || old?.title, kind: !next ? 'Removed' : old ? 'Edited' : 'Added' }];
    });
}

/**
 * What a successful Build publication may settle in the editor.
 *
 * Editing and draft saving stay available while the publish request is pending,
 * so a success can only settle what the request actually carried. The publish
 * handler captures this at the click; `settlePublication` reconciles it with the
 * editor state when the response arrives.
 */
export type PublicationCapture<S extends { date: string }> = {
  /** The staged-sessions map as submitted. Untouched entries keep their identity. */
  staged: Readonly<Record<string, S>>;
  /** Sessions the request published, in editor form. */
  published: readonly S[];
  /** The editor's saved-baseline revision at the click (bumped by draft saves and week re-baselines). */
  savedRevision: number;
  /** Completed draft saves at the click. */
  draftSaves: number;
};

export type PublicationSettlement<S extends { date: string }> = {
  /** Staged sessions that remain staged. */
  staged: Record<string, S>;
  /** Published sessions to read instead of the load-time plan when a week is reopened. */
  published: Record<string, S>;
  /** Whether the published content becomes the saved baseline. */
  adoptBaseline: boolean;
};

export function settlePublication<S extends { date: string }>(
  capture: PublicationCapture<S>,
  current: { staged: Readonly<Record<string, S>>; savedRevision: number; draftSaves: number },
): PublicationSettlement<S> {
  const published: Record<string, S> = {};
  for (const session of capture.published) published[session.date] = session;
  // A draft saved meanwhile is now the latest saved state, and it holds the
  // staged sessions as they were; leave both alone.
  if (current.draftSaves !== capture.draftSaves) return { staged: { ...current.staged }, published, adoptBaseline: false };
  // Otherwise only sessions the request carried are settled. A session added or
  // replaced while it was pending is a new object and stays staged, unless it is
  // the published session itself, staged by leaving its week.
  const staged: Record<string, S> = {};
  for (const [date, session] of Object.entries(current.staged)) {
    if (capture.staged[date] !== session && JSON.stringify(published[date]) !== JSON.stringify(session)) staged[date] = session;
  }
  // A week change meanwhile re-baselined the editor on what it now shows.
  return { staged, published, adoptBaseline: current.savedRevision === capture.savedRevision };
}

/**
 * The dates a publication removes from the client's plan (#350): days that are
 * published and that the editor now holds empty, because the coach cleared the
 * day, moved it to another date, or swapped it with an empty date. The publish
 * request carries only days with content, so without these the old day would
 * stay on the client's dashboard.
 *
 * Only the editor's own sessions are considered, so a week Build never loaded
 * is never touched, and a day that was never published is not sent.
 */
export function clearedPublishedDates<S extends { date: string }>(
  sessions: readonly S[],
  isPublished: (date: string) => boolean,
  hasContent: (session: S) => boolean,
): string[] {
  return sessions
    .filter((session) => !hasContent(session) && isPublished(session.date))
    .map((session) => session.date)
    .sort();
}
