import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inferAssetMetadata, type InferenceAssetFacts } from '../src/lib/mediaMetadataInference';
import {
  EMPTY_DECISIONS,
  applyDecisions,
  buildFacts,
  commandKey,
  defaultOptions,
  parseArguments,
  parseDecisions,
  parseProposals,
  patchPayload,
  planBackfill,
  readConfiguration,
  run,
  type BackfillConfig,
  type BackfillItem,
  type BackfillProposal,
  type BackfillSnapshot,
  type Decisions,
  type FetchLike,
  defaultDecisionsCandidates,
} from '../scripts/media-backfill';

const BASE_URL = 'https://coaching.test';
const config: BackfillConfig = {
  baseUrl: BASE_URL,
  headers: { 'Content-Type': 'application/json', 'CF-Access-Client-Id': 'test-id', 'CF-Access-Client-Secret': 'test-secret' },
};

const imageId = (tail: string) => `media-asset:cloudflare-images:${tail}`;
const streamId = (tail: string) => `media-asset:cloudflare-stream:${tail}`;

function item(over: Partial<BackfillItem> = {}): BackfillItem {
  return {
    stableId: imageId('00000000-aaaa'),
    provider: 'cloudflare-images',
    mediaType: 'image',
    filename: null,
    title: 'Cable Row',
    description: null,
    sourceNote: null,
    mediaRole: null,
    recordedWith: null,
    agentNotes: null,
    agentNotesOrigin: null,
    durationSeconds: null,
    createdAt: '2026-09-01T10:00:00Z',
    managementStatus: 'managed',
    accessPolicy: 'private',
    lifecycleStatus: 'active',
    supersededByStableId: null,
    catalogueVersion: 3,
    containsSpokenInstruction: false,
    captionTracks: [],
    ...over,
  };
}

function exercise(stableId: string, canonicalName: string, mediaAssetStableIds: Array<string | [string, boolean]>, over: Partial<BackfillSnapshot['exercises'][number]> = {}): BackfillSnapshot['exercises'][number] {
  return {
    stableId,
    canonicalName,
    isActive: true,
    media: mediaAssetStableIds.map((entry) => {
      const [mediaAssetStableId, isPrimary] = Array.isArray(entry) ? entry : [entry, false];
      return { mediaAssetStableId, isPrimary };
    }),
    tags: [],
    aliases: [],
    ...over,
  };
}

const READY_EN = [{ language: 'en', label: 'English', origin: 'generated' as const, status: 'ready' as const }];

/** A Stream video with a ready English track, attached to one Instructional Exercise. */
function spokenVideo(over: Partial<BackfillItem> = {}): BackfillItem {
  return item({
    stableId: streamId('11111111-bbbb'),
    provider: 'cloudflare-stream',
    mediaType: 'video',
    filename: 'standing_calf_raises.mp4',
    title: 'standing_calf_raises',
    durationSeconds: 90,
    containsSpokenInstruction: true,
    captionTracks: READY_EN,
    ...over,
  });
}

/** A lower-case underscore webp still with no Exercise: the stock-or-not flag. */
function webpStill(over: Partial<BackfillItem> = {}): BackfillItem {
  return item({ stableId: imageId('22222222-cccc'), filename: 'cable_row.webp', title: 'Cable Row', ...over });
}

/** A fully classified asset whose title already equals its Exercise's Canonical Name: nothing to propose. */
function settled(over: Partial<BackfillItem> = {}): BackfillItem {
  return item({ stableId: imageId('33333333-dddd'), title: 'Hip Thrust', mediaRole: 'demonstration', recordedWith: 'coach', ...over });
}

const calfRaises = exercise('exercise:calf', 'Standing Calf Raises', [[streamId('11111111-bbbb'), true]], { tags: [{ name: 'Instructional' }] });
const hipThrust = exercise('exercise:hip', 'Hip Thrust', [[imageId('33333333-dddd'), true]]);

function snapshotOf(...exercises: BackfillSnapshot['exercises']): BackfillSnapshot {
  return { version: 'abcdef1234567890abcdef', exercises };
}

function facts(over: Partial<InferenceAssetFacts> = {}): InferenceAssetFacts {
  return {
    stableId: imageId('44444444-eeee'),
    mediaType: 'image',
    title: 'Cable Row',
    filename: null,
    description: null,
    sourceNote: null,
    durationSeconds: null,
    containsSpokenInstruction: false,
    captionReady: false,
    mediaRole: null,
    recordedWith: null,
    agentNotes: null,
    agentNotesOrigin: null,
    attachedExercises: [],
    ...over,
  };
}

const WEBP_FLAG = 'Lower-case webp still; confirm stock vs coach vs ai-generated';
const PROGRAMME_FLAG = "Source note names a client's programme; confirm coach-recorded vs client-session";
const LONG_SILENT_FLAG = 'Long silent video; confirm role';

// ---------------------------------------------------------------------------
// buildFacts

test('buildFacts joins Exercises, tags, the primary flag and caption readiness', () => {
  const stableId = streamId('11111111-bbbb');
  const archived = exercise('exercise:old', 'Old Calf Raise', [[stableId, false]], { isActive: false, aliases: ['Calf lift'] });
  const result = buildFacts(spokenVideo(), snapshotOf(calfRaises, archived, hipThrust));
  assert.equal(result.stableId, stableId);
  assert.equal(result.captionReady, true);
  assert.equal(result.durationSeconds, 90);
  assert.equal(result.containsSpokenInstruction, true);
  assert.deepEqual(result.attachedExercises, [
    { stableId: 'exercise:calf', canonicalName: 'Standing Calf Raises', isActive: true, isPrimary: true, tags: ['Instructional'], aliases: [] },
    { stableId: 'exercise:old', canonicalName: 'Old Calf Raise', isActive: false, isPrimary: false, tags: [], aliases: ['Calf lift'] },
  ]);
});

test('buildFacts treats a processing or non-English caption track as not ready and merges repeat attachments', () => {
  const stableId = streamId('11111111-bbbb');
  const processing = spokenVideo({ captionTracks: [{ language: 'en', label: 'English', origin: 'generated', status: 'processing' }, { language: 'fr', label: 'French', origin: 'supplied', status: 'ready' }] });
  const twice = exercise('exercise:calf', 'Standing Calf Raises', [[stableId, false], [stableId, true]]);
  const result = buildFacts(processing, snapshotOf(twice));
  assert.equal(result.captionReady, false);
  assert.equal(result.attachedExercises.length, 1);
  assert.equal(result.attachedExercises[0].isPrimary, true);
  assert.deepEqual(buildFacts(item(), snapshotOf(calfRaises)).attachedExercises, []);
});

// ---------------------------------------------------------------------------
// planBackfill

test('planBackfill drops unchanged assets and excludes discovered, superseded and retired ones', () => {
  const items = [
    spokenVideo(),
    settled(),
    item({ stableId: imageId('55555555-ffff'), managementStatus: 'discovered', catalogueVersion: null, title: null }),
    item({ stableId: imageId('66666666-aaaa'), supersededByStableId: imageId('77777777-bbbb') }),
    item({ stableId: imageId('88888888-cccc'), lifecycleStatus: 'retired' }),
  ];
  const plan = planBackfill(items, snapshotOf(calfRaises, hipThrust), { [streamId('11111111-bbbb')]: 'Stand tall and rise onto the balls of your feet.' }, { fields: ['title', 'role', 'recordedWith', 'notes'] });
  assert.deepEqual(plan.proposals.map((proposal) => proposal.stableId), [streamId('11111111-bbbb')]);
  assert.equal(plan.considered, 2);
  assert.deepEqual(plan.excluded, { discovered: 1, superseded: 1, retired: 1, filtered: 0 });

  const withRetired = planBackfill(items, snapshotOf(calfRaises, hipThrust), {}, { fields: ['role'], includeRetired: true });
  assert.ok(withRetired.proposals.some((proposal) => proposal.stableId === imageId('88888888-cccc')));
  assert.equal(withRetired.excluded.retired, 0);
});

test('planBackfill proposes title, role, recorded-with and generated notes with from/to, echo and version', () => {
  const plan = planBackfill(
    [spokenVideo({ description: 'Calf work', sourceNote: '260720 session' })],
    snapshotOf(calfRaises),
    { [streamId('11111111-bbbb')]: 'Stand tall and rise onto the balls of your feet.' },
    { fields: ['title', 'role', 'recordedWith', 'notes'] },
  );
  assert.equal(plan.proposals.length, 1);
  const [proposal] = plan.proposals;
  assert.equal(proposal.title, 'standing_calf_raises');
  assert.equal(proposal.expectedCatalogueVersion, 3);
  assert.deepEqual(proposal.echo, { description: 'Calf work', sourceNote: '260720 session', accessPolicy: 'private', lifecycleStatus: 'active' });
  assert.equal(proposal.changes.title?.from, 'standing_calf_raises');
  assert.equal(proposal.changes.title?.to, 'Standing Calf Raises');
  assert.equal(proposal.changes.mediaRole?.to, 'instruction');
  assert.equal(proposal.changes.recordedWith?.to, 'client-session');
  assert.equal(proposal.changes.agentNotes?.origin, 'generated');
  assert.match(proposal.changes.agentNotes?.to ?? '', /^\*\*Exercise:\*\* Standing Calf Raises\n\*\*Role:\*\* instruction · \*\*Recorded:\*\* client-session · 1:30/);
  assert.match(proposal.changes.agentNotes?.to ?? '', /Stand tall and rise/);
  assert.ok(proposal.flags.includes('Notes drafted, origin generated'));
  assert.equal(proposal.needsReview, true);
});

test('planBackfill respects --fields: unselected fields are not proposed, and their flags do not count', () => {
  const items = [webpStill(), spokenVideo()];
  const snapshot = snapshotOf(calfRaises);
  const transcripts = { [streamId('11111111-bbbb')]: 'Stand tall.' };

  const titleOnly = planBackfill(items, snapshot, transcripts, { fields: ['title'] });
  assert.deepEqual(titleOnly.proposals.map((proposal) => Object.keys(proposal.changes)), [['title']]);
  assert.equal(titleOnly.proposals[0].stableId, streamId('11111111-bbbb'));
  assert.equal(titleOnly.proposals[0].flags.length, 0, 'the notes flag belongs to an unselected field');
  assert.equal(titleOnly.proposals[0].needsReview, false);
  // The webp still has title flags (no Exercise attached) but no title change: flagged, nothing to change.
  assert.deepEqual(titleOnly.unchangedFlagged.map((entry) => entry.stableId), [imageId('22222222-cccc')]);
  assert.ok(titleOnly.unchangedFlagged[0].flags.every((flag) => !flag.startsWith('Lower-case webp')));

  const roleAndNotes = planBackfill(items, snapshot, transcripts, { fields: ['role', 'notes'] });
  for (const proposal of roleAndNotes.proposals) assert.equal(proposal.changes.title, undefined);
  assert.ok(roleAndNotes.proposals.every((proposal) => !proposal.changes.recordedWith));
  assert.ok(roleAndNotes.proposals.find((proposal) => proposal.stableId === streamId('11111111-bbbb'))?.changes.agentNotes);
});

test('planBackfill without notes selected never reads transcripts', () => {
  const plan = planBackfill([spokenVideo()], snapshotOf(calfRaises), { [streamId('11111111-bbbb')]: 'Stand tall.' }, { fields: ['role'] });
  assert.equal(plan.proposals[0].changes.agentNotes, undefined);
});

test('planBackfill respects --assets (full id, bare id, or an 8+ character prefix) and --since', () => {
  const older = webpStill({ createdAt: '2026-08-01T00:00:00Z' });
  const newer = spokenVideo({ createdAt: '2026-10-02T09:00:00Z' });
  const undated = item({ stableId: imageId('99999999-dddd'), createdAt: null });
  const items = [older, newer, undated];
  const snapshot = snapshotOf(calfRaises);
  const fields = ['role'] as const;

  for (const filter of [[older.stableId], ['22222222-cccc'], ['22222222']]) {
    const plan = planBackfill(items, snapshot, {}, { fields: [...fields], assets: filter });
    assert.deepEqual(plan.proposals.map((proposal) => proposal.stableId), [older.stableId], filter.join());
    assert.equal(plan.excluded.filtered, 2);
  }
  const tooShort = planBackfill(items, snapshot, {}, { fields: [...fields], assets: ['2222'] });
  assert.equal(tooShort.proposals.length, 0);

  const since = planBackfill(items, snapshot, {}, { fields: [...fields], since: '2026-10-01' });
  assert.deepEqual(since.proposals.map((proposal) => proposal.stableId), [newer.stableId], 'assets with no upload date cannot be shown to be fresh');
});

test('planBackfill reports decisions that name assets the catalogue does not have', () => {
  const decisions: Decisions = { ...EMPTY_DECISIONS, assets: { 'media-asset:ghost': { title: 'Ghost' } } };
  const plan = planBackfill([webpStill()], snapshotOf(), {}, { fields: ['role'], decisions });
  assert.deepEqual(plan.unknownDecisionAssets, ['media-asset:ghost']);
});

// ---------------------------------------------------------------------------
// applyDecisions

function inferenceFor(over: Partial<InferenceAssetFacts>, transcript: string | null = null) {
  const asset = facts(over);
  return { asset, inference: inferAssetMetadata({ asset, transcript }) };
}

test('applyDecisions: a null rule leaves the inference as it was', () => {
  const { asset, inference } = inferenceFor({ filename: 'cable_row.webp' });
  assert.ok(inference.flags.includes(WEBP_FLAG));
  const result = applyDecisions(inference, EMPTY_DECISIONS, asset);
  assert.deepEqual(result, inference);
});

test('applyDecisions: lowercaseWebpStill resolves the webp flag at high confidence', () => {
  const { asset, inference } = inferenceFor({ filename: 'cable_row.webp' });
  const decisions: Decisions = { rules: { ...EMPTY_DECISIONS.rules, lowercaseWebpStill: 'stock' }, assets: {} };
  const result = applyDecisions(inference, decisions, asset);
  assert.equal(result.recordedWith.value, 'stock');
  assert.equal(result.recordedWith.confidence, 'high');
  assert.equal(result.recordedWith.reason, 'Decision file rule lowercaseWebpStill');
  assert.equal(result.recordedWith.changed, true);
  assert.ok(!result.flags.includes(WEBP_FLAG));
  assert.ok(result.flags.includes('No Exercise attached'), 'unrelated title flags stay');
  assert.equal(inference.recordedWith.confidence, 'low', 'the input is not mutated');
});

test('applyDecisions: programmeSourceNote and longSilentVideo resolve their flags', () => {
  const programme = inferenceFor({ filename: 'push_up.png', sourceNote: "From Bob's 2026 H2 morning exercises" });
  assert.ok(programme.inference.flags.includes(PROGRAMME_FLAG));
  const decisions: Decisions = { rules: { lowercaseWebpStill: null, programmeSourceNote: 'client-session', longSilentVideo: 'reference' }, assets: {} };
  const resolvedProgramme = applyDecisions(programme.inference, decisions, programme.asset);
  assert.equal(resolvedProgramme.recordedWith.value, 'client-session');
  assert.equal(resolvedProgramme.recordedWith.reason, 'Decision file rule programmeSourceNote');
  assert.ok(!resolvedProgramme.flags.includes(PROGRAMME_FLAG));

  const silent = inferenceFor({ mediaType: 'video', filename: 'carry.mp4', durationSeconds: 95 });
  assert.ok(silent.inference.flags.includes(LONG_SILENT_FLAG));
  const resolvedSilent = applyDecisions(silent.inference, decisions, silent.asset);
  assert.equal(resolvedSilent.mediaRole.value, 'reference');
  assert.equal(resolvedSilent.mediaRole.confidence, 'high');
  assert.equal(resolvedSilent.mediaRole.reason, 'Decision file rule longSilentVideo');
  assert.ok(!resolvedSilent.flags.includes(LONG_SILENT_FLAG));
});

test('applyDecisions: a rule only acts when its flag is present', () => {
  const { asset, inference } = inferenceFor({ filename: 'plain.png' });
  const decisions: Decisions = { rules: { lowercaseWebpStill: 'stock', programmeSourceNote: 'coach', longSilentVideo: 'reference' }, assets: {} };
  const result = applyDecisions(inference, decisions, asset);
  assert.equal(result.recordedWith.value, 'coach');
  assert.equal(result.recordedWith.reason, inference.recordedWith.reason);
  assert.equal(result.mediaRole.value, 'demonstration');
});

test('applyDecisions: per-asset entries override title, role and recorded-with and clear their flags', () => {
  const { asset, inference } = inferenceFor({ filename: 'cable_row.webp' });
  assert.equal(inference.needsReview, true);
  const decisions: Decisions = { rules: EMPTY_DECISIONS.rules, assets: { [asset.stableId]: { title: 'Cable Row Variation', mediaRole: 'reference', recordedWith: 'ai-generated' } } };
  const result = applyDecisions(inference, decisions, asset);
  assert.equal(result.title.value, 'Cable Row Variation');
  assert.equal(result.title.confidence, 'high');
  assert.equal(result.title.changed, true);
  assert.equal(result.mediaRole.value, 'reference');
  assert.equal(result.recordedWith.value, 'ai-generated');
  for (const field of [result.title, result.mediaRole, result.recordedWith]) {
    assert.equal(field.reason, `Decision file entry for ${asset.stableId}`);
    assert.equal(field.confidence, 'high');
  }
  assert.deepEqual(result.flags, [], 'title, role and recorded-with flags all belong to decided fields');
  assert.equal(result.needsReview, false);
});

test('applyDecisions: a per-asset value equal to the current one is not a change', () => {
  const { asset, inference } = inferenceFor({ filename: 'cable_row.webp', title: 'Cable Row' });
  const decisions: Decisions = { rules: EMPTY_DECISIONS.rules, assets: { [asset.stableId]: { title: 'Cable Row' } } };
  assert.equal(applyDecisions(inference, decisions, asset).title.changed, false);
});

test('applyDecisions keeps a drafted notes header in step with a decided role and recorded-with', () => {
  const { asset, inference } = inferenceFor({ mediaType: 'video', filename: 'carry.mp4', durationSeconds: 95 }, 'Walk the carry slowly.');
  assert.match(inference.agentNotes.value ?? '', /\*\*Role:\*\* demonstration · \*\*Recorded:\*\* coach · 1:35/);
  const decisions: Decisions = { rules: { ...EMPTY_DECISIONS.rules, longSilentVideo: 'reference' }, assets: { [asset.stableId]: { recordedWith: 'stock' } } };
  const result = applyDecisions(inference, decisions, asset);
  assert.match(result.agentNotes.value ?? '', /\*\*Role:\*\* reference · \*\*Recorded:\*\* stock · 1:35/);
  assert.match(result.agentNotes.value ?? '', /Walk the carry slowly\./);
  assert.equal(result.needsReview, true, 'generated notes keep it on the review list');
});

test('parseDecisions validates rule names and values', () => {
  assert.deepEqual(parseDecisions({ rules: { lowercaseWebpStill: null, programmeSourceNote: null, longSilentVideo: null }, assets: {} }), EMPTY_DECISIONS);
  assert.deepEqual(parseDecisions({}), EMPTY_DECISIONS);
  assert.throws(() => parseDecisions({ rules: { lowercaseWebpStil: 'stock' } }), /Unknown decisions rule/);
  assert.throws(() => parseDecisions({ rules: { lowercaseWebpStill: 'client-session' } }), /lowercaseWebpStill must be/);
  assert.throws(() => parseDecisions({ rules: { longSilentVideo: 'instruction' } }), /longSilentVideo must be/);
  assert.throws(() => parseDecisions({ assets: { x: { mediaRole: 'tutorial' } } }), /mediaRole must be/);
  assert.throws(() => parseDecisions({ assets: { x: { agentNotes: 'no' } } }), /unknown keys/);
});

// ---------------------------------------------------------------------------
// patchPayload and commandKey

function proposalFor(over: Partial<BackfillProposal> = {}): BackfillProposal {
  return {
    stableId: streamId('11111111-bbbb'),
    title: 'standing_calf_raises',
    mediaType: 'video',
    changes: {},
    flags: [],
    needsReview: false,
    expectedCatalogueVersion: 3,
    echo: { description: 'stale', sourceNote: 'stale', accessPolicy: 'public', lifecycleStatus: 'retired' },
    ...over,
  };
}

test('patchPayload always echoes description, source note, access policy and lifecycle from the current asset', () => {
  const current = spokenVideo({ description: 'Calf work', sourceNote: '260720 session', catalogueVersion: 7 });
  const payload = patchPayload(proposalFor({ changes: { mediaRole: { from: null, to: 'instruction', confidence: 'high', reason: 'x' } } }), current);
  assert.deepEqual(payload, {
    title: 'standing_calf_raises',
    description: 'Calf work',
    sourceNote: '260720 session',
    accessPolicy: 'private',
    lifecycleStatus: 'active',
    expectedCatalogueVersion: 7,
    mediaRole: 'instruction',
  });
  const cleared = patchPayload(proposalFor({ changes: { mediaRole: { from: null, to: 'instruction', confidence: 'high', reason: 'x' } } }), spokenVideo());
  assert.equal(cleared.description, null);
  assert.equal(cleared.sourceNote, null);
  assert.ok('description' in cleared && 'sourceNote' in cleared, 'null is sent, never omitted');
});

test('patchPayload includes only the changed fields and never containsSpokenInstruction', () => {
  const titleOnly = patchPayload(proposalFor({ changes: { title: { from: 'a', to: 'Standing Calf Raises', confidence: 'high', reason: 'x' } } }), spokenVideo());
  assert.equal(titleOnly.title, 'Standing Calf Raises');
  for (const key of ['mediaRole', 'recordedWith', 'agentNotes', 'agentNotesOrigin', 'containsSpokenInstruction']) assert.ok(!(key in titleOnly), key);

  const roleOnly = patchPayload(proposalFor({ changes: { mediaRole: { from: null, to: 'reference', confidence: 'high', reason: 'x' } } }), spokenVideo());
  assert.equal(roleOnly.title, 'standing_calf_raises', 'the unchanged title is echoed');
  assert.ok(!('recordedWith' in roleOnly));

  const subset = patchPayload(proposalFor({ changes: {
    mediaRole: { from: null, to: 'reference', confidence: 'high', reason: 'x' },
    recordedWith: { from: null, to: 'stock', confidence: 'high', reason: 'x' },
  } }), spokenVideo(), ['recordedWith']);
  assert.equal(subset.recordedWith, 'stock');
  assert.ok(!('mediaRole' in subset));
});

test('patchPayload pairs notes with their origin, generated unless the proposal says otherwise', () => {
  const notes = { from: null, to: '**Exercise:** X', confidence: 'low' as const, reason: 'x' };
  const generated = patchPayload(proposalFor({ changes: { agentNotes: { ...notes, origin: 'generated' } } }), spokenVideo());
  assert.equal(generated.agentNotes, '**Exercise:** X');
  assert.equal(generated.agentNotesOrigin, 'generated');
  const reviewed = patchPayload(proposalFor({ changes: { agentNotes: { ...notes, origin: 'reviewed' } } }), spokenVideo());
  assert.equal(reviewed.agentNotesOrigin, 'reviewed');
});

test('commandKey is stable for one payload, differs for another, and stays within 200 characters', () => {
  const payload = patchPayload(proposalFor({ changes: { mediaRole: { from: null, to: 'reference', confidence: 'high', reason: 'x' } } }), spokenVideo());
  const reordered = Object.fromEntries(Object.entries(payload).reverse()) as typeof payload;
  const key = commandKey('2026-10-05', streamId('11111111-bbbb'), payload);
  assert.equal(key, commandKey('2026-10-05', streamId('11111111-bbbb'), payload));
  assert.equal(key, commandKey('2026-10-05', streamId('11111111-bbbb'), reordered), 'property order does not matter');
  assert.match(key, /^media-backfill:2026-10-05:media-asset:cloudflare-stream:11111111-bbbb:[0-9a-f]{8}$/);
  assert.notEqual(key, commandKey('2026-10-05', streamId('11111111-bbbb'), { ...payload, mediaRole: 'demonstration' }));
  assert.notEqual(key, commandKey('2026-10-05', streamId('11111111-bbbb'), { ...payload, expectedCatalogueVersion: 4 }));
  const longest = commandKey('x'.repeat(60), streamId('f'.repeat(32)), payload);
  assert.ok(longest.length <= 200, String(longest.length));
  assert.throws(() => commandKey('x'.repeat(60), `media-asset:${'y'.repeat(180)}`, payload), /limit is 200/);
});

// ---------------------------------------------------------------------------
// Arguments, configuration, proposals file

test('parseArguments reads every flag and rejects typos', () => {
  const options = parseArguments(['--label', 'pass1', '--fields', 'notes,role', '--assets', 'a,b', '--since', '2026-10-01', '--include-retired', '--decisions', 'd.json', '--proposals', 'p.json', '--execute']);
  assert.deepEqual(
    { ...options },
    { label: 'pass1', fields: ['role', 'notes'], assets: ['a', 'b'], since: '2026-10-01', includeRetired: true, decisionsPath: 'd.json', proposalsPath: 'p.json', execute: true },
  );
  assert.equal(parseArguments([]).execute, false);
  assert.deepEqual(parseArguments([]).fields, ['title', 'role', 'recordedWith', 'notes']);
  assert.throws(() => parseArguments(['--fields', 'title,colour']), /--fields takes/);
  assert.throws(() => parseArguments(['--label', 'bad label']), /--label/);
  assert.throws(() => parseArguments(['--since', 'last week']), /--since/);
  assert.throws(() => parseArguments(['--execut']), /Unknown option/);
  assert.throws(() => parseArguments(['--label']), /needs a value/);
});

test('readConfiguration requires an https origin and the service credentials', () => {
  const ok = readConfiguration({ COACH_OS_LIBRARY_API_URL: 'https://coaching.example/anything', COACH_OS_SERVICE_ID: 'id', COACH_OS_SERVICE_SECRET: 'secret' });
  assert.equal(ok.baseUrl, 'https://coaching.example');
  assert.equal(ok.headers['CF-Access-Client-Id'], 'id');
  assert.equal(ok.headers['CF-Access-Client-Secret'], 'secret');
  assert.throws(() => readConfiguration({ COACH_OS_LIBRARY_API_URL: 'http://coaching.example', COACH_OS_SERVICE_ID: 'id', COACH_OS_SERVICE_SECRET: 's' }), /HTTPS/);
  assert.throws(() => readConfiguration({ COACH_OS_LIBRARY_API_URL: 'https://coaching.example', COACH_OS_SERVICE_ID: 'id' }), /COACH_OS_SERVICE_SECRET/);
});

test('parseProposals refuses edits the audited edit route would reject', () => {
  const valid = {
    label: 'x', generatedAt: 'now', baseUrl: BASE_URL, catalogueCount: 1,
    proposals: [{ stableId: 'a', title: 'A', mediaType: 'image', changes: { mediaRole: { from: null, to: 'instruction', confidence: 'high', reason: 'r' } }, flags: [], needsReview: false, expectedCatalogueVersion: 3, echo: { description: null, sourceNote: null, accessPolicy: 'private', lifecycleStatus: 'active' } }],
  };
  assert.equal(parseProposals(valid).proposals[0].changes.mediaRole?.to, 'instruction');
  const withChange = (changes: unknown) => ({ ...valid, proposals: [{ ...valid.proposals[0], changes }] });
  assert.throws(() => parseProposals(withChange({ mediaRole: { from: null, to: 'tutorial' } })), /mediaRole.to must be/);
  assert.throws(() => parseProposals(withChange({ recordedWith: { from: null, to: 'me' } })), /recordedWith.to must be/);
  assert.throws(() => parseProposals(withChange({ agentNotes: { from: null, to: 'n', origin: 'guess' } })), /origin must be/);
  assert.throws(() => parseProposals(withChange({ title: { from: 'a', to: '  ' } })), /non-empty/);
  assert.throws(() => parseProposals(withChange({ title: { from: 'a', to: 'x'.repeat(201) } })), /longer than 200/);
  assert.throws(() => parseProposals(withChange({ agentNotes: { from: null, to: 'x'.repeat(20001) } })), /longer than 20000/);
  assert.throws(() => parseProposals(withChange({ description: { from: null, to: 'd' } })), /unknown change/);
  assert.throws(() => parseProposals(withChange({})), /no changes/);
  assert.throws(() => parseProposals({ ...valid, proposals: [valid.proposals[0], valid.proposals[0]] }), /more than once/);
  assert.throws(() => parseProposals({ proposals: 'nope' }), /"proposals" array/);
  assert.equal(parseProposals(withChange({ agentNotes: { from: null, to: 'n' } })).proposals[0].changes.agentNotes?.origin, 'generated');
});

// ---------------------------------------------------------------------------
// run, against an injected fetch

interface Call { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | null }

function tempDirectory() {
  return mkdtempSync(path.join(tmpdir(), 'media-backfill-test-'));
}

const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nStand tall and rise onto the balls of your feet.\n\n00:00:04.000 --> 00:00:08.000\nLower slowly.\n';
const FIXED_NOW = () => new Date('2026-10-05T12:00:00.000Z');
const quiet = { sleep: async () => {}, write: () => {}, now: FIXED_NOW };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function recordingFetch(handler: (call: Call) => Response | Promise<Response>): { fetchImplementation: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImplementation: FetchLike = async (input, init) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetchImplementation, calls };
}

function readApi(catalogue: BackfillItem[], snapshot: BackfillSnapshot, vtt = VTT) {
  return (call: Call): Response | null => {
    if (call.method !== 'GET') return null;
    const url = new URL(call.url);
    if (url.pathname === '/api/admin/media/catalogue') return jsonResponse({ assets: catalogue, nextCursor: null, complete: true, refreshedAt: 1, reconciliation: {} });
    if (url.pathname === '/api/admin/library/snapshot') return jsonResponse({ ...snapshot, vocabulary: [], resolutions: [], unresolvedPrescriptions: [], mediaAssetTypes: {} });
    if (/\/captions\/en\/vtt$/.test(url.pathname)) return new Response(vtt, { status: 200, headers: { 'content-type': 'text/vtt' } });
    return new Response('{}', { status: 404 });
  };
}

test('run (preview) sends only authenticated GETs and writes the proposals, the review and the backups', async () => {
  const dir = tempDirectory();
  try {
    const catalogue = [spokenVideo(), webpStill(), settled()];
    const snapshot = snapshotOf(calfRaises, hipThrust);
    const { fetchImplementation, calls } = recordingFetch((call) => readApi(catalogue, snapshot)(call) ?? new Response('unexpected', { status: 500 }));
    const result = await run(config, defaultOptions({ label: 'test-label', outDir: dir }), { ...quiet, fetchImplementation });

    assert.ok(calls.length >= 3);
    for (const call of calls) {
      assert.equal(call.method, 'GET', call.url);
      assert.equal(call.headers['CF-Access-Client-Id'], 'test-id');
      assert.equal(call.headers['CF-Access-Client-Secret'], 'test-secret');
    }
    assert.equal(calls.filter((call) => call.url.includes('/api/admin/media/catalogue')).length, 1, 'the catalogue is read once per run');
    assert.ok(calls[0].url.includes('pageSize=10000'));
    assert.equal(calls.filter((call) => call.url.includes('/captions/en/vtt')).length, 1);
    assert.ok(calls.some((call) => call.url.includes('media-asset%3Acloudflare-stream%3A11111111-bbbb/captions/en/vtt')));

    assert.equal(result.kind, 'preview');
    if (result.kind !== 'preview') return;
    assert.equal(result.files.proposals, path.join(dir, 'plan-backups', 'test-label', 'asset-backfill-proposals-test-label.json'));
    const file = JSON.parse(readFileSync(result.files.proposals, 'utf8'));
    assert.deepEqual(Object.keys(file), ['label', 'generatedAt', 'baseUrl', 'catalogueCount', 'proposals']);
    assert.equal(file.label, 'test-label');
    assert.equal(file.generatedAt, '2026-10-05T12:00:00.000Z');
    assert.equal(file.baseUrl, BASE_URL);
    assert.equal(file.catalogueCount, 3);
    assert.deepEqual(file.proposals.map((proposal: BackfillProposal) => proposal.stableId).sort(), [imageId('22222222-cccc'), streamId('11111111-bbbb')].sort());
    const webp = file.proposals.find((proposal: BackfillProposal) => proposal.stableId === imageId('22222222-cccc'));
    assert.equal(webp.changes.recordedWith.to, 'stock');
    assert.equal(webp.needsReview, true);

    const review = readFileSync(path.join(dir, 'asset-backfill-review-test-label.md'), 'utf8');
    assert.match(review, /^# Media Asset backfill review: test-label/);
    assert.match(review, /## Counts/);
    assert.match(review, /`instruction`: 1/);
    assert.match(review, /## End-of-batch review list/);
    assert.match(review, /### Lower-case webp still/);
    assert.match(review, /### Notes that will be stored as generated \(1\)/);
    assert.match(review.trimEnd().split('\n').pop() ?? '', /^Preview only\. Re-run with --execute/);

    const backups = readdirSync(path.join(dir, 'plan-backups', 'test-label')).sort();
    assert.ok(backups.some((name) => /^media-catalogue-20261005T120000Z\.json$/.test(name)), backups.join());
    assert.ok(backups.includes('library-snapshot-abcdef123456.json'), backups.join());
    assert.deepEqual(readdirSync(path.join(dir, 'plan-backups', 'test-label', 'captions')), ['media-asset_cloudflare-stream_11111111-bbbb.vtt']);
    assert.equal(readFileSync(path.join(dir, 'plan-backups', 'test-label', 'captions', 'media-asset_cloudflare-stream_11111111-bbbb.vtt'), 'utf8'), VTT);

    // A second preview reuses the cached transcript instead of asking the API again.
    const again = recordingFetch((call) => readApi(catalogue, snapshot)(call) ?? new Response('unexpected', { status: 500 }));
    await run(config, defaultOptions({ label: 'test-label', outDir: dir }), { ...quiet, fetchImplementation: again.fetchImplementation });
    assert.equal(again.calls.filter((call) => call.url.includes('/captions/en/vtt')).length, 0);
    assert.deepEqual(JSON.parse(readFileSync(result.files.proposals, 'utf8')).proposals, file.proposals);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run (preview) tolerates a failed transcript and applies the decisions file', async () => {
  const dir = tempDirectory();
  try {
    const catalogue = [spokenVideo(), webpStill()];
    const snapshot = snapshotOf(calfRaises);
    const written = [] as string[];
    const { fetchImplementation } = recordingFetch((call) => {
      if (call.url.includes('/captions/en/vtt')) return new Response(JSON.stringify({ error: 'Caption Track is not ready' }), { status: 409 });
      return readApi(catalogue, snapshot)(call) ?? new Response('unexpected', { status: 500 });
    });
    const decisionsPath = path.join(dir, 'asset-backfill-decisions-test-label.json');
    writeFileSync(decisionsPath, JSON.stringify({ rules: { lowercaseWebpStill: 'coach', programmeSourceNote: null, longSilentVideo: null }, assets: {} }));
    const result = await run(config, defaultOptions({ label: 'test-label', outDir: dir }), { ...quiet, write: (text) => { written.push(text); }, fetchImplementation });
    assert.equal(result.kind, 'preview');
    if (result.kind !== 'preview') return;
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /HTTP 409/);
    assert.match(written.join(''), /✗ transcript for/);
    const video = result.proposals.find((proposal) => proposal.stableId === streamId('11111111-bbbb'));
    assert.equal(video?.changes.agentNotes, undefined, 'no transcript, no draft');
    const still = result.proposals.find((proposal) => proposal.stableId === imageId('22222222-cccc'));
    assert.equal(still?.changes.recordedWith?.to, 'coach');
    assert.equal(still?.changes.recordedWith?.reason, 'Decision file rule lowercaseWebpStill');
    assert.ok(!still?.flags.some((flag) => flag.startsWith('Lower-case webp')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run (preview) follows catalogue cursors and stops at a response whose shape differs', async () => {
  const dir = tempDirectory();
  try {
    const pages = [
      { assets: [webpStill()], nextCursor: 'next', complete: false },
      { assets: [settled()], nextCursor: null, complete: true },
    ];
    const urls: string[] = [];
    const { fetchImplementation } = recordingFetch((call) => {
      const url = new URL(call.url);
      urls.push(call.url);
      if (url.pathname === '/api/admin/media/catalogue') return jsonResponse(pages[url.searchParams.get('cursor') ? 1 : 0]);
      return jsonResponse({ ...snapshotOf(hipThrust) });
    });
    const result = await run(config, defaultOptions({ label: 'paged', outDir: dir, fields: ['role'] }), { ...quiet, fetchImplementation });
    assert.equal(result.kind, 'preview');
    assert.equal(urls.filter((url) => url.includes('/media/catalogue')).length, 2);
    assert.ok(urls.some((url) => url.includes('cursor=next')));

    const broken = recordingFetch(() => jsonResponse({ items: [] }));
    await assert.rejects(run(config, defaultOptions({ label: 'broken', outDir: dir }), { ...quiet, fetchImplementation: broken.fetchImplementation }), /no assets array/);
    const denied = recordingFetch(() => jsonResponse({ error: 'Unauthorized' }, 401));
    await assert.rejects(run(config, defaultOptions({ label: 'denied', outDir: dir }), { ...quiet, fetchImplementation: denied.fetchImplementation }), /HTTP 401/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function previewInto(dir: string, catalogue: BackfillItem[], snapshot: BackfillSnapshot, label = 'test-label') {
  const { fetchImplementation } = recordingFetch((call) => readApi(catalogue, snapshot)(call) ?? new Response('unexpected', { status: 500 }));
  await run(config, defaultOptions({ label, outDir: dir, fields: ['title', 'role', 'recordedWith'] }), { ...quiet, fetchImplementation });
}

function patchApi(catalogue: BackfillItem[], respond: (call: Call, attempt: number) => Response) {
  const attempts = new Map<string, number>();
  return recordingFetch((call) => {
    if (call.method === 'GET') return readApi(catalogue, snapshotOf())(call) ?? new Response('{}', { status: 404 });
    assert.equal(call.method, 'PATCH');
    const stableId = decodeURIComponent(call.url.split('/assets/')[1]);
    const attempt = (attempts.get(stableId) ?? 0) + 1;
    attempts.set(stableId, attempt);
    return respond(call, attempt);
  });
}

test('run (execute) PATCHes once per proposal with the echoed fields, a hashed command key, and writes the report', async () => {
  const dir = tempDirectory();
  try {
    const video = spokenVideo({ description: 'Calf work', sourceNote: '260720 session' });
    const still = webpStill();
    const catalogue = [video, still];
    await previewInto(dir, catalogue, snapshotOf(calfRaises));
    const { fetchImplementation, calls } = patchApi(catalogue, (call) => jsonResponse({ asset: { stableId: 'x', catalogueVersion: (call.body?.expectedCatalogueVersion as number) + 1 }, recordedOutcome: false }));
    const written: string[] = [];
    const result = await run(config, defaultOptions({ label: 'test-label', outDir: dir, execute: true }), { ...quiet, write: (text) => { written.push(text); }, fetchImplementation });

    assert.equal(result.kind, 'execute');
    if (result.kind !== 'execute') return;
    const patches = calls.filter((call) => call.method === 'PATCH');
    assert.equal(patches.length, 2);
    assert.equal(calls.filter((call) => call.url.includes('/media/catalogue')).length, 1, 'one fresh catalogue read');
    const videoPatch = patches.find((call) => call.url.endsWith(encodeURIComponent(video.stableId)));
    assert.ok(videoPatch);
    assert.match(String(videoPatch.body?.commandKey), /^media-backfill:test-label:media-asset:cloudflare-stream:11111111-bbbb:[0-9a-f]{8}$/);
    assert.deepEqual({ ...videoPatch.body, commandKey: undefined }, {
      commandKey: undefined,
      title: 'Standing Calf Raises',
      description: 'Calf work',
      sourceNote: '260720 session',
      accessPolicy: 'private',
      lifecycleStatus: 'active',
      expectedCatalogueVersion: 3,
      mediaRole: 'instruction',
      recordedWith: 'client-session',
    });
    assert.equal(videoPatch.headers['CF-Access-Client-Id'], 'test-id');
    const stillPatch = patches.find((call) => call.url.endsWith(encodeURIComponent(still.stableId)));
    assert.equal(stillPatch?.body?.title, 'Cable Row');
    assert.equal(stillPatch?.body?.description, null);
    assert.equal(stillPatch?.body?.recordedWith, 'stock');

    assert.deepEqual(result.report.applied.map((entry) => ({ ...entry, stableId: undefined })), [
      { stableId: undefined, fields: ['title', 'mediaRole', 'recordedWith'], actionRecorded: true, catalogueVersion: 4, replayed: false },
      { stableId: undefined, fields: ['mediaRole', 'recordedWith'], actionRecorded: true, catalogueVersion: 4, replayed: false },
    ]);
    assert.deepEqual(result.report.skipped, []);
    assert.deepEqual(result.report.failed, []);
    const saved = JSON.parse(readFileSync(path.join(dir, 'asset-backfill-report-test-label.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved), ['label', 'baseUrl', 'executed', 'startedAt', 'finishedAt', 'applied', 'skipped', 'failed']);
    assert.equal(saved.executed, true);
    assert.equal(saved.startedAt, '2026-10-05T12:00:00.000Z');
    assert.match(written.join(''), /✓ 11111111 standing_calf_raises/);
    assert.match(written.join(''), /Refresh the Media Catalogue in Coach OS/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run (execute) retries a 409 once from currentAsset with a new command key and records failures', async () => {
  const dir = tempDirectory();
  try {
    const video = spokenVideo();
    const still = webpStill();
    const broken = item({ stableId: imageId('99999999-eeee'), filename: 'push_up.png', title: 'Push Up' });
    const catalogue = [video, still, broken];
    await previewInto(dir, catalogue, snapshotOf(calfRaises));

    const { fetchImplementation, calls } = patchApi(catalogue, (call, attempt) => {
      const target = String(call.url);
      if (target.endsWith(encodeURIComponent(video.stableId))) {
        if (attempt === 1) return jsonResponse({ error: 'Media Asset information changed. Refresh and retry.', recordedOutcome: false, currentAsset: { ...video, catalogueVersion: 5, description: 'Edited meanwhile' } }, 409);
        return jsonResponse({ asset: { catalogueVersion: 6 }, recordedOutcome: false });
      }
      if (target.endsWith(encodeURIComponent(still.stableId))) return jsonResponse({ error: 'Cloudflare access update is unavailable' }, 503);
      return jsonResponse({ error: 'Invalid Media Asset information' }, 400);
    });
    const result = await run(config, defaultOptions({ label: 'test-label', outDir: dir, execute: true }), { ...quiet, fetchImplementation });
    assert.equal(result.kind, 'execute');
    if (result.kind !== 'execute') return;

    const videoPatches = calls.filter((call) => call.method === 'PATCH' && call.url.endsWith(encodeURIComponent(video.stableId)));
    assert.equal(videoPatches.length, 2, 'one retry, no more');
    assert.notEqual(videoPatches[0].body?.commandKey, videoPatches[1].body?.commandKey);
    assert.equal(videoPatches[0].body?.expectedCatalogueVersion, 3);
    assert.equal(videoPatches[1].body?.expectedCatalogueVersion, 5);
    assert.equal(videoPatches[1].body?.description, 'Edited meanwhile', 'the retry echoes the fresh asset, not the stale one');
    assert.deepEqual(result.report.applied.map((entry) => [entry.stableId, entry.catalogueVersion]), [[video.stableId, 6]]);
    assert.deepEqual(result.report.failed.map((entry) => [entry.stableId, entry.status]).sort(), [[broken.stableId, 400], [still.stableId, 503]].sort());
    assert.ok(result.report.failed.every((entry) => entry.error.length > 0));
    assert.equal(calls.filter((call) => call.method === 'PATCH' && call.url.endsWith(encodeURIComponent(still.stableId))).length, 1, 'a 503 is not retried');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run (execute) skips drifted assets and already-applied ones without sending anything', async () => {
  const dir = tempDirectory();
  try {
    const drifting = webpStill({ stableId: imageId('aaaaaaaa-1111'), title: 'Cable Row' });
    const applied = webpStill({ stableId: imageId('bbbbbbbb-2222'), title: 'Cable Row 2' });
    const reviewed = spokenVideo({ stableId: streamId('cccccccc-3333') });
    const original = [drifting, applied, reviewed];
    const snapshot = snapshotOf(exercise('exercise:calf', 'Standing Calf Raises', [[streamId('cccccccc-3333'), true]], { tags: [{ name: 'Instructional' }] }));
    const { fetchImplementation: previewFetch } = recordingFetch((call) => readApi(original, snapshot)(call) ?? new Response('unexpected', { status: 500 }));
    await run(config, defaultOptions({ label: 'test-label', outDir: dir, fields: ['role', 'recordedWith', 'notes'] }), { ...quiet, fetchImplementation: previewFetch });

    const now = [
      // Version moved and someone has since set recorded-with by hand: not what the proposal assumed.
      { ...drifting, catalogueVersion: 4, recordedWith: 'ai-generated' as const },
      // Already carries the proposed values, version moved: nothing left to do.
      { ...applied, catalogueVersion: 4, mediaRole: 'demonstration' as const, recordedWith: 'stock' as const },
      // Notes reviewed by a person since the draft: never overwritten.
      { ...reviewed, catalogueVersion: 4, agentNotes: 'Reviewed by Coach.', agentNotesOrigin: 'reviewed' as const, mediaRole: 'instruction' as const, recordedWith: 'coach' as const },
    ];
    const { fetchImplementation, calls } = patchApi(now, () => jsonResponse({ asset: { catalogueVersion: 9 }, recordedOutcome: false }));
    const lines: string[] = [];
    const result = await run(config, defaultOptions({ label: 'test-label', outDir: dir, execute: true }), { ...quiet, write: (text) => { lines.push(text); }, fetchImplementation });
    assert.equal(result.kind, 'execute');
    if (result.kind !== 'execute') return;
    assert.equal(calls.filter((call) => call.method === 'PATCH').length, 0);
    assert.deepEqual(result.report.failed, []);
    assert.equal(result.report.skipped.length, 3);
    const reasons = Object.fromEntries(result.report.skipped.map((entry) => [entry.stableId, entry.reason]));
    assert.match(reasons[drifting.stableId], /catalogue version moved \(3 → 4\).*recordedWith is now "ai-generated", proposal assumed empty/);
    assert.equal(reasons[applied.stableId], 'already applied');
    assert.match(reasons[reviewed.stableId], /reviewed notes are never overwritten/);
    const output = lines.join('');
    assert.match(output, /✗ aaaaaaaa Cable Row {2}skipped: catalogue version moved/);
    assert.match(output, /· bbbbbbbb Cable Row 2 {2}already applied/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run (execute) proceeds when only unrelated fields moved the version, and refuses a file from another origin', async () => {
  const dir = tempDirectory();
  try {
    const still = webpStill();
    await previewInto(dir, [still], snapshotOf());
    const moved = { ...still, catalogueVersion: 8, description: 'Added since the preview' };
    const { fetchImplementation, calls } = patchApi([moved], () => jsonResponse({ asset: { catalogueVersion: 9 }, recordedOutcome: false }));
    const result = await run(config, defaultOptions({ label: 'test-label', outDir: dir, execute: true }), { ...quiet, fetchImplementation });
    assert.equal(result.kind, 'execute');
    const [patch] = calls.filter((call) => call.method === 'PATCH');
    assert.equal(patch.body?.expectedCatalogueVersion, 8);
    assert.equal(patch.body?.description, 'Added since the preview', 'unrelated edits are echoed, not clobbered');

    await assert.rejects(
      run({ ...config, baseUrl: 'https://elsewhere.test' }, defaultOptions({ label: 'test-label', outDir: dir, execute: true }), { ...quiet, fetchImplementation }),
      /was generated against/,
    );
    await assert.rejects(run(config, defaultOptions({ label: 'never-previewed', outDir: dir, execute: true }), { ...quiet, fetchImplementation }), /run the preview first/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run (execute) stops sending after the API refuses the service credentials', async () => {
  const dir = tempDirectory();
  try {
    const first = webpStill({ stableId: imageId('aaaaaaaa-1111') });
    const second = webpStill({ stableId: imageId('bbbbbbbb-2222') });
    await previewInto(dir, [first, second], snapshotOf());
    const { fetchImplementation, calls } = patchApi([first, second], () => jsonResponse({ error: 'Unauthorized' }, 401));
    const result = await run(config, defaultOptions({ label: 'test-label', outDir: dir, execute: true }), { ...quiet, fetchImplementation });
    assert.equal(result.kind, 'execute');
    if (result.kind !== 'execute') return;
    assert.equal(calls.filter((call) => call.method === 'PATCH').length, 1);
    assert.equal(result.report.failed.length, 1);
    assert.equal(result.report.failed[0].status, 401);
    assert.equal(result.report.skipped.length, 1);
    assert.match(result.report.skipped[0].reason, /not attempted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('defaultDecisionsCandidates lets a pass label fall back to its date-named decisions file', () => {
  assert.deepEqual(defaultDecisionsCandidates('2026-10-05-pass1', '/docs/media'), [
    '/docs/media/asset-backfill-decisions-2026-10-05-pass1.json',
    '/docs/media/asset-backfill-decisions-2026-10-05.json',
    '/docs/media/asset-backfill-decisions-2026-10.json',
    '/docs/media/asset-backfill-decisions-2026.json',
  ]);
  assert.deepEqual(defaultDecisionsCandidates('batch', '/d'), ['/d/asset-backfill-decisions-batch.json']);
});
