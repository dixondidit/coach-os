import assert from 'node:assert/strict';
import test from 'node:test';
import {
  composableExercises,
  composePlanMedia,
  publishPlanWithConservativeMediaHistory,
  type ComposableExercise,
} from '../tools/coach-os/src/lib/planMediaPublication';
import { clientDataSchema, mediaAssetStableIdsInPlanData } from '../src/lib/planPublication';
import { prescriptionLeaves, type ProgramDay } from '../src/lib/programGroups';
import { inspectPlanConsumer, planConsumerInspector, privateReadinessReasons, type AdoptionAssetRow, type EvidenceRow } from '../src/lib/mediaAdoption';

test('non-atomic plan publication records media history before publishing the plan', async () => {
  const calls: string[] = [];

  await assert.rejects(
    publishPlanWithConservativeMediaHistory({
      data: JSON.stringify({ exerciseMedia: [{ mediaAssetStableId: 'asset-video', thumbnail: { mediaAssetStableId: 'asset-thumb' } }] }),
      recordHistory: async (stableIds) => calls.push(`history:${stableIds.join(',')}`),
      publishPlan: async () => {
        calls.push('plan');
        throw new Error('plan write failed');
      },
    }),
    /plan write failed/,
  );

  assert.deepEqual(calls, ['history:asset-video,asset-thumb', 'plan']);
});

test('a media-history failure prevents publication on a non-atomic transport', async () => {
  let planPublished = false;

  await assert.rejects(
    publishPlanWithConservativeMediaHistory({
      data: JSON.stringify({ mediaAssetStableId: 'asset-video' }),
      recordHistory: async () => { throw new Error('history write failed'); },
      publishPlan: async () => { planPublished = true; },
    }),
    /history write failed/,
  );

  assert.equal(planPublished, false);
});

test('plan media identity extraction is recursive, unique, and ignores non-string evidence', () => {
  assert.deepEqual(mediaAssetStableIdsInPlanData(JSON.stringify({
    mediaAssetStableId: 'asset-video',
    nested: [{ mediaAssetStableId: 'asset-thumb' }, { mediaAssetStableId: 'asset-video' }],
    invalid: { mediaAssetStableId: null },
  })), ['asset-video', 'asset-thumb']);
});

// --- Composing Exercise Media into published Exercise Prescriptions (#89) ---

const managedImage = {
  stableId: 'exercise-media:squat:0',
  mediaAssetStableId: 'media-asset:squat-image',
  url: 'urn:media-asset:squat-image',
  mediaType: 'image',
  isPrimary: true,
  displayOrder: 0,
  caption: 'Bottom position',
  accessibilityDescription: 'Lifter at the bottom of a back squat',
  thumbnail: null,
} as const;

const supplementalVideo = {
  stableId: 'exercise-media:squat:1',
  mediaAssetStableId: 'media-asset:squat-video',
  url: 'urn:media-asset:squat-video',
  mediaType: 'video',
  isPrimary: false,
  displayOrder: 1,
  caption: null,
  accessibilityDescription: null,
  thumbnail: { mediaAssetStableId: null, timeSeconds: 4 },
} as const;

const externalDemo = {
  stableId: 'exercise-media:hinge:0',
  mediaAssetStableId: null,
  url: 'https://videos.example.com/hinge.mp4',
  mediaType: 'external',
  isPrimary: true,
  displayOrder: 0,
  caption: null,
  accessibilityDescription: null,
  thumbnail: null,
} as const;

const library: ComposableExercise[] = composableExercises([
  { stableId: 'exercise:squat', canonicalName: 'Back Squat', aliases: ['Barbell Back Squat'], media: [managedImage, supplementalVideo] },
  { stableId: 'exercise:hinge', canonicalName: 'Romanian Deadlift', aliases: [], media: [externalDemo] },
  { stableId: 'exercise:plank', canonicalName: 'Plank', aliases: [], media: [] },
]);

const legacyDemo = { gif: 'https://imagedelivery.net/account-key/legacy-image/public' };

/**
 * A day holding each prescription as its own group-of-one — the shape a
 * published session has since the grouping cutover (#131). The round count that
 * used to be a prescription's `sets` is the group's, so callers still say
 * `sets: 3` and it lands where it belongs.
 */
function planOf(...prescriptions: Array<Record<string, unknown>>): ProgramDay[] {
  const children = prescriptions.map((given) => {
    const { sets, reps, load, ...rest } = given;
    return {
      kind: 'group',
      rounds: Number(sets) || 1,
      children: [{
        kind: 'prescription',
        perRound: [{ reps: String(reps ?? ''), load: String(load ?? ''), rpe: '' }],
        uniform: true,
        notes: '',
        ...rest,
      }],
    };
  });
  return [{ date: '2026-07-27', title: 'Lower Body', nodes: [{ kind: 'group', rounds: 1, title: 'Main', children }] }] as unknown as ProgramDay[];
}

function prescribe(overrides: Record<string, unknown>) {
  return { name: 'Back Squat', sets: 3, reps: '8', demo: { ...legacyDemo }, ...overrides };
}

function composedPrescriptions(sessions: ProgramDay[]) {
  return composePlanMedia({ sessions, exercises: library });
}

const prescriptionsOf = (sessions: ProgramDay[]): any[] =>
  sessions.flatMap((session) => prescriptionLeaves(session).map((leaf) => leaf.prescription));

function firstPrescription(result: { sessions: ProgramDay[] }) {
  return prescriptionsOf(result.sessions)[0];
}

test('a Prescription resolving by Exercise stable identity gains ordered Exercise Media', () => {
  const composed = firstPrescription(composedPrescriptions(planOf(prescribe({ name: 'Anything At All', exerciseStableId: 'exercise:squat' }))));

  assert.deepEqual(composed.exerciseMedia.map((media: any) => media.exerciseMediaStableId), ['exercise-media:squat:0', 'exercise-media:squat:1']);
  assert.equal(composed.exerciseMedia[0].isPrimary, true);
  assert.deepEqual(composed.exerciseMedia.map((media: any) => media.displayOrder), [0, 1]);
});

test('a Prescription resolving by canonical name gains the same media, case-insensitively', () => {
  const composed = firstPrescription(composedPrescriptions(planOf(prescribe({ name: '  bAcK sQuAt  ' }))));

  assert.deepEqual(composed.exerciseMedia.map((media: any) => media.mediaAssetStableId), ['media-asset:squat-image', 'media-asset:squat-video']);
});

test('a Prescription resolving by Exercise Alias gains the same media', () => {
  const composed = firstPrescription(composedPrescriptions(planOf(prescribe({ name: 'barbell back squat' }))));

  assert.deepEqual(composed.exerciseMedia.map((media: any) => media.mediaAssetStableId), ['media-asset:squat-image', 'media-asset:squat-video']);
});

test('an unresolvable Prescription is returned untouched, with no exerciseMedia key at all', () => {
  const plan = planOf(prescribe({ name: 'Sled Push' }));
  const composed = firstPrescription(composedPrescriptions(plan));

  assert.equal('exerciseMedia' in composed, false);
  assert.deepEqual(composed, prescriptionsOf(plan)[0]);
});

test('a resolved Exercise carrying no Exercise Media leaves the Prescription without an exerciseMedia key', () => {
  const composed = firstPrescription(composedPrescriptions(planOf(prescribe({ name: 'Plank' }))));

  assert.equal('exerciseMedia' in composed, false);
});

test('caption, accessibility description and Thumbnail Selection travel through unchanged', () => {
  const composed = firstPrescription(composedPrescriptions(planOf(prescribe({ name: 'Back Squat' }))));

  assert.equal(composed.exerciseMedia[0].caption, 'Bottom position');
  assert.equal(composed.exerciseMedia[0].accessibilityDescription, 'Lifter at the bottom of a back squat');
  assert.deepEqual(composed.exerciseMedia[1].thumbnail, { mediaAssetStableId: null, timeSeconds: 4 });
});

test('an External Media Reference stays external and keeps its URL; a managed snapshot carries none', () => {
  const composed = firstPrescription(composedPrescriptions(planOf(prescribe({ name: 'Romanian Deadlift' }))));

  assert.equal(composed.exerciseMedia[0].mediaType, 'external');
  assert.equal(composed.exerciseMedia[0].url, 'https://videos.example.com/hinge.mp4');

  const managed = firstPrescription(composedPrescriptions(planOf(prescribe({ name: 'Back Squat' }))));
  assert.equal('url' in managed.exerciseMedia[0], false);
});

test('the legacy demo field survives composition in every case', () => {
  const sessions = planOf(
    prescribe({ name: 'Back Squat' }),
    prescribe({ name: 'Plank' }),
    prescribe({ name: 'Sled Push' }),
  );
  const composed = prescriptionsOf(composedPrescriptions(sessions).sessions);

  for (const prescription of composed) assert.deepEqual(prescription.demo, legacyDemo);
});

test('composed output parses against the plan-save publication schema', () => {
  const { sessions } = composedPrescriptions(planOf(
    prescribe({ name: 'Back Squat' }),
    prescribe({ name: 'Romanian Deadlift' }),
    prescribe({ name: 'Plank' }),
    prescribe({ name: 'Sled Push' }),
  ));

  const parsed = clientDataSchema.safeParse({ name: 'Client', joined: '2026-01-01', trainingPlan: sessions });
  assert.equal(parsed.success, true, JSON.stringify(parsed.error?.format()));
});

test('the publication schema accepts group rest and per-round hold duration at any tree depth', () => {
  const sessions = planOf(prescribe({ name: 'Paused Back Squat' }));
  const section = sessions[0].nodes[0] as any;
  section.children[0].rest = '90s';
  section.children[0].children[0].perRound[0].duration = '3s';

  const parsed = clientDataSchema.safeParse({ name: 'Client', joined: '2026-01-01', trainingPlan: sessions });
  assert.equal(parsed.success, true, JSON.stringify(parsed.error?.format()));

  section.children[0].rest = 90;
  assert.equal(clientDataSchema.safeParse({ name: 'Client', joined: '2026-01-01', trainingPlan: sessions }).success, false);
});

test('the publication schema accepts explicit bilateral order and rejects inferred prose values', () => {
  const sessions = planOf({ name: 'Split squat', sets: 2, reps: '8' });
  (sessions[0].nodes[0] as any).sideOrder = 'right-left';
  assert.equal(clientDataSchema.safeParse({ name: 'Client', joined: '2026-01-01', trainingPlan: sessions }).success, true);
  (sessions[0].nodes[0] as any).sideOrder = 'single side';
  assert.equal(clientDataSchema.safeParse({ name: 'Client', joined: '2026-01-01', trainingPlan: sessions }).success, false);
});

test('composed media identity survives the round trip publication uses to record media history', () => {
  const { sessions } = composedPrescriptions(planOf(prescribe({ name: 'Back Squat' })));

  assert.deepEqual(
    mediaAssetStableIdsInPlanData(JSON.stringify({ name: 'Client', trainingPlan: sessions })),
    ['media-asset:squat-image', 'media-asset:squat-video'],
  );
});

test('coverage names what will not gain identity and separates a naming problem from a library gap', () => {
  const { coverage } = composedPrescriptions(planOf(
    prescribe({ name: 'Back Squat' }),
    prescribe({ name: 'Romanian Deadlift' }),
    prescribe({ name: 'Plank' }),
    prescribe({ name: 'Sled Push' }),
    prescribe({ name: 'Sled Push' }),
  ));

  assert.equal(coverage.total, 5);
  assert.equal(coverage.withIdentity, 2);
  assert.equal(coverage.withoutIdentity, 3);
  assert.deepEqual(coverage.unresolvedExercises, [{ name: 'Sled Push', count: 2 }]);
  assert.deepEqual(coverage.exercisesWithoutMedia, [{ name: 'Plank', count: 1 }]);
});

test('full coverage is stated as a count rather than as an absence of warnings', () => {
  const { coverage } = composedPrescriptions(planOf(prescribe({ name: 'Back Squat' }), prescribe({ name: 'Romanian Deadlift' })));

  assert.deepEqual(coverage, {
    total: 2,
    withIdentity: 2,
    withoutIdentity: 0,
    unresolvedExercises: [],
    exercisesWithoutMedia: [],
  });
});

// --- The ordering the campaign depends on, stated executably (#89) ---

const adoptionAsset: AdoptionAssetRow = {
  id: 1,
  stableId: 'media-asset:squat-image',
  provider: 'cloudflare-images',
  providerAssetId: 'squat-image-id',
  mediaType: 'image',
  managementStatus: 'discovered',
  accessPolicy: 'public',
  adoptionReviewStatus: 'pending',
  title: null,
  catalogueVersion: 1,
  providerStatus: 'ready',
};

const adoptionEvidence: EvidenceRow[] = [
  { mediaAssetId: 1, originalUrl: 'https://imagedelivery.net/account-key/squat-image-id/public', exerciseName: 'Back Squat' },
];

function reasonsForPlan(data: unknown, overrides: Partial<{ signedDeliveryEnabled: boolean; providerSigningAvailable: boolean; asset: AdoptionAssetRow }> = {}) {
  const asset = overrides.asset || adoptionAsset;
  const plans = [{ email: 'client@example.com', data: JSON.stringify(data), match: inspectPlanConsumer(JSON.stringify(data), asset, adoptionEvidence) }];
  return privateReadinessReasons({
    asset,
    evidence: adoptionEvidence,
    plans,
    signedDeliveryEnabled: overrides.signedDeliveryEnabled ?? true,
    providerSigningAvailable: overrides.providerSigningAvailable ?? true,
  });
}

const identityOnlyPlan = {
  trainingPlan: planOf({
    name: 'Back Squat',
    sets: 3,
    reps: '8',
    exerciseMedia: [{ ...managedImage, exerciseMediaStableId: managedImage.stableId, url: undefined }],
  }),
};

const rawUrlOnlyPlan = {
  trainingPlan: planOf({
    name: 'Back Squat',
    sets: 3,
    reps: '8',
    demo: { gif: 'https://imagedelivery.net/account-key/squat-image-id/public' },
  }),
};

test('a plan carrying Media Asset identity produces no raw-reference refusal', () => {
  assert.deepEqual(reasonsForPlan(identityOnlyPlan), []);
});

test('the same plan carrying only the raw URL is refused for the raw reference', () => {
  assert.deepEqual(reasonsForPlan(rawUrlOnlyPlan), ['A historical prescription still contains only the original URL']);
});

test('each configuration condition refuses in isolation, and several refuse together', () => {
  assert.deepEqual(reasonsForPlan(identityOnlyPlan, { signedDeliveryEnabled: false }), ['Signed media delivery is disabled']);
  assert.deepEqual(reasonsForPlan(identityOnlyPlan, { providerSigningAvailable: false }), ['Signed delivery is not configured for this provider']);
  assert.deepEqual(
    reasonsForPlan(identityOnlyPlan, { asset: { ...adoptionAsset, providerStatus: 'draft' } }),
    ['Cloudflare asset is not ready'],
  );
  assert.deepEqual(reasonsForPlan(rawUrlOnlyPlan, { signedDeliveryEnabled: false, providerSigningAvailable: false }), [
    'Signed media delivery is disabled',
    'Signed delivery is not configured for this provider',
    'A historical prescription still contains only the original URL',
  ]);
});

// The two findings that decide whether phase 1 can actually clear the gate.
// Both are characterizations of shipped behaviour, not aspirations.

test('a Prescription that resolves the asset through its ordered media shadows its own legacy demo URL', () => {
  const plan = {
    trainingPlan: planOf({
      name: 'Back Squat',
      sets: 3,
      reps: '8',
      demo: { gif: 'https://imagedelivery.net/account-key/squat-image-id/public' },
      exerciseMedia: [{ ...managedImage, exerciseMediaStableId: managedImage.stableId, url: undefined }],
    }),
  };

  assert.deepEqual(reasonsForPlan(plan), []);
});

test('the shadow is scoped to one Prescription, so a sibling holding only the raw URL still refuses', () => {
  const plan = {
    trainingPlan: planOf(
      {
        name: 'Back Squat',
        sets: 3,
        reps: '8',
        exerciseMedia: [{ ...managedImage, exerciseMediaStableId: managedImage.stableId, url: undefined }],
      },
      {
        name: 'Front Squat',
        sets: 3,
        reps: '8',
        demo: { gif: 'https://imagedelivery.net/account-key/squat-image-id/public' },
      },
    ),
  };

  assert.deepEqual(reasonsForPlan(plan), ['A historical prescription still contains only the original URL']);
});

test('carrying the provider URL beside a managed identity is not a raw reference', () => {
  const plan = {
    trainingPlan: planOf({
      name: 'Back Squat',
      sets: 3,
      reps: '8',
      exerciseMedia: [{
        ...managedImage,
        exerciseMediaStableId: managedImage.stableId,
        url: 'https://imagedelivery.net/account-key/squat-image-id/public',
      }],
    }),
  };

  assert.deepEqual(reasonsForPlan(plan), []);
});

test('an External Media Reference with no Media Asset behind it is still a raw reference', () => {
  const plan = {
    trainingPlan: planOf({
      name: 'Back Squat',
      sets: 3,
      reps: '8',
      exerciseMedia: [{
        exerciseMediaStableId: 'exercise-media:squat:0',
        mediaAssetStableId: 'media-asset:squat-image',
        mediaType: 'external',
        url: 'https://imagedelivery.net/account-key/squat-image-id/public',
        isPrimary: true,
        displayOrder: 0,
        caption: null,
        accessibilityDescription: null,
        thumbnail: null,
      }],
    }),
  };

  assert.deepEqual(reasonsForPlan(plan), ['A historical prescription still contains only the original URL']);
});

// --- The Media Asset's own type survives the Library's public projection ---

test('a public Managed Media Asset composes as what it is, keeping the provider URL as a fallback', () => {
  const publicProjection = {
    stableId: 'exercise-media:squat:0',
    mediaAssetStableId: 'media-asset:squat-image',
    url: 'https://imagedelivery.net/account-key/squat-image-id/public',
    mediaType: 'external',
    isPrimary: true,
    displayOrder: 0,
    caption: null,
    accessibilityDescription: null,
    thumbnail: null,
  } as const;

  const [composed] = composableExercises(
    [{ stableId: 'exercise:squat', canonicalName: 'Back Squat', aliases: [], media: [publicProjection] }],
    { 'media-asset:squat-image': 'image' },
  )[0].media;

  assert.equal(composed.mediaType, 'image');
  assert.equal(composed.mediaAssetStableId, 'media-asset:squat-image');
  assert.equal(composed.url, 'https://imagedelivery.net/account-key/squat-image-id/public');
});

test('an adopted asset composes without a fallback, because its projection is no longer a URL', () => {
  const privateProjection = {
    stableId: 'exercise-media:squat:0',
    mediaAssetStableId: 'media-asset:squat-image',
    url: 'urn:media-asset:squat-image',
    mediaType: 'image',
    isPrimary: true,
    displayOrder: 0,
    caption: null,
    accessibilityDescription: null,
    thumbnail: null,
  } as const;

  const [composed] = composableExercises(
    [{ stableId: 'exercise:squat', canonicalName: 'Back Squat', aliases: [], media: [privateProjection] }],
    { 'media-asset:squat-image': 'image' },
  )[0].media;

  assert.equal(composed.mediaType, 'image');
  assert.equal('url' in composed, false);
});

test('media with no Media Asset behind it stays external and keeps its URL', () => {
  const [composed] = composableExercises([
    { stableId: 'exercise:hinge', canonicalName: 'Romanian Deadlift', aliases: [], media: [externalDemo] },
  ])[0].media;

  assert.equal(composed.mediaType, 'external');
  assert.equal(composed.url, 'https://videos.example.com/hinge.mp4');
});

test('a plan composed from a still-public asset now clears the readiness gate', () => {
  const publicLibrary = composableExercises([{
    stableId: 'exercise:squat',
    canonicalName: 'Back Squat',
    aliases: [],
    media: [{
      stableId: 'exercise-media:squat:0',
      mediaAssetStableId: 'media-asset:squat-image',
      url: 'https://imagedelivery.net/account-key/squat-image-id/public',
      mediaType: 'external',
      isPrimary: true,
      displayOrder: 0,
      caption: null,
      accessibilityDescription: null,
      thumbnail: null,
    }],
  }], { 'media-asset:squat-image': 'image' });
  const { sessions } = composePlanMedia({
    sessions: planOf({ name: 'Back Squat', sets: 3, reps: '8', demo: { gif: 'https://imagedelivery.net/account-key/squat-image-id/public' } }),
    exercises: publicLibrary,
  });

  assert.deepEqual(reasonsForPlan({ trainingPlan: sessions }), []);
  assert.equal(clientDataSchema.safeParse({ name: 'Client', joined: '2026-01-01', trainingPlan: sessions }).success, true);
});

test('composition adds no keys to a session that holds nothing', () => {
  const sessions = [{ date: '2026-07-27', title: 'Rest', nodes: [] }];
  const { sessions: composed, coverage } = composePlanMedia({ sessions, exercises: library });

  assert.deepEqual(composed, sessions);
  assert.equal(coverage.total, 0);
});


// --- Pruning a plan must not change what the gate decides (#93 preview cost) ---

const noise = {
  coachNotes: 'Three sets, then rest. See https://example.com/handout.pdf for cues.',
  joined: '2024-01-01',
};

function bothWays(plan: unknown, stableIds: string[]) {
  const data = JSON.stringify(plan);
  return {
    unpruned: inspectPlanConsumer(data, adoptionAsset, adoptionEvidence),
    pruned: planConsumerInspector(data, new Set(stableIds))(adoptionAsset, adoptionEvidence),
  };
}

test('pruning preserves a raw reference buried in coach notes and titles', () => {
  const { unpruned, pruned } = bothWays({ ...noise, ...rawUrlOnlyPlan }, ['media-asset:squat-image']);

  assert.deepEqual(pruned, unpruned);
  assert.deepEqual(pruned, { referencesAsset: true, unresolvedRawReference: true });
});

test('pruning preserves the shadow a resolved Prescription casts over its legacy demo', () => {
  const plan = {
    ...noise,
    trainingPlan: planOf({
      name: 'Back Squat',
      sets: 3,
      reps: '8',
      notes: 'Keep the bar over midfoot.',
      demo: { gif: 'https://imagedelivery.net/account-key/squat-image-id/public' },
      exerciseMedia: [{ ...managedImage, exerciseMediaStableId: managedImage.stableId, url: undefined }],
    }),
  };

  const { unpruned, pruned } = bothWays(plan, ['media-asset:squat-image']);

  assert.deepEqual(pruned, unpruned);
  assert.deepEqual(pruned, { referencesAsset: true, unresolvedRawReference: false });
});

test('pruning preserves a plan that references the asset not at all', () => {
  const { unpruned, pruned } = bothWays({ ...noise, trainingPlan: planOf({ name: 'Plank', sets: 3, reps: '30s' }) }, ['media-asset:squat-image']);

  assert.deepEqual(pruned, unpruned);
  assert.deepEqual(pruned, { referencesAsset: false, unresolvedRawReference: false });
});

test('unparseable plan data still degrades to a substring check', () => {
  const inspect = planConsumerInspector('{ not json', new Set(['media-asset:squat-image']));

  assert.deepEqual(inspect(adoptionAsset, adoptionEvidence), { referencesAsset: false, unresolvedRawReference: false });
  assert.deepEqual(
    planConsumerInspector('{ not json squat-image-id', new Set())(adoptionAsset, adoptionEvidence),
    { referencesAsset: true, unresolvedRawReference: true },
  );
});

test('the skip-if-unnamed shortcut does not hide an asset named only by its raw URL', () => {
  // The plan carries identity for a different asset, so the shortcut must fall
  // through on the provider key rather than on the identity set.
  const plan = {
    trainingPlan: planOf(
      { name: 'Plank', sets: 3, reps: '30s', exerciseMedia: [{ ...managedImage, exerciseMediaStableId: 'exercise-media:other:0', mediaAssetStableId: 'media-asset:unrelated', url: undefined }] },
      { name: 'Back Squat', sets: 3, reps: '8', demo: { gif: 'https://imagedelivery.net/account-key/squat-image-id/public' } },
    ),
  };
  const data = JSON.stringify(plan);

  assert.deepEqual(
    planConsumerInspector(data, new Set(['media-asset:squat-image', 'media-asset:unrelated']))(adoptionAsset, adoptionEvidence),
    { referencesAsset: true, unresolvedRawReference: true },
  );
  assert.deepEqual(planConsumerInspector(data, new Set(['media-asset:squat-image', 'media-asset:unrelated']))(adoptionAsset, adoptionEvidence),
    inspectPlanConsumer(data, adoptionAsset, adoptionEvidence));
});
