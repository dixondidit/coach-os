import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Group, Prescription, ProgramDay, RoundDetail } from '../src/lib/programGroups';
import { FINISHED, effortWords, parseWorkoutPlace, placeIndex, plannedWords, workoutSteps } from '../src/lib/workoutSteps';

// Issue #126, piece 3: the client's workout one exercise at a time. The view
// draws what these say, so the words and the order are pinned here.

const row = (reps: string, load = '', rpe = '', duration?: string): RoundDetail => ({ reps, load, rpe, ...(duration ? { duration } : {}) });
const move = (name: string, perRound: RoundDetail[], notes = ''): Prescription => ({
    kind: 'prescription', occurrenceId: `occ:${name}`, name, perRound, uniform: perRound.length === 1, notes,
});
const group = (rounds: number, children: Array<Group | Prescription>, extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });
const day = (...nodes: Array<Group | Prescription>): ProgramDay => ({ date: '2026-11-13', title: 'Friday', nodes });
const only = (node: Group | Prescription) => workoutSteps(day(node))[0];

test('one set reads as a person would say it, and keeps words it cannot read', () => {
    assert.equal(plannedWords(row('10', '53 lb')), '10 reps at 53 lb');
    assert.equal(plannedWords(row('1', '20#')), '1 rep at 20 lb');
    assert.equal(plannedWords(row('8/side', '25 lb')), '8 reps each side at 25 lb');
    assert.equal(plannedWords(row('8 per side')), '8 reps each side');
    assert.equal(plannedWords(row('8-10', 'red band')), '8-10 reps, red band');
    assert.equal(plannedWords(row('10', 'BW')), '10 reps, bodyweight');
    assert.equal(plannedWords(row('25s')), '25 seconds');
    assert.equal(plannedWords(row('30 seconds/side')), '30 seconds each side');
    assert.equal(plannedWords(row('2 min')), '2 minutes');
    assert.equal(plannedWords(row('', '', '', '0:30')), '30 seconds');
    assert.equal(plannedWords(row('10', '', '', ':05')), '10 reps with a 5 seconds hold');
    assert.equal(plannedWords(row('AMRAP', '40 kg')), 'AMRAP at 40 kg');
    assert.equal(plannedWords(row('', '-')), '');
    assert.equal(effortWords('7.5'), 'Effort 7.5 out of 10');
    assert.equal(effortWords('easy'), 'Effort: easy');
    assert.equal(effortWords(''), '');
});

test('straight sets say their count, effort and rest in one place', () => {
    const step = only(group(3, [move('Front Squat', [row('6', '95 lb', '8')])], { title: 'Strength', rest: '2 min' }));
    assert.equal(step.sectionTitle, 'Strength');
    assert.equal(step.headline, '3 sets of 6 reps at 95 lb');
    assert.deepEqual(step.facts, ['Effort 8 out of 10', 'Rest 2 min between sets']);
    assert.equal(step.together, null);
    assert.equal(step.repeatLabel, 'Set');
});

test('a superset is one step per exercise, each naming what it is done in rounds with', () => {
    const steps = workoutSteps(day(group(3, [
        move('Goblet Squat', [row('10', '53 lb', '7.5')], '2-second pause in the hole.'),
        move('Single-Arm Dumbbell Row', [row('10', '45 lb')]),
    ], { title: 'Lower + Push Superset', rest: '90s' }), group(2, [move('Copenhagen Plank', [row('25s')])], { title: 'Trunk Finisher' })));
    assert.deepEqual(steps.map((step) => step.prescription.name), ['Goblet Squat', 'Single-Arm Dumbbell Row', 'Copenhagen Plank']);
    assert.equal(steps[0].headline, '10 reps at 53 lb');
    assert.deepEqual(steps[0].facts, ['3 rounds', 'Effort 7.5 out of 10', 'Rest 90s between rounds']);
    assert.equal(steps[0].together, 'In rounds with Single-Arm Dumbbell Row');
    assert.equal(steps[1].together, 'In rounds with Goblet Squat');
    assert.equal(steps[0].repeatLabel, 'Round');
    assert.equal(steps[2].headline, '2 sets of 25 seconds');
    assert.equal(steps[2].section, 1);
    assert.equal(steps[0].key, 'occ:Goblet Squat');
});

test('a block inside a one-pass section keeps its own rounds, and a circuit lists every partner', () => {
    const steps = workoutSteps(day(group(1, [
        group(3, [move('Bench Press', [row('12')]), move('Seated Row', [row('12')])]),
        group(4, [move('Curl', [row('15')])], { rest: '45s' }),
        group(2, [move('A', [row('5')]), move('B', [row('5')]), move('C', [row('5')])]),
    ], { title: 'Strength' })));
    assert.equal(steps[0].together, 'In rounds with Seated Row');
    assert.deepEqual(steps[0].facts, ['3 rounds']);
    assert.equal(steps[2].headline, '4 sets of 15 reps');
    assert.deepEqual(steps[2].facts, ['Rest 45s between sets']);
    assert.equal(steps[2].together, null);
    assert.equal(steps[3].together, 'In rounds with B and C');
});

test('sets that change are written out one by one', () => {
    const ramp = [row('8', '135 lb', '7'), row('8', '145 lb', '7.5'), row('8', '155 lb', '8')];
    const alone = only(group(3, [move('Romanian Deadlift', ramp)], { title: 'Main' }));
    assert.equal(alone.headline, '3 sets, each one different');
    assert.deepEqual(alone.sets, [
        { label: 'Set 1', words: '8 reps at 135 lb, effort 7 out of 10' },
        { label: 'Set 2', words: '8 reps at 145 lb, effort 7.5 out of 10' },
        { label: 'Set 3', words: '8 reps at 155 lb, effort 8 out of 10' },
    ]);
    const shared = only(group(3, [move('Romanian Deadlift', ramp), move('Split Squat', [row('8')])], { title: 'Main' }));
    assert.equal(shared.headline, '3 rounds, each one different');
    assert.equal(shared.sets[1].label, 'Round 2');
    assert.equal(shared.together, 'In rounds with Split Squat');
    // A round with no saved detail is said, not invented; rows never outnumber the group's rounds.
    const short = only(group(3, [move('Press', [row('5'), row('3')])]));
    assert.deepEqual(short.sets.map((set) => set.words), ['5 reps', '3 reps', 'nothing set']);
});

test('sides, nested sets and group notes come through in words', () => {
    const steps = workoutSteps(day(group(3, [
        group(1, [move('Side Plank', [row('30s')])], { sideOrder: 'right-left' }),
        group(2, [move('Face Pull', [row('15')])]),
    ], { title: 'Circuit', notes: 'Keep it moving.', notesHtml: '<p>Keep it moving.</p>' }), move('Walk', [row('5 min')])));
    assert.equal(steps[0].sides, 'Right side first, then left');
    assert.equal(steps[0].together, 'In rounds with Face Pull');
    assert.equal(steps[1].headline, '2 sets of 15 reps each round');
    assert.deepEqual(steps[1].facts, ['3 rounds']);
    assert.deepEqual(steps[0].groupNotes, [{ title: 'Circuit', html: '<p>Keep it moving.</p>', text: 'Keep it moving.' }]);
    // An exercise outside any group is a step of its own with nothing around it.
    assert.deepEqual({ headline: steps[2].headline, facts: steps[2].facts, sectionTitle: steps[2].sectionTitle, key: steps[2].key },
        { headline: '5 minutes', facts: [], sectionTitle: '', key: 'occ:Walk' });
});

test('a kept place finds its exercise again, and is dropped when it no longer fits the day', () => {
    const steps = [{ key: 'occ:a' }, { key: 'occ:b' }, { key: 'occ:c' }];
    const place = (at: string, date = '2026-11-13') => parseWorkoutPlace(JSON.stringify({ date, at, open: true }));
    assert.equal(placeIndex(place('occ:b'), '2026-11-13', steps), 1);
    assert.equal(placeIndex(place(FINISHED), '2026-11-13', steps), 3);
    // Another day, or an exercise the coach has since removed: start from the top.
    assert.equal(placeIndex(place('occ:b', '2026-11-12'), '2026-11-13', steps), null);
    assert.equal(placeIndex(place('occ:gone'), '2026-11-13', steps), null);
    // The coach reordered the day: the place follows the exercise, not its old position.
    assert.equal(placeIndex(place('occ:b'), '2026-11-13', [{ key: 'occ:b' }, { key: 'occ:a' }]), 0);
    assert.equal(parseWorkoutPlace('not json'), null);
    assert.equal(parseWorkoutPlace(JSON.stringify({ date: 5 })), null);
    assert.deepEqual(parseWorkoutPlace(JSON.stringify({ date: '2026-11-13', at: 'occ:a' })), { date: '2026-11-13', at: 'occ:a', open: false });
});
