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
  | { kind: 'mic' }
  | { kind: 'camera' }
  | { kind: 'expand' }
  | { kind: 'fit' }
  | { kind: 'note' }
  | { kind: 'end' }
  | { kind: 'help' }
  | { kind: 'grab' }
  | { kind: 'moment' }
  | { kind: 'recordSet' }
  | { kind: 'setDone' }
  | { kind: 'search' }
  | { kind: 'hide' }
  | { kind: 'presentation'; key: string }
  | { kind: 'agenda' }
  | { kind: 'exerciseStep'; delta: 1 | -1 }
  | { kind: 'agendaStep'; delta: 1 | -1 };

export type LiveShortcutEntry = {
  keys: readonly string[];
  label: string;
  kind?: SignalHotkey['kind'];
};

export type LiveShortcutGroup = {
  heading: string;
  shortcuts: readonly LiveShortcutEntry[];
};

/** Single source of truth for the live session shortcut cheat sheet overlay. */
export const LIVE_SHORTCUT_GROUPS: readonly LiveShortcutGroup[] = [
  {
    heading: 'Call & stage',
    shortcuts: [
      { keys: ['M'], label: 'Toggle your mic', kind: 'mic' },
      { keys: ['C'], label: 'Toggle your camera', kind: 'camera' },
      { keys: ['Q'], label: 'Quiet client sound here', kind: 'quiet' },
      { keys: ['E'], label: 'Expand or collapse stage', kind: 'expand' },
      { keys: ['F'], label: 'Toggle Fill / Fit video frame', kind: 'fit' },
      { keys: ['N'], label: 'Focus live note for typing or dictation', kind: 'note' },
      { keys: ['H'], label: 'End session (asks to confirm)', kind: 'end' },
      { keys: ['?'], label: 'Toggle this shortcut list', kind: 'help' },
      { keys: ['Esc'], label: 'Collapse stage, leave field, or close dialog' },
    ],
  },
  {
    heading: 'Reps & timer',
    shortcuts: [
      { keys: ['Space'], label: 'Add 1 rep', kind: 'count' },
      { keys: ['Backspace'], label: 'Subtract 1 rep', kind: 'count' },
      { keys: ['0'], label: 'Reset rep count', kind: 'reset' },
      { keys: ['1', '2', '3'], label: 'Start 0:30, 1:00, or 2:00 timer', kind: 'preset' },
      { keys: ['T'], label: 'Start, pause, or resume timer', kind: 'timer' },
      { keys: ['Enter'], label: 'Finish the set and start its rest (run sheet)', kind: 'setDone' },
    ],
  },
  {
    heading: 'Demos & frame grab',
    shortcuts: [
      { keys: ['['], label: 'Show previous exercise agenda demo', kind: 'exerciseStep' },
      { keys: [']'], label: 'Show next exercise agenda demo', kind: 'exerciseStep' },
      { keys: ['S'], label: 'Search exercises to show, or swap in on the run sheet', kind: 'search' },
      { keys: ['X'], label: 'Hide what is shown on client screen', kind: 'hide' },
      { keys: ['Z', 'P', 'D'], label: 'Move, point or draw on a 3D demo', kind: 'presentation' },
      { keys: ['K'], label: 'Play or pause the 3D demo', kind: 'presentation' },
      { keys: [',', '.'], label: 'Step the 3D demo back or forward a frame', kind: 'presentation' },
      { keys: ['G'], label: 'Grab a frame from client video', kind: 'grab' },
    ],
  },
  {
    heading: 'Private clips · when enabled',
    shortcuts: [
      { keys: ['V'], label: 'Keep a 3-second client moment', kind: 'moment' },
      { keys: ['R'], label: 'Start a silent client set or stop recording', kind: 'recordSet' },
    ],
  },
  {
    heading: 'Client agenda line',
    shortcuts: [
      { keys: ['O'], label: 'Show or hide client agenda line', kind: 'agenda' },
      { keys: ['←', '→'], label: 'Step client agenda line back or forward', kind: 'agendaStep' },
    ],
  },
];

/**
 * The live pane's hotkeys, from a keydown's `key` and whether Cmd, Ctrl or Alt
 * is held (any of them leaves the key to the browser): Space +1, Backspace -1,
 * 0 resets the count, 1 2 3 start the presets, T starts/pauses/resumes the
 * timer, M toggles your mic, C toggles your camera, Q toggles client playback
 * here, E expands or collapses the stage, F toggles Fill/Fit video frame, N
 * focuses the live note, H opens end-session confirmation, ? toggles the
 * shortcut cheat sheet, G grabs a frame, S focuses the Show search, X hides
 * what is shown, O turns the agenda line on or off, [ and ] show adjacent
 * exercise agenda demos, Left/Right arrows step the agenda line, and Enter
 * finishes a set on the expanded run sheet.
 */
export function signalHotkey(key: string, modified: boolean): SignalHotkey | null {
  if (modified) return null;
  switch (key) {
    case ' ': return { kind: 'count', delta: 1 };
    case 'Backspace': return { kind: 'count', delta: -1 };
    case '0': return { kind: 'reset' };
    case '1': case '2': case '3': return { kind: 'preset', index: Number(key) - 1 };
    case 't': case 'T': return { kind: 'timer' };
    case 'm': case 'M': return { kind: 'mic' };
    case 'c': case 'C': return { kind: 'camera' };
    case 'q': case 'Q': return { kind: 'quiet' };
    case 'e': case 'E': return { kind: 'expand' };
    case 'f': case 'F': return { kind: 'fit' };
    case 'n': case 'N': return { kind: 'note' };
    case 'h': case 'H': return { kind: 'end' };
    case '?': return { kind: 'help' };
    case 'g': case 'G': return { kind: 'grab' };
    case 'v': case 'V': return { kind: 'moment' };
    case 'r': case 'R': return { kind: 'recordSet' };
    case 's': case 'S': return { kind: 'search' };
    case 'x': case 'X': return { kind: 'hide' };
    case 'z': case 'Z': case 'p': case 'P': case 'd': case 'D': case 'k': case 'K':
    case ',': case '.': return { kind: 'presentation', key };
    case 'o': case 'O': return { kind: 'agenda' };
    case '[': return { kind: 'exerciseStep', delta: -1 };
    case ']': return { kind: 'exerciseStep', delta: 1 };
    case 'Enter': return { kind: 'setDone' };
    case 'ArrowRight': return { kind: 'agendaStep', delta: 1 };
    case 'ArrowLeft': return { kind: 'agendaStep', delta: -1 };
    default: return null;
  }
}
