import type { SessionAgendaItem } from './sessionAgendaStore';

/** What the "Workshop this session" handoff is built from: a closeout as the panel holds it. */
export type SnippetInput = {
  clientName: string;
  clientEmail: string;
  date: string | null;
  sessionTitle: string | null;
  items: SessionAgendaItem[];
  liveNote: string;
  promises: Array<{ text: string; status: 'proposed' | 'queued' | 'declined' }>;
};

const MAX_NOTE = 600;

/**
 * The text a coach copies into an agent thread to think a session through
 * (issue #465): who and when, what the agenda covered, the live note, where the
 * promises stand, and which skill reads the rest. Pure, so the panel and its
 * tests build the same string.
 */
export function workshopSnippet(input: SnippetInput): string {
  const first = input.clientName.trim().split(/\s+/)[0] || input.clientName;
  const when = [input.date, input.sessionTitle?.trim()].filter(Boolean).join(', ');
  const ticked = input.items.filter((item) => item.checked).map((item) => item.text);
  const unticked = input.items.filter((item) => !item.checked).map((item) => item.text);
  const by = (status: string) => input.promises.filter((promise) => promise.status === status).map((promise) => promise.text);
  const note = input.liveNote.trim();
  const lines = [
    `Workshop ${first}${when ? `: the session on ${when}` : ''}.`,
    ticked.length ? `Agenda covered: ${ticked.join('; ')}.` : '',
    unticked.length ? `Not reached: ${unticked.join('; ')}.` : '',
    note ? `Live note: ${note.length > MAX_NOTE ? `${note.slice(0, MAX_NOTE - 1)}…` : note}` : '',
    by('queued').length ? `Already on the follow-ups page: ${by('queued').join('; ')}.` : '',
    by('proposed').length ? `Still to decide: ${by('proposed').join('; ')}.` : '',
    by('declined').length ? `Declined: ${by('declined').join('; ')}.` : '',
    `Use the client-workshop skill for ${input.clientEmail}: it reads the client file, the workshop notes and recent sessions first.`,
  ];
  return lines.filter(Boolean).join('\n');
}
