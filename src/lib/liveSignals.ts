/**
 * The rules behind the signal board (#600), the rep count and countdown timer
 * The coach puts on the client's screen. Coach OS's live pane steps the count,
 * parses typed times and maps its hotkeys here, the Show row's (#601) and
 * Agenda row's (#611) too; both ends hold a timer as a `LocalTimer` and turn
 * it to and from the wire's `SignalTimer` with `localTimer` and `signalTimer`.
 */

import { SIGNAL_COUNT_MAX, SIGNAL_TIMER_MAX_MS, type SignalTimer } from './realtimeProtocol';

/** The countdowns one tap (or 1, 2, 3) starts. */
export const TIMER_PRESETS = [
  { label: '0:30', ms: 30_000 },
  { label: '1:00', ms: 60_000 },
  { label: '2:00', ms: 120_000 },
] as const;

/** What T starts when the custom box is empty. */
export const DEFAULT_TIMER_MS = 30_000;
/** How long a finished timer shows 0:00 before it leaves the board. */
export const TIMER_END_SHOW_MS = 3000;

/** A timer on one device's own clock: a running one as the moment it ends, a paused one as the time left. `id` is the coach's id for it. */
export type LocalTimer = { state: 'running'; endsAt: number; id: number } | { state: 'paused'; remainingMs: number; id: number } | null;

/** "45" is 45 seconds, "1:30" a minute and a half; null for empty, zero, junk or over an hour. In milliseconds. */
export function parseDuration(text: string): number | null {
  const match = /^\s*(?:(\d{1,2}):(\d{2})|(\d{1,4}))\s*$/.exec(text);
  if (!match) return null;
  const [, minutes, seconds, plain] = match;
  if (seconds !== undefined && Number(seconds) > 59) return null;
  const ms = (plain !== undefined ? Number(plain) : Number(minutes) * 60 + Number(seconds)) * 1000;
  return ms > 0 && ms <= SIGNAL_TIMER_MAX_MS ? ms : null;
}

/** `m:ss`, rounding up to the whole second, so a 30 s timer starts at 0:30 and reads 0:01 until it ends. */
export function formatCountdown(ms: number): string {
  const total = ms > 0 ? Math.ceil(ms / 1000) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** The count after a step, held between 0 and the most the board shows. */
export function stepCount(count: number, delta: number): number {
  return Math.min(SIGNAL_COUNT_MAX, Math.max(0, count + delta));
}

/** Time left on a timer at `now`, never below zero. */
export function remainingMs(timer: Exclude<LocalTimer, null>, now: number): number {
  return timer.state === 'running' ? Math.max(0, timer.endsAt - now) : timer.remainingMs;
}

/** A received timer on this device's clock. */
export function localTimer(timer: SignalTimer, now: number): LocalTimer {
  if (!timer || timer.state === 'ended') return null;
  return timer.state === 'running' ? { state: 'running', endsAt: now + timer.remainingMs, id: timer.id } : { state: 'paused', remainingMs: timer.remainingMs, id: timer.id };
}

/**
 * The client's timer after a board arrives at `now`. The board's timer
 * replaces the current one, except `ended`: the coach's timer ran out, and
 * the client's copy runs a little behind it, so a running one with the same
 * id is left to end and chime on its own. A different id is an older timer
 * whose replacement never arrived, so it goes. No timer at all means the
 * coach stopped it.
 */
export function receivedTimer(current: LocalTimer, received: SignalTimer, now: number): LocalTimer {
  if (received?.state === 'ended') return current?.state === 'running' && current.id === received.id ? current : null;
  return localTimer(received, now);
}

/**
 * The timer to send at `now`. `endedId` is the id of the coach's last timer
 * when it ran out and none has started since, else null; that, and a running
 * timer already past its end, go as `ended`, so the client finishes its own
 * copy once, never twice.
 */
export function signalTimer(timer: LocalTimer, endedId: number | null, now: number): SignalTimer {
  if (!timer) return endedId === null ? null : { state: 'ended', id: endedId };
  const left = remainingMs(timer, now);
  if (timer.state === 'running') return left > 0 ? { state: 'running', remainingMs: left, id: timer.id } : { state: 'ended', id: timer.id };
  return { state: 'paused', remainingMs: left, id: timer.id };
}

/** Pause a running timer, or resume a paused one from where it stopped. */
export function toggleTimer(timer: Exclude<LocalTimer, null>, now: number): LocalTimer {
  return timer.state === 'running' ? { state: 'paused', remainingMs: remainingMs(timer, now), id: timer.id } : { state: 'running', endsAt: now + timer.remainingMs, id: timer.id };
}

export type SignalHotkey =
  | { kind: 'count'; delta: 1 | -1 }
  | { kind: 'reset' }
  | { kind: 'preset'; index: number }
  | { kind: 'timer' }
  | { kind: 'quiet' }
  | { kind: 'grab' }
  | { kind: 'search' }
  | { kind: 'hide' }
  | { kind: 'agenda' }
  | { kind: 'exerciseStep'; delta: 1 | -1 }
  | { kind: 'agendaStep'; delta: 1 | -1 };

/**
 * The live pane's hotkeys, from a keydown's `key` and whether Cmd, Ctrl or Alt
 * is held (any of them leaves the key to the browser): Space +1, Backspace -1,
 * 0 resets the count, 1 2 3 start the presets, T pauses or resumes (or starts
 * the custom time), Q toggles client playback here, G grabs a frame,
 * S focuses the Show search, X hides what is shown, O turns the agenda line
 * (#611) on or off, and the right and left arrows step it to the next or
 * previous line. [ and ] show adjacent demos.
 */
export function signalHotkey(key: string, modified: boolean): SignalHotkey | null {
  if (modified) return null;
  switch (key) {
    case ' ': return { kind: 'count', delta: 1 };
    case 'Backspace': return { kind: 'count', delta: -1 };
    case '0': return { kind: 'reset' };
    case '1': case '2': case '3': return { kind: 'preset', index: Number(key) - 1 };
    case 't': case 'T': return { kind: 'timer' };
    case 'q': case 'Q': return { kind: 'quiet' };
    case 'g': case 'G': return { kind: 'grab' };
    case 's': case 'S': return { kind: 'search' };
    case 'x': case 'X': return { kind: 'hide' };
    case 'o': case 'O': return { kind: 'agenda' };
    case '[': return { kind: 'exerciseStep', delta: -1 };
    case ']': return { kind: 'exerciseStep', delta: 1 };
    case 'ArrowRight': return { kind: 'agendaStep', delta: 1 };
    case 'ArrowLeft': return { kind: 'agendaStep', delta: -1 };
    default: return null;
  }
}
