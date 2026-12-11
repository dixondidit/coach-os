import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isGroup, isPrescription, prescriptionLeaves, type Group, type ProgramNode } from '../src/lib/programGroups';
import { foldRounds, sessionToDay, type RoundsFold } from '../tools/coach-os/src/lib/programGroups';

/**
 * The replay test — where all the correctness of the grouping migration is
 * (#141 §10.1).
 *
 * The migration writes on first invocation: no dry run, no per-client
 * comparison, no run-time self-check, and no human sees the data between
 * conversion and write. That was chosen so the run completes unattended, and
 * it puts the entire correctness burden here. So this replays the converter
 * against a compact synthetic multi-shape fixture (`e2e/fixtures/published-plans.json`)
 * covering nested sections, rest, hold duration, stable identities, composed
 * media, legacy demo links, and every legacy `sets` fold shape.
 */

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturePath = path.join(rootDir, 'e2e/fixtures/published-plans.json');

type LegacyExercise = Record<string, unknown> & { name: string };
type LegacySection = { title?: string; notes?: string; exercises?: LegacyExercise[] };
type LegacySession = { date: string; title: string; sections?: LegacySection[] };
type PlanFixture = { email: string; data: { name: string; trainingPlan?: LegacySession[] } };

function loadFixture(): PlanFixture[] {
  if (!existsSync(fixturePath)) {
    throw new Error(`Missing ${path.relative(rootDir, fixturePath)} — generate it with: npm run fixture:plans`);
  }
  return JSON.parse(readFileSync(fixturePath, 'utf-8')) as PlanFixture[];
}

const sessionsOf = (plans: PlanFixture[]): LegacySession[] =>
  plans.flatMap((plan) => plan.data.trainingPlan ?? []);

const flatExercises = (session: LegacySession): LegacyExercise[] =>
  (session.sections ?? []).flatMap((section) => section.exercises ?? []);

const groupOfOne = (node: ProgramNode): Group => {
  assert.ok(isGroup(node), 'every converted exercise is a group-of-one');
  assert.equal(node.children.length, 1);
  assert.equal(node.title, undefined, 'a group-of-one carries no title');
  return node;
};

test('every published session converts to the tree with nothing lost', () => {
  const plans = loadFixture();
  const sessions = sessionsOf(plans);
  assert.ok(sessions.length > 0, 'the fixture holds published sessions');

  let prescriptions = 0;
  let withMedia = 0;
  let withStableId = 0;
  let withSectionNotes = 0;
  let withRest = 0;
  let withDuration = 0;

  for (const session of sessions) {
    const day = sessionToDay(session);
    const legacySections = session.sections ?? [];

    assert.equal(day.date, session.date);
    assert.equal(day.title, session.title);
    assert.equal(day.nodes.length, legacySections.length, 'a section becomes exactly one top-level group');

    legacySections.forEach((section, index) => {
      const node = day.nodes[index];
      assert.ok(isGroup(node), 'a section is a titled top-level group');
      assert.equal(node.rounds, 1, 'a section does not itself repeat');
      assert.equal(node.title, section.title ?? '');
      if (section.notes) {
        withSectionNotes += 1;
        assert.equal(node.notes, section.notes, 'section notes come across — the drop is what made them unauthorable');
      } else {
        assert.ok(!('notes' in node), 'a section without notes gains no empty field');
      }

      const exercises = section.exercises ?? [];
      assert.equal(node.children.length, exercises.length);

      exercises.forEach((exercise, position) => {
        prescriptions += 1;
        const wrapper = groupOfOne(node.children[position]);
        const [prescription] = wrapper.children;
        assert.ok(isPrescription(prescription));

        const folded = foldRounds(String(exercise.sets ?? ''), String(exercise.reps ?? ''));
        assert.equal(wrapper.rounds, folded.rounds, `${exercise.name}: the round count comes off the stored sets`);
        assert.ok(wrapper.rounds >= 1, 'every migrated group has at least one round — the rounds:0 sentinel is unreachable');
        if (exercise.rest) {
          withRest += 1;
          assert.equal(wrapper.rest, exercise.rest, 'rest moves to the group that repeats');
        } else {
          assert.ok(!('rest' in wrapper), 'no rest means no empty group field');
        }

        assert.equal(prescription.name, exercise.name, 'Canonical Names are carried verbatim');
        assert.equal(prescription.uniform, true, 'a flat exercise was never a ramp');
        assert.deepEqual(prescription.perRound, [{
          reps: folded.reps,
          load: String(exercise.load ?? ''),
          rpe: '',
          ...(exercise.duration ? { duration: exercise.duration } : {}),
        }]);
        if (exercise.duration) withDuration += 1;
        assert.equal(prescription.notes, exercise.notes ?? '');

        if (exercise.exerciseStableId) {
          withStableId += 1;
          assert.equal(prescription.exerciseStableId, exercise.exerciseStableId, 'Exercise identity is carried untouched');
        } else {
          assert.equal(prescription.exerciseStableId, undefined);
        }

        if (exercise.exerciseMedia) {
          withMedia += 1;
          assert.deepEqual(prescription.exerciseMedia, exercise.exerciseMedia, 'composed Exercise Media is carried untouched');
        } else {
          assert.ok(!('exerciseMedia' in prescription), 'no media means no key, not an empty array');
        }

        assert.deepEqual(prescription.demo, exercise.demo);
        assert.ok(!('rest' in prescription), 'rest is not duplicated on the exercise');
        assert.ok(!('duration' in prescription), 'duration lives in the round detail, not on the exercise');
        assert.ok(!('sets' in prescription), 'sets does not exist on the wire — the round count is on the group');
      });
    });
  }

  // The fixture is only proof if it contains the things conversion has to carry.
  // A fixture generated from a stale `db:pull` copy predates the media identity
  // rollout and would pass every assertion above while proving nothing about
  // the 1023 prescriptions that actually carry composed media — so say which
  // coverage is missing rather than failing on a bare boolean.
  const coverage = `${sessions.length} sessions / ${prescriptions} prescriptions, ` +
    `${withMedia} carrying media, ${withStableId} carrying stable identity, ${withSectionNotes} sections with notes, ` +
    `${withRest} with rest, ${withDuration} with hold duration`;
  const missingHint = `Update e2e/fixtures/published-plans.json (${coverage})`;
  assert.ok(withMedia > 0, `The fixture carries no composed Exercise Media. ${missingHint}`);
  assert.ok(withStableId > 0, `The fixture carries no Exercise stable identity. ${missingHint}`);
  assert.ok(withSectionNotes > 0, `The fixture carries no section notes. ${missingHint}`);
  assert.ok(withRest > 0, `The fixture carries no rest values. ${missingHint}`);
  assert.ok(withDuration > 0, `The fixture carries no hold durations. ${missingHint}`);
  console.log(`Replayed ${coverage}`);
});

test('the published-plans fixture stays compact and synthetic with zero production media URLs', () => {
  const bytes = statSync(fixturePath).size;
  assert.ok(bytes < 64 * 1024, `expected compact synthetic fixture (<64 KB), got ${bytes} bytes`);
  const raw = readFileSync(fixturePath, 'utf8');
  assert.doesNotMatch(raw, /imagedelivery\.net|cloudflarestream\.com/i);
});

test('the leaf walker reads the converted tree back as the flat list it came from', () => {
  for (const session of sessionsOf(loadFixture())) {
    const day = sessionToDay(session);
    const leaves = prescriptionLeaves(day);
    const flat = flatExercises(session);

    assert.deepEqual(leaves.map((leaf) => leaf.prescription.name), flat.map((exercise) => exercise.name));
    assert.deepEqual(
      leaves.map((leaf) => leaf.rounds),
      flat.map((exercise) => foldRounds(String(exercise.sets ?? ''), String(exercise.reps ?? '')).rounds),
      'what history used to read as `sets` is what the walker now reports as rounds',
    );
  }
});

test('a converted session draws a rail wherever the old one said it repeated', () => {
  // #132 hands this over: a session that renders no rails where the old one
  // said "(3X)" is a failed conversion. A rail is drawn by `rounds > 1`.
  let repeating = 0;
  for (const session of sessionsOf(loadFixture())) {
    const leaves = prescriptionLeaves(sessionToDay(session));
    flatExercises(session).forEach((exercise, index) => {
      const sets = Number.parseInt(String(exercise.sets ?? ''), 10);
      if (!Number.isFinite(sets) || sets <= 1) return;
      repeating += 1;
      assert.equal(leaves[index].rounds, sets, `${exercise.name} keeps the round count that draws its rail`);
    });
  }
  assert.ok(repeating > 0, 'production has repeating prescriptions to draw rails for');
});

test('every sets value the fold rule interprets is reported rather than escalated', () => {
  const folds: RoundsFold[] = [];
  for (const session of sessionsOf(loadFixture())) sessionToDay(session, folds);

  for (const fold of folds) {
    assert.ok(fold.rounds >= 1, `${fold.sets} folded to a usable round count`);
    assert.ok(fold.repsAfter.includes(fold.repsBefore) || fold.repsBefore === '',
      'an interpreted sets value never overwrites the reps it was folded into');
  }
  const shapes = [...new Set(folds.map((fold) => fold.sets))].sort();
  console.log(`Fold report: ${folds.length} prescriptions, distinct sets values ${JSON.stringify(shapes)}`);
});
