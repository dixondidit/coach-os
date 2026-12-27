/**
 * Where a client message stands once the coach has chosen Later on it in Coach
 * OS (issue #82). Coach OS works this out from its follow-ups and session
 * agendas; the client never sees it.
 */
export type MessageLater = {
  kind: 'reply' | 'discuss';
  /** `missed`: its day or its session went by with nothing done. `done`: ticked off the agenda. */
  state: 'waiting' | 'missed' | 'done';
  /** The day it waits for, `YYYY-MM-DD`. */
  date: string;
  /** Its session was cancelled. */
  cancelled?: boolean;
};

/** What the coach fills in for either choice. */
export type LaterChoice = {
  text: string;
  date: string;
  /** The booked session on that day, so the bullet can follow it. */
  appointmentId?: string;
};

const DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
export const laterDay = (date: string) => DAY.format(new Date(`${date}T00:00:00Z`));

export function laterLabel({ kind, state, date, cancelled }: MessageLater): string {
  const day = laterDay(date);
  if (kind === 'reply') return state === 'missed' ? `Reply was due ${day}` : `Reply due ${day}`;
  if (state === 'done') return `Discussed ${day}`;
  if (state === 'waiting') return `On the agenda for ${day}`;
  return cancelled ? `The ${day} session was cancelled` : `Not discussed ${day}`;
}
