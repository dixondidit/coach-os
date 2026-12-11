/**
 * Client dashboard rest timer core (issue #485).
 *
 * Parses authored `Group.rest` strings into seconds and runs countdown state
 * off wall-clock `endsAt` timestamps so the timer stays accurate across phone
 * screen locks and app switches. Pure — no DOM or timers here.
 */

const RANGE_SPLIT = /\s*(?:[-–—]|\bto\b)\s*/i;
const MAX_REST_SECONDS = 3600;

type ParsedToken = { value: number; unit: 's' | 'm' | null };

function parseColonTime(text: string): number | null {
    // Matches "1:30", "0:45", ":45", optionally followed by "min" / "sec" / "m" / "s".
    const match = /^(\d*):(\d{2})(?:\s*(?:min(?:s|utes?)?|m|sec(?:s|onds?)?|s)\.?)?$/i.exec(text);
    if (!match) return null;
    const mins = match[1] ? Number(match[1]) : 0;
    const secs = Number(match[2]);
    if (!Number.isInteger(mins) || !Number.isInteger(secs) || secs >= 60) return null;
    return mins * 60 + secs;
}

function parseCompoundTime(text: string): number | null {
    // Matches "1m 30s", "1 min 30 sec", "1m30s", "2 minutes 15 seconds".
    const match = /^(\d+)\s*(?:min(?:s|utes?)?|m)\.?\s*(\d+)\s*(?:sec(?:s|onds?)?|s)\.?$/i.exec(text);
    if (!match) return null;
    const mins = Number(match[1]);
    const secs = Number(match[2]);
    if (!Number.isFinite(mins) || !Number.isFinite(secs)) return null;
    return mins * 60 + secs;
}

function parseToken(text: string): ParsedToken | null {
    const colon = parseColonTime(text);
    if (colon !== null) return { value: colon, unit: 's' };
    const compound = parseCompoundTime(text);
    if (compound !== null) return { value: compound, unit: 's' };
    const match = /^(\d+(?:\.\d+)?)(?:\s*(sec(?:s|onds?)?|s|min(?:s|utes?)?|m)\.?)?$/i.exec(text);
    if (!match) return null;
    const num = Number(match[1]);
    if (!Number.isFinite(num) || num <= 0) return null;
    const rawUnit = match[2]?.toLowerCase() ?? '';
    if (!rawUnit) return { value: num, unit: null };
    if (rawUnit.startsWith('s')) return { value: num, unit: 's' };
    if (rawUnit.startsWith('m')) return { value: num, unit: 'm' };
    return null;
}

/**
 * Parse an authored `Group.rest` string into seconds, or `null` when it is
 * non-numeric prose (e.g. "as needed") or invalid. Ranges like "60-90s" or
 * "1-2 min" start at their lower bound (the bar offers -15s / +15s nudges).
 */
export function parseRestDuration(raw: string | null | undefined): number | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('-')) return null;

    const parts = trimmed.split(RANGE_SPLIT);
    if (parts.length > 2) return null;

    if (parts.length === 1) {
        const token = parseToken(parts[0]);
        if (!token || token.unit === null) return null;
        const seconds = Math.round(token.unit === 'm' ? token.value * 60 : token.value);
        return seconds > 0 && seconds <= MAX_REST_SECONDS ? seconds : null;
    }

    const [leftRaw, rightRaw] = parts;
    if (!leftRaw || !rightRaw) return null;
    const left = parseToken(leftRaw);
    const right = parseToken(rightRaw);
    if (!left || !right) return null;

    const leftUnit = left.unit ?? right.unit;
    const rightUnit = right.unit ?? left.unit;
    if (!leftUnit || !rightUnit) return null;

    const leftSeconds = Math.round(leftUnit === 'm' ? left.value * 60 : left.value);
    const rightSeconds = Math.round(rightUnit === 'm' ? right.value * 60 : right.value);
    if (leftSeconds <= 0 || rightSeconds <= 0 || leftSeconds > rightSeconds) return null;
    return leftSeconds <= MAX_REST_SECONDS && rightSeconds <= MAX_REST_SECONDS ? leftSeconds : null;
}

export type RestTimerState = {
    /** Wall-clock timestamp (ms since epoch) when the countdown hits 0:00. */
    endsAt: number;
    /** Optional round transition context shown in the bar, e.g. "R1 → R2". */
    context?: string;
};

/** Start a wall-clock countdown for `durationSeconds` from `now`. */
export function startRestTimer(durationSeconds: number, now = Date.now(), context?: string): RestTimerState {
    const clamped = Math.max(1, Math.round(durationSeconds));
    return {
        endsAt: now + clamped * 1000,
        ...(context ? { context } : {}),
    };
}

/** Whole seconds remaining at wall-clock `now`, or 0 once finished. */
export function remainingSeconds(timer: Pick<RestTimerState, 'endsAt'>, now = Date.now()): number {
    const diffMs = timer.endsAt - now;
    if (diffMs <= 0) return 0;
    return Math.ceil(diffMs / 1000);
}

/** Whether the countdown has reached 0:00 at wall-clock `now`. */
export function isRestTimerFinished(timer: Pick<RestTimerState, 'endsAt'>, now = Date.now()): boolean {
    return timer.endsAt <= now;
}

/**
 * Nudge a timer by `deltaSeconds` (e.g. -15 or +15) relative to wall-clock
 * `now`. Nudging below `now` finishes the rest immediately; nudging positive
 * after finishing restarts from `now + deltaSeconds`.
 */
export function adjustRestTimer(timer: RestTimerState, deltaSeconds: number, now = Date.now()): RestTimerState {
    const base = Math.max(timer.endsAt, now);
    const nextEndsAt = Math.max(now, base + deltaSeconds * 1000);
    return { ...timer, endsAt: nextEndsAt };
}

/** Format whole seconds as `m:ss` (e.g. 90 -> "1:30", 5 -> "0:05", 0 -> "0:00"). */
export function formatRestTime(seconds: number): string {
    const safe = Math.max(0, Math.floor(seconds));
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
}
