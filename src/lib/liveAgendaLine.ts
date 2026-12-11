/**
 * The agenda line (#611): an optional "now and next" on the client's call
 * screen, at the left end of the board. Coach OS's live pane holds the whole
 * list in its Agenda row and steps through it by hand; only the on flag and
 * the current and next lines ever reach the client (`agendaLineMessage` in
 * `realtimeProtocol.ts`). Not to be confused with the private Session Agenda
 * (`tools/coach-os/src/lib/liveAgenda.ts`), which the client never sees.
 */

/** The longest line the client's screen shows; longer text is cut, and the screen truncates with an ellipsis anyway. */
export const AGENDA_LINE_MAX_LENGTH = 80;

/** The Agenda row's state: the lines in order, the current one's index (0 when empty), and whether the client sees it. */
export type AgendaLine = { items: string[]; index: number; on: boolean };

/** What the client's screen shows: `now` empty means nothing. */
export type AgendaShown = { on: boolean; now: string; next: string };

/** A line as shown: one space between words, trimmed, and cut to the cap. */
export function cleanAgendaText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, AGENDA_LINE_MAX_LENGTH).trim();
}

/** The exercise names of each day the Cockpit has loaded, by day (`YYYY-MM-DD`). */
export type AgendaSeed = Readonly<Record<string, readonly string[]>>;

/** The names for `today` (the coach's local day), so a Cockpit left open overnight seeds the new day's workout, not the one it opened on. */
export function todaysNames(seed: AgendaSeed, today: string): readonly string[] {
  return seed[today] ?? [];
}

/** A call's starting agenda: today's exercise names in plan order, off, on the first. Blank names are dropped. */
export function seedAgendaLine(names: readonly string[]): AgendaLine {
  return { items: names.map(cleanAgendaText).filter(Boolean), index: 0, on: false };
}

/**
 * A call's agenda once today's workout has loaded after the call joined: the
 * workout's lines if the list is still empty, keeping the on flag; otherwise
 * the agenda as it is. The pane calls it only while the coach has not added or
 * dropped a line.
 */
export function lateSeedAgendaLine(agenda: AgendaLine, names: readonly string[]): AgendaLine {
  if (agenda.items.length) return agenda;
  const seeded = seedAgendaLine(names);
  return seeded.items.length ? { ...seeded, on: agenda.on } : agenda;
}

/** The current and next lines; at the last line `next` is empty, and an empty list shows nothing. */
export function agendaShown(agenda: AgendaLine): AgendaShown {
  return { on: agenda.on, now: agenda.items[agenda.index] ?? '', next: agenda.items[agenda.index + 1] ?? '' };
}

/** One step forward (ArrowRight) or back (ArrowLeft), stopping at the first and last line. */
export function stepAgendaLine(agenda: AgendaLine, delta: 1 | -1): AgendaLine {
  const index = Math.min(Math.max(0, agenda.items.length - 1), Math.max(0, agenda.index + delta));
  return index === agenda.index ? agenda : { ...agenda, index };
}

/** A clicked row becomes the current line. */
export function selectAgendaLine(agenda: AgendaLine, index: number): AgendaLine {
  return index >= 0 && index < agenda.items.length ? { ...agenda, index } : agenda;
}

/** A typed line goes in after the current one, so it is next; into an empty list it is the current line. Blank text adds nothing. */
export function addAgendaLine(agenda: AgendaLine, text: string): AgendaLine {
  const line = cleanAgendaText(text);
  if (!line) return agenda;
  if (!agenda.items.length) return { ...agenda, items: [line], index: 0 };
  const at = agenda.index + 1;
  return { ...agenda, items: [...agenda.items.slice(0, at), line, ...agenda.items.slice(at)] };
}

/**
 * Drops a line. The current line stays current when another goes; when the
 * current one goes, the line that takes its place becomes current, or the
 * one before it when it was the last.
 */
export function dropAgendaLine(agenda: AgendaLine, index: number): AgendaLine {
  if (index < 0 || index >= agenda.items.length) return agenda;
  const items = agenda.items.filter((_, at) => at !== index);
  const current = index < agenda.index ? agenda.index - 1 : agenda.index;
  return { ...agenda, items, index: Math.min(current, Math.max(0, items.length - 1)) };
}
