import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { communicationGet, communicationPost } from '../src/lib/communicationRoute';
import { loadAttachedVideosForRange, loadLibrarySubmissions, setClientVideoContext, signClientVideoPlayback, startClientVideoUpload, startCoachVideoUpload, type ClientVideoStream } from '../src/lib/clientMessageVideos';
import { clientLibraryExercises } from '../src/lib/clientExerciseLibrary';
import { formatVideoSetLabel } from '../src/lib/clientVideoViews';
import { defaultWorkoutDateForMessage, matchLibraryExercises } from '../src/components/dashboard/VideoContextControl';
import { buildLedgerDay, liveAvailability, liveVideoRows } from '../tools/coach-os/src/lib/dayLedger';
import { loadDemoStill } from '../tools/coach-os/src/lib/demoStill';
import type { ProgramDay } from '../src/lib/programGroups';

const CLIENT = 'client@example.com';
const OTHER = 'other@example.com';
const SCHEMA = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
const MIGRATION_0003 = readFileSync(new URL('../db/migrations/0003_logged_sets_rpm.sql', import.meta.url), 'utf8');
const MIGRATION_0004 = readFileSync(new URL('../db/migrations/0004_client_video_exercise_context.sql', import.meta.url), 'utf8');

function tableDdl(name: string) {
  const match = new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`).exec(SCHEMA);
  assert.ok(match, `db/schema.sql defines ${name}`);
  return match[0];
}

function uuid(n: number) {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

const PLAN: ProgramDay[] = [
  {
    date: '2026-12-14',
    title: 'Lower A',
    nodes: [
      {
        kind: 'group',
        title: 'Strength',
        rounds: 3,
        children: [
          {
            kind: 'prescription',
            occurrenceId: 'occ:squat',
            exerciseStableId: 'ex:back-squat',
            name: 'Back Squat',
            uniform: true,
            perRound: [{ reps: '5', load: '135#', rpe: '8' }],
            notes: '',
          },
        ],
      },
      {
        kind: 'group',
        title: 'Single Leg',
        rounds: 2,
        sideOrder: 'left-right',
        children: [
          {
            kind: 'prescription',
            occurrenceId: 'occ:lunge',
            exerciseStableId: 'ex:split-squat',
            name: 'Split Squat',
            uniform: true,
            perRound: [{ reps: '8', load: '20#', rpe: '' }],
            notes: '',
          },
        ],
      },
    ],
  },
  {
    date: '2026-12-16',
    title: 'Upper B',
    nodes: [
      {
        kind: 'group',
        title: 'Main',
        rounds: 2,
        children: [
          {
            kind: 'prescription',
            occurrenceId: 'occ:press',
            exerciseStableId: 'ex:ohp',
            name: 'Overhead Press',
            uniform: true,
            perRound: [{ reps: '6', load: '65#', rpe: '' }],
            notes: '',
          },
        ],
      },
    ],
  },
];

function d1(sqlite: DatabaseSync): any {
  const plain = (row: unknown) => (row ? { ...(row as Record<string, unknown>) } : null);
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => plain(statement.get(...values)),
    all: async () => ({ results: statement.all(...values).map(plain) }),
    run: async () => { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
    runSync: () => statement.run(...values),
  });
  return {
    prepare: (sql: string) => wrap(sqlite.prepare(sql)),
    batch: async (statements: Array<{ runSync: () => unknown }>) => {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.runSync());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const table of [
    'feedback',
    'clients',
    'client_plans',
    'client_conversations',
    'client_messages',
    'client_message_videos',
    'client_message_images',
    'coach_client_briefs',
    'client_file_notes',
    'workout_checks',
    'logged_sets',
  ]) {
    sqlite.exec(tableDdl(table));
  }
  sqlite.exec(MIGRATION_0003);
  sqlite.exec(MIGRATION_0004);
  sqlite.prepare("INSERT INTO clients (email, name) VALUES (?, 'Client')").run(CLIENT);
  sqlite.prepare("INSERT INTO clients (email, name) VALUES (?, 'Other')").run(OTHER);
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(CLIENT, JSON.stringify({ trainingPlan: PLAN }));
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(OTHER, JSON.stringify({ trainingPlan: PLAN }));

  // Seed recorded sets & ticks on 2026-12-14.
  sqlite.prepare(`INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, level, rpm, exercise_stable_id, exercise_name, changed_at)
    VALUES (?, '2026-12-14', 'occ:squat', 1, '', 135, 5, NULL, NULL, NULL, 'ex:back-squat', 'Back Squat', '2026-12-14T15:00:00Z'),
           (?, '2026-12-14', 'occ:squat', 2, '', 145, 5, NULL, NULL, NULL, 'ex:back-squat', 'Back Squat', '2026-12-14T15:05:00Z')`).run(CLIENT, CLIENT);
  sqlite.prepare(`INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at)
    VALUES (?, '2026-12-14', 'occ:squat', 1, '', 1, 'Back Squat', '2026-12-14T15:00:00Z'),
           (?, '2026-12-14', 'occ:squat', 2, '', 1, 'Back Squat', '2026-12-14T15:05:00Z'),
           (?, '2026-12-14', 'occ:squat', 3, '', 1, 'Back Squat', '2026-12-14T15:10:00Z')`).run(CLIENT, CLIENT, CLIENT);

  const db = d1(sqlite);
  db.sqlite = sqlite;
  return db;
}

let uidSeq = 1;
const fakeStream = (): ClientVideoStream => ({
  createTusUpload: async () => ({ providerAssetId: `stream-uid-${uidSeq++}`, uploadUrl: 'https://upload.example/tus' }),
  inspectVideo: async () => { throw new Error('unused'); },
  signPlayback: async () => { throw new Error('unused'); },
  createDownload: async () => { throw new Error('unused'); },
  signDownload: async () => { throw new Error('unused'); },
  setScheduledDeletion: async () => { throw new Error('unused'); },
  setAccessPolicy: async () => { throw new Error('unused'); },
});

test('coach inbox defers exercise and set choices, preserving the full legacy list and client boundary', async () => {
  const db = fixture();
  const get = (view: string, role: 'coach' | 'client' = 'coach') =>
    communicationGet(db, CLIENT, role, new URL('https://example.test/api/communication?view=' + view)) as Promise<any>;
  const full = await get('');
  const inbox = await get('inbox');
  assert.ok(full.videoWorkouts.length);
  assert.equal('videoWorkouts' in inbox, false);
  assert.deepEqual(inbox.workouts, full.workouts.map(({ date, title }: ProgramDay) => ({ date, title })));
  assert.deepEqual(inbox.conversations, full.conversations);
  assert.deepEqual(await get('video-workouts'), { videoWorkouts: full.videoWorkouts });
  assert.deepEqual(await get('workout-exercises&workoutDate=2026-12-14'), {
    exercises: full.workouts.find((day: ProgramDay) => day.date === '2026-12-14').exercises,
  });
  await assert.rejects(get('video-workouts', 'client'), /coach/i);
  await assert.rejects(get('workout-exercises', 'client'), /coach/i);
  assert.deepEqual(await get('inbox', 'client'), await get('', 'client'));
});

test('coach can name an unscheduled exercise or attach a client video to a workout set, while clients never see coach tags', async () => {
  const db = fixture();
  const stream = fakeStream();
  const msg1 = uuid(1);
  const msg2 = uuid(2);

  // Client sends an unattached video in a general conversation.
  const uploaded = await startClientVideoUpload({
    db,
    stream,
    email: CLIENT,
    body: { messageId: msg1, body: 'How did this look?', sizeBytes: 1024, durationSeconds: 18 },
    now: Date.parse('2026-12-14T16:00:00Z'),
  });
  const conversationId = uploaded.message.conversation_id;

  // Client role is refused from tagging videos.
  await assert.rejects(
    () => communicationPost({ db, email: CLIENT, role: 'client', body: { action: 'video-context', messageId: msg1, mode: 'exercise', exerciseName: 'Kettlebell Swing' } }),
    /Only the coach/,
  );

  // 1. Name an unscheduled exercise (matched from Exercise Library).
  const named = await communicationPost({
    db,
    email: CLIENT,
    role: 'coach',
    body: { action: 'video-context', messageId: msg1, mode: 'exercise', exerciseName: 'Kettlebell Swing', exerciseStableId: 'ex:kb-swing' },
  }) as { video: { context: any }; conversation: any };
  assert.deepEqual(named.video.context, {
    exerciseName: 'Kettlebell Swing',
    exerciseStableId: 'ex:kb-swing',
    workoutDate: null,
    occurrenceId: null,
    round: null,
    side: null,
  });
  assert.equal(named.conversation.video_context.exercise_name, 'Kettlebell Swing');
  assert.deepEqual(named.conversation.video_context.tagged_exercises, ['Kettlebell Swing']);

  // Client view does NOT expose video.context, conversation.video_context, or videoWorkouts.
  const clientList = await communicationGet(db, CLIENT, 'client', new URL('https://example.test/api/communication')) as any;
  assert.equal('videoWorkouts' in clientList, false);
  assert.equal('video_context' in clientList.conversations[0], false);
  const clientDetail = await communicationGet(db, CLIENT, 'client', new URL(`https://example.test/api/communication?conversationId=${encodeURIComponent(conversationId)}`)) as any;
  assert.equal('video_context' in clientDetail.conversation, false);
  assert.equal('context' in clientDetail.messages[0].video, false);

  // Coach list exposes videoWorkouts with recorded logged sets & ticks.
  const coachList = await communicationGet(db, CLIENT, 'coach', new URL('https://example.test/api/admin/communication')) as any;
  const lowerA = coachList.videoWorkouts.find((w: any) => w.date === '2026-12-14');
  assert.ok(lowerA);
  const squat = lowerA.exercises.find((e: any) => e.occurrenceId === 'occ:squat');
  assert.equal(squat.sets.length, 3);
  assert.equal(squat.sets[0].done, '135 × 5');
  assert.equal(squat.sets[1].done, '145 × 5');
  assert.equal(squat.sets[2].done, null);
  assert.equal(squat.sets[2].ticked, true);

  // 2. Attach the video to Back Squat, Set 2 on 2026-12-14.
  const attached = await communicationPost({
    db,
    email: CLIENT,
    role: 'coach',
    body: { action: 'video-context', messageId: msg1, mode: 'set', workoutDate: '2026-12-14', occurrenceId: 'occ:squat', round: 2, side: '' },
  }) as { video: { context: any }; conversation: any };
  assert.deepEqual(attached.video.context, {
    exerciseName: 'Back Squat',
    exerciseStableId: 'ex:back-squat',
    workoutDate: '2026-12-14',
    occurrenceId: 'occ:squat',
    round: 2,
    side: '',
  });
  assert.equal(attached.conversation.video_context.workout_date, '2026-12-14');
  assert.equal(attached.conversation.video_context.set_round, 2);

  // 3. Client sends a second video in the same general thread; coach attaches it to a sided set (Split Squat Set 1 Left).
  await startClientVideoUpload({
    db,
    stream,
    email: CLIENT,
    body: { messageId: msg2, conversationId, body: 'Left side split squat', sizeBytes: 2048, durationSeconds: 22 },
    now: Date.parse('2026-12-14T16:10:00Z'),
  });
  const sided = await communicationPost({
    db,
    email: CLIENT,
    role: 'coach',
    body: { action: 'video-context', messageId: msg2, mode: 'set', workoutDate: '2026-12-14', occurrenceId: 'occ:lunge', round: 1, side: 'left' },
  }) as { video: { context: any }; conversation: any };
  assert.deepEqual(sided.video.context, {
    exerciseName: 'Split Squat',
    exerciseStableId: 'ex:split-squat',
    workoutDate: '2026-12-14',
    occurrenceId: 'occ:lunge',
    round: 1,
    side: 'left',
  });
  // Thread video_context tracks both distinct exercise names, newest first.
  assert.deepEqual(sided.conversation.video_context.tagged_exercises, ['Split Squat', 'Back Squat']);

  // 4. Whole-exercise attachment (no round) and clearing work cleanly.
  const wholeExercise = await communicationPost({
    db,
    email: CLIENT,
    role: 'coach',
    body: { action: 'video-context', messageId: msg2, mode: 'set', workoutDate: '2026-12-14', occurrenceId: 'occ:lunge' },
  }) as { video: { context: any } };
  assert.equal(wholeExercise.video.context.round, null);
  assert.equal(wholeExercise.video.context.side, null);

  const cleared = await communicationPost({
    db,
    email: CLIENT,
    role: 'coach',
    body: { action: 'video-context', messageId: msg2, mode: 'clear' },
  }) as { video: { context?: any }; conversation: any };
  assert.equal(cleared.video.context ?? null, null);
  assert.deepEqual(cleared.conversation.video_context.tagged_exercises, ['Back Squat']);
});

test('video-context validates ownership, sender role, workout date, occurrence, and set slot', async () => {
  const db = fixture();
  const stream = fakeStream();
  const clientMsg = uuid(10);
  const coachMsg = uuid(11);

  const started = await startClientVideoUpload({
    db,
    stream,
    email: CLIENT,
    body: { messageId: clientMsg, body: '', sizeBytes: 1024, durationSeconds: 10 },
  });
  await startCoachVideoUpload({
    db,
    stream,
    email: CLIENT,
    body: { messageId: coachMsg, conversationId: started.message.conversation_id, body: 'Reply clip', sizeBytes: 1024, durationSeconds: 10, notify: false },
  });

  // Coach reply video cannot be tagged.
  await assert.rejects(
    () => communicationPost({ db, email: CLIENT, role: 'coach', body: { action: 'video-context', messageId: coachMsg, mode: 'exercise', exerciseName: 'Squat' } }),
    /Only client videos/,
  );
  // Another client's video cannot be tagged under OTHER.
  await assert.rejects(
    () => communicationPost({ db, email: OTHER, role: 'coach', body: { action: 'video-context', messageId: clientMsg, mode: 'exercise', exerciseName: 'Squat' } }),
    /Video not found/,
  );
  // Missing workout date.
  await assert.rejects(
    () => communicationPost({ db, email: CLIENT, role: 'coach', body: { action: 'video-context', messageId: clientMsg, mode: 'set', workoutDate: '2026-12-20', occurrenceId: 'occ:squat' } }),
    /Workout not found/,
  );
  // Missing occurrence.
  await assert.rejects(
    () => communicationPost({ db, email: CLIENT, role: 'coach', body: { action: 'video-context', messageId: clientMsg, mode: 'set', workoutDate: '2026-12-14', occurrenceId: 'occ:missing' } }),
    /Exercise not found/,
  );
  // Out-of-range round (Back Squat only has 3 rounds).
  await assert.rejects(
    () => communicationPost({ db, email: CLIENT, role: 'coach', body: { action: 'video-context', messageId: clientMsg, mode: 'set', workoutDate: '2026-12-14', occurrenceId: 'occ:squat', round: 4, side: '' } }),
    /Set not found/,
  );
  // Missing side for a sided exercise (Split Squat has left/right, not '').
  await assert.rejects(
    () => communicationPost({ db, email: CLIENT, role: 'coach', body: { action: 'video-context', messageId: clientMsg, mode: 'set', workoutDate: '2026-12-14', occurrenceId: 'occ:lunge', round: 1, side: '' } }),
    /Set not found/,
  );
});

test('loadAttachedVideosForRange and Day Ledger surface attached and form-check videos while respecting unscheduled overrides', async () => {
  const db = fixture();
  const stream = fakeStream();
  const unattachedMsg = uuid(20);
  const formCheckMsg = uuid(21);
  const retaggedFormCheckMsg = uuid(22);

  // 1. Unattached video attached by coach to Back Squat Set 2.
  await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: unattachedMsg, body: '', sizeBytes: 1000, durationSeconds: 24 }, now: 1000 });
  await communicationPost({
    db,
    email: CLIENT,
    role: 'coach',
    body: { action: 'video-context', messageId: unattachedMsg, mode: 'set', workoutDate: '2026-12-14', occurrenceId: 'occ:squat', round: 2, side: '' },
  });

  // 2. Direct form-check video on Split Squat (not modified by coach).
  await startClientVideoUpload({
    db,
    stream,
    email: CLIENT,
    body: { messageId: formCheckMsg, workoutDate: '2026-12-14', occurrenceId: 'occ:lunge', body: 'Form check', sizeBytes: 1000, durationSeconds: 15 },
    now: 2000,
  });

  // 3. Direct form-check video on Overhead Press that the coach re-tagged as an unscheduled exercise.
  await startClientVideoUpload({
    db,
    stream,
    email: CLIENT,
    body: { messageId: retaggedFormCheckMsg, workoutDate: '2026-12-16', occurrenceId: 'occ:press', body: 'Actually a Turkish Get-Up', sizeBytes: 1000, durationSeconds: 30 },
    now: 3000,
  });
  await communicationPost({
    db,
    email: CLIENT,
    role: 'coach',
    body: { action: 'video-context', messageId: retaggedFormCheckMsg, mode: 'exercise', exerciseName: 'Turkish Get-Up' },
  });

  const attached = await loadAttachedVideosForRange(db, CLIENT, '2026-12-14', '2026-12-20');
  assert.equal(attached.length, 2);
  assert.equal(attached[0]!.messageId, unattachedMsg);
  assert.equal(attached[0]!.occurrenceId, 'occ:squat');
  assert.equal(attached[0]!.round, 2);
  assert.equal(attached[1]!.messageId, formCheckMsg);
  assert.equal(attached[1]!.occurrenceId, 'occ:lunge');
  assert.equal(attached[1]!.round, null);

  // Day Ledger attaches videos onto the matching exercise & specific set.
  const normalized = liveVideoRows(attached);
  assert.equal(liveAvailability({ videos: normalized }).videos, 'ok');
  const day = buildLedgerDay(PLAN[0]!, [], [], { checks: 'ok', loggedSets: 'ok' }, '2026-12-16', normalized);
  const strength = day.nodes[0]!;
  assert.equal(strength.kind, 'group');
  const squatRow = strength.children[0]!;
  assert.equal(squatRow.kind, 'exercise');
  assert.equal(squatRow.videos?.length, 1);
  assert.equal(squatRow.videos![0]!.setLabel, 'Set 2');
  assert.equal(squatRow.sets[0]!.videos, undefined);
  assert.equal(squatRow.sets[1]!.videos?.length, 1);
  assert.equal(squatRow.sets[1]!.videos![0]!.messageId, unattachedMsg);

  const singleLeg = day.nodes[1]!;
  assert.equal(singleLeg.kind, 'group');
  const lungeRow = singleLeg.children[0]!;
  assert.equal(lungeRow.kind, 'exercise');
  assert.equal(lungeRow.videos?.length, 1);
  assert.equal(lungeRow.videos![0]!.setLabel, null);
});

test('loadDemoStill falls back to the Exercise Library for unscheduled exercises not on the client plan', async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const calls: string[] = [];
  const fetchImpl = (async (input: URL | string) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    if (url.searchParams.get('resource') === 'workout') return Response.json({ plan: PLAN });
    if (url.pathname === '/api/admin/media/assets/media%3Akb-swing/preview') {
      return Response.json({ preview: { url: 'https://customer-abc.cloudflarestream.com/tok/thumbnails/thumbnail.jpg' } });
    }
    return new Response(png, { headers: { 'Content-Type': 'image/png' } });
  }) as typeof fetch;

  const response = await loadDemoStill(
    CLIENT,
    { workoutDate: null, occurrenceId: null, exerciseName: 'Kettlebell Swing', exerciseStableId: 'ex:kb-swing' },
    {
      apiUrl: 'https://coaching.example',
      fetchImpl,
      lookupLibraryExercise: (topic) => topic.exerciseStableId === 'ex:kb-swing'
        ? {
          mediaAssetStableId: 'media:kb-swing',
          mediaType: 'video',
          timeSeconds: 1.5,
          anatomyDemo: { motionId: 'kb_swing', cameraPreset: 'side_right', defaultPhase: null, playbackConfig: {}, poster: null },
        }
        : null,
    },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.ok(response.headers.get('X-Anatomy-Demo'));
  assert.deepEqual(
    JSON.parse(decodeURIComponent(response.headers.get('X-Anatomy-Demo')!)),
    { motionId: 'kb_swing', cameraPreset: 'side_right', defaultPhase: null, playbackConfig: {}, poster: null },
  );
  assert.ok(calls.includes('/api/admin/media/assets/media%3Akb-swing/preview?timeSeconds=1.5'));

  // 3D-only library exercise (no photo/video still) returns 404 with anatomyDemo payload so Frame Markup offers 3D Pose compare.
  const anatomyOnly = await loadDemoStill(
    CLIENT,
    { workoutDate: null, occurrenceId: null, exerciseName: 'Hip CARs', exerciseStableId: 'ex:hip-cars' },
    {
      apiUrl: 'https://coaching.example',
      fetchImpl,
      lookupLibraryExercise: () => ({
        mediaAssetStableId: null,
        mediaType: null,
        timeSeconds: null,
        anatomyDemo: { motionId: 'hip_cars', cameraPreset: null, defaultPhase: null, playbackConfig: {}, poster: null },
      }),
    },
  );
  assert.equal(anatomyOnly.status, 404);
  const body = await anatomyOnly.json() as { anatomyDemo?: { motionId: string } };
  assert.equal(body.anatomyDemo?.motionId, 'hip_cars');
});

test('helper formatting, default workout selection, Exercise Library ranking, and migration 0004 work cleanly', () => {
  assert.equal(formatVideoSetLabel(2, ''), 'Set 2');
  assert.equal(formatVideoSetLabel(1, 'left'), 'Set 1 · Left');
  assert.equal(formatVideoSetLabel(null, null), null);

  const attachableWorkouts = [
    { date: '2026-12-16', title: 'Upper B', exercises: [] },
    { date: '2026-12-14', title: 'Lower A', exercises: [] },
  ];
  assert.equal(defaultWorkoutDateForMessage(attachableWorkouts, Date.parse('2026-12-15T12:00:00Z')), '2026-12-14');
  assert.equal(defaultWorkoutDateForMessage(attachableWorkouts, Date.parse('2026-12-15T12:00:00Z'), '2026-12-16'), '2026-12-16');

  const ranked = matchLibraryExercises([
    { stableId: '1', canonicalName: 'Goblet Squat', aliases: ['KB Squat'] },
    { stableId: '2', canonicalName: 'Back Squat', aliases: ['BB Squat'] },
    { stableId: '3', canonicalName: 'Squat', aliases: [] },
    { stableId: '4', canonicalName: 'Split Squat', isActive: false },
  ], 'squat');
  assert.deepEqual(ranked.map((item) => item.canonicalName), ['Squat', 'Back Squat', 'Goblet Squat', 'Split Squat']);

  // Applying migration 0004 on top of a pre-0004 client_message_videos table succeeds.
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE client_messages (id TEXT PRIMARY KEY);
    CREATE TABLE client_message_videos (
      message_id TEXT PRIMARY KEY REFERENCES client_messages(id),
      stream_uid TEXT NOT NULL UNIQUE,
      client_email TEXT NOT NULL,
      status TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      duration_seconds REAL,
      width INTEGER,
      height INTEGER,
      upload_url TEXT,
      upload_expires_at INTEGER NOT NULL,
      preview_url TEXT,
      error_message TEXT,
      created_at INTEGER NOT NULL,
      ready_at INTEGER,
      scheduled_deletion_at INTEGER NOT NULL,
      coach_notified_at INTEGER,
      archived_at INTEGER,
      archive_size_bytes INTEGER
    );
  `);
  sqlite.exec(MIGRATION_0004);
  const cols = (sqlite.prepare("PRAGMA table_info('client_message_videos')").all() as Array<{ name: string }>).map((c) => c.name);
  for (const col of ['exercise_name', 'exercise_stable_id', 'workout_date', 'occurrence_id', 'set_round', 'set_side']) {
    assert.ok(cols.includes(col), `migration 0004 adds ${col}`);
  }
});

test('Library reads only playable submissions from this client, newest first, with coach changes replacing conversation context', async () => {
  const db = fixture();
  const stream = fakeStream();
  const now = Date.parse('2026-12-19T12:00:00Z');
  const workoutDate = PLAN[0]!.date;
  const direct = { workoutDate, occurrenceId: 'occ:squat' };
  for (let i = 1; i <= 11; ++i) {
    const upload = i === 5 ? startCoachVideoUpload : startClientVideoUpload;
    await upload({ db, stream, email: CLIENT, now: now - 10000, body: {
      messageId: uuid(i), body: 'Private message text', sizeBytes: 1024, durationSeconds: 18,
      ...(i === 3 || i === 4 ? {} : direct),
    } });
    db.sqlite.prepare('UPDATE client_messages SET created_at = ? WHERE id = ?').run(now - i * 100, uuid(i));
  }
  db.sqlite.exec(`UPDATE client_message_videos SET status = 'ready', preview_url = 'https://example.test/private', width = 720, height = 1280, archived_at = 1`);
  db.sqlite.prepare("UPDATE client_message_videos SET status = 'processing' WHERE message_id = ?").run(uuid(6));
  db.sqlite.prepare("UPDATE client_message_videos SET status = 'error' WHERE message_id = ?").run(uuid(7));
  db.sqlite.prepare('UPDATE client_message_videos SET scheduled_deletion_at = ? WHERE message_id = ?').run(now, uuid(8));
  db.sqlite.prepare('UPDATE client_message_videos SET preview_url = NULL WHERE message_id = ?').run(uuid(9));
  db.sqlite.prepare('UPDATE client_message_videos SET created_at = ? WHERE message_id = ?').run(now - 90 * 86400000, uuid(10));
  db.sqlite.prepare('UPDATE client_conversations SET client_email = ? WHERE id = ?').run(OTHER, 'message:' + uuid(11));

  const library = async () => clientLibraryExercises(PLAN, [], [], await loadLibrarySubmissions(db, CLIENT, now));
  const clips = async () => (await library()).filter(card => card.videos?.length).map(card => [card.name, card.videos!.map(v => v.messageId)]);
  assert.deepEqual(await clips(), [['Back Squat', [uuid(1), uuid(2)]]]);
  assert.deepEqual(await loadLibrarySubmissions(db, OTHER, now), []);
  await assert.rejects(signClientVideoPlayback({ db, stream, email: OTHER, messageId: uuid(1), now }), { status: 403 });
  await assert.rejects(signClientVideoPlayback({ db, stream, email: CLIENT, messageId: uuid(11), now }), { status: 403 });
  await assert.rejects(signClientVideoPlayback({ db, stream, email: CLIENT, messageId: uuid(10), now }), { status: 410 });

  const set = { action: 'video-context', mode: 'set', workoutDate, occurrenceId: 'occ:lunge', round: 2, side: 'right' } as const;
  await setClientVideoContext(db, CLIENT, { ...set, messageId: uuid(2) }, now);
  await setClientVideoContext(db, CLIENT, { ...set, messageId: uuid(3) }, now);
  assert.deepEqual(await clips(), [['Back Squat', [uuid(1)]], ['Split Squat', [uuid(2), uuid(3)]]]);
  const split = (await library()).find(card => card.name === 'Split Squat')!;
  assert.deepEqual(split.videos![0], {
    messageId: uuid(2), createdAt: now - 200, durationSeconds: 18, aspect: 720 / 1280,
    workoutDate, setLabel: 'Set 2 · Right',
  });
  await setClientVideoContext(db, CLIENT, { action: 'video-context', mode: 'exercise', messageId: uuid(2), exerciseName: 'Wall sit' }, now);
  assert.deepEqual(await clips(), [['Back Squat', [uuid(1)]], ['Split Squat', [uuid(3)]], ['Wall sit', [uuid(2)]]]);
  const wall = (await library()).find(card => card.name === 'Wall sit')!;
  assert.equal(wall.videos![0].workoutDate, null);
  assert.equal(wall.videos![0].setLabel, null);
  await setClientVideoContext(db, CLIENT, { action: 'video-context', mode: 'clear', messageId: uuid(2) }, now);
  assert.deepEqual(await clips(), [['Back Squat', [uuid(1), uuid(2)]], ['Split Squat', [uuid(3)]]]);
  db.sqlite.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(CLIENT);
  assert.deepEqual(await loadLibrarySubmissions(db, CLIENT, now), []);
});

test('a form check keeps its logged identity after the workout leaves the plan, even when another exercise reuses its name', async () => {
  const db = fixture();
  const messageId = uuid(30);
  await startClientVideoUpload({
    db, stream: fakeStream(), email: CLIENT,
    body: { messageId, workoutDate: PLAN[0]!.date, occurrenceId: 'occ:squat', sizeBytes: 1024 },
  });
  db.sqlite.prepare("UPDATE client_message_videos SET status = 'ready', preview_url = 'https://example.test/video' WHERE message_id = ?").run(messageId);
  db.sqlite.prepare('DELETE FROM client_plans WHERE email = ?').run(CLIENT);
  const row = { isActive: 1, default_demo_url: null, tags: null, modality: null, normalizedAliases: [] };
  const renamed = { ...row, id: 1, name: 'High bar squat', stableId: 'ex:back-squat' };
  const submissions = await loadLibrarySubmissions(db, CLIENT);
  assert.deepEqual(clientLibraryExercises([], [1], [renamed], submissions)[0].previousNames, ['Back Squat']);
  const reused = { ...row, id: 2, name: 'Back Squat', stableId: 'ex:different' };
  const cards = clientLibraryExercises([], [1, 2], [renamed, reused], submissions);
  assert.deepEqual(cards.map(card => card.videos?.map(v => v.messageId)), [[messageId], undefined]);
  assert.equal(cards[0].previousNames, undefined);
});
