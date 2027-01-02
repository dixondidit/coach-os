export const DEMO_COACH = Object.freeze({
  email: 'coach@example.com',
  displayName: 'Coach',
  appName: 'Coach OS',
});

export function dateOffset(daysFromToday) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + daysFromToday);
  return date.toISOString().slice(0, 10);
}

export function buildDemoFixtures() {
  const nowSec = Math.floor(Date.now() / 1000);
  const today = dateOffset(0);
  const yesterday = dateOffset(-1);
  const twoDaysAgo = dateOffset(-2);
  const tomorrow = dateOffset(1);
  const threeDaysAhead = dateOffset(3);

  const clients = [
    {
      email: 'alex.rivera@example.com',
      name: 'Alex Rivera',
      phone: null,
      joinedOn: '2026-08-15',
      status: 'active',
      displayOrder: 1,
      summary: 'Preparing for a spring half-marathon; building hip stability and unilateral strength.',
    },
    {
      email: 'samira.patel@example.com',
      name: 'Samira Patel',
      phone: null,
      joinedOn: '2026-09-10',
      status: 'active',
      displayOrder: 2,
      summary: 'Overhead mobility and full-body strength progression, 3x weekly.',
    },
    {
      email: 'jordan.lee@example.com',
      name: 'Jordan Lee',
      phone: null,
      joinedOn: '2026-07-01',
      status: 'paused',
      displayOrder: 3,
      summary: 'Travel maintenance block while away for work.',
    },
  ];

  const modalities = [
    { id: 1, stableId: 'modality:demo-barbell', name: 'Barbell', normalizedName: 'barbell', status: 'canonical' },
    { id: 2, stableId: 'modality:demo-dumbbell', name: 'Dumbbell', normalizedName: 'dumbbell', status: 'canonical' },
    { id: 3, stableId: 'modality:demo-kettlebell', name: 'Kettlebell', normalizedName: 'kettlebell', status: 'canonical' },
    { id: 4, stableId: 'modality:demo-bodyweight', name: 'Bodyweight', normalizedName: 'bodyweight', status: 'canonical' },
  ];

  const tags = [
    { id: 1, stableId: 'tag:demo-lower-body', name: 'Lower Body', normalizedName: 'lower body', status: 'canonical' },
    { id: 2, stableId: 'tag:demo-upper-push', name: 'Upper Push', normalizedName: 'upper push', status: 'canonical' },
    { id: 3, stableId: 'tag:demo-upper-pull', name: 'Upper Pull', normalizedName: 'upper pull', status: 'canonical' },
    { id: 4, stableId: 'tag:demo-hinge', name: 'Hinge', normalizedName: 'hinge', status: 'canonical' },
    { id: 5, stableId: 'tag:demo-core', name: 'Core', normalizedName: 'core', status: 'canonical' },
    { id: 6, stableId: 'tag:demo-mobility', name: 'Mobility', normalizedName: 'mobility', status: 'canonical' },
  ];

  const exercises = [
    {
      id: 1, name: 'Goblet Squat', modalityId: 3, tagIds: [1, 6], mediaAssetId: 1, externalUrl: null, guideSlug: 'squat',
      anatomyDemo: { motionId: 'kettlebell-goblet-squat', cameraPreset: 'three_quarter', defaultPhase: null, playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true }, poster: { mediaAssetStableId: 'media-asset:demo-goblet-squat' } },
      posterMediaAssetId: 1,
    },
    {
      id: 2, name: 'Romanian Deadlift', modalityId: 1, tagIds: [1, 4], mediaAssetId: 2, externalUrl: null, guideSlug: 'hip-hinge',
      anatomyDemo: { motionId: 'barbell-romanian-deadlift', cameraPreset: 'side_right', defaultPhase: 'Bottom', playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true }, poster: null },
      posterMediaAssetId: null,
    },
    {
      id: 3, name: 'Rear-Foot Elevated Split Squat', modalityId: 2, tagIds: [1], mediaAssetId: 3, externalUrl: null, guideSlug: null,
      anatomyDemo: { motionId: 'bulgarian-split-squat', cameraPreset: 'three_quarter', defaultPhase: null, playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true }, poster: null },
      posterMediaAssetId: null,
    },
    { id: 4, name: 'Half-Kneeling Landmine Press', modalityId: 1, tagIds: [2], mediaAssetId: null, externalUrl: null, guideSlug: null, anatomyDemo: null, posterMediaAssetId: null },
    { id: 5, name: 'Single-Arm Dumbbell Row', modalityId: 2, tagIds: [3], mediaAssetId: 4, externalUrl: null, guideSlug: null, anatomyDemo: null, posterMediaAssetId: null },
    { id: 6, name: 'Dead Bug', modalityId: 4, tagIds: [5], mediaAssetId: null, externalUrl: null, guideSlug: null, anatomyDemo: null, posterMediaAssetId: null },
    { id: 7, name: 'Copenhagen Plank', modalityId: 4, tagIds: [1, 5], mediaAssetId: null, externalUrl: null, guideSlug: null, anatomyDemo: null, posterMediaAssetId: null },
    {
      id: 8, name: 'Kettlebell Swing', modalityId: 3, tagIds: [4], mediaAssetId: null, externalUrl: null, guideSlug: 'hip-hinge',
      anatomyDemo: { motionId: 'kettlebell-swing', cameraPreset: 'side_right', defaultPhase: null, playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true }, poster: null },
      posterMediaAssetId: null,
    },
    { id: 9, name: 'Tall-Kneeling Pallof Press', modalityId: 4, tagIds: [5], mediaAssetId: null, externalUrl: null, guideSlug: null, anatomyDemo: null, posterMediaAssetId: null },
    {
      id: 10, name: '90/90 Hip Switch', modalityId: 4, tagIds: [6], mediaAssetId: null, externalUrl: null, guideSlug: 'cars',
      anatomyDemo: { motionId: '90-90-hip-pails-rails', cameraPreset: 'three_quarter', defaultPhase: null, playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true }, poster: null },
      posterMediaAssetId: null,
    },
    { id: 11, name: 'Front Squat', modalityId: 1, tagIds: [1], mediaAssetId: null, externalUrl: null, guideSlug: 'squat', anatomyDemo: null, posterMediaAssetId: null },
    { id: 12, name: 'Incline Dumbbell Bench Press', modalityId: 2, tagIds: [2], mediaAssetId: null, externalUrl: null, guideSlug: null, anatomyDemo: null, posterMediaAssetId: null },
    { id: 13, name: 'Chest-Supported Row', modalityId: 2, tagIds: [3], mediaAssetId: null, externalUrl: null, guideSlug: null, anatomyDemo: null, posterMediaAssetId: null },
    { id: 14, name: 'Suitcase Carry', modalityId: 3, tagIds: [5], mediaAssetId: null, externalUrl: null, guideSlug: null, anatomyDemo: null, posterMediaAssetId: null },
  ];

  const mediaAssets = [
    {
      id: 1,
      stableId: 'media-asset:demo-goblet-squat',
      provider: 'cloudflare-images',
      providerAssetId: 'demo-img-goblet-squat',
      mediaType: 'image',
      title: 'Goblet Squat Setup Still',
      description: 'Elbows tucked inside knees with upright torso at bottom position.',
      width: 1280,
      height: 720,
      durationSeconds: null,
      mediaRole: 'reference',
      recordedWith: 'coach',
      containsSpokenInstruction: false,
      agentNotes: 'Clear alignment cue at bottom depth.',
    },
    {
      id: 2,
      stableId: 'media-asset:demo-rdl-video',
      provider: 'cloudflare-stream',
      providerAssetId: 'demo-stream-rdl',
      mediaType: 'video',
      title: 'Romanian Deadlift Tempo Demo',
      description: '3-second eccentric hinge keeping bar close to shins.',
      width: 1920,
      height: 1080,
      durationSeconds: 18,
      mediaRole: 'demonstration',
      recordedWith: 'coach',
      containsSpokenInstruction: false,
      agentNotes: 'Side angle showing neutral spine and soft knee unlock.',
    },
    {
      id: 3,
      stableId: 'media-asset:demo-split-squat-video',
      provider: 'cloudflare-stream',
      providerAssetId: 'demo-stream-split-squat',
      mediaType: 'video',
      title: 'Rear-Foot Elevated Split Squat Setup',
      description: 'Bench distance and slight forward torso lean.',
      width: 1920,
      height: 1080,
      durationSeconds: 22,
      mediaRole: 'demonstration',
      recordedWith: 'coach',
      containsSpokenInstruction: true,
      agentNotes: 'Includes coach voice walkthrough for setup cues.',
    },
    {
      id: 4,
      stableId: 'media-asset:demo-db-row-still',
      provider: 'cloudflare-images',
      providerAssetId: 'demo-img-db-row',
      mediaType: 'image',
      title: 'Single-Arm Row Lockout',
      description: 'Shoulder packed back and ribs stacked.',
      width: 1280,
      height: 720,
      durationSeconds: null,
      mediaRole: 'reference',
      recordedWith: 'coach',
      containsSpokenInstruction: false,
      agentNotes: null,
    },
  ];

  const alexPlan = {
    name: 'Alex Rivera',
    email: 'alex.rivera@example.com',
    joined: '2026-08-15',
    trainingPlan: [
      {
        date: twoDaysAgo,
        title: 'Lower & Hinge',
        notes: 'Focus on controlled eccentrics and steady breathing.',
        nodes: [
          {
            kind: 'group',
            title: 'Warm-up',
            rounds: 2,
            notes: 'Move slowly through end range.',
            children: [
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-alex-warmup-1',
                exerciseStableId: 'exercise:10',
                name: '90/90 Hip Switch',
                uniform: true,
                perRound: [{ reps: '6/side', load: '', rpe: '5' }],
                notes: 'Keep heels anchored on transitions.',
              },
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-alex-warmup-2',
                exerciseStableId: 'exercise:6',
                name: 'Dead Bug',
                uniform: true,
                perRound: [{ reps: '8/side', load: '', rpe: '6' }],
                notes: 'Full exhale before extending.',
              },
            ],
          },
          {
            kind: 'group',
            title: 'Main Strength',
            rounds: 3,
            restSeconds: 120,
            children: [
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-alex-main-1',
                exerciseStableId: 'exercise:2',
                name: 'Romanian Deadlift',
                uniform: false,
                perRound: [
                  { reps: '8', load: '135 lb', rpe: '7' },
                  { reps: '8', load: '145 lb', rpe: '7.5' },
                  { reps: '8', load: '155 lb', rpe: '8' },
                ],
                notes: 'Stop just below knee.',
              },
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-alex-main-2',
                exerciseStableId: 'exercise:3',
                name: 'Rear-Foot Elevated Split Squat',
                uniform: true,
                instructionMarkers: [{ stableId: 'instruction-marker:single-side', label: 'Single side' }],
                perRound: [{ reps: '8', load: '35 lb', rpe: '8' }],
                notes: 'Front knee tracks over middle toes.',
              },
            ],
          },
        ],
      },
      {
        date: today,
        title: 'Full Body Tempo',
        notes: 'Demo active session with multi-shape grouping.',
        nodes: [
          {
            kind: 'group',
            title: 'Lower + Push Superset',
            rounds: 3,
            restSeconds: 90,
            children: [
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-alex-today-1',
                exerciseStableId: 'exercise:1',
                name: 'Goblet Squat',
                uniform: true,
                perRound: [{ reps: '10', load: '53 lb', rpe: '7.5' }],
                notes: '2-second pause in the hole.',
                restSeconds: 60,
              },
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-alex-today-2',
                exerciseStableId: 'exercise:5',
                name: 'Single-Arm Dumbbell Row',
                uniform: true,
                instructionMarkers: [{ stableId: 'instruction-marker:single-side', label: 'Single side' }],
                perRound: [{ reps: '10', load: '45 lb', rpe: '8' }],
                notes: 'Brace free hand lightly on bench.',
              },
            ],
          },
          {
            kind: 'group',
            title: 'Trunk Finisher',
            rounds: 2,
            children: [
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-alex-today-3',
                exerciseStableId: 'exercise:7',
                name: 'Copenhagen Plank',
                uniform: true,
                instructionMarkers: [{ stableId: 'instruction-marker:single-side', label: 'Single side' }],
                perRound: [{ reps: '25s', load: '', rpe: '7' }],
                notes: 'Short lever if adductor feels fatigued.',
              },
            ],
          },
        ],
      },
      {
        date: threeDaysAhead,
        title: 'Power & Conditioning',
        nodes: [
          {
            kind: 'group',
            title: 'Hinge & Press',
            rounds: 3,
            children: [
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-alex-next-1',
                exerciseStableId: 'exercise:8',
                name: 'Kettlebell Swing',
                uniform: true,
                perRound: [{ reps: '15', load: '53 lb', rpe: '7' }],
                notes: 'Crisp hip snap.',
                anatomyDemo: {
                  motionId: 'kettlebell-swing',
                  cameraPreset: 'side_right',
                  defaultPhase: null,
                  playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true },
                  poster: null,
                },
              },
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-alex-next-2',
                exerciseStableId: 'exercise:4',
                name: 'Half-Kneeling Landmine Press',
                uniform: true,
                perRound: [{ reps: '8/side', load: '25 lb', rpe: '7.5' }],
                notes: '',
              },
            ],
          },
        ],
      },
    ],
  };

  const samiraPlan = {
    name: 'Samira Patel',
    email: 'samira.patel@example.com',
    joined: '2026-09-10',
    trainingPlan: [
      {
        date: yesterday,
        title: 'Upper & Squat Focus',
        nodes: [
          {
            kind: 'group',
            title: 'Primary Pair',
            rounds: 3,
            children: [
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-samira-1',
                exerciseStableId: 'exercise:11',
                name: 'Front Squat',
                uniform: true,
                perRound: [{ reps: '6', load: '95 lb', rpe: '8' }],
                notes: '',
              },
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-samira-2',
                exerciseStableId: 'exercise:12',
                name: 'Incline Dumbbell Bench Press',
                uniform: true,
                perRound: [{ reps: '10', load: '35 lb', rpe: '8' }],
                notes: '',
              },
            ],
          },
        ],
      },
    ],
  };

  const jordanPlan = {
    name: 'Jordan Lee',
    email: 'jordan.lee@example.com',
    joined: '2026-07-01',
    trainingPlan: [
      {
        date: twoDaysAgo,
        title: 'Hotel Mobility Session',
        nodes: [
          {
            kind: 'group',
            title: 'Circuit',
            rounds: 2,
            children: [
              {
                kind: 'prescription',
                occurrenceId: 'demo-occ-jordan-1',
                exerciseStableId: 'exercise:10',
                name: '90/90 Hip Switch',
                uniform: true,
                perRound: [{ reps: '8/side', load: '', rpe: '6' }],
                notes: '',
              },
            ],
          },
        ],
      },
    ],
  };

  // Same shape and order as the Worker's published snapshot of the markers that
  // db/migrations/0001_initial.sql seeds, so Coach OS reads it as a pulled baseline.
  const markerDefinitions = [
    { stableId: 'instruction-marker:single-side', label: 'Single side', compactIdentity: { kind: 'text', value: '1S' }, shape: 'capsule', color: 'indigo', allowedTargets: ['group', 'prescription'], lifecycle: 'active', survivorStableId: null, displayOrder: 0 },
    { stableId: 'instruction-marker:alternating', label: 'Alternating', compactIdentity: { kind: 'icon', value: 'ArrowLeftRight' }, shape: 'capsule', color: 'teal', allowedTargets: ['group', 'prescription'], lifecycle: 'active', survivorStableId: null, displayOrder: 1 },
    { stableId: 'instruction-marker:lactic-style', label: 'Lactic style', compactIdentity: { kind: 'icon', value: 'Flame' }, shape: 'capsule', color: 'amber', allowedTargets: ['group'], lifecycle: 'active', survivorStableId: null, displayOrder: 2 },
    { stableId: 'instruction-marker:pulses', label: 'Pulses', compactIdentity: { kind: 'icon', value: 'Activity' }, shape: 'capsule', color: 'violet', allowedTargets: ['prescription'], lifecycle: 'active', survivorStableId: null, displayOrder: 3 },
    { stableId: 'instruction-marker:form-failure', label: 'Form failure', compactIdentity: { kind: 'icon', value: 'OctagonX' }, shape: 'capsule', color: 'rose', allowedTargets: ['prescription'], lifecycle: 'active', survivorStableId: null, displayOrder: 4 },
  ];

  return {
    nowSec,
    today,
    yesterday,
    twoDaysAgo,
    tomorrow,
    threeDaysAhead,
    clients,
    modalities,
    tags,
    exercises,
    mediaAssets,
    markerDefinitions,
    plans: new Map([
      ['alex.rivera@example.com', alexPlan],
      ['samira.patel@example.com', samiraPlan],
      ['jordan.lee@example.com', jordanPlan],
    ]),
  };
}
