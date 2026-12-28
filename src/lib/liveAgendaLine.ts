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

/**
 * The Agenda row's state: the lines in order, the current one's index (0 when
 * empty), and whether the client sees it. Coach OS keeps more than a name on
 * each line (`liveRunSheet.ts`), so the list rules below take any item.
 */
export type AgendaLine<T = string> = { items: T[]; index: number; on: boolean };

/** What the client's screen shows: `now` empty means nothing. */
export type AgendaShown = { on: boolean; now: string; next: string };

/** A line as shown: one space between words, trimmed, and cut to the cap. */
export function cleanAgendaText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, AGENDA_LINE_MAX_LENGTH).trim();
}

/** The exercises of each day the Cockpit has loaded, by day (`YYYY-MM-DD`). */
export type AgendaSeed<T = string> = Readonly<Record<string, readonly T[]>>;

/** The exercises for `today` (the coach's local day), so a Cockpit left open overnight seeds the new day's workout, not the one it opened on. */
export function todaysItems<T>(seed: AgendaSeed<T>, today: string): readonly T[] {
  return seed[today] ?? [];
}

/** A call's starting agenda: today's exercises in plan order, off, on the first. */
export function seedAgendaLine<T>(items: readonly T[]): AgendaLine<T> {
  return { items: [...items], index: 0, on: false };
}

/**
 * A call's agenda once today's workout has loaded after the call joined: the
 * workout's lines if the list is still empty, keeping the on flag; otherwise
 * the agenda as it is. The pane calls it only while the coach has not added or
 * dropped a line.
 */
export function lateSeedAgendaLine<T>(agenda: AgendaLine<T>, items: readonly T[]): AgendaLine<T> {
  return agenda.items.length || !items.length ? agenda : { ...seedAgendaLine(items), on: agenda.on };
}

/** The current and next lines; at the last line `next` is empty, and an empty list shows nothing. */
export function agendaShown(agenda: AgendaLine): AgendaShown {
  return { on: agenda.on, now: agenda.items[agenda.index] ?? '', next: agenda.items[agenda.index + 1] ?? '' };
}

/** One step forward (ArrowRight) or back (ArrowLeft), stopping at the first and last line. */
export function stepAgendaLine<T>(agenda: AgendaLine<T>, delta: 1 | -1): AgendaLine<T> {
  const index = Math.min(Math.max(0, agenda.items.length - 1), Math.max(0, agenda.index + delta));
  return index === agenda.index ? agenda : { ...agenda, index };
}

/** A clicked row becomes the current line. */
export function selectAgendaLine<T>(agenda: AgendaLine<T>, index: number): AgendaLine<T> {
  return index >= 0 && index < agenda.items.length ? { ...agenda, index } : agenda;
}

/** An added line goes in after the current one, so it is next; into an empty list it is the current line. */
export function addAgendaLine<T>(agenda: AgendaLine<T>, line: T): AgendaLine<T> {
  if (!agenda.items.length) return { ...agenda, items: [line], index: 0 };
  const at = agenda.index + 1;
  return { ...agenda, items: [...agenda.items.slice(0, at), line, ...agenda.items.slice(at)] };
}

/**
 * Drops a line. The current line stays current when another goes; when the
 * current one goes, the line that takes its place becomes current, or the
 * one before it when it was the last.
 */
export function dropAgendaLine<T>(agenda: AgendaLine<T>, index: number): AgendaLine<T> {
  if (index < 0 || index >= agenda.items.length) return agenda;
  const items = agenda.items.filter((_, at) => at !== index);
  const current = index < agenda.index ? agenda.index - 1 : agenda.index;
  return { ...agenda, items, index: Math.min(current, Math.max(0, items.length - 1)) };
}
