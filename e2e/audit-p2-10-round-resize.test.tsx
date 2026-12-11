import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';
import './support/css-modules';
import { clientDataSchema, rampRoundsPublicationError } from '../src/lib/planPublication';
import { governedRoundDetails, rampRoundMismatches, type Group, type Prescription, type ProgramDay, type RoundDetail } from '../src/lib/programGroups';
import { fitRampToRounds, groupChildren, nodeAt, setRoundDetail, setRoundsAt, ungroupAt } from '../tools/coach-os/src/lib/programGroups';
import { materializePrescribedHistory } from '../tools/coach-os/src/lib/prescribedHistory';
import { findAll, parseMarkup, textOf } from './support/rendered-markup';

// P2-10: a group's round count governs its direct Prescriptions' ramps. Resizing
// keeps them in step (shrink truncates, grow repeats the final authored round),
// publication refuses a mismatch, and readers never draw rows beyond the count.

// GroupCanvas resolves React from Coach OS's own install, so render with that
// copy: hooks would otherwise be dispatched against a second React instance.
const coachRequire = createRequire(new URL('../tools/coach-os/package.json', import.meta.url));
const CoachReact = coachRequire('react') as typeof import('react');
const { renderToStaticMarkup: renderCoachMarkup } = coachRequire('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = CoachReact;
const { default: ExerciseRow } = await import('../src/components/dashboard/ExerciseRow');
const { default: GroupCanvas } = await import('../tools/coach-os/src/components/GroupCanvas');

const d = (reps: string, load = ''): RoundDetail => ({ reps, load, rpe: '', duration: '' });
const ramp = (name: string, reps: string[], occurrenceId = `occ-${name}`): Prescription => ({
  kind: 'prescription', occurrenceId, name, perRound: reps.map((value, index) => d(value, `${60 + index * 5}kg`)), uniform: false, notes: '',
});
const flat = (name: string, reps = '12'): Prescription => ({ kind: 'prescription', occurrenceId: `occ-${name}`, name, perRound: [d(reps, '20kg')], uniform: true, notes: '' });
const dayOf = (...children: Array<Group | Prescription>): ProgramDay => ({ date: '2026-10-22', title: 'Resize', nodes: [{ kind: 'group', rounds: 1, title: 'Main', children }] });

/** Main → superset ×3 [Bench ramp 10/8/6, Curl uniform, inner ×2 [Row ramp 12/10]]. */
function supersetDay(): ProgramDay {
  const inner: Group = { kind: 'group', rounds: 2, children: [ramp('Row', ['12', '10'])] };
  return dayOf({ kind: 'group', rounds: 3, children: [ramp('Bench', ['10', '8', '6']), flat('Curl'), inner] });
}

const repsOf = (p: Prescription) => p.perRound.map(({ reps }) => reps);

test('shrinking a group truncates its directly governed ramps', () => {
  const day = setRoundsAt(supersetDay(), [0, 0], 2);
  assert.deepEqual(repsOf(nodeAt(day, [0, 0, 0]) as Prescription), ['10', '8']);
  assert.deepEqual((nodeAt(day, [0, 0, 0]) as Prescription).perRound.map(({ load }) => load), ['60kg', '65kg']);
  assert.deepEqual(rampRoundMismatches(day), []);
});

test('growing a group repeats each ramp\'s final authored round', () => {
  const day = setRoundsAt(supersetDay(), [0, 0], 5);
  assert.deepEqual(repsOf(nodeAt(day, [0, 0, 0]) as Prescription), ['10', '8', '6', '6', '6']);
  assert.deepEqual((nodeAt(day, [0, 0, 0]) as Prescription).perRound.map(({ load }) => load), ['60kg', '65kg', '70kg', '70kg', '70kg']);
  assert.deepEqual(rampRoundMismatches(day), []);
});

test('uniform prescriptions stay uniform and nested groups keep their own rounds', () => {
  for (const rounds of [1, 2, 6]) {
    const day = setRoundsAt(supersetDay(), [0, 0], rounds);
    const curl = nodeAt(day, [0, 0, 1]) as Prescription;
    assert.equal(curl.uniform, true);
    assert.deepEqual(repsOf(curl), ['12'], 'a uniform row is never expanded');
    const inner = nodeAt(day, [0, 0, 2]) as Group;
    assert.equal(inner.rounds, 2, 'an independent nested group keeps its own rounds');
    assert.deepEqual(repsOf(inner.children[0] as Prescription), ['12', '10'], 'its ramp follows its own group');
  }
});

test('resizing the nested group resizes only its own ramp', () => {
  const day = setRoundsAt(supersetDay(), [0, 0, 2], 3);
  assert.deepEqual(repsOf(nodeAt(day, [0, 0, 2, 0]) as Prescription), ['12', '10', '10']);
  assert.deepEqual(repsOf(nodeAt(day, [0, 0, 0]) as Prescription), ['10', '8', '6']);
});

test('a straight-set row resize governs its wrapped ramp', () => {
  const day = dayOf({ kind: 'group', rounds: 3, children: [ramp('Squat', ['5', '3', '1'])] });
  assert.deepEqual(repsOf(nodeAt(setRoundsAt(day, [0, 0], 1), [0, 0, 0]) as Prescription), ['5']);
  assert.deepEqual(repsOf(nodeAt(setRoundsAt(day, [0, 0], 4), [0, 0, 0]) as Prescription), ['5', '3', '1', '1']);
});

test('editing a missing round does not invent the other missing rounds', () => {
  // Legacy shape: two rows saved under three rounds.
  const day = dayOf({ kind: 'group', rounds: 3, children: [ramp('Press', ['10', '8'])] });
  const edited = setRoundDetail(day, [0, 0], 2, 'reps', '6', 3);
  assert.deepEqual(repsOf(nodeAt(edited, [0, 0, 0]) as Prescription), ['10', '8', '6']);
  const sparse = dayOf({ kind: 'group', rounds: 4, children: [ramp('Press', ['10'])] });
  assert.deepEqual(repsOf(nodeAt(setRoundDetail(sparse, [0, 0], 3, 'reps', '4', 4), [0, 0, 0]) as Prescription), ['10', '', '', '4']);
});

test('fitting a legacy ramp applies the same documented resize rule', () => {
  const long = dayOf({ kind: 'group', rounds: 2, children: [ramp('Press', ['10', '8', '6'])] });
  assert.deepEqual(repsOf(nodeAt(fitRampToRounds(long, [0, 0], 2), [0, 0, 0]) as Prescription), ['10', '8']);
  const short = dayOf({ kind: 'group', rounds: 4, children: [ramp('Press', ['10', '8'])] });
  assert.deepEqual(repsOf(nodeAt(fitRampToRounds(short, [0, 0], 4), [0, 0, 0]) as Prescription), ['10', '8', '8', '8']);
});

test('readers see exactly the governing round count', () => {
  const long = ramp('Bench', ['10', '8', '6']);
  assert.deepEqual(governedRoundDetails(long, 2).map((detail) => detail?.reps), ['10', '8']);
  assert.deepEqual(governedRoundDetails(ramp('Bench', ['10']), 3).map((detail) => detail?.reps), ['10', undefined, undefined]);
  assert.deepEqual(governedRoundDetails(flat('Curl'), 3).map((detail) => detail?.reps), ['12', '12', '12']);
});

test('the client row draws one ramp row per governing round, never more', () => {
  const html = renderToStaticMarkup(createElement(ExerciseRow, { prescription: ramp('Bench', ['10', '8', '6']), rounds: 2, roundLabel: 'Round' }));
  const rows = findAll(parseMarkup(html), (el) => el.tag === 'tr' && 'data-round-state' in el.attrs);
  assert.deepEqual(rows.map((row) => textOf(row)), ['1 10 60kg', '2 8 65kg']);

  const shortHtml = renderToStaticMarkup(createElement(ExerciseRow, { prescription: ramp('Bench', ['10']), rounds: 3, roundLabel: 'Round' }));
  const shortRows = findAll(parseMarkup(shortHtml), (el) => el.tag === 'tr' && 'data-round-state' in el.attrs);
  assert.deepEqual(shortRows.map((row) => textOf(row)), ['1 10 60kg', '2 — —', '3 — —'], 'an unsaved round reads as a dash, not an invented value');
});

test('the builder flags a mismatched ramp and summarises it by its governing rounds', () => {
  const day = dayOf({ kind: 'group', rounds: 2, children: [ramp('Bench', ['10', '8', '6']), flat('Curl')] });
  const html = renderCoachMarkup(CoachReact.createElement(GroupCanvas, { day, onEdit: () => undefined }));
  assert.match(html, /ramps over 2 rounds · 10 → 8/);
  assert.doesNotMatch(html, /10 → 8 → 6/);
  assert.match(html, /3 rows saved for 2 rounds/);
});

test('publication rejects a governed ramp whose length differs from its rounds', () => {
  const mismatched = dayOf({ kind: 'group', rounds: 2, children: [ramp('Bench', ['10', '8', '6'])] });
  const client = { name: 'Alex', joined: '2026-01-01', trainingPlan: [mismatched] };
  assert.equal(clientDataSchema.safeParse(client).success, true, 'stored historical plans still parse');
  const error = rampRoundsPublicationError([mismatched], null);
  assert.match(error ?? '', /Bench/);
  assert.match(error ?? '', /2026-10-22/);
  assert.match(error ?? '', /3 rows.*2 rounds/);
  assert.equal(rampRoundsPublicationError([setRoundsAt(mismatched, [0, 0], 2)], null), null, 'a resized ramp publishes');
});

test('an unchanged historical day does not block publishing a different day', () => {
  const historical = dayOf({ kind: 'group', rounds: 2, children: [ramp('Bench', ['10', '8', '6'])] });
  const fresh: ProgramDay = { ...dayOf({ kind: 'group', rounds: 3, children: [ramp('Row', ['12', '10', '8'])] }), date: '2026-10-29' };
  assert.equal(rampRoundsPublicationError([historical, fresh], [historical]), null);
  const editedHistorical = { ...historical, title: 'Edited' };
  assert.equal(rampRoundsPublicationError([editedHistorical, fresh], [historical]), null, 'an unrelated edit or media recomposition does not block');
  const newMismatch = dayOf({ kind: 'group', rounds: 2, children: [ramp('Bench', ['10', '8', '6', '4'])] });
  assert.match(rampRoundsPublicationError([newMismatch, fresh], [historical]) ?? '', /Bench/, 'a changed mismatch requires the fix');
});

test('history summarises the governed rounds of a resized ramp', () => {
  const day = setRoundsAt(supersetDay(), [0, 0], 2);
  const bench = materializePrescribedHistory(day).find((row) => row.prescription.name === 'Bench')!;
  assert.equal(bench.sets, '2');
  assert.equal(bench.reps, '10→8');
});

test('grouping keeps a ramp\'s saved rows visible until the coach sets the rounds', () => {
  const day = dayOf({ kind: 'group', rounds: 4, children: [ramp('Squat', ['8', '6', '4', '2'])] }, { kind: 'group', rounds: 3, children: [flat('Row')] });
  const grouped = groupChildren(day, [0], [0, 1], 3);
  assert.deepEqual(repsOf(nodeAt(grouped, [0, 0, 0]) as Prescription), ['8', '6', '4', '2'], 'grouping does not silently drop a saved round');
  assert.equal(rampRoundMismatches(grouped).length, 1, 'the mismatch is reported until resolved');
  const matched = setRoundsAt(grouped, [0, 0], 4);
  assert.deepEqual(repsOf(nodeAt(matched, [0, 0, 0]) as Prescription), ['8', '6', '4', '2'], 'matching the rounds is lossless');
  assert.deepEqual(rampRoundMismatches(matched), []);
});

test('ungrouping a ramp superset keeps each ramp governed by its own rounds', () => {
  const day = dayOf({ kind: 'group', rounds: 3, children: [ramp('Bench', ['10', '8', '6']), flat('Curl')] });
  const dissolved = ungroupAt(day, [0, 0]);
  const section = dissolved.nodes[0] as Group;
  assert.equal(section.children[0].kind, 'group');
  assert.equal((section.children[0] as Group).rounds, 3);
  assert.deepEqual(repsOf((section.children[0] as Group).children[0] as Prescription), ['10', '8', '6']);
  assert.equal(section.children[1].kind, 'prescription', 'a uniform member is handed back bare as before');
  assert.deepEqual(rampRoundMismatches(dissolved), []);
});
