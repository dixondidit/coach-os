import assert from 'node:assert/strict';
import test from 'node:test';
import { selectAgendaLine, seedAgendaLine } from '../src/lib/liveAgendaLine';
import type { LedgerNode, LedgerSet } from '../tools/coach-os/src/lib/dayLedger';
import { addRunItem, barePlan, finishSet, isFinished, moveOn, parseRest, runItem, runPlans, setNoteLine, swapRunItem, undoSet, type RunPlan } from '../tools/coach-os/src/lib/liveRunSheet';
import { similarExercises } from '../tools/coach-os/src/lib/liveShow';

/** The live call's run sheet: the plan read from the ledger, sets, jumps and swaps. Exercise names are made up. */

const sets = (count: number, planned: string): LedgerSet[] => Array.from({ length: count }, (_, index) => ({ round: count > 1 ? index + 1 : null, side: '', planned, done: null, ticked: false }));
const exercise = (name: string, over: Partial<Extract<LedgerNode, { kind: 'exercise' }>> = {}): LedgerNode => ({
  kind: 'exercise', key: name, name, prescribed: '', cue: '', markers: [], rest: '', sets: [], did: '', recorded: 'none', direction: {}, demo: null, ...over });
const group = (label: string, rest: string, children: LedgerNode[]): LedgerNode => ({ kind: 'group', key: `${label}:${children.length}`, title: '', label, rest, notes: '', markers: [], children });
const plan = (name: string, count: number, over: Partial<RunPlan> = {}): RunPlan => ({ ...barePlan(name), sets: Array(count).fill('8 reps'), ...over });
const sheetOf = (...plans: RunPlan[]) => seedAgendaLine(plans.map(runItem));
const now = (sheet: ReturnType<typeof sheetOf>) => sheet.items[sheet.index].name;

test('the plan is read in order, a repeat straight after itself joins its line, and only shared rounds loop', () => {
  const plans = runPlans([
    exercise('  Wall   march ', { prescribed: '2 sets · 5 reps', sets: sets(2, '5 reps'), rest: '60s', cue: 'Tall' }),
    exercise('Wall march', { prescribed: '10 reps', sets: sets(1, '10 reps') }),
    group('Superset · 3 rounds', '90 s', [exercise('Box step', { sets: sets(3, '20 × 8') }), exercise('Band pull', { sets: sets(3, '12 reps') })]),
    group('', '', [exercise('Dead bug', { sets: sets(2, '6 reps'), rest: '45 sec' }), exercise(' ')]),
    exercise('Split squat', { sets: [1, 2].flatMap((round) => (['left', 'right'] as const).map((side) => ({ round, side, planned: round === 2 && side === 'right' ? '6 reps' : '8 reps', done: null, ticked: false }))) }),
  ]);
  assert.deepEqual(plans.map(({ name, sets: all, rest, loop }) => ({ name, sets: all.length, rest, looped: loop !== null })), [
    { name: 'Wall march', sets: 3, rest: '60s', looped: false },
    { name: 'Box step', sets: 3, rest: '90 s', looped: true },
    { name: 'Band pull', sets: 3, rest: '90 s', looped: true },
    { name: 'Dead bug', sets: 2, rest: '45 sec', looped: false },
    { name: 'Split squat', sets: 2, rest: '', looped: false },
  ]);
  assert.equal(plans[0].prescribed, '2 sets · 5 reps, then 10 reps');
  assert.deepEqual(plans[4].sets, ['8 reps per side', 'left 8 reps, right 6 reps']);
});

test('finishing sets rests, moves on after the last one, and comes back for an exercise that was passed over', () => {
  let sheet = selectAgendaLine(sheetOf(plan('A', 2, { rest: '60s' }), plan('B', 1), plan('C', 1)), 1);
  let result = finishSet(sheet);
  assert.equal(now(result.sheet), 'C');
  assert.equal(result.rest, null);
  sheet = finishSet(result.sheet).sheet;
  assert.equal(now(sheet), 'A', 'the skipped exercise is offered once the rest are done');
  result = finishSet(sheet);
  assert.deepEqual([now(result.sheet), result.rest], ['A', 60_000]);
  sheet = finishSet(result.sheet).sheet;
  assert.ok(sheet.items.every(isFinished));
  assert.equal(now(sheet), 'A');
});

test('a superset alternates, resting only at the end of each round', () => {
  const loop = { loop: 'g', rest: '90s' };
  let sheet = sheetOf(plan('A', 2, loop), plan('B', 2, loop), plan('C', 1));
  const seen: [string, number | null][] = [];
  for (let set = 0; set < 4; set++) {
    const result = finishSet(sheet);
    sheet = result.sheet;
    seen.push([now(sheet), result.rest]);
  }
  assert.deepEqual(seen, [['B', null], ['A', 90_000], ['B', null], ['C', 90_000]]);
});

test('undo returns to the set it takes back; moving on early keeps the sets done', () => {
  const start = sheetOf(plan('A', 1), plan('B', 3));
  const done = finishSet(start).sheet;
  const back = undoSet(done, start.items[0].id);
  assert.deepEqual([now(back), back.items[0].done], ['A', 0]);
  const cut = moveOn(finishSet(done).sheet);
  assert.deepEqual([cut.items[1].done, isFinished(cut.items[1])], [1, true]);
});

test('a swap keeps the place, plan and progress, drops the cue, and can be put back', () => {
  const demo = { kind: 'video', id: 'a' } as const;
  let sheet = finishSet(sheetOf(plan('Goblet squat', 3, { cue: 'Slow', demo, rest: '60s' }))).sheet;
  const { id } = sheet.items[0];
  sheet = swapRunItem(sheet, id, { name: ' Box  squat ', demo: null });
  sheet = swapRunItem(sheet, id, { name: 'Leg press', demo: null });
  assert.deepEqual({ ...sheet.items[0], sets: 3 }, { ...plan('Leg press', 3, { rest: '60s' }), sets: 3, id, done: 1, closed: false, original: { name: 'Goblet squat', cue: 'Slow', demo } });
  sheet = swapRunItem(sheet, id, { name: 'Goblet squat', demo: null });
  assert.deepEqual([sheet.items[0].cue, sheet.items[0].demo, sheet.items[0].original, sheet.items[0].done], ['Slow', demo, null, 1]);
  assert.equal(swapRunItem(sheet, id, { name: '  ', demo: null }), sheet);
});

test('an added exercise comes next with no set count, so it stays current until the coach moves on', () => {
  const start = sheetOf(plan('A', 1), plan('B', 1));
  assert.equal(addRunItem(start, { name: ' ', demo: null }), start);
  let sheet = addRunItem(start, { name: 'Leg press', demo: null });
  assert.deepEqual(sheet.items.map((item) => item.name), ['A', 'Leg press', 'B']);
  sheet = finishSet(finishSet(sheet).sheet).sheet;
  assert.equal(now(sheet), 'Leg press');
  assert.equal(now(moveOn(sheet)), 'B');
});

test('written rests are read, and anything without a time starts none', () => {
  for (const [text, seconds] of [['60s', 60], ['90 sec', 90], ['60-90s', 60], ['2 min', 120], ['2–3 min', 120], ['1:30', 90], ['1 min 30 s', 90], ['1.5 minutes', 90], ['45', 45], ['60 seconds between rounds', 60]] as const) {
    assert.equal(parseRest(text), seconds * 1000, text);
  }
  for (const text of ['', 'as needed', '0', '3 breaths', '90 min']) assert.equal(parseRest(text), null, text);
});

test('the note line gives the count, not the plan, as what was done', () => {
  const [item] = sheetOf(plan('Goblet squat', 2, { sets: ['35 × 8', '35 × 6'] })).items;
  assert.equal(setNoteLine({ ...item, done: 1 }, 7), 'Goblet squat, set 2: 7 reps (plan 35 × 6)');
  assert.equal(setNoteLine(item, 0), 'Goblet squat, set 1: done (plan 35 × 8)');
  assert.equal(setNoteLine({ ...item, done: 2 }, 1), 'Goblet squat, set 3: 1 rep');
});

test('similar exercises share tags, the rarer the closer', () => {
  const entry = (name: string, tags: string[], aliases: string[] = []) => ({ name, aliases, tags, demo: null });
  const library = [entry('Goblet squat', ['Lower', 'Squat'], ['Cup squat']), entry('Box squat', ['Lower', 'Squat']), entry('Calf raise', ['Lower']), entry('Hinge', ['Lower']), entry('Row', ['Upper'])];
  assert.deepEqual(similarExercises(library, 'cup squat').map((item) => item.name), ['Box squat', 'Calf raise', 'Hinge']);
  assert.deepEqual(similarExercises(library, 'Unknown'), []);
});
