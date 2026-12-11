import assert from 'node:assert/strict';
import test from 'node:test';
import type { MediaCatalogueItem } from '../src/lib/mediaCatalogue';
import { exerciseMediaCompositionSchema } from '../src/lib/exerciseMediaComposition';
import {
  attachedExercisesFor,
  chosenExercise,
  createWalkthroughState,
  currentItem,
  effectiveFields,
  inferItem,
  itemFlags,
  markReviewedInformation,
  pageSelection,
  reduceWalkthrough,
  reviewList,
  walkthroughInformation,
  type LibraryExerciseIndex,
  type WalkthroughAction,
  type WalkthroughState,
} from '../tools/coach-os/src/lib/mediaWalkthroughState';
import { composeWithManagedAsset, exerciseMediaChangeOperation } from '../tools/coach-os/src/lib/stageExerciseMediaAssociation';

function asset(overrides: Partial<MediaCatalogueItem> = {}): MediaCatalogueItem {
  const stableId = overrides.stableId ?? 'media-asset:one';
  return {
    stableId,
    provider: 'cloudflare-stream',
    providerAssetId: stableId.replace('media-asset:', ''),
    mediaType: 'video',
    filename: null,
    title: 'Clip One',
    description: 'Kept description',
    sourceNote: 'Kept source note',
    mediaRole: null,
    recordedWith: null,
    agentNotes: null,
    agentNotesOrigin: null,
    attachedExerciseNames: [],
    dimensions: { width: null, height: null },
    durationSeconds: 8,
    sizeBytes: null,
    createdAt: null,
    modifiedAt: null,
    processingState: 'ready',
    accessState: 'signed',
    managementStatus: 'managed',
    accessPolicy: 'private',
    lifecycleStatus: 'active',
    supersededByStableId: null,
    catalogueVersion: 1,
    cleanupStates: [],
    containsSpokenInstruction: true,
    captionTracks: [],
    mediaIssues: [],
    providerReconciledAt: null,
    reconciliationStatus: 'current',
    reconciliationDifferences: [],
    mediaErrors: [],
    associationUrl: `https://customer-e2e.cloudflarestream.com/${stableId}/watch`,
    adoptionReviewStatus: null,
    migrationEvidenceUrls: [],
    ...overrides,
  };
}

const library: LibraryExerciseIndex = {
  version: 'baseline-1',
  exercises: [
    { stableId: 'exercise:hinge', canonicalName: 'Hip Hinge', isActive: true, tags: ['Legs'], aliases: [], media: [] },
    { stableId: 'exercise:row', canonicalName: 'Cable Row', isActive: true, tags: ['Instructional'], aliases: ['Seated Row'], media: [{ mediaAssetStableId: 'media-asset:row-demo', isPrimary: true }] },
    { stableId: 'exercise:squat', canonicalName: 'Split Squat', isActive: true, tags: [], aliases: [], media: [] },
  ],
};

function transition(actions: WalkthroughAction[], from: WalkthroughState = createWalkthroughState()) {
  return actions.reduce(reduceWalkthrough, from);
}

/** What the hook does after every dictation change: infer and store. */
function infer(state: WalkthroughState, stableId: string) {
  const inference = inferItem(state, stableId);
  assert.ok(inference);
  return reduceWalkthrough(state, { type: 'set-inference', stableId, inference });
}

test('selection survives a catalogue reload and only takes newer snapshots', () => {
  const one = asset();
  const two = asset({ stableId: 'media-asset:two', title: 'Clip Two' });
  let state = transition([
    { type: 'toggle-select', asset: one, selected: true },
    { type: 'toggle-select', asset: two, selected: true },
    // An unmanaged asset has no catalogue version to edit against.
    { type: 'toggle-select', asset: asset({ stableId: 'media-asset:discovered', managementStatus: 'discovered', catalogueVersion: null }), selected: true },
  ]);
  assert.deepEqual(state.order, ['media-asset:one', 'media-asset:two']);
  assert.equal(state.phase, 'selecting');

  // A reload (page change, view chip, refresh) carries only some assets, and maybe a newer version.
  state = reduceWalkthrough(state, { type: 'sync-assets', assets: [asset({ title: 'Clip One Renamed', catalogueVersion: 2 })] });
  assert.deepEqual(state.order, ['media-asset:one', 'media-asset:two']);
  assert.equal(state.items['media-asset:one']!.asset.title, 'Clip One Renamed');
  assert.equal(state.items['media-asset:two']!.asset.title, 'Clip Two');

  // A stale cached page never rolls a snapshot back.
  state = reduceWalkthrough(state, { type: 'sync-assets', assets: [asset({ title: 'Stale cache', catalogueVersion: 1 })] });
  assert.equal(state.items['media-asset:one']!.asset.title, 'Clip One Renamed');
  const unchanged = reduceWalkthrough(state, { type: 'sync-assets', assets: [] });
  assert.equal(unchanged, state);

  // Selection is frozen while stepping.
  state = transition([{ type: 'start' }, { type: 'toggle-select', asset: one, selected: false }], state);
  assert.deepEqual(state.order, ['media-asset:one', 'media-asset:two']);

  state = reduceWalkthrough(state, { type: 'reset' });
  assert.deepEqual(state, createWalkthroughState());
});

test('select-many ticks a page, keeping earlier selections first and appending the rest in order', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => asset({ stableId: `media-asset:${id}`, title: `Clip ${id}` }));
  let state = transition([{ type: 'toggle-select', asset: c!, selected: true }]);
  state = reduceWalkthrough(state, { type: 'select-many', assets: [a!, b!, c!, d!], selected: true });
  assert.deepEqual(state.order, ['media-asset:c', 'media-asset:a', 'media-asset:b', 'media-asset:d']);
  assert.equal(state.phase, 'selecting');
  assert.deepEqual(Object.keys(state.items).sort(), ['media-asset:a', 'media-asset:b', 'media-asset:c', 'media-asset:d']);
  // The earlier selection keeps its own snapshot; a page carrying a different one does not re-seed it.
  state = reduceWalkthrough(createWalkthroughState(), { type: 'toggle-select', asset: asset({ stableId: 'media-asset:c', title: 'Earlier snapshot' }), selected: true });
  state = reduceWalkthrough(state, { type: 'select-many', assets: [c!], selected: true });
  assert.equal(state.items['media-asset:c']!.asset.title, 'Earlier snapshot');
});

test('select-many is idempotent and returns the same state when nothing changes', () => {
  const [a, b] = ['a', 'b'].map((id) => asset({ stableId: `media-asset:${id}` }));
  const state = reduceWalkthrough(createWalkthroughState(), { type: 'select-many', assets: [a!, b!], selected: true });
  assert.equal(reduceWalkthrough(state, { type: 'select-many', assets: [a!, b!], selected: true }), state);
  // A duplicate within one call ticks the asset once.
  const once = reduceWalkthrough(createWalkthroughState(), { type: 'select-many', assets: [a!, a!], selected: true });
  assert.deepEqual(once.order, ['media-asset:a']);
  // Unticking assets that are not ticked is a no-op too, including from nothing.
  const empty = createWalkthroughState();
  assert.equal(reduceWalkthrough(empty, { type: 'select-many', assets: [a!], selected: false }), empty);
  assert.equal(reduceWalkthrough(state, { type: 'select-many', assets: [asset({ stableId: 'media-asset:other' })], selected: false }), state);
});

test('select-many unticks only the given assets and returns to idle when none are left', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((id) => asset({ stableId: `media-asset:${id}` }));
  let state = reduceWalkthrough(createWalkthroughState(), { type: 'select-many', assets: [a!, b!, c!], selected: true });
  state = reduceWalkthrough(state, { type: 'select-many', assets: [a!, c!], selected: false });
  assert.deepEqual(state.order, ['media-asset:b']);
  assert.deepEqual(Object.keys(state.items), ['media-asset:b']);
  assert.equal(state.phase, 'selecting');
  state = reduceWalkthrough(state, { type: 'select-many', assets: [b!], selected: false });
  assert.deepEqual(state, createWalkthroughState());
});

test('select-many skips assets the checkbox would not offer', () => {
  const managed = asset({ stableId: 'media-asset:managed' });
  const discovered = asset({ stableId: 'media-asset:discovered', managementStatus: 'discovered', catalogueVersion: null });
  const unversioned = asset({ stableId: 'media-asset:unversioned', catalogueVersion: null });
  const state = reduceWalkthrough(createWalkthroughState(), { type: 'select-many', assets: [discovered, managed, unversioned], selected: true });
  assert.deepEqual(state.order, ['media-asset:managed']);
  // Nothing eligible: the state is untouched rather than flipped to selecting.
  const empty = createWalkthroughState();
  assert.equal(reduceWalkthrough(empty, { type: 'select-many', assets: [discovered, unversioned], selected: true }), empty);
});

test('select-many is frozen once the walkthrough has started', () => {
  const [a, b] = ['a', 'b'].map((id) => asset({ stableId: `media-asset:${id}` }));
  const stepping = transition([{ type: 'toggle-select', asset: a!, selected: true }, { type: 'start' }]);
  assert.equal(reduceWalkthrough(stepping, { type: 'select-many', assets: [b!], selected: true }), stepping);
  assert.equal(reduceWalkthrough(stepping, { type: 'select-many', assets: [a!], selected: false }), stepping);
});

test('pageSelection counts the eligible assets on a page that are not yet ticked', () => {
  const [a, b] = ['a', 'b'].map((id) => asset({ stableId: `media-asset:${id}` }));
  const discovered = asset({ stableId: 'media-asset:discovered', managementStatus: 'discovered', catalogueVersion: null });
  const page = [a!, b!, discovered];
  assert.deepEqual(pageSelection([], page).unselected.map((item) => item.stableId), ['media-asset:a', 'media-asset:b']);
  assert.deepEqual(pageSelection(['media-asset:a', 'media-asset:elsewhere'], page).unselected.map((item) => item.stableId), ['media-asset:b']);
  const done = pageSelection(['media-asset:a', 'media-asset:b'], page);
  assert.equal(done.unselected.length, 0);
  assert.equal(done.eligible.length, 2);
  assert.equal(pageSelection([], [discovered]).eligible.length, 0);
});

test('stepping follows selection order and ends on the review list', () => {
  const one = asset();
  const two = asset({ stableId: 'media-asset:two', title: 'Clip Two' });
  assert.equal(reduceWalkthrough(createWalkthroughState(), { type: 'start' }).phase, 'idle');

  let state = transition([
    { type: 'toggle-select', asset: two, selected: true },
    { type: 'toggle-select', asset: one, selected: true },
    { type: 'start' },
  ]);
  assert.equal(state.phase, 'stepping');
  assert.equal(currentItem(state)?.asset.stableId, 'media-asset:two');
  state = reduceWalkthrough(state, { type: 'previous' });
  assert.equal(currentItem(state)?.asset.stableId, 'media-asset:two');
  state = reduceWalkthrough(state, { type: 'next' });
  assert.equal(currentItem(state)?.asset.stableId, 'media-asset:one');
  state = reduceWalkthrough(state, { type: 'previous' });
  assert.equal(currentItem(state)?.asset.stableId, 'media-asset:two');

  state = transition([{ type: 'skipped', stableId: 'media-asset:two' }, { type: 'next' }, { type: 'next' }], state);
  assert.equal(state.phase, 'review');
  assert.equal(currentItem(state), null);
  assert.equal(state.items['media-asset:two']!.status, 'skipped');

  // Back from the review list lands on the last asset.
  state = reduceWalkthrough(state, { type: 'previous' });
  assert.equal(state.phase, 'stepping');
  assert.equal(currentItem(state)?.asset.stableId, 'media-asset:one');
  state = reduceWalkthrough(state, { type: 'finish' });
  assert.equal(state.phase, 'review');
});

test('dictation drives the inference, and the coach\'s edits override it', () => {
  const stableId = 'media-asset:one';
  let state = transition([
    { type: 'toggle-select', asset: asset(), selected: true },
    { type: 'start' },
    { type: 'library-loaded', index: library },
  ]);
  state = infer(state, stableId);
  // A short spoken video reads as instruction until the coach says otherwise.
  assert.equal(effectiveFields(state.items[stableId]!).mediaRole, 'instruction');

  state = infer(reduceWalkthrough(state, { type: 'set-dictation', stableId, dictation: 'this is a short demo loop of the hip hinge' }), stableId);
  let item = state.items[stableId]!;
  assert.equal(effectiveFields(item).mediaRole, 'demonstration');
  assert.equal(item.inference?.exercise.status, 'matched');
  assert.deepEqual(chosenExercise(item), { stableId: 'exercise:hinge', canonicalName: 'Hip Hinge', explicit: false });
  assert.equal(effectiveFields(item).agentNotesOrigin, 'generated');
  assert.match(effectiveFields(item).agentNotes ?? '', /\*\*Exercise:\*\* Hip Hinge/);

  state = transition([
    { type: 'edit-field', stableId, field: 'mediaRole', value: 'reference' },
    { type: 'edit-field', stableId, field: 'title', value: 'Hip Hinge Demo' },
    { type: 'append-dictation', stableId, text: ' with a dowel ' },
  ], state);
  state = infer(state, stableId);
  item = state.items[stableId]!;
  assert.equal(item.dictation, 'this is a short demo loop of the hip hinge with a dowel');
  assert.equal(effectiveFields(item).mediaRole, 'reference');
  assert.equal(effectiveFields(item).title, 'Hip Hinge Demo');

  // Notes become reviewed only when the coach rewrites them.
  state = reduceWalkthrough(state, { type: 'edit-field', stableId, field: 'agentNotes', value: 'Side view, slow tempo.' });
  assert.equal(effectiveFields(state.items[stableId]!).agentNotesOrigin, 'reviewed');
  state = reduceWalkthrough(state, { type: 'reset-field', stableId, field: 'agentNotes' });
  assert.equal(effectiveFields(state.items[stableId]!).agentNotesOrigin, 'generated');
  state = reduceWalkthrough(state, { type: 'reset-field', stableId, field: 'mediaRole' });
  assert.equal(effectiveFields(state.items[stableId]!).mediaRole, 'demonstration');

  // Apply sends the agent facts and echoes everything the route would otherwise clear.
  const information = walkthroughInformation(state.items[stableId]!);
  assert.deepEqual({ ...information, agentNotes: information.agentNotes?.slice(0, 26) }, {
    title: 'Hip Hinge Demo',
    description: 'Kept description',
    sourceNote: 'Kept source note',
    containsSpokenInstruction: true,
    accessPolicy: 'private',
    lifecycleStatus: 'active',
    mediaRole: 'demonstration',
    recordedWith: 'coach',
    agentNotes: '**Exercise:** Hip Hinge\n**',
    agentNotesOrigin: 'generated',
  });
});

test('a choice from an ambiguous match still needs the explicit stage', () => {
  const stableId = 'media-asset:one';
  let state = transition([
    { type: 'toggle-select', asset: asset(), selected: true },
    { type: 'start' },
    { type: 'library-loaded', index: { version: 'baseline-1', exercises: [
      { stableId: 'exercise:a', canonicalName: 'Hinge Drill', isActive: true, tags: [], aliases: [], media: [] },
      { stableId: 'exercise:b', canonicalName: 'Hinge Stretch', isActive: true, tags: [], aliases: [], media: [] },
    ] } },
    { type: 'set-dictation', stableId, dictation: 'hinge drill and hinge stretch' },
  ]);
  state = infer(state, stableId);
  assert.equal(state.items[stableId]!.inference?.exercise.status, 'ambiguous');
  assert.equal(chosenExercise(state.items[stableId]!), null);
  state = reduceWalkthrough(state, { type: 'choose-exercise', stableId, exerciseStableId: 'exercise:b' });
  assert.deepEqual(chosenExercise(state.items[stableId]!), { stableId: 'exercise:b', canonicalName: 'Hinge Stretch', explicit: true });
});

test('attached Exercises resolve from the working Library and from production attachment names', () => {
  const index = library.exercises.map((exercise) => ({ ...exercise, isPrimary: false }));
  const byMedia = attachedExercisesFor(asset({ stableId: 'media-asset:row-demo' }), index);
  assert.deepEqual(byMedia.map((exercise) => [exercise.stableId, exercise.isPrimary]), [['exercise:row', true]]);
  const byName = attachedExercisesFor(asset({ attachedExerciseNames: ['split squat', 'Ghost Exercise'] }), index);
  assert.deepEqual(byName.map((exercise) => exercise.stableId), ['exercise:squat', 'exercise-name:Ghost Exercise']);

  // An asset already attached to one Exercise is linked; its title becomes the Canonical Name.
  let state = transition([
    { type: 'toggle-select', asset: asset({ stableId: 'media-asset:row-demo', title: 'row clip' }), selected: true },
    { type: 'start' },
    { type: 'library-loaded', index: library },
  ]);
  state = infer(state, 'media-asset:row-demo');
  const item = state.items['media-asset:row-demo']!;
  assert.equal(item.inference?.exercise.status, 'linked');
  assert.equal(chosenExercise(item), null);
  assert.equal(effectiveFields(item).title, 'Cable Row');
  assert.equal(effectiveFields(item).mediaRole, 'instruction');
});

test('the review list groups each flagged item once under its most pressing flag', () => {
  // The clean clip is the Cable Row demo: attached to one Exercise, silent, nothing to draft.
  const ids = ['media-asset:applied', 'media-asset:skipped', 'media-asset:failed', 'media-asset:row-demo', 'media-asset:untouched'];
  let state = transition([
    ...ids.map((stableId): WalkthroughAction => ({ type: 'toggle-select', asset: asset({ stableId, title: stableId.replace('media-asset:', 'Clip '), containsSpokenInstruction: stableId !== 'media-asset:row-demo' }), selected: true })),
    { type: 'start' },
    { type: 'library-loaded', index: library },
  ]);
  for (const stableId of ids) state = infer(state, stableId);

  state = transition([
    { type: 'set-dictation', stableId: 'media-asset:applied', dictation: 'demo loop of the hip hinge' },
    { type: 'skipped', stableId: 'media-asset:skipped' },
    { type: 'failed', stableId: 'media-asset:failed', error: 'Network down' },
  ], state);
  // Setting the title by hand answers the inference's title flag.
  assert.ok(itemFlags(state.items['media-asset:skipped']!).includes('Title kept from filename'));
  state = reduceWalkthrough(state, { type: 'edit-field', stableId: 'media-asset:skipped', field: 'title', value: 'Skipped Clip' });
  assert.ok(!itemFlags(state.items['media-asset:skipped']!).includes('Title kept from filename'));
  assert.ok(itemFlags(state.items['media-asset:skipped']!).includes('No Exercise attached'));
  state = infer(state, 'media-asset:applied');
  const appliedFields = effectiveFields(state.items['media-asset:applied']!);
  state = transition([
    { type: 'applied', asset: asset({ stableId: 'media-asset:applied', title: 'Clip applied', catalogueVersion: 2, mediaRole: 'demonstration', recordedWith: 'coach', agentNotes: appliedFields.agentNotes, agentNotesOrigin: 'generated' }) },
    { type: 'applied', asset: asset({ stableId: 'media-asset:row-demo', title: 'Cable Row', catalogueVersion: 2, mediaRole: 'instruction', recordedWith: 'coach', containsSpokenInstruction: false }) },
  ], state);

  const groups = reviewList(state);
  assert.deepEqual(groups.map((group) => group.flag).slice(0, 3), ['Apply failed', 'Skipped', 'Not applied']);
  assert.deepEqual(groups[0]!.stableIds, ['media-asset:failed']);
  assert.deepEqual(groups[1]!.stableIds, ['media-asset:skipped']);
  assert.deepEqual(groups[2]!.stableIds, ['media-asset:untouched']);
  const listed = groups.flatMap((group) => group.stableIds);
  assert.equal(new Set(listed).size, listed.length, 'each item appears once');
  assert.ok(listed.includes('media-asset:applied'), 'generated notes still need review');
  assert.ok(!listed.includes('media-asset:row-demo'), 'a settled clip has nothing to review');

  // Mark reviewed clears the item from the list.
  const applied = state.items['media-asset:applied']!.asset;
  const reviewed = markReviewedInformation(applied);
  assert.equal(reviewed.agentNotesOrigin, 'reviewed');
  assert.equal(reviewed.agentNotes, applied.agentNotes?.trim());
  assert.equal(reviewed.description, 'Kept description');
  state = reduceWalkthrough(state, { type: 'mark-reviewed', asset: { ...applied, catalogueVersion: 3, agentNotesOrigin: 'reviewed' } });
  assert.ok(!reviewList(state).flatMap((group) => group.stableIds).includes('media-asset:applied'));
});

test('a conflict never replaces notes someone reviewed with a generated draft', () => {
  const stableId = 'media-asset:one';
  let state = transition([
    { type: 'toggle-select', asset: asset(), selected: true },
    { type: 'start' },
    { type: 'library-loaded', index: library },
    { type: 'set-dictation', stableId, dictation: 'demo loop of the hip hinge' },
  ]);
  state = infer(state, stableId);
  const current = asset({ catalogueVersion: 2, description: 'Changed elsewhere', agentNotes: 'Reviewed by Coach.', agentNotesOrigin: 'reviewed' });
  const information = walkthroughInformation(state.items[stableId]!, current);
  assert.equal(information.agentNotes, 'Reviewed by Coach.');
  assert.equal(information.agentNotesOrigin, 'reviewed');
  assert.equal(information.description, 'Changed elsewhere');
  assert.equal(information.mediaRole, 'demonstration');
});

test('a staged association appends Supplemental Media and keeps the composition valid', () => {
  const managed = asset({ stableId: 'media-asset:new' });
  const empty = composeWithManagedAsset([], managed, 'exercise-media:new');
  assert.equal(empty[0]!.isPrimary, true);
  assert.ok(exerciseMediaCompositionSchema.safeParse(empty).success);

  const existing = [{ stableId: 'exercise-media:old', mediaAssetStableId: 'media-asset:old', url: 'https://customer-e2e.cloudflarestream.com/old/watch', mediaType: 'video', isPrimary: true, displayOrder: 0, caption: null, accessibilityDescription: null, thumbnail: null }];
  const appended = composeWithManagedAsset(existing, managed, 'exercise-media:new');
  assert.deepEqual(appended.map((item) => [item.stableId, item.isPrimary, item.displayOrder]), [['exercise-media:old', true, 0], ['exercise-media:new', false, 1]]);
  assert.ok(exerciseMediaCompositionSchema.safeParse(appended).success);
  assert.equal(composeWithManagedAsset(appended, managed, 'exercise-media:again').length, 2, 'never attached twice');
  assert.throws(() => composeWithManagedAsset([], asset({ associationUrl: null }), 'exercise-media:x'), /Association-Ready/);

  const operation = exerciseMediaChangeOperation({ stableId: 'exercise:hinge', baselineMedia: existing }, appended, 'baseline-1');
  assert.equal(operation.field, 'exerciseMedia');
  assert.equal(operation.baselineValue, JSON.stringify(existing));
  assert.equal(operation.proposedValue, JSON.stringify(appended));
});
