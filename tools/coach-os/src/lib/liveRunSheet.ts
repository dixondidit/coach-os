import { addAgendaLine, cleanAgendaText, type AgendaLine } from '../../../../src/lib/liveAgendaLine';
import { SIGNAL_TIMER_MAX_MS } from '../../../../src/lib/realtimeProtocol';
import type { DemoMedia, LedgerExercise, LedgerNode, LedgerSet } from './dayLedger';

/**
 * The run sheet: a live call's list of exercises, with the plan and the sets
 * done on each. It is the agenda line (#611) with more on every line, so the
 * client's "now and next" is read from the same list. The coach can take the
 * exercises in any order, swap one out, or add one. All of it lasts for the
 * call only: the published plan and the client's own log are never written.
 */

/** One exercise as planned. */
export type RunPlan = {
  name: string;
  /** "3 sets · 35 × 8", as the Day Ledger reads it. */
  prescribed: string;
  /** The planned text of each set, one per round. Empty means no set count: the coach stops when it is enough. */
  sets: string[];
  cue: string;
  /** Recovery after a set, as written. */
  rest: string;
  /** The rounds this exercise is done in with others, such as a superset, or null. */
  loop: string | null;
  demo: DemoMedia | null;
};

export type RunItem = RunPlan & {
  id: string;
  done: number;
  /** The coach moved on before every set was done. */
  closed: boolean;
  /** What a swap replaced, so it can be put back. */
  original: Pick<RunPlan, 'name' | 'cue' | 'demo'> | null;
};

export type RunSheet = AgendaLine<RunItem>;

/** An exercise to swap in or add. */
export type RunChoice = Pick<RunPlan, 'name' | 'demo'>;

/** The planned text of each round: one text for a round done once or the same on both sides, else each side's. */
function plannedRounds(sets: readonly LedgerSet[]): string[] {
  const rounds = new Map<number, LedgerSet[]>();
  for (const set of sets) rounds.set(set.round ?? 1, [...(rounds.get(set.round ?? 1) ?? []), set]);
  return [...rounds.values()].map((sides) => {
    if (!sides.some((set) => set.side)) return sides[0]!.planned;
    return sides.every((set) => set.planned === sides[0]!.planned)
      ? `${sides[0]!.planned} per side`
      : sides.map((set) => `${set.side} ${set.planned}`).join(', ');
  });
}

/**
 * A day's exercises in plan order, groups walked in place. The same exercise
 * twice in a row is one line with both plans' sets. Rounds of two or more
 * exercises keep them together as a `loop`, with the group's rest.
 */
export function runPlans(nodes: readonly LedgerNode[]): RunPlan[] {
  const plans: RunPlan[] = [];
  const add = (exercise: LedgerExercise, loop: string | null, rest: string) => {
    const name = cleanAgendaText(exercise.name);
    if (!name) return;
    const plan: RunPlan = { name, prescribed: exercise.prescribed, sets: plannedRounds(exercise.sets), cue: exercise.cue, rest: exercise.rest || rest, loop, demo: exercise.demo };
    const last = plans.at(-1);
    if (last?.name !== name) { plans.push(plan); return; }
    plans[plans.length - 1] = {
      ...last,
      prescribed: [last.prescribed, plan.prescribed].filter(Boolean).join(', then '),
      sets: [...last.sets, ...plan.sets],
      cue: last.cue === plan.cue ? last.cue : [last.cue, plan.cue].filter(Boolean).join('\n'),
      rest: last.rest || plan.rest,
      demo: last.demo ?? plan.demo,
    };
  };
  const walk = (node: LedgerNode, loop: string | null, rest: string) => {
    if (node.kind === 'exercise') { add(node, loop, rest); return; }
    // The ledger's label counts "rounds" only when several exercises repeat together, and "sets" for one.
    const loops = node.children.length > 1 && /\brounds\b/.test(node.label);
    node.children.forEach((child) => walk(child, loops ? node.key : loop, node.rest || rest));
  };
  nodes.forEach((node) => walk(node, null, ''));
  return plans;
}

/** An exercise with no plan behind it: typed in, or picked from the library. */
export const barePlan = (name: string, demo: DemoMedia | null = null): RunPlan =>
  ({ name: cleanAgendaText(name), prescribed: '', sets: [], cue: '', rest: '', loop: null, demo });

let lastId = 0;
export const runItem = (plan: RunPlan): RunItem => ({ ...plan, id: `run-${++lastId}`, done: 0, closed: false, original: null });

/** Adds an exercise after the current one. A blank name adds nothing. */
export function addRunItem(sheet: RunSheet, { name, demo }: RunChoice): RunSheet {
  const plan = barePlan(name, demo);
  return plan.name ? addAgendaLine(sheet, runItem(plan)) : sheet;
}

export const isFinished = (item: RunItem) => item.closed || (item.sets.length > 0 && item.done >= item.sets.length);

const change = (sheet: RunSheet, id: string, edit: (item: RunItem) => RunItem): RunSheet =>
  ({ ...sheet, items: sheet.items.map((item) => (item.id === id ? edit(item) : item)) });

/**
 * Swaps the exercise on a line and keeps its place, sets, rest and the sets
 * done so far. The cue was for the old exercise, so it goes. Choosing the
 * planned exercise again puts it back as it was.
 */
export function swapRunItem(sheet: RunSheet, id: string, choice: RunChoice): RunSheet {
  const name = cleanAgendaText(choice.name);
  if (!name) return sheet;
  return change(sheet, id, (item) => {
    const original = item.original ?? { name: item.name, cue: item.cue, demo: item.demo };
    return name === original.name ? { ...item, ...original, original: null } : { ...item, name, demo: choice.demo, cue: '', original };
  });
}

/** Where to go once the exercise at `from` has had a set: the other exercises of its rounds first, then the next unfinished line, then any passed over. */
function nextUp(items: readonly RunItem[], from: number): number {
  const { loop } = items[from]!;
  const open = items.flatMap((item, index) => (isFinished(item) ? [] : [index]));
  const round = loop === null ? [] : open.filter((index) => items[index]!.loop === loop);
  if (round.length) return round.reduce((best, index) => (items[index]!.done < items[best]!.done ? index : best));
  if (!isFinished(items[from]!)) return from;
  return open.find((index) => index > from) ?? open[0] ?? from;
}

/** One more set done on the current exercise. `rest` is what to rest for now: nothing until the last exercise of a round. */
export function finishSet(sheet: RunSheet): { sheet: RunSheet; rest: number | null } {
  const item = sheet.items[sheet.index];
  if (!item) return { sheet, rest: null };
  const { items } = change(sheet, item.id, (current) => ({ ...current, done: current.done + 1, closed: false }));
  const index = nextUp(items, sheet.index);
  const midRound = item.loop !== null && index > sheet.index && items[index]!.loop === item.loop;
  return { sheet: { ...sheet, items, index }, rest: midRound ? null : parseRest(item.rest) };
}

/** Takes back the last set of a line and returns to it. */
export function undoSet(sheet: RunSheet, id: string): RunSheet {
  const index = sheet.items.findIndex((item) => item.id === id);
  if (index < 0) return sheet;
  return { ...change(sheet, id, (item) => ({ ...item, done: Math.max(0, item.done - 1), closed: false })), index };
}

/** Leaves the current exercise with the sets it has. */
export function moveOn(sheet: RunSheet): RunSheet {
  const item = sheet.items[sheet.index];
  if (!item) return sheet;
  const { items } = change(sheet, item.id, (current) => ({ ...current, closed: true }));
  return { ...sheet, items, index: nextUp(items, sheet.index) };
}

/** A written rest as milliseconds: "90 s", "60-90s" (the shorter), "2 min", "1:30", "1 min 30 s". Null when it names no time, such as "as needed". */
export function parseRest(text: string): number | null {
  const clock = /^\s*(\d{1,2}):([0-5]\d)/.exec(text);
  const spoken = /^\s*(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*\d+(?:\.\d+)?)?\s*(m|s|$)[a-z]*\.?(?:\s*(\d+)\s*s)?/i.exec(text);
  const seconds = clock ? Number(clock[1]) * 60 + Number(clock[2])
    : spoken ? Number(spoken[1]) * (spoken[2]!.toLowerCase() === 'm' ? 60 : 1) + Number(spoken[3] ?? 0)
    : 0;
  const ms = Math.round(seconds * 1000);
  return ms > 0 && ms <= SIGNAL_TIMER_MAX_MS ? ms : null;
}

/** The live note's line for a finished set. It says what was counted (reps, and the load when one is given, in pounds unless the plan is in kilograms), and keeps the plan apart from it. */
export function setNoteLine(item: RunItem, reps: number, load = 0, unit: 'lb' | 'kg' = 'lb'): string {
  const set = item.done + 1;
  const planned = item.sets[item.done];
  const counted = [reps ? `${reps} ${reps === 1 ? 'rep' : 'reps'}` : '', load ? `${reps ? 'at ' : ''}${load} ${unit}` : ''].filter(Boolean).join(' ') || 'done';
  return `${item.name}, set ${set}: ${counted}${planned && planned !== '—' ? ` (plan ${planned})` : ''}`;
}
