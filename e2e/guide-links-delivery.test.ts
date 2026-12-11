import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { D1Database } from '@cloudflare/workers-types';
import { registerDashboardGuides, resetDashboardGuides } from '../src/lib/dashboardGuides';
import { SAMPLE_DASHBOARD_GUIDES } from './support/sample-guides';
import { loadClientWorkout } from '../src/lib/clientDashboardData';
import { exerciseGuideLinksFromRows, loadExerciseGuideLinks, resolveExerciseGuideLinks } from '../src/lib/exerciseGuideDelivery';
import type { Prescription, ProgramDay } from '../src/lib/programGroups';

type Binding = string | number | null;

/** Production schema plus every migration on SQLite, behind the slice of D1 delivery reads. */
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  sqlite.exec(`
    INSERT INTO exercises(id,name,is_active) VALUES(1,'Box Squat',1),(2,'Goblet Squat',1),(3,'Romanian Deadlift',1),(4,'Bench Press',1),(5,'Old Hinge',0);
    INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:box-squat'),(2,'exercise:goblet-squat'),(3,'exercise:rdl'),(4,'exercise:bench'),(5,'exercise:old-hinge');
    INSERT INTO exercise_aliases(exercise_id,alias,normalized_alias) VALUES(2,'Cup Squat','cup squat');
    -- Display order, not slug or insertion order, decides the order a client reads.
    INSERT INTO exercise_guides(exercise_id,guide_slug,display_order) VALUES(1,'squat',1),(1,'cars',0);
    INSERT INTO exercise_guides(exercise_id,guide_slug,display_order) VALUES(2,'pails-rails',0);
    -- A retired slug and the non-anchorable Install Guide never reach a client.
    INSERT INTO exercise_guides(exercise_id,guide_slug,display_order) VALUES(3,'retired-guide',0),(3,'install',1);
    INSERT INTO exercise_guides(exercise_id,guide_slug,display_order) VALUES(5,'cars',0);
  `);
  const statement = (sql: string, params: Binding[] = []) => ({
    sql,
    bind: (...values: Binding[]) => statement(sql, values),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
  });
  const queries: string[] = [];
  const db = { prepare: (sql: string) => { queries.push(sql); return statement(sql); } } as unknown as D1Database;
  return { sqlite, db, queries };
}

const prescription = (name: string, exerciseStableId?: string, extra: Partial<Prescription> = {}): Prescription => ({
  kind: 'prescription', occurrenceId: `occurrence:${name}:${exerciseStableId ?? 'legacy'}`, name,
  ...(exerciseStableId ? { exerciseStableId } : {}),
  perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '', ...extra,
});

const day = (children: Prescription[]): ProgramDay => ({
  date: '2026-10-26', title: 'Guide Links', nodes: [{ kind: 'group', rounds: 3, title: 'Main', children }],
});

const leaves = (days: ProgramDay[]) => (days[0].nodes[0] as { children: Array<Prescription & { guides?: unknown }> }).children;

const cars = { slug: 'cars', title: 'CARs', path: '/dashboard/guides/cars' };
const squat = { slug: 'squat', title: 'Squat mechanics', path: '/dashboard/guides/squat' };
const pailsRails = { slug: 'pails-rails', title: 'PAILs & RAILs', path: '/dashboard/guides/pails-rails' };

test.beforeEach(() => registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES));
test.afterEach(() => resetDashboardGuides());

test('an identified Prescription carries its Exercise’s Guide Links in display order, titled from the registry', async () => {
  const { db, queries } = fixture();
  const plan = [day([prescription('Authored box squat name', 'exercise:box-squat')])];
  const resolved = resolveExerciseGuideLinks(plan, await loadExerciseGuideLinks(db, plan));
  assert.deepEqual(leaves(resolved)[0].guides, [cars, squat]);
  assert.equal(leaves(resolved)[0].name, 'Authored box squat name', 'the authored Prescription is otherwise untouched');
  assert.equal(queries.length, 1, 'one query reads every Guide Link');
  assert.match(queries[0], /JOIN exercise_identities/);
});

test('a legacy name-only Prescription resolves by normalised canonical name or alias', async () => {
  const { db } = fixture();
  const plan = [day([prescription('  BOX squat '), prescription('Cup Squat')])];
  const [byName, byAlias] = leaves(resolveExerciseGuideLinks(plan, await loadExerciseGuideLinks(db, plan)));
  assert.deepEqual(byName.guides, [cars, squat]);
  assert.deepEqual(byAlias.guides, [pailsRails]);
});

test('Prescriptions without deliverable Guide Links come out exactly as authored', async () => {
  const { db } = fixture();
  const authored = [
    prescription('Bench Press', 'exercise:bench'),
    // Only a retired slug and Install are linked: both are skipped, so no block.
    prescription('Romanian Deadlift', 'exercise:rdl'),
    // An identified Prescription never falls back to its name.
    prescription('Box Squat', 'exercise:not-in-library'),
    prescription('Unknown legacy move'),
  ];
  const plan = [day(authored)];
  const resolved = leaves(resolveExerciseGuideLinks(plan, await loadExerciseGuideLinks(db, plan)));
  assert.deepEqual(resolved, authored);
  for (const item of resolved) assert.equal('guides' in item, false, item.name);
});

test('an archived Exercise’s Guide Links still follow the Prescriptions that name it', async () => {
  const { db } = fixture();
  const plan = [day([prescription('Old Hinge', 'exercise:old-hinge')])];
  assert.deepEqual(leaves(resolveExerciseGuideLinks(plan, await loadExerciseGuideLinks(db, plan)))[0].guides, [cars]);
});

test('a canonical name outranks another Exercise’s alias', () => {
  const links = exerciseGuideLinksFromRows([
    { exerciseStableId: 'exercise:a', name: 'Front Squat', aliases: '["box squat"]', guideSlug: 'cars' },
    { exerciseStableId: 'exercise:b', name: 'Box Squat', aliases: '[]', guideSlug: 'squat' },
  ]);
  assert.deepEqual(links.byName.get('box squat'), [squat]);
});

test('an alias never claims a name another Exercise holds as its canonical name, guided or not', async () => {
  const { sqlite, db } = fixture();
  // Bench Press (no Guide Links) is the canonical holder; Goblet Squat once used the name.
  sqlite.exec(`INSERT INTO exercise_aliases(exercise_id,alias,normalized_alias) VALUES(2,'Bench Press','bench press')`);
  const days = [day([prescription('Bench Press'), prescription('Cup Squat')])];
  const [bench, cup] = leaves(resolveExerciseGuideLinks(days, await loadExerciseGuideLinks(db, days)));
  assert.equal('guides' in bench, false, 'Bench Press stays unguided');
  assert.deepEqual(cup.guides, [pailsRails], 'an unclaimed alias still resolves');
});

test('a plan with no Prescriptions does not read Guide Links', async () => {
  const { db, queries } = fixture();
  const links = await loadExerciseGuideLinks(db, [{ date: '2026-10-26', title: 'Rest', nodes: [] }]);
  assert.equal(links.byStableId.size, 0);
  assert.equal(queries.length, 0);
});

test('loadClientWorkout delivers Guide Links, and a failing lookup leaves the workout intact', async () => {
  const { db } = fixture();
  const authored = [prescription('Box Squat', 'exercise:box-squat'), prescription('Box Squat'), prescription('Bench Press', 'exercise:bench')];
  const target = { exists: true, archived: false, email: 'client@example.com', clientData: { name: 'Client', trainingPlan: [day(authored)] } };
  const now = new Date('2026-10-26T12:00:00Z');

  const workout = await loadClientWorkout(db, target, 'client@example.com', now);
  const [identified, legacy, bench] = leaves(workout.plan);
  assert.deepEqual(identified.guides, [cars, squat]);
  assert.deepEqual(legacy.guides, [cars, squat]);
  assert.equal('guides' in bench, false);
  assert.equal('guides' in authored[0], false, 'the stored plan is never written to');

  const failing = { prepare: (sql: string) => {
    if (sql.includes('exercise_guides')) throw new Error('no such table: exercise_guides');
    return (db as unknown as { prepare: (sql: string) => unknown }).prepare(sql);
  } } as unknown as D1Database;
  const originalError = console.error;
  console.error = () => {};
  try {
    const degraded = await loadClientWorkout(failing, target, 'client@example.com', now);
    assert.equal(degraded.available, true);
    assert.deepEqual(leaves(degraded.plan), authored);
  } finally { console.error = originalError; }
});

test('loadClientWorkout does not deliver a legacy videoUploadUrl from the stored plan (#340)', async () => {
  const { db } = fixture();
  const clientData = { name: 'Client', videoUploadUrl: 'https://legacy.example/upload', trainingPlan: [day([prescription('Box Squat', 'exercise:box-squat')])] };
  const target = { exists: true, archived: false, email: 'client@example.com', clientData };
  const workout = await loadClientWorkout(db, target, 'client@example.com', new Date('2026-10-26T12:00:00Z'));
  assert.equal(workout.available, true);
  assert.equal('videoUploadUrl' in workout, false);
  assert.equal(clientData.videoUploadUrl, 'https://legacy.example/upload', 'the stored plan is left alone');
});
