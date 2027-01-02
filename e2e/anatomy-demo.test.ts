import assert from 'node:assert/strict';
import './support/css-modules';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { D1Database } from '@cloudflare/workers-types';
import { createMovementFinder, parseMotionRegistry, validateMotionManifest } from 'anatomy-rig-viewer/registry';
import WorkoutDemoControls from '../src/components/anatomy/WorkoutDemoControls';
import PrintSheet from '../src/components/dashboard/PrintSheet';
import {
  DEFAULT_PUBLIC_ANATOMY_RIG_ASSET_BASE_URL,
  anatomyDefaultPhaseForIndex,
  anatomyDemoSchema,
  anatomyPhaseIndex,
  anatomySeekTime,
  normalizeAnatomyDemo,
  offeredAnatomyMotions,
  parseAnatomyDemoJson,
  resolveAnatomyPhaseTime,
  resolveExerciseVisualTabs,
  serializeAnatomyDemo,
  type AnatomyDemoSpec,
} from '../src/lib/anatomyDemo';
import {
  acquireAnatomyContext,
  activeAnatomyContextIds,
  resetAnatomyWebglPool,
  setMaxActiveAnatomyContexts,
  touchAnatomyContext,
} from '../src/lib/anatomyWebglPool';
import {
  clientCurrentAnatomyPosterVisibilitySql,
  ClientMediaNotFound,
  ClientMediaUnavailable,
  signClientVisibleImage,
} from '../src/lib/clientMediaDelivery';
import { loadCurrentAnatomyDemos, resolveCurrentAnatomyDemos } from '../src/lib/currentAnatomyDemo';
import { DashboardRuntimeProvider } from '../src/lib/dashboardRuntime';
import { publishLibraryChanges } from '../src/lib/libraryPublication';
import { createLibraryQualityAnalyzer, deriveLibraryIssues, isLibraryReady, type QualityExercise } from '../src/lib/libraryQuality';
import { readLibrarySnapshot } from '../src/lib/librarySnapshot';
import { inspectMediaAssetDeletion, permanentlyDeleteManagedMediaAsset, type MediaLifecycleProviderAdapter } from '../src/lib/mediaLifecycle';
import { callPayload, parseCallMessage, SHOWN_MEDIA_TYPE, shownMediaMessage } from '../src/lib/realtimeProtocol';
import { composePlanMedia } from '../tools/coach-os/src/lib/planMediaPublication';
import { demoMedia } from '../tools/coach-os/src/lib/dayLedger';
import type { ProgramDay } from '../src/lib/programGroups';
import { migrationFiles } from './support/d1-migrations.mjs';

function createMemoryD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const schemaPath = fileURLToPath(new URL('../db/schema.sql', import.meta.url));
  const migrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));
  sqlite.exec(readFileSync(schemaPath, 'utf8'));
  for (const file of migrationFiles(migrationsDir)) {
    sqlite.exec(readFileSync(join(migrationsDir, file), 'utf8'));
  }

  type Binding = string | number | null;
  const statement = (sql: string, params: Binding[] = []) => ({
    bind: (...values: Binding[]) => statement(sql, values),
    first: async <T = Record<string, unknown>>() => (sqlite.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T = Record<string, unknown>>() => ({ results: sqlite.prepare(sql).all(...params) as T[] }),
    run: async () => {
      const { changes } = sqlite.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(changes) } };
    },
  });

  const db = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const item of statements) results.push(await item.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (cause) {
        sqlite.exec('ROLLBACK');
        throw cause;
      }
    },
  } as unknown as D1Database;

  return { sqlite, db };
}

function seedManagedImage(sqlite: DatabaseSync, id: number, stableId: string) {
  const metadata = JSON.stringify({
    deliveryUrl: `https://imagedelivery.net/demo-account/asset-${id}/public`,
    requireSignedURLs: true,
    managed: true,
    coachOsStableId: stableId,
  });
  sqlite.prepare(`
    INSERT INTO media_assets (
      id, stable_id, provider, provider_asset_id, media_type,
      management_status, access_policy, lifecycle_status, title,
      provider_status, provider_metadata_json, adoption_review_status, created_at, updated_at
    ) VALUES (?, ?, 'cloudflare-images', ?, 'image', 'managed', 'private', 'active', ?, 'ready', ?, 'adopted', 1700000000, 1700000000)
  `).run(id, stableId, `cf-img-${id}`, `Poster ${id}`, metadata);
}

test('anatomyDemo domain normalization, phase resolution, and smart coexistence precedence', () => {
  assert.equal(normalizeAnatomyDemo(null), null);
  assert.equal(normalizeAnatomyDemo({ motionId: '  ' }), null);

  const parsed = parseAnatomyDemoJson(serializeAnatomyDemo({
    motionId: 'barbell-romanian-deadlift',
    cameraPreset: 'side_right',
    defaultPhase: 'Bottom',
    playbackConfig: { speed: 0.75, autoPlay: false, autoMuscleHighlight: false },
    poster: { mediaAssetStableId: 'media-asset:rdl-poster' },
  }));
  assert.ok(parsed);
  assert.equal(parsed.motionId, 'barbell-romanian-deadlift');
  assert.equal(parsed.cameraPreset, 'side_right');
  assert.equal(parsed.defaultPhase, 'Bottom');
  assert.equal(parsed.playbackConfig.speed, 0.75);
  assert.equal(parsed.playbackConfig.autoPlay, false);
  assert.equal(parsed.poster?.mediaAssetStableId, 'media-asset:rdl-poster');

  assert.equal(anatomyDemoSchema.safeParse({ motionId: 'INVALID SLUG!' }).success, false);

  assert.equal(
    resolveAnatomyPhaseTime(
      {
        duration_s: 2,
        phases: [
          { t: 0, label: 'Start', cue: '', active_muscles: { primary: [], secondary: [] } },
          { t: 1.4, label: 'Bottom', cue: '', active_muscles: { primary: [], secondary: [] } },
        ],
      },
      'bottom',
    ),
    1.4,
  );
  assert.equal(
    resolveAnatomyPhaseTime(
      {
        duration_s: 2,
        phases: [{ t: 0.5, label: 'Lockout', cue: '', active_muscles: { primary: [], secondary: [] } }],
      },
      'Missing',
    ),
    null,
  );

  const sampleMedia = [
    { exerciseMediaStableId: 'em:1', mediaAssetStableId: 'media-asset:vid-1', mediaType: 'video', isPrimary: true, displayOrder: 0 },
    { exerciseMediaStableId: 'em:2', mediaAssetStableId: 'media-asset:img-2', mediaType: 'image', isPrimary: false, displayOrder: 1 },
  ];

  // 3D-only
  const threeDOnly = resolveExerciseVisualTabs({ anatomyDemo: parsed });
  assert.equal(threeDOnly.anatomyLeads, true);
  assert.deepEqual(threeDOnly.tabs.map((tab) => tab.label), ['3D Anatomy']);

  // 3D + video, talk-through or not -> 3D leads
  const silentCoexistence = resolveExerciseVisualTabs({ anatomyDemo: parsed, media: sampleMedia });
  assert.equal(silentCoexistence.anatomyLeads, true);
  assert.deepEqual(silentCoexistence.tabs.map((tab) => tab.label), ['3D Anatomy', 'Coach Demo', 'View 2']);

  // The coach's override -> their video leads, 3D is tab 2
  const videoFirst = resolveExerciseVisualTabs({
    anatomyDemo: { ...parsed, playbackConfig: { ...parsed.playbackConfig, coachVideoFirst: true } },
    media: sampleMedia,
  });
  assert.equal(videoFirst.anatomyLeads, false);
  assert.deepEqual(videoFirst.tabs.map((tab) => tab.label), ['Primary', '3D Anatomy', 'View 2']);
});

test('anatomy positions use timestamps and keep the last cue at the GLB loop boundary', () => {
  const phases = [0, 1.6, 3, 4.4].map((t, i) => ({
    t, label: i % 2 ? 'Hold' : 'Start', cue: `Tip ${i}`, active_muscles: { primary: [], secondary: [] },
  }));
  assert.equal(anatomyPhaseIndex([], 0), -1);
  assert.equal(anatomyPhaseIndex(phases, 1.55), 0);
  assert.equal(anatomyPhaseIndex(phases, 1.6), 1);
  assert.equal(anatomyPhaseIndex(phases, 3.2), 2);
  assert.equal(anatomySeekTime(1.6, 4.4), 1.6);
  const last = anatomySeekTime(4.4, 4.4);
  // Compiled GLB playback reports action.time modulo the clip duration.
  assert.equal(anatomyPhaseIndex(phases, last % 4.4), 3);
  assert.equal(anatomyPhaseIndex(phases, 0), 0);
});

test('workout demo shows one position and keeps tips and settings closed initially', () => {
  const muscles = { primary: [], secondary: [] };
  const phases = [
    { t: 0, label: 'Start', cue: 'First tip', active_muscles: muscles },
    { t: 1, label: 'Hold', cue: 'Second tip', active_muscles: muscles },
  ];
  const noop = () => {};
  const render = (positions: typeof phases) => renderToStaticMarkup(createElement(WorkoutDemoControls, {
    motion: {
      id: 'squat', name: 'Squat', description: '', glb: 'squat.glb', fps: 30, duration_s: 2,
      loop: true, muscles, recommended_views: ['front'], phases: positions,
    },
    frame: {
      time: 1, duration: 2, playing: false, phaseLabel: 'Hold', cue: positions.at(-1)!.cue,
      primaryMuscles: [], secondaryMuscles: [],
    },
    speed: 1, speedOptions: [0.5, 1], camera: 'front', scrubber: 'Timeline',
    onTogglePlay: noop, onPause: noop, onSeek: noop, onSpeed: noop, onCamera: noop,
  }));
  const markup = render(phases);
  assert.match(markup, /<h4[^>]*>Hold<\/h4>/);
  assert.match(markup, /2 \/ 2/);
  assert.match(markup, /aria-label="Previous position"/);
  assert.match(markup, /aria-label="Next position"/);
  assert.match(markup, /aria-label="Play"/);
  assert.match(markup, /Tips<\/button>/);
  assert.equal(markup.match(/aria-expanded="false"/g)?.length, 2);
  assert.match(markup, /aria-label="Demo settings"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(markup, /First tip|Second tip|Start|Timeline/);
  assert.doesNotMatch(render([{ ...phases[1], cue: '' }]), /Previous position|Next position|Tips/);
});

test('anatomyWebglPool enforces configurable 1-2 LRU context cap and refresh semantics', () => {
  resetAnatomyWebglPool();
  setMaxActiveAnatomyContexts(2);
  const evicted: string[] = [];

  try {
    const releaseA = acquireAnatomyContext('ctx-a', () => evicted.push('ctx-a'));
    const releaseB = acquireAnatomyContext('ctx-b', () => evicted.push('ctx-b'));
    assert.deepEqual(activeAnatomyContextIds(), ['ctx-a', 'ctx-b']);
    assert.equal(evicted.length, 0);

    // Refreshing ctx-a promotes it to most-recently-used so ctx-b evicts first.
    touchAnatomyContext('ctx-a');
    assert.deepEqual(activeAnatomyContextIds(), ['ctx-b', 'ctx-a']);

    const releaseC = acquireAnatomyContext('ctx-c', () => evicted.push('ctx-c'));
    assert.deepEqual(evicted, ['ctx-b']);
    assert.deepEqual(activeAnatomyContextIds(), ['ctx-a', 'ctx-c']);

    // Lowering cap dynamically to 1 (mobile / narrow viewport) evicts oldest remaining (ctx-a).
    setMaxActiveAnatomyContexts(1);
    assert.deepEqual(evicted, ['ctx-b', 'ctx-a']);
    assert.deepEqual(activeAnatomyContextIds(), ['ctx-c']);

    releaseA();
    releaseB();
    releaseC();
    assert.deepEqual(activeAnatomyContextIds(), []);
  } finally {
    resetAnatomyWebglPool();
    setMaxActiveAnatomyContexts(null);
  }
});

test('libraryQuality treats 3D-only exercises as having a primary demo and invalidates cache on anatomy changes', () => {
  const analyzer = createLibraryQualityAnalyzer();
  const baseExercise: QualityExercise = {
    stableId: 'exercise:kb-swing',
    canonicalName: 'Kettlebell Swing',
    isActive: true,
    primaryDemo: null,
    anatomyDemo: null,
    tags: [{ stableId: 'tag:1', type: 'tag', name: 'Hinge', governanceStatus: 'canonical' }],
    modalities: [{ stableId: 'mod:1', type: 'modality', name: 'Kettlebell', governanceStatus: 'canonical' }],
    aliases: [],
    historicalPrescriptionCount: 0,
    directAssignmentCount: 0,
    malformedLegacyFields: [],
  };

  const withoutDemo = deriveLibraryIssues(baseExercise, [baseExercise]);
  assert.ok(withoutDemo.includes('missing-primary-demo'));
  assert.equal(isLibraryReady(baseExercise, [baseExercise]), false);

  const withAnatomy: QualityExercise = {
    ...baseExercise,
    anatomyDemo: {
      motionId: 'kettlebell-swing',
      cameraPreset: 'side_right',
      defaultPhase: null,
      playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true },
      poster: null,
    },
  };

  assert.equal(deriveLibraryIssues(withAnatomy, [withAnatomy]).includes('missing-primary-demo'), false);
  assert.equal(isLibraryReady(withAnatomy, [withAnatomy]), true);

  const firstEval = analyzer.evaluate([baseExercise], []);
  assert.equal(firstEval.get(baseExercise.stableId)?.ready, false);
  const secondEval = analyzer.evaluate([withAnatomy], []);
  assert.equal(secondEval.get(withAnatomy.stableId)?.ready, true);
});

test('D1 snapshot hash stability, publication pipeline, poster deletion fence, and client visibility', async () => {
  const { sqlite, db } = createMemoryD1();
  sqlite.exec(`
    INSERT INTO modalities (id, stable_id, name, normalized_name, governance_status, created_at)
    VALUES (1, 'modality:kb', 'Kettlebell', 'kettlebell', 'canonical', 1700000000);
    INSERT INTO tags (id, stable_id, name, normalized_name, governance_status, created_at)
    VALUES (1, 'tag:lower', 'Lower', 'lower', 'canonical', 1700000000);
    INSERT INTO exercises (id, name, tags, modality, default_demo_url, is_active, updated_at)
    VALUES (1, 'Goblet Squat', '[]', NULL, NULL, 1, 1700000000);
    INSERT INTO exercise_identities (exercise_id, stable_id, created_at)
    VALUES (1, 'exercise:1', 1700000000);
    INSERT INTO exercise_tags (exercise_id, tag_id, display_order) VALUES (1, 1, 0);
    INSERT INTO exercise_modalities (exercise_id, modality_id, display_order) VALUES (1, 1, 0);
  `);
  seedManagedImage(sqlite, 10, 'media-asset:goblet-poster');
  sqlite.exec(`
    INSERT INTO clients (email, name, status, display_order, created_at, updated_at, time_zone)
    VALUES ('alex@example.com', 'Alex', 'active', 1, 1700000000, 1700000000, 'UTC'),
           ('other@example.com', 'Other', 'active', 2, 1700000000, 1700000000, 'UTC');
  `);

  const beforeSnap = await readLibrarySnapshot(db);
  assert.equal(beforeSnap.exercises[0].anatomyDemo, null);

  // Publish an anatomyDemo update onto existing exercise:1 with poster asset.
  const spec: AnatomyDemoSpec = {
    motionId: 'kettlebell-goblet-squat',
    cameraPreset: 'three_quarter',
    defaultPhase: 'Bottom',
    playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true },
    poster: { mediaAssetStableId: 'media-asset:goblet-poster' },
  };
  await publishLibraryChanges(db, 'coach@example.com', [
    {
      stableId: 'exercise:1',
      field: 'anatomyDemo',
      baselineValue: null,
      proposedValue: spec,
      baselineVersion: beforeSnap.version,
    },
  ]);

  const afterAnatomySnap = await readLibrarySnapshot(db);
  assert.notEqual(afterAnatomySnap.version, beforeSnap.version);
  assert.deepEqual(afterAnatomySnap.exercises[0].anatomyDemo, spec);

  // Poster asset was stamped ever_published_at and blocked from deletion by fence.
  const posterRow = sqlite.prepare('SELECT ever_published_at FROM media_assets WHERE stable_id = ?').get('media-asset:goblet-poster') as { ever_published_at: number | null };
  assert.ok(posterRow.ever_published_at !== null);

  const adapter: MediaLifecycleProviderAdapter = {
    inspectAsset: async () => ({ exists: true, private: true, ready: true, scheduledDeletionAt: null }),
    deleteAsset: async () => {},
  };
  const inspection = await inspectMediaAssetDeletion({
    db,
    stableId: 'media-asset:goblet-poster',
    providerAdapter: () => adapter,
  });
  assert.equal(inspection.eligibility.eligible, false);
  assert.ok(inspection.references.some((ref) => ref.class === 'published-anatomy-poster' && ref.count > 0));

  await assert.rejects(
    permanentlyDeleteManagedMediaAsset({
      db,
      stableId: 'media-asset:goblet-poster',
      commandKey: 'del-poster-blocked',
      actorIdentity: 'coach@example.com',
      confirmedStableId: 'media-asset:goblet-poster',
      acknowledgedExternalConsumers: true,
      providerAdapter: () => adapter,
    }),
  );

  // Publish a 3D-only newExercise without any exercise_media.
  await publishLibraryChanges(db, 'coach@example.com', [
    {
      stableId: 'draft-swing-1',
      field: 'newExercise',
      baselineValue: null,
      proposedValue: {
        canonicalName: 'Kettlebell Swing 3D',
        primaryDemo: null,
        anatomyDemo: {
          motionId: 'kettlebell-swing',
          cameraPreset: 'side_right',
          defaultPhase: null,
          playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true },
          poster: null,
        },
        tagStableIds: ['tag:lower'],
        modalityStableIds: ['modality:kb'],
      },
      baselineVersion: afterAnatomySnap.version,
    },
  ]);
  const withNewSnap = await readLibrarySnapshot(db);
  const created = withNewSnap.exercises.find((e) => e.canonicalName === 'Kettlebell Swing 3D');
  assert.ok(created);
  assert.equal(created.anatomyDemo?.motionId, 'kettlebell-swing');

  // Client visibility of poster: via client_plans prescription and via client_exercises, denied otherwise.
  const planWithEx1: { trainingPlan: ProgramDay[] } = {
    trainingPlan: [{
      date: '2026-10-15',
      title: 'Day 1',
      nodes: [{
        kind: 'prescription',
        occurrenceId: 'occ-1',
        exerciseStableId: 'exercise:1',
        name: 'Goblet Squat',
        perRound: [{ reps: '10', load: '', rpe: '' }],
        uniform: true,
        notes: '',
      }],
    }],
  };
  sqlite.prepare('INSERT INTO client_plans (email, data, updated_at) VALUES (?, ?, 1700000000)')
    .run('alex@example.com', JSON.stringify(planWithEx1));

  const visibleRow = await db.prepare(clientCurrentAnatomyPosterVisibilitySql)
    .bind('alex@example.com', 'media-asset:goblet-poster').first();
  assert.ok(visibleRow);

  await assert.rejects(
    signClientVisibleImage({
      db,
      clientEmail: 'other@example.com',
      mediaAssetStableId: 'media-asset:goblet-poster',
      signingKey: 'test-key',
      enabled: true,
    }),
    ClientMediaNotFound,
  );
  await assert.rejects(
    signClientVisibleImage({
      db,
      clientEmail: 'alex@example.com',
      mediaAssetStableId: 'media-asset:goblet-poster',
      enabled: false,
    }),
    ClientMediaUnavailable,
  );

  // Removing alex's plan removes access, then assigning exercise via client_exercises grants access again.
  sqlite.prepare('DELETE FROM client_plans WHERE email = ?').run('alex@example.com');
  await assert.rejects(
    signClientVisibleImage({
      db,
      clientEmail: 'alex@example.com',
      mediaAssetStableId: 'media-asset:goblet-poster',
      enabled: false,
    }),
    ClientMediaNotFound,
  );
  sqlite.prepare('INSERT INTO client_exercises (client_email, exercise_id, assigned_at) VALUES (?, 1, 1700000000)').run('alex@example.com');
  await assert.rejects(
    signClientVisibleImage({
      db,
      clientEmail: 'alex@example.com',
      mediaAssetStableId: 'media-asset:goblet-poster',
      enabled: false,
    }),
    ClientMediaUnavailable,
  );

  // Hybrid live override + plan snapshot fallback
  const staleSnapshot: AnatomyDemoSpec = {
    motionId: 'bodyweight-squat',
    cameraPreset: 'front',
    defaultPhase: null,
    playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true },
    poster: null,
  };
  const fallbackDay: ProgramDay = {
    date: '2026-10-16',
    title: 'Hybrid Day',
    nodes: [
      {
        kind: 'prescription',
        occurrenceId: 'occ-live',
        exerciseStableId: 'exercise:1',
        name: 'Goblet Squat',
        perRound: [{ reps: '8', load: '', rpe: '' }],
        uniform: true,
        notes: '',
        anatomyDemo: staleSnapshot,
      },
      {
        kind: 'prescription',
        occurrenceId: 'occ-snapshot-only',
        exerciseStableId: 'exercise:missing-live',
        name: 'Archived Move',
        perRound: [{ reps: '8', load: '', rpe: '' }],
        uniform: true,
        notes: '',
        anatomyDemo: staleSnapshot,
      },
    ],
  };
  const currentMap = await loadCurrentAnatomyDemos(db, [fallbackDay]);
  const [resolvedDay] = resolveCurrentAnatomyDemos([fallbackDay], currentMap);
  const liveNode = resolvedDay.nodes[0];
  const snapNode = resolvedDay.nodes[1];
  assert.equal(liveNode.kind === 'prescription' ? liveNode.anatomyDemo?.motionId : null, 'kettlebell-goblet-squat');
  assert.equal(snapNode.kind === 'prescription' ? snapNode.anatomyDemo?.motionId : null, 'bodyweight-squat');
});

test('planMediaPublication coverage, dayLedger demoMedia coexistence, and realtimeProtocol kind anatomy', () => {
  const anatomySpec: AnatomyDemoSpec = {
    motionId: 'kettlebell-swing',
    cameraPreset: 'side_right',
    defaultPhase: 'Top',
    playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true },
    poster: null,
  };

  // 3D-only exercise covers media identity in plan composition.
  const composed = composePlanMedia({
    sessions: [{
      date: '2026-10-17',
      title: 'Swing Day',
      nodes: [{
        kind: 'prescription',
        occurrenceId: 'occ-swing',
        name: 'Kettlebell Swing',
        perRound: [{ reps: '15', load: '', rpe: '' }],
        uniform: true,
        notes: '',
      }],
    }],
    exercises: [{
      stableId: 'exercise:swing',
      canonicalName: 'Kettlebell Swing',
      aliases: [],
      media: [],
      anatomyDemo: anatomySpec,
    }],
  });
  assert.equal(composed.coverage.withoutIdentity, 0);
  const rx = composed.sessions[0].nodes[0];
  assert.equal(rx.kind === 'prescription' ? rx.anatomyDemo?.motionId : null, 'kettlebell-swing');

  // Day Ledger Show-on-call smart coexistence.
  assert.deepEqual(demoMedia({ anatomyDemo: anatomySpec, exerciseMedia: [] }), {
    kind: 'anatomy',
    motionId: 'kettlebell-swing',
    cameraPreset: 'side_right',
    defaultPhase: 'Top',
  });
  assert.deepEqual(
    demoMedia({
      anatomyDemo: { ...anatomySpec, playbackConfig: { ...anatomySpec.playbackConfig, coachVideoFirst: true } },
      exerciseMedia: [{
        exerciseMediaStableId: 'em:spoken',
        mediaAssetStableId: 'media-asset:spoken-vid',
        mediaType: 'video',
        isPrimary: true,
        displayOrder: 0,
        caption: null,
        accessibilityDescription: null,
        thumbnail: null,
        containsSpokenInstruction: true,
      }],
    }),
    { id: 'media-asset:spoken-vid', kind: 'video' },
  );

  // Realtime protocol round-trip for kind: 'anatomy'.
  const message = shownMediaMessage(
    { kind: 'anatomy', motionId: 'kettlebell-goblet-squat', cameraPreset: 'three_quarter', defaultPhase: 'Bottom', name: 'Goblet Squat' },
    new Date('2026-10-17T12:00:00.000Z'),
  );
  assert.ok(message);
  const decoded = parseCallMessage({ type: SHOWN_MEDIA_TYPE, payload: callPayload(message) });
  assert.deepEqual(decoded, message);

  assert.equal(
    shownMediaMessage({ kind: 'anatomy', motionId: 'bad slug!', name: 'Bad' }),
    null,
  );
});

test('SSR ExerciseRow (collapsed) and PrintSheet render zero WebGL canvas elements', async () => {
  const { default: ExerciseRow } = await import('../src/components/dashboard/ExerciseRow');
  const anatomySpec: AnatomyDemoSpec = {
    motionId: 'kettlebell-goblet-squat',
    cameraPreset: 'three_quarter',
    defaultPhase: null,
    playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true },
    poster: null,
  };

  const rowHtml = renderToStaticMarkup(
    createElement(
      DashboardRuntimeProvider,
      {
        value: {},
        children: createElement(ExerciseRow, {
          prescription: {
            kind: 'prescription',
            occurrenceId: 'occ-ssr',
            exerciseStableId: 'exercise:1',
            name: 'Goblet Squat',
            perRound: [{ reps: '10', load: '24 kg', rpe: '' }],
            uniform: true,
            notes: '',
            anatomyDemo: anatomySpec,
          },
        }),
      },
    ),
  );
  assert.equal(rowHtml.includes('<canvas'), false);
  assert.ok(rowHtml.includes('3D'));

  const printHtml = renderToStaticMarkup(
    createElement(PrintSheet, {
      clientName: 'Alex',
      images: true,
      stills: {},
      session: {
        date: '2026-10-17',
        title: 'Day A',
        nodes: [{
          kind: 'group',
          title: 'Main',
          rounds: 2,
          children: [{
            kind: 'prescription',
            occurrenceId: 'occ-print',
            exerciseStableId: 'exercise:1',
            name: 'Goblet Squat',
            perRound: [{ reps: '10', load: '', rpe: '' }],
            uniform: true,
            notes: '',
            anatomyDemo: anatomySpec,
          }],
        }],
      },
    }),
  );
  assert.equal(printHtml.includes('<canvas'), false);
  assert.ok(printHtml.includes('3D'));
});

test('anatomy-rig-viewer v0.10.0 validates pole apparatus, sandbag accessory, and v0.10.0 R2 asset base URL', () => {
  assert.equal(
    DEFAULT_PUBLIC_ANATOMY_RIG_ASSET_BASE_URL,
    'https://pub-bc583ff61e9b4013a2a34c789d2b3813.r2.dev/v0.10.0',
  );

  const v2Manifest = {
    schema_version: '2.0.0',
    base_figure: 'base-figure.glb',
    muscle_mask: 'muscle-mask.png',
    muscle_zones: [
      { id: 'gluteus_maximus_L', label: 'Glute Max L', bone: 'pelvis', material: 'mat_glute_max_l' },
      { id: 'gluteus_medius_R', label: 'Glute Med R', bone: 'pelvis', material: 'mat_glute_med_r' },
      { id: 'gluteus_medius_L', label: 'Glute Med L', bone: 'pelvis', material: 'mat_glute_med_l' },
    ],
    motions: [
      {
        id: 'seated-hip-ir-liftoff',
        name: 'Seated Internal Rotation Lift-Off',
        description: 'Seated hip IR lift-off using bench, pole dowel, and yoga block.',
        glb: 'motions/seated-hip-ir-liftoff.glb',
        fps: 30,
        duration_s: 5.6,
        loop: true,
        ground_contact: 'none',
        apparatus: [
          { id: 'seat_bench', kind: 'bench', position_m: [0, 0.08, 0], size_m: [0.56, 0.4, 0.44], yaw_deg: 0 },
          { id: 'tension_dowel', kind: 'pole', position_m: [-0.03, -0.49, 0], size_m: [0.028, 0.028, 1.15], yaw_deg: 0 },
        ],
        accessories: [{ kind: 'yoga_block', attach: 'between_knees' }],
        recommended_views: ['front', 'three_quarter', 'side_right'],
        muscles: { primary: ['gluteus_medius_R'], secondary: ['gluteus_medius_L'] },
        phases: [
          { t: 0, label: 'Start', cue: 'Setup', active_muscles: { primary: ['gluteus_medius_R'], secondary: [] } },
          { t: 1.6, label: 'Lift-Off', cue: 'Rotate hip', active_muscles: { primary: ['gluteus_medius_R'], secondary: [] } },
        ],
      },
      {
        id: 'two-pole-single-leg-hip-opener',
        name: 'Two-Pole Single-Leg Hip Opener',
        description: 'Supported hip airplane steadied by twin poles.',
        glb: 'motions/two-pole-single-leg-hip-opener.glb',
        fps: 30,
        duration_s: 5.2,
        loop: true,
        ground_contact: 'none',
        apparatus: [
          { id: 'pole_left', kind: 'pole', position_m: [0.42, -0.42, 0], size_m: [0.028, 0.028, 1.5], yaw_deg: 0 },
          { id: 'pole_right', kind: 'pole', position_m: [-0.18, -0.42, 0], size_m: [0.028, 0.028, 1.5], yaw_deg: 0 },
        ],
        recommended_views: ['front', 'three_quarter', 'side_left'],
        muscles: { primary: ['gluteus_medius_L'], secondary: ['gluteus_maximus_L'] },
        phases: [
          { t: 0, label: 'Start', cue: 'Hinge', active_muscles: { primary: ['gluteus_medius_L'], secondary: [] } },
          { t: 2, label: 'Open', cue: 'Rotate outward', active_muscles: { primary: ['gluteus_medius_L'], secondary: [] } },
        ],
      },
      {
        id: 'single-hip-step-bridge',
        name: 'Single-Hip Loaded Bridge',
        description: 'Elevated bridge with sandbag across left hip.',
        glb: 'motions/single-hip-step-bridge.glb',
        fps: 30,
        duration_s: 5.2,
        loop: true,
        ground_contact: 'none',
        apparatus: [
          { id: 'aerobic_step', kind: 'box', position_m: [0, 0.44, 0], size_m: [0.78, 0.34, 0.165], yaw_deg: 0 },
        ],
        accessories: [{ kind: 'sandbag', attach: 'hip_L' }],
        recommended_views: ['three_quarter', 'side_left'],
        muscles: { primary: ['gluteus_maximus_L', 'gluteus_medius_L'], secondary: [] },
        phases: [
          { t: 0, label: 'Setup', cue: 'Shoulders on step', active_muscles: { primary: ['gluteus_maximus_L'], secondary: [] } },
          { t: 2.5, label: 'Lockout', cue: 'Drive hip', active_muscles: { primary: ['gluteus_maximus_L', 'gluteus_medius_L'], secondary: [] } },
        ],
      },
    ],
  };

  const validation = validateMotionManifest(v2Manifest);
  assert.equal(validation.ok, true, validation.ok ? '' : validation.errors.join('; '));

  const registry = parseMotionRegistry(v2Manifest);
  assert.equal(registry.listMotions().length, 3);
  assert.equal(
    registry.resolveMotionGlbUrl(DEFAULT_PUBLIC_ANATOMY_RIG_ASSET_BASE_URL, 'seated-hip-ir-liftoff'),
    'https://pub-bc583ff61e9b4013a2a34c789d2b3813.r2.dev/v0.10.0/motions/seated-hip-ir-liftoff.glb',
  );
  assert.equal(
    registry.resolveMotionGlbUrl(DEFAULT_PUBLIC_ANATOMY_RIG_ASSET_BASE_URL, 'two-pole-single-leg-hip-opener'),
    'https://pub-bc583ff61e9b4013a2a34c789d2b3813.r2.dev/v0.10.0/motions/two-pole-single-leg-hip-opener.glb',
  );
  assert.equal(
    registry.resolveMotionGlbUrl(DEFAULT_PUBLIC_ANATOMY_RIG_ASSET_BASE_URL, 'single-hip-step-bridge'),
    'https://pub-bc583ff61e9b4013a2a34c789d2b3813.r2.dev/v0.10.0/motions/single-hip-step-bridge.glb',
  );
});

test('pickers leave out prototype clips, and a saved prototype demo still resolves', () => {
  const clip = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    description: id,
    glb: `motions/${id}.glb`,
    fps: 50,
    duration_s: 5.9,
    loop: false,
    ground_contact: 'none',
    recommended_views: ['three_quarter'],
    muscles: { primary: ['gluteus_medius_R'], secondary: [] },
    phases: [{ t: 0, label: 'Start', cue: 'Setup', active_muscles: { primary: ['gluteus_medius_R'], secondary: [] } }],
    ...extra,
  });
  const manifest = {
    schema_version: '2.0.0',
    base_figure: 'base-figure.glb',
    muscle_mask: 'muscle-mask.png',
    muscle_zones: [{ id: 'gluteus_medius_R', label: 'Glute Med R', bone: 'pelvis', material: 'mat_glute_med_r' }],
    motions: [
      clip('bodyweight-squat', { tags: ['squat'] }),
      clip('cane-assisted-walking', {
        tags: ['prototype', 'gait'],
        accessories: [{ kind: 'cane', attach: 'hand_R', tip_track: [{ t: 0, position_m: [-0.288, 0.498, 0] }] }],
      }),
    ],
  };

  const validation = validateMotionManifest(manifest);
  assert.equal(validation.ok, true, validation.ok ? '' : validation.errors.join('; '));

  const registry = parseMotionRegistry(manifest);
  assert.deepEqual(offeredAnatomyMotions(registry.listMotions()).map((motion) => motion.id), ['bodyweight-squat']);
  assert.equal(registry.getMotion('cane-assisted-walking')?.id, 'cane-assisted-walking');

  // The clip picker lists what the viewer's finder returns.
  const finder = createMovementFinder(registry.listMotions());
  assert.equal(finder.total, 1);
  assert.deepEqual(finder.search('').results.map((result) => result.motion.id), ['bodyweight-squat']);
  assert.deepEqual(finder.search('cane assisted walking').results.map((result) => result.motion.id), []);
  assert.equal(finder.bestMatches('Cane Assisted Walking').some((match) => match.motion.id === 'cane-assisted-walking'), false);
});

test('a phase the clip picker reports by index saves as a default phase that resolves to the same time', () => {
  const phases = [
    { t: 0, label: 'Lower' },
    { t: 1.7, label: 'Pause' },
    { t: 2.4, label: 'Rise' },
    { t: 3.1, label: 'Pause' },
    { t: 4.4, label: 'Lower' },
  ].map((phase) => ({ ...phase, cue: '', active_muscles: { primary: [], secondary: [] } }));

  assert.deepEqual(
    phases.map((_, index) => anatomyDefaultPhaseForIndex(phases, index)),
    [null, 'Pause', 'Rise', '3', '4'],
  );
  for (const [index, phase] of phases.entries()) {
    const saved = anatomyDefaultPhaseForIndex(phases, index);
    assert.equal(resolveAnatomyPhaseTime({ duration_s: 4.4, phases }, saved) ?? 0, phase.t);
  }
  assert.equal(anatomyDefaultPhaseForIndex(phases, 9), null);
});

test('both Tailwind entrypoints scan src/components/anatomy and Coach OS defines dash theme tokens', () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const dashboardCss = readFileSync(join(repoRoot, 'src/styles/dashboard.css'), 'utf8');
  assert.match(dashboardCss, /@source\s+["']\.\.\/components\/anatomy["'];/);

  const studioCss = readFileSync(join(repoRoot, 'tools/coach-os/src/styles/global.css'), 'utf8');
  assert.match(studioCss, /@source\s+["']\.\.\/\.\.\/\.\.\/\.\.\/src\/components\/anatomy["'];/);

  const anatomySource = [
    readFileSync(join(repoRoot, 'src/components/anatomy/AnatomyRigCanvas.tsx'), 'utf8'),
    readFileSync(join(repoRoot, 'src/components/anatomy/AnatomyRigPlayer.tsx'), 'utf8'),
    readFileSync(join(repoRoot, 'src/components/anatomy/WorkoutDemoControls.tsx'), 'utf8'),
  ].join('\n');
  const referencedDashTokens = new Set<string>();
  for (const match of anatomySource.matchAll(/(?:bg|text|border)-dash-([a-z-]+)/g)) {
    referencedDashTokens.add(match[1]);
  }
  assert.ok(referencedDashTokens.size >= 8, 'expected dash-* utility tokens in anatomy components');
  for (const token of referencedDashTokens) {
    assert.ok(
      studioCss.includes(`--color-dash-${token}:`),
      `tools/coach-os/src/styles/global.css must define --color-dash-${token}`,
    );
  }
});
