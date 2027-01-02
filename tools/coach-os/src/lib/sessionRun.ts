import { LIMITS } from '../../../../src/lib/loggedSets';
import { finishSet, isFinished, moveOn, undoSet, type RunItem, type RunPlan, type RunSheet } from './liveRunSheet';

/**
 * The Run screen (issue #126, piece 2): one phone-sized screen for the session
 * in progress. It is a view over what Coach OS already has, and adds no table:
 * today's published workout read through the Day Ledger, the run sheet's
 * order and set counting (`liveRunSheet.ts`), and the Session Agenda's bullets
 * and self-saving live note, where each logged set is written as a line.
 *
 * Where the coach is in the workout is kept in the browser, per client and
 * day, so a reload or a locked phone comes back to the same set. Nothing here
 * writes the published plan or the client's own Logged Sets.
 *
 * Pure: the screen is `SessionRunScreen.tsx`.
 */

/** What a stepper may hold. */
export type StepBounds = { min: number; max: number; step: number; whole: boolean };

/** The same ceilings the client's own log enforces, so a slipped thumb cannot write 25000 lb into the note. */
export const REPS: StepBounds = { min: 0, max: LIMITS.reps, step: 1, whole: true };
export const LOAD: StepBounds = { min: 0, max: LIMITS.weightLb, step: 5, whole: false };
/** A plan written in kilograms is counted in kilograms: the same ceiling, in plate-sized steps. */
export const LOAD_KG: StepBounds = { min: 0, max: Math.floor(LIMITS.weightLb / 2.2046), step: 2.5, whole: false };
export type LoadUnit = 'lb' | 'kg';
export const loadBounds = (unit: LoadUnit) => (unit === 'kg' ? LOAD_KG : LOAD);

const within = (value: number, { min, max, whole }: StepBounds) => {
  const clamped = Math.min(max, Math.max(min, value));
  return whole ? Math.round(clamped) : Math.round(clamped * 10) / 10;
};

/** One tap on minus or plus. It stops at the bounds. */
export function stepValue(value: number, direction: 1 | -1, bounds: StepBounds): number {
  return within(value + direction * bounds.step, bounds);
}

/** A number typed into a stepper, held to its bounds. Anything that is not a number reads as the minimum. */
export function typedValue(text: string, bounds: StepBounds): number {
  const value = Number(text.trim().replace(',', '.'));
  return within(Number.isFinite(value) ? value : bounds.min, bounds);
}

/** What was counted on one set: reps, and the load in the plan's unit. Zero means not counted. */
export type SetValues = { reps: number; load: number };

const leadingCount = (text: string) => {
  const match = /^(\d+)(?:\s*[-–]\s*\d+)?(?:\s*(?:reps?|\/\s*side|per side|each(?: side)?))?$/i.exec(text.trim());
  return match ? Number(match[1]) : 0;
};

const KILOGRAMS = /^(\d+(?:\.\d+)?)\s*(?:kgs?|kilos?)$/i;
const POUNDS = /^(\d+(?:\.\d+)?)(?:\s*lb)?$/i;

/** One planned set down to its load and count: the first side of a sided set, without RPE or "per side". */
function plannedParts(planned: string | undefined): { load: string; count: string } {
  const text = (planned ?? '').split(', ')[0]!.split(' · ')[0]!.replace(/^(left|right)\s+/i, '').replace(/\s+per side$/i, '').trim();
  const pair = /^(.+?) × (.+)$/.exec(text);
  if (pair) return { load: pair[1]!, count: pair[2]! };
  return /^\d+(?:\.\d+)?\s*(?:lb|kgs?|kilos?)$/i.test(text) ? { load: text, count: '' } : { load: '', count: text };
}

/** The unit a planned set's load is written in. The Day Ledger writes pounds bare ("35 × 8") and keeps a coach's kilograms in words ("24 kg × 10"). */
export function loadUnit(planned: string | undefined): LoadUnit {
  return KILOGRAMS.test(plannedParts(planned).load) ? 'kg' : 'lb';
}

/**
 * The numbers to start the steppers from, read back out of one planned set as
 * the Day Ledger writes it: "35 × 8", "24 kg × 10", "BW × 10", "8-10 reps"
 * (the lower end), "25 lb", "35 × 8 · RPE 7 per side", "left 35 × 8, right
 * 30 × 8" (the first side). A hold ("30 s") or free text has no count, and
 * reads as zeros.
 */
export function plannedValues(planned: string | undefined): SetValues {
  const { load, count } = plannedParts(planned);
  const kilograms = KILOGRAMS.exec(load);
  const amount = kilograms ?? POUNDS.exec(load);
  return { reps: within(leadingCount(count), REPS), load: within(amount ? Number(amount[1]) : 0, loadBounds(kilograms ? 'kg' : 'lb')) };
}

/** "Plan 8 reps at 35 lb" for a load and a count, with anything else the set carries after it ("RPE 7"); other shapes keep the ledger's own words. */
export function planLine(planned: string | undefined): string {
  if (!planned || planned === '—') return 'No numbers in the plan';
  const [head, ...more] = planned.split(' · ');
  const plain = /^(\d+(?:\.\d+)?)(\s*(?:kgs?|kilos?))? × (\d+)$/i.exec(head!);
  return plain ? [`Plan ${plain[3]} ${plain[3] === '1' ? 'rep' : 'reps'} at ${plain[1]} ${plain[2] ? 'kg' : 'lb'}`, ...more].join(', ') : `Plan ${planned}`;
}

/** "Set 2 of 3", "One set", "Set 4" past the plan or with no set count. */
export function setLabel({ done, sets }: Pick<RunItem, 'done' | 'sets'>): string {
  if (sets.length > 1 && done < sets.length) return `Set ${done + 1} of ${sets.length}`;
  return sets.length === 1 && done === 0 ? 'One set' : `Set ${done + 1}`;
}

/** The plan for the set at `index`; past the last planned set, the last one repeats. */
const planAt = (item: RunItem, index: number) => item.sets[index] ?? item.sets.at(-1);

/** The plan for the set about to be done. */
export const currentPlan = (item: RunItem) => planAt(item, item.done);

/** Where the steppers start for the set about to be done: what was just logged while the plan repeats itself, else that set's plan. */
export function startingValues(item: RunItem, logged: readonly SetValues[]): SetValues {
  const last = logged.at(-1);
  return last && item.done > 0 && planAt(item, item.done) === planAt(item, item.done - 1) ? last : plannedValues(planAt(item, item.done));
}

/** The exercise that follows the current one, or null at the end of the day. */
export function upNext(sheet: RunSheet): RunItem | null {
  const current = sheet.items[sheet.index];
  if (!current) return null;
  const moved = moveOn(sheet);
  const next = moved.items[moved.index];
  return next && next.id !== current.id && !isFinished(next) ? next : null;
}

/** One exercise's progress, by its line key. */
type RunLine = { done: number; closed: boolean; sets: SetValues[] };

/**
 * A run in progress, as the browser keeps it. `agendaId` is the Session Agenda
 * holding its note, `startedAt` the clock's zero (epoch ms), and `current` the
 * key of the exercise on screen.
 */
export type RunRecord = { agendaId: string; startedAt: number; current: string | null; lines: Record<string, RunLine> };

export const newRun = (agendaId: string, startedAt: number): RunRecord => ({ agendaId, startedAt, current: null, lines: {} });

/** The run sheet for today's plan with the record's progress laid over it. A line's id is its name and which time that name comes up, so progress survives a reload and a republished plan keeps what still matches. */
export function runSheetFor(plans: readonly RunPlan[], record: RunRecord | null): RunSheet {
  const seen = new Map<string, number>();
  const items = plans.map((plan): RunItem => {
    const nth = (seen.get(plan.name) ?? 0) + 1;
    seen.set(plan.name, nth);
    const id = `${plan.name}#${nth}`;
    const line = record?.lines[id];
    return { ...plan, id, done: line?.done ?? 0, closed: line?.closed ?? false, original: null };
  });
  const at = items.findIndex((item) => item.id === record?.current);
  const open = items.findIndex((item) => !isFinished(item));
  return { items, index: at >= 0 ? at : Math.max(0, open), on: false };
}

/** The record once the sheet has moved on, keeping each line's logged values in step with its set count. */
function recordFrom(record: RunRecord, sheet: RunSheet, logged?: { id: string; values: SetValues }): RunRecord {
  const lines = Object.fromEntries(sheet.items.map((item) => {
    const sets = [...(record.lines[item.id]?.sets ?? []), ...(logged?.id === item.id ? [logged.values] : [])].slice(0, item.done);
    return [item.id, { done: item.done, closed: item.closed, sets }];
  }));
  return { ...record, current: sheet.items[sheet.index]?.id ?? null, lines };
}

/** One set logged on the current exercise; the sheet moves to what comes next, a superset's partner first. */
export function logSet(sheet: RunSheet, record: RunRecord, values: SetValues): RunRecord {
  const item = sheet.items[sheet.index];
  return item ? recordFrom(record, finishSet(sheet).sheet, { id: item.id, values }) : record;
}

/** Takes back the last set logged on a line and returns to it. */
export const unlogSet = (sheet: RunSheet, record: RunRecord, id: string): RunRecord => recordFrom(record, undoSet(sheet, id));

/** Leaves the current exercise with the sets it has. */
export const skipExercise = (sheet: RunSheet, record: RunRecord): RunRecord => recordFrom(record, moveOn(sheet));

/** Elapsed time as a clock: "0:07", "42:10", "1:02:05". */
export function sessionClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${minutes}:${pad(seconds % 60)}`;
}

const STORE_PREFIX = 'coach-os-run:';
const storeKey = (email: string, date: string) => `${STORE_PREFIX}${email.trim().toLowerCase()}:${date}`;

/** The run kept for this client and day, or null. A record that does not read as one is ignored. */
export function loadRun(storage: Pick<Storage, 'getItem'>, email: string, date: string): RunRecord | null {
  try {
    const saved = JSON.parse(storage.getItem(storeKey(email, date)) ?? 'null') as Partial<RunRecord> | null;
    if (!saved || typeof saved.agendaId !== 'string' || typeof saved.startedAt !== 'number' || !saved.lines || typeof saved.lines !== 'object') return null;
    return { agendaId: saved.agendaId, startedAt: saved.startedAt, current: typeof saved.current === 'string' ? saved.current : null, lines: saved.lines };
  } catch { return null; }
}

/** Keeps the run for this client and day, and drops the runs of other days, which nothing reads again. */
export function saveRun(storage: Pick<Storage, 'setItem' | 'removeItem' | 'key' | 'length'>, email: string, date: string, record: RunRecord): void {
  try {
    const stale = Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter((key): key is string => !!key && key.startsWith(STORE_PREFIX) && !key.endsWith(`:${date}`));
    for (const key of stale) storage.removeItem(key);
    storage.setItem(storeKey(email, date), JSON.stringify(record));
  } catch { /* Storage is blocked or full: the run still works until the page reloads. */ }
}

/** A UUID for a note started here. `crypto.randomUUID` needs a secure context, which a phone reaching a dev server over the local network is not. */
export function newAgendaId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
