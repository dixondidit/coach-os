import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyOperations, planHygiene, run } from '../scripts/library-hygiene.mjs';
import { duplicateEvidenceFingerprint } from '../src/lib/libraryQuality.ts';

// Issue #214: the reviewed Exercise hygiene pass. planHygiene is pure, so most of
// this runs on a hand-built snapshot; the run-level tests drive the whole command
// against an injected fetch standing in for the production Library publication API.

const VERSION = 'a'.repeat(64);
const DEMO = (name) => ({ stableId: `exercise-media:${name}`, mediaAssetStableId: null, url: `https://example.test/${name}.mp4`, mediaType: 'video', isPrimary: true, displayOrder: 0, caption: null, accessibilityDescription: null, thumbnail: null });

const tag = (name, governanceStatus = 'canonical') => ({ stableId: `tag:${name.toLowerCase().replaceAll(' ', '-')}`, type: 'tag', name, governanceStatus });
const TAGS = Object.fromEntries(['Instructional', 'Shoulders', 'Hinge', 'Core', 'Legs'].map((name) => [name, tag(name)]));

let nextId = 1;
function exercise(canonicalName, { id = `exercise:${nextId++}`, demo = canonicalName, tags = [], aliases = [], isActive = true, rx = 0 } = {}) {
  return {
    sourceId: nextId, stableId: id, canonicalName, isActive,
    primaryDemo: demo === null ? null : DEMO(demo), media: demo === null ? [] : [DEMO(demo)],
    tags, modalities: [], aliases, historicalPrescriptionCount: rx, directAssignmentCount: 0, malformedLegacyFields: [],
  };
}
const snapshotOf = (exercises, vocabulary = Object.values(TAGS)) => ({ version: VERSION, exercises, vocabulary, resolutions: [], unresolvedPrescriptions: [], mediaAssetTypes: {} });

function fixture() {
  nextId = 1;
  const survivor = exercise('Sumo Wall Sit to Hip Thrust', { id: 'exercise:12', demo: 'sumo', rx: 17 });
  const casingTwin = exercise('Sumo Wall Sit To Hip Thrust', { id: 'exercise:1617', demo: 'sumo', rx: 17 });
  const lat = exercise('TRX Single Arm Lat Pull Ups', { id: 'exercise:1722', demo: 'two-arm', rx: 5 });
  const latTwin = exercise('TRX Single Arm Lat Pullups', { id: 'exercise:1767', demo: 'single-arm', rx: 1 });
  const drifted = exercise('Quad Overhead Banded Row Renamed Since', { id: 'exercise:1615', demo: 'quad-row' });
  const driftedTwin = exercise('Quad Overhead Row', { id: 'exercise:8', demo: 'quad-row' });
  const unrelated = exercise('Alpha Plank', { id: 'exercise:50', demo: 'plank' });
  const unrelatedOther = exercise('Zeta Carry', { id: 'exercise:51', demo: null });
  const retired = exercise('Retired Curl', { id: 'exercise:60', demo: 'curl', isActive: false });
  const retiredTwin = exercise('Retired Curl Twin', { id: 'exercise:61', demo: 'curl' });

  const casing = exercise('Db Swing Lock Offs', { id: 'exercise:1625', demo: 'swing', tags: [TAGS.Instructional, TAGS.Core] });
  const filename = exercise('Bent Arm Gh Cars 001', { id: 'exercise:1693', demo: 'cars' });
  const aliasBlocked = exercise('Kettelbell Standing Teapots', { id: 'exercise:1699', demo: 'teapots' });
  const aliasOwner = exercise('Teapot Carry', { id: 'exercise:70', demo: 'teapot-carry', aliases: ['Kettlebell Standing Teapots'] });
  const nameBlocked = exercise('Standing Calf Raiese', { id: 'draft-39f3', demo: 'calf' });
  const nameOwner = exercise('Standing calf raises ', { id: 'exercise:71', demo: 'calf-2', isActive: false });
  const oldNameIsAlias = exercise('Lunge Walks', { id: 'exercise:72', demo: 'lunge' });
  const lungeAliasHolder = exercise('Walking Lunges', { id: 'exercise:73', demo: 'walking', aliases: ['lunge walks'] });
  const renameDrift = exercise('Already Renamed Elsewhere', { id: 'exercise:74', demo: 'drift' });

  const dumbbell = exercise('Dumbbell Swing', { id: 'exercise:80', demo: 'dumbbell-swing', tags: [TAGS.Instructional, TAGS.Core] });
  const onlyInstructional = exercise('Instructional Only', { id: 'exercise:81', demo: 'only', tags: [TAGS.Instructional] });
  const unchanged = exercise('Hinge Already Tagged', { id: 'exercise:82', demo: 'hinge', tags: [TAGS.Hinge] });
  const unknownTag = exercise('Needs Unknown Tag', { id: 'exercise:83', demo: 'unknown', tags: [TAGS.Instructional] });
  const retiredCarrier = exercise('Retired Carrier', { id: 'exercise:84', demo: 'retired-carrier', tags: [TAGS.Instructional], isActive: false });

  return {
    snapshot: snapshotOf([survivor, casingTwin, lat, latTwin, drifted, driftedTwin, unrelated, unrelatedOther, retired, retiredTwin, casing, filename, aliasBlocked, aliasOwner, nameBlocked, nameOwner, oldNameIsAlias, lungeAliasHolder, renameDrift, dumbbell, onlyInstructional, unchanged, unknownTag, retiredCarrier]),
    byId: (snapshot, id) => snapshot.exercises.find((candidate) => candidate.stableId === id),
  };
}

const decisions = {
  label: 'test',
  notes: ['A note carried into the review.'],
  merges: [
    { survivor: 'exercise:12', survivorName: 'Sumo Wall Sit to Hip Thrust', loser: 'exercise:1617', loserName: 'Sumo Wall Sit To Hip Thrust', primaryDemoSource: '', why: 'Casing twin.' },
    { survivor: 'exercise:1722', survivorName: 'TRX Single Arm Lat Pull Ups', loser: 'exercise:1767', loserName: 'TRX Single Arm Lat Pullups', primaryDemoSource: '', why: 'Spelling twin with conflicting demos and no source.' },
    { survivor: 'exercise:1615', survivorName: 'Quad Overhead Banded Row', loser: 'exercise:8', loserName: 'Quad Overhead Row', primaryDemoSource: '', why: 'Survivor was renamed since the decision.' },
    { survivor: 'exercise:50', survivorName: 'Alpha Plank', loser: 'exercise:51', loserName: 'Zeta Carry', primaryDemoSource: '', why: 'No evidence between these two.' },
    { survivor: 'exercise:60', survivorName: 'Retired Curl', loser: 'exercise:61', loserName: 'Retired Curl Twin', primaryDemoSource: '', why: 'Survivor is inactive.' },
    { survivor: 'exercise:12', survivorName: 'Sumo Wall Sit to Hip Thrust', loser: 'exercise:12', loserName: 'Sumo Wall Sit To Hip Thrust', primaryDemoSource: '', why: 'Copy error: both sides name the survivor.' },
  ],
  renames: [
    { stableId: 'exercise:1625', from: 'Db Swing Lock Offs', to: 'DB Swing Lock Offs', why: 'Case-only change of the same Exercise.' },
    { stableId: 'exercise:1693', from: 'Bent Arm Gh Cars 001', to: 'Bent Arm GH CARs', why: 'Filename-style name.' },
    { stableId: 'exercise:1699', from: 'Kettelbell Standing Teapots', to: 'Kettlebell Standing Teapots', why: 'Typo, but another Exercise holds the new name as an Alias.' },
    { stableId: 'draft-39f3', from: 'Standing Calf Raiese', to: 'Standing Calf Raises', why: 'Typo, but an inactive Exercise already has that name.' },
    { stableId: 'exercise:72', from: 'Lunge Walks', to: 'Walking Lunge Steps', why: 'The old name is already an Alias elsewhere.' },
    { stableId: 'exercise:74', from: 'Name It Used To Have', to: 'Anything', why: 'Name drifted.' },
  ],
  tags: [
    { stableId: 'exercise:80', add: ['Shoulders', 'Hinge', 'Core'], why: 'Drop Instructional, add two names, Core is already there.' },
    { stableId: 'exercise:82', add: ['Hinge'], why: 'Already has it, carries none to drop.' },
    { stableId: 'exercise:83', add: ['Shoulders', 'No Such Tag'], why: 'One name is unknown. CONFIRM.' },
    { stableId: 'exercise:84', add: ['Legs'], why: 'Inactive.' },
  ],
  dropTagFromAllCarriers: ['Instructional'],
  archiveTags: ['Instructional'],
};

const skippedFor = (plan, fragment) => plan.skipped.find((item) => item.what.includes(fragment));

test('a valid merge carries the fingerprint production recomputes, in survivor then loser order', () => {
  const { snapshot, byId } = fixture();
  const plan = planHygiene(snapshot, decisions, { project: false });
  assert.deepEqual(plan.batches.map((batch) => batch.name), ['merges', 'renames', 'tags', 'archive']);
  const merges = plan.batches[0];
  assert.equal(merges.operations.length, 1);
  const expected = duplicateEvidenceFingerprint(byId(snapshot, 'exercise:12'), byId(snapshot, 'exercise:1617'));
  assert.ok(expected, 'the casing twins share name evidence');
  assert.deepEqual(merges.operations[0], {
    stableId: 'merge:exercise:1617',
    field: 'exerciseMerge',
    baselineValue: expected,
    proposedValue: { survivorStableId: 'exercise:12', losingStableId: 'exercise:1617', primaryDemoSourceStableId: '' },
    baselineVersion: VERSION,
  });
  assert.equal(merges.labels.length, 1);
  assert.deepEqual(merges.table.rows[0].slice(0, 5), ['Sumo Wall Sit to Hip Thrust (exercise:12)', '17 Rx', 'Sumo Wall Sit To Hip Thrust (exercise:1617)', '17 Rx', 'no']);
});

test('a merge is skipped for conflicting demos, drift, inactivity, no evidence, or a decision naming one Exercise twice', () => {
  const { snapshot } = fixture();
  const plan = planHygiene(snapshot, decisions, { project: false });
  assert.match(skippedFor(plan, 'TRX Single Arm Lat Pullups').reason, /^Conflicting Primary Demos require an explicit source$/);
  assert.match(skippedFor(plan, 'Quad Overhead Row').reason, /survivor is now named "Quad Overhead Banded Row Renamed Since"/);
  assert.match(skippedFor(plan, 'Zeta Carry').reason, /no duplicate evidence/);
  assert.match(skippedFor(plan, 'Retired Curl Twin').reason, /survivor is no longer active/);
  const copyError = plan.skipped.find((item) => item.reason.startsWith('survivor and loser are the same Exercise'));
  assert.ok(copyError, 'the same-Exercise decision is skipped');
  assert.match(copyError.reason, /Exercises named like the loser: exercise:1617 "Sumo Wall Sit To Hip Thrust" \(active\)/);
  assert.equal(plan.batches[0].operations.length, 1);
});

test('conflicting demos merge once the decision names which side the Primary Demo comes from, and only from the pair', () => {
  const { snapshot } = fixture();
  const withSource = (primaryDemoSource) => planHygiene(snapshot, { merges: [{ ...decisions.merges[1], primaryDemoSource }] }, { batches: ['merges'], project: false });
  const accepted = withSource('exercise:1767');
  assert.equal(accepted.batches[0].operations[0].proposedValue.primaryDemoSourceStableId, 'exercise:1767');
  assert.deepEqual(accepted.batches[0].table.rows[0].slice(4), ['yes', 'exercise:1767']);
  assert.equal(accepted.skipped.length, 0);
  const outsider = withSource('exercise:50');
  assert.equal(outsider.batches[0].operations.length, 0);
  assert.match(outsider.skipped[0].reason, /must be one of the merge pair/);
});

test('a rename keeps its exact baseline and blocks on name, alias, alias-of-old-name, or drift collisions', () => {
  const { snapshot } = fixture();
  const plan = planHygiene(snapshot, decisions, { project: false });
  const renames = plan.batches[1];
  assert.deepEqual(renames.operations, [
    { stableId: 'exercise:1625', field: 'canonicalName', baselineValue: 'Db Swing Lock Offs', proposedValue: 'DB Swing Lock Offs', baselineVersion: VERSION },
    { stableId: 'exercise:1693', field: 'canonicalName', baselineValue: 'Bent Arm Gh Cars 001', proposedValue: 'Bent Arm GH CARs', baselineVersion: VERSION },
  ]);
  assert.match(skippedFor(plan, 'Kettelbell Standing Teapots').reason, /the new name is an Alias of another Exercise: "Teapot Carry" \(exercise:70\)/);
  assert.match(skippedFor(plan, 'Standing Calf Raiese').reason, /another Exercise already uses that name: "Standing calf raises " \(exercise:71\)/);
  assert.match(skippedFor(plan, 'Lunge Walks').reason, /old name already exists as an Alias of "Walking Lunges"/);
  assert.match(skippedFor(plan, 'Name It Used To Have').reason, /is now named "Already Renamed Elsewhere"/);
});

test('renames also guard each other and a Canonical Name production could never match', () => {
  nextId = 1;
  const first = exercise('Foo Bar', { id: 'exercise:1' }); const second = exercise('Foo Baz', { id: 'exercise:2' });
  const padded = exercise('Padded ', { id: 'exercise:3' });
  const snapshot = snapshotOf([first, second, padded]);
  const plan = planHygiene(snapshot, { renames: [
    { stableId: 'exercise:1', from: 'Foo Bar', to: 'Shared Name' },
    { stableId: 'exercise:2', from: 'Foo Baz', to: 'shared name' },
    { stableId: 'exercise:3', from: 'Padded ', to: 'Padded' },
  ] }, { batches: ['renames'], project: false });
  assert.deepEqual(plan.batches[0].operations.map((operation) => operation.stableId), ['exercise:1']);
  assert.match(skippedFor(plan, 'Foo Baz').reason, /another rename in this batch targets the same name/);
  assert.match(skippedFor(plan, 'Padded').reason, /leading or trailing whitespace/);
});

test('the tags batch drops every named Tag from active carriers and adds the decided Tags in vocabulary order', () => {
  const { snapshot } = fixture();
  const plan = planHygiene(snapshot, decisions, { batches: ['tags'], project: false });
  const operations = new Map(plan.batches[0].operations.map((operation) => [operation.stableId, operation]));
  const stable = (...names) => JSON.stringify(names.map((name) => TAGS[name].stableId));
  assert.deepEqual(operations.get('exercise:80'), { stableId: 'exercise:80', field: 'tags', baselineValue: stable('Instructional', 'Core'), proposedValue: stable('Core', 'Shoulders', 'Hinge'), baselineVersion: VERSION });
  assert.deepEqual(operations.get('exercise:81'), { stableId: 'exercise:81', field: 'tags', baselineValue: stable('Instructional'), proposedValue: '[]', baselineVersion: VERSION });
  assert.equal(operations.get('exercise:1625').proposedValue, stable('Core'), 'a carrier outside the add list still loses the dropped Tag');
  assert.ok(!operations.has('exercise:84'), 'an inactive carrier is left alone');
  assert.ok(!operations.has('exercise:82'), 'an Exercise whose tags would not change gets no operation');
  assert.match(skippedFor(plan, 'Hinge Already Tagged').reason, /nothing to change/);
  assert.match(skippedFor(plan, 'Retired Carrier').reason, /not an active Exercise/);
});

test('an unknown Tag name skips that Exercise\'s additions but still drops the Tag, and CONFIRM decisions surface as warnings', () => {
  const { snapshot } = fixture();
  const plan = planHygiene(snapshot, decisions, { batches: ['tags'], project: false });
  const operation = plan.batches[0].operations.find((candidate) => candidate.stableId === 'exercise:83');
  assert.equal(operation.proposedValue, '[]');
  assert.match(skippedFor(plan, 'Needs Unknown Tag').reason, /unknown Tag "No Such Tag"; none of its additions were applied, the drop still is/);
  assert.ok(plan.warnings.some((warning) => warning.includes('Needs Unknown Tag') && warning.includes('CONFIRM')));
});

test('an archive operation exists only once no active Exercise carries the Tag', () => {
  const { snapshot } = fixture();
  const blocked = planHygiene(snapshot, decisions, { batches: ['archive'], project: false });
  assert.equal(blocked.batches[0].operations.length, 0);
  assert.match(blocked.skipped[0].reason, /still has 4 carriers; run the tags batch first/);

  const projected = planHygiene(snapshot, decisions, { batches: ['tags', 'archive'] });
  const [, archive] = projected.batches;
  assert.equal(archive.operations.length, 1);
  const term = TAGS.Instructional;
  assert.deepEqual(archive.operations[0].baselineValue, JSON.stringify(term));
  assert.equal(archive.operations[0].proposedValue, JSON.stringify({ action: 'archive', term }));
  assert.equal(archive.operations[0].stableId, term.stableId);
  assert.match(archive.labels[0], /detaches 1 inactive/);
  assert.ok(!projected.skipped.some((item) => item.what.startsWith('archive')));
});

test('the dry run projects each batch from the one before and reports drift against the decisions baseline', () => {
  const { snapshot } = fixture();
  const plan = planHygiene(snapshot, { ...decisions, baselineVersion: 'b'.repeat(64) });
  assert.match(plan.warnings[0], /Production is at Library Baseline aaaaaaaaaaaa; the decisions were written against bbbbbbbbbbbb/);
  assert.equal(plan.batches[0].operations[0].baselineVersion, VERSION);
  assert.equal(plan.batches[1].operations[0].baselineVersion, `${VERSION}~projected`, 'later batches are review projections, never baselines');
  // The merged loser is inactive in the projection, so a tag decision on it would be skipped.
  const projected = applyOperations(snapshot, plan.batches[0].operations);
  assert.equal(projected.exercises.find((candidate) => candidate.stableId === 'exercise:1617').isActive, false);
  assert.ok(projected.exercises.find((candidate) => candidate.stableId === 'exercise:12').aliases.includes('Sumo Wall Sit To Hip Thrust'));
});

// --- run: the whole command against a stand-in for production ---------------

const environment = { COACH_OS_LIBRARY_API_URL: 'https://library.example.com/ignored/path', COACH_OS_SERVICE_ID: 'service-id', COACH_OS_SERVICE_SECRET: 'service-secret' };

function sandbox(runDecisions = decisions) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'library-hygiene-'));
  const decisionsPath = path.join(directory, 'decisions.json');
  writeFileSync(decisionsPath, JSON.stringify(runDecisions));
  const output = [];
  return {
    directory, decisionsPath, output,
    options: { environment, backupRoot: path.join(directory, 'backups'), outputRoot: path.join(directory, 'out'), now: () => new Date('2026-10-05T12:00:00Z'), stdout: (text) => output.push(text) },
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

/** A stand-in production: GET returns the current snapshot, POST validates the baseline then applies the operations. */
function fakeProduction(initial, { failOn } = {}) {
  let current = initial; let publications = 0;
  const calls = [];
  const fetchImplementation = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    if (method === 'GET') return Response.json(current);
    const { operations } = JSON.parse(init.body);
    if (operations.some((operation) => operation.baselineVersion !== current.version)) return Response.json({ error: 'Library Baseline is stale; pull the latest baseline before publishing', code: 'publication_conflict' }, { status: 409 });
    if (failOn && operations.some((operation) => operation.field === failOn)) return Response.json({ error: 'The production value changed since this field was staged', code: 'publication_conflict' }, { status: 409 });
    publications += 1;
    current = applyOperations(current, operations, { version: `${String(publications).repeat(64)}` });
    return Response.json({ status: 'published', publicationId: `publication-${publications}`, snapshot: current });
  };
  return { calls, fetchImplementation, state: () => current };
}

test('a dry run is GET-only, authenticates with the Access service token, plans the four batches in order and writes the review', async (t) => {
  const { snapshot } = fixture();
  const production = fakeProduction(snapshot);
  const box = sandbox(); t.after(box.cleanup);
  const result = await run(['--decisions', box.decisionsPath], { ...box.options, fetchImplementation: production.fetchImplementation });

  assert.equal(result.executed, false);
  assert.deepEqual(production.calls.map((call) => `${call.method} ${call.url}`), ['GET https://library.example.com/api/admin/library/snapshot']);
  assert.equal(production.calls[0].headers['CF-Access-Client-Id'], 'service-id');
  assert.equal(production.calls[0].headers['CF-Access-Client-Secret'], 'service-secret');
  assert.deepEqual(result.plan.batches.map((batch) => batch.name), ['merges', 'renames', 'tags', 'archive']);

  const printed = box.output.join('');
  assert.ok(['## merges', '## renames', '## tags', '## archive'].every((heading, index, headings) => printed.indexOf(heading) > (index ? printed.indexOf(headings[index - 1]) : -1)), 'batches are printed in publication order');
  assert.match(printed, /✓ merge "Sumo Wall Sit To Hip Thrust" \(exercise:1617\) into/);
  assert.match(printed, /✗ merge "TRX Single Arm Lat Pullups" into "TRX Single Arm Lat Pull Ups": Conflicting Primary Demos/);
  assert.match(printed, /Preview only\. Re-run with --execute/);

  const review = readFileSync(path.join(box.directory, 'out', 'exercise-hygiene-review-test.md'), 'utf8');
  assert.match(review, /^# Exercise hygiene review test/);
  assert.ok(review.indexOf('## Merges') < review.indexOf('## Renames') && review.indexOf('## Renames') < review.indexOf('## Tags') && review.indexOf('## Tags') < review.indexOf('## Archive') && review.indexOf('## Archive') < review.indexOf('## Skipped') && review.indexOf('## Skipped') < review.indexOf('## Warnings') && review.indexOf('## Warnings') < review.indexOf('## Notes from the decisions file'));
  assert.match(review, /\| Survivor \| Prescriptions \| Loser \| Prescriptions \| Demos differ \| Primary Demo source \|/);
  assert.match(review, /A note carried into the review\./);
  assert.ok(!existsSync(path.join(box.directory, 'out', 'exercise-hygiene-report-test.json')), 'a preview writes no execution report');

  const backups = readdirSync(path.join(box.directory, 'backups', '2026-10-05'));
  assert.deepEqual(backups, [`library-snapshot-${VERSION.slice(0, 12)}.json`]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(box.directory, 'backups', '2026-10-05', backups[0]), 'utf8')), snapshot);
});

test('--execute publishes the batches in order, each baselined on the snapshot the previous publication returned, and reports it', async (t) => {
  const { snapshot } = fixture();
  const production = fakeProduction(snapshot);
  const box = sandbox(); t.after(box.cleanup);
  const previousExitCode = process.exitCode;
  await run(['--decisions', box.decisionsPath, '--execute'], { ...box.options, fetchImplementation: production.fetchImplementation });
  assert.equal(process.exitCode, previousExitCode, 'a clean run leaves the exit code alone');

  const posts = production.calls.filter((call) => call.method === 'POST');
  assert.deepEqual(posts.map((call) => [...new Set(call.body.operations.map((operation) => operation.field))]), [['exerciseMerge'], ['canonicalName'], ['tags'], ['vocabulary']]);
  assert.deepEqual(posts.map((call) => call.body.operations[0].baselineVersion), [VERSION, '1'.repeat(64), '2'.repeat(64), '3'.repeat(64)]);
  assert.ok(posts.every((call) => call.url === 'https://library.example.com/api/admin/library/publish' && call.headers['CF-Access-Client-Id'] === 'service-id'));
  // Names and Tag assignments changed under the later batches, and they were planned on the new state.
  assert.equal(production.state().vocabulary.find((term) => term.name === 'Instructional').governanceStatus, 'archived');

  const report = JSON.parse(readFileSync(path.join(box.directory, 'out', 'exercise-hygiene-report-test.json'), 'utf8'));
  assert.deepEqual({ ...report, startedAt: typeof report.startedAt }, {
    baseUrl: 'https://library.example.com', label: 'test', executed: true, startedAt: 'string',
    batches: [
      { name: 'merges', operationCount: 1, publicationId: 'publication-1' },
      { name: 'renames', operationCount: 2, publicationId: 'publication-2' },
      { name: 'tags', operationCount: 4, publicationId: 'publication-3' },
      { name: 'archive', operationCount: 1, publicationId: 'publication-4' },
    ],
    skipped: report.skipped, warnings: report.warnings,
  });
  assert.ok(report.skipped.length > 0 && report.warnings.length > 0);
  assert.match(box.output.join(''), /Pull the Library Baseline in Coach OS/);
});

test('--execute stops at the first failing batch, prints the server error and code, and sets a failing exit code', async (t) => {
  const { snapshot } = fixture();
  const production = fakeProduction(snapshot, { failOn: 'canonicalName' });
  const box = sandbox(); t.after(box.cleanup);
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });
  await run(['--decisions', box.decisionsPath, '--execute'], { ...box.options, fetchImplementation: production.fetchImplementation });

  assert.equal(process.exitCode, 1);
  const posts = production.calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 2, 'tags and archive are never attempted after the renames fail');
  assert.match(box.output.join(''), /✗ renames: The production value changed since this field was staged \(publication_conflict\) \[HTTP 409\]/);
  const report = JSON.parse(readFileSync(path.join(box.directory, 'out', 'exercise-hygiene-report-test.json'), 'utf8'));
  assert.deepEqual(report.batches.map((batch) => [batch.name, Boolean(batch.publicationId), Boolean(batch.error)]), [['merges', true, false], ['renames', false, true]]);
});

test('--execute splits a large batch into chunks of 450 and re-baselines each on the last result', async (t) => {
  nextId = 1;
  const exercises = Array.from({ length: 460 }, (_, index) => exercise(`Typo ${index}`, { id: `exercise:${index + 1}`, demo: null }));
  const production = fakeProduction(snapshotOf(exercises));
  const box = sandbox({ label: 'chunks', renames: exercises.map((candidate) => ({ stableId: candidate.stableId, from: candidate.canonicalName, to: `Fixed ${candidate.canonicalName.slice(5)}` })) }); t.after(box.cleanup);
  await run(['--decisions', box.decisionsPath, '--batches', 'renames', '--execute'], { ...box.options, fetchImplementation: production.fetchImplementation });
  const posts = production.calls.filter((call) => call.method === 'POST');
  assert.deepEqual(posts.map((call) => call.body.operations.length), [450, 10]);
  assert.deepEqual(posts.map((call) => call.body.operations[0].baselineVersion), [VERSION, '1'.repeat(64)]);
  const report = JSON.parse(readFileSync(path.join(box.directory, 'out', 'exercise-hygiene-report-chunks.json'), 'utf8'));
  assert.deepEqual(report.batches, [{ name: 'renames', operationCount: 460, publicationId: 'publication-1', publicationIds: ['publication-1', 'publication-2'] }]);
});

test('run rejects a missing credential and an unknown batch before touching the network', async (t) => {
  const box = sandbox(); t.after(box.cleanup);
  let touched = false;
  const fetchImplementation = async () => { touched = true; return Response.json({}); };
  await assert.rejects(run(['--decisions', box.decisionsPath], { ...box.options, environment: { ...environment, COACH_OS_SERVICE_SECRET: '' }, fetchImplementation }), /COACH_OS_SERVICE_SECRET is required/);
  await assert.rejects(run(['--decisions', box.decisionsPath, '--batches', 'merges,everything'], { ...box.options, fetchImplementation }), /--batches takes merges,renames,tags,archive/);
  assert.equal(touched, false);
});
