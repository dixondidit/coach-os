import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { buildDemoFixtures, DEMO_COACH } from './fixture-data.mjs';

const demoDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(demoDir, '../..');
const coachOsDir = path.join(rootDir, 'tools/coach-os');
const wranglerBin = path.join(rootDir, 'node_modules/.bin/wrangler');
const wranglerConfig = 'wrangler.example.toml';
const demoStateDir = path.join(rootDir, '.demo-state');
const mediaOrigin = `http://127.0.0.1:${Number(process.env.DEMO_MEDIA_PORT || 4325)}`;

function buildDemoMediaMetadata(asset) {
  return asset.mediaType === 'image'
    ? {
        deliveryUrl: `https://imagedelivery.net/demo-account/${asset.providerAssetId}/public`,
        requireSignedURLs: true,
        managed: true,
        coachOsStableId: asset.stableId,
      }
    : {
        previewUrl: `${mediaOrigin}/${asset.providerAssetId}/watch`,
        thumbnailUrl: `${mediaOrigin}/${asset.providerAssetId}/thumbnails/thumbnail.jpg`,
        requireSignedURLs: true,
        managed: true,
        coachOsStableId: asset.stableId,
      };
}

function sqlLit(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  return `'${String(value).replaceAll("'", "''")}'`;
}

function buildDemoD1SeedSql(fixtures, sessionPubPayload) {
  const lines = [];
  const { nowSec, today, yesterday, twoDaysAgo, clients, modalities, tags, exercises, mediaAssets, plans } = fixtures;

  lines.push('DELETE FROM exercise_anatomy_demos;');
  lines.push('DELETE FROM exercise_guides;');
  lines.push('DELETE FROM exercise_tags;');
  lines.push('DELETE FROM exercise_modalities;');
  lines.push('DELETE FROM exercise_media_details;');
  lines.push('DELETE FROM exercise_media;');
  lines.push('DELETE FROM exercise_identities;');
  lines.push('DELETE FROM media_assets;');
  lines.push('DELETE FROM tags;');
  lines.push('DELETE FROM modalities;');
  lines.push('DELETE FROM exercises;');
  lines.push('DELETE FROM client_messages;');
  lines.push('DELETE FROM client_conversations;');
  lines.push('DELETE FROM client_resources;');
  lines.push('DELETE FROM client_notes;');
  lines.push('DELETE FROM client_runs;');
  lines.push('DELETE FROM client_habits;');
  lines.push('DELETE FROM workout_checks;');
  lines.push('DELETE FROM logged_sets;');
  lines.push('DELETE FROM session_recap_publications;');
  lines.push('DELETE FROM session_recap_sessions;');
  lines.push('DELETE FROM intake_links;');
  lines.push('DELETE FROM client_plans;');
  lines.push('DELETE FROM clients;');

  for (const c of clients) {
    lines.push(
      `INSERT INTO clients (email, name, phone, joined_on, status, display_order, summary, created_at, updated_at, time_zone) VALUES (${sqlLit(c.email)}, ${sqlLit(c.name)}, ${sqlLit(c.phone)}, ${sqlLit(c.joinedOn)}, ${sqlLit(c.status)}, ${c.displayOrder}, ${sqlLit(c.summary)}, ${nowSec}, ${nowSec}, 'UTC');`,
    );
    lines.push(
      `INSERT INTO client_plans (email, data, updated_at) VALUES (${sqlLit(c.email)}, ${sqlLit(JSON.stringify(plans.get(c.email)))}, ${nowSec});`,
    );
  }

  for (const m of modalities) {
    lines.push(
      `INSERT INTO modalities (id, stable_id, name, normalized_name, governance_status, created_at) VALUES (${m.id}, ${sqlLit(m.stableId)}, ${sqlLit(m.name)}, ${sqlLit(m.normalizedName)}, ${sqlLit(m.status)}, ${nowSec});`,
    );
  }
  for (const t of tags) {
    lines.push(
      `INSERT INTO tags (id, stable_id, name, normalized_name, governance_status, created_at) VALUES (${t.id}, ${sqlLit(t.stableId)}, ${sqlLit(t.name)}, ${sqlLit(t.normalizedName)}, ${sqlLit(t.status)}, ${nowSec});`,
    );
  }

  for (const asset of mediaAssets) {
    const metadata = buildDemoMediaMetadata(asset);
    const agentNotesOrigin = asset.agentNotes ? 'reviewed' : null;
    lines.push(
      `INSERT INTO media_assets (id, stable_id, provider, provider_asset_id, media_type, management_status, access_policy, lifecycle_status, title, description, original_filename, content_type, width, height, duration_seconds, provider_status, provider_metadata_json, adoption_review_status, ever_published_at, provider_reconciled_at, reconciliation_status, reconciliation_differences_json, media_errors_json, media_role, recorded_with, contains_spoken_instruction, agent_notes, agent_notes_origin, created_at, updated_at) VALUES (${asset.id}, ${sqlLit(asset.stableId)}, ${sqlLit(asset.provider)}, ${sqlLit(asset.providerAssetId)}, ${sqlLit(asset.mediaType)}, 'managed', 'private', 'active', ${sqlLit(asset.title)}, ${sqlLit(asset.description)}, ${sqlLit(`${asset.providerAssetId}.${asset.mediaType === 'image' ? 'png' : 'mp4'}`)}, ${sqlLit(asset.mediaType === 'image' ? 'image/png' : 'video/mp4')}, ${asset.width}, ${asset.height}, ${sqlLit(asset.durationSeconds)}, 'ready', ${sqlLit(JSON.stringify(metadata))}, 'adopted', ${nowSec}, ${nowSec}, 'current', '[]', '[]', ${sqlLit(asset.mediaRole)}, ${sqlLit(asset.recordedWith)}, ${asset.containsSpokenInstruction ? 1 : 0}, ${sqlLit(asset.agentNotes)}, ${sqlLit(agentNotesOrigin)}, ${nowSec}, ${nowSec});`,
    );
  }

  for (const ex of exercises) {
    lines.push(`INSERT INTO exercises (id, name, tags, modality, default_demo_url, is_active, updated_at) VALUES (${ex.id}, ${sqlLit(ex.name)}, '[]', NULL, NULL, 1, ${nowSec});`);
    lines.push(`INSERT INTO exercise_identities (exercise_id, stable_id, created_at) VALUES (${ex.id}, ${sqlLit(`exercise:${ex.id}`)}, ${nowSec});`);
    if (ex.modalityId) {
      lines.push(`INSERT INTO exercise_modalities (exercise_id, modality_id, display_order) VALUES (${ex.id}, ${ex.modalityId}, 0);`);
    }
    ex.tagIds.forEach((tagId, idx) => {
      lines.push(`INSERT INTO exercise_tags (exercise_id, tag_id, display_order) VALUES (${ex.id}, ${tagId}, ${idx});`);
    });
    if (ex.guideSlug) {
      lines.push(`INSERT INTO exercise_guides (exercise_id, guide_slug, display_order, created_at) VALUES (${ex.id}, ${sqlLit(ex.guideSlug)}, 0, ${nowSec});`);
    }
    if (ex.mediaAssetId) {
      const asset = mediaAssets.find((a) => a.id === ex.mediaAssetId);
      const urn = `urn:${asset.stableId}`;
      lines.push(`INSERT INTO exercise_media (exercise_id, url, media_type, is_primary, display_order, created_at) VALUES (${ex.id}, ${sqlLit(urn)}, ${sqlLit(asset.mediaType)}, 1, 0, ${nowSec});`);
      lines.push(`UPDATE exercise_media_details SET media_asset_id = ${asset.id}, caption = ${sqlLit(asset.description)}, updated_at = ${nowSec} WHERE exercise_media_id = (SELECT id FROM exercise_media WHERE exercise_id = ${ex.id} AND url = ${sqlLit(urn)});`);
    }
    if (ex.anatomyDemo?.motionId) {
      lines.push(
        `INSERT INTO exercise_anatomy_demos (exercise_id, motion_id, camera_preset, default_phase, playback_config_json, poster_media_asset_id, created_at, updated_at) VALUES (${ex.id}, ${sqlLit(ex.anatomyDemo.motionId)}, ${sqlLit(ex.anatomyDemo.cameraPreset)}, ${sqlLit(ex.anatomyDemo.defaultPhase)}, ${sqlLit(JSON.stringify(ex.anatomyDemo.playbackConfig ?? {}))}, ${sqlLit(ex.posterMediaAssetId)}, ${nowSec}, ${nowSec});`,
      );
    }
  }

  // Client activity data: notes, resources, checks, logged sets, runs, messages, intake link, session recap
  lines.push(`INSERT INTO client_notes (client_email, note_type, content, created_at) VALUES ('alex.rivera@example.com', 'static', 'Focus on slow eccentric descent and midfoot balance.', ${nowSec});`);
  lines.push(`INSERT INTO client_resources (client_email, title, type, url, description, created_at, stable_id) VALUES ('alex.rivera@example.com', 'Warm-up Tempo Checklist', 'article', 'https://coaching.example/guides/tempo', 'Key breathing cues before heavy sets.', ${nowSec}, '00000000-0000-4000-8000-000000000301');`);
  lines.push(`INSERT INTO client_resources (client_email, title, type, url, description, created_at, stable_id) VALUES ('samira.patel@example.com', 'Competition Kettlebell Spec', 'equipment', 'https://coaching.example/guides/bells', 'Standardized handle sizing reference.', ${nowSec}, '00000000-0000-4000-8000-000000000302');`);
  lines.push(`INSERT INTO client_habits (client_email, habit, weekdays, updated_at) VALUES ('alex.rivera@example.com', 'cars', 62, ${nowSec});`);

  lines.push(`INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES ('alex.rivera@example.com', ${sqlLit(twoDaysAgo)}, 'demo-occ-alex-main-1', 1, '', 1, 'Romanian Deadlift', ${sqlLit(`${twoDaysAgo}T14:15:00Z`)});`);
  lines.push(`INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, exercise_stable_id, exercise_name, changed_at, level) VALUES ('alex.rivera@example.com', ${sqlLit(twoDaysAgo)}, 'demo-occ-alex-main-1', 1, '', 135, 8, NULL, 'exercise:2', 'Romanian Deadlift', ${sqlLit(`${twoDaysAgo}T14:15:00Z`)}, 1);`);

  lines.push(`INSERT INTO client_runs (id, client_email, run_date, distance_meters, duration_seconds, avg_hr, max_hr, avg_cadence, title, client_note, source, created_at, updated_at) VALUES ('demo-run-1', 'alex.rivera@example.com', ${sqlLit(yesterday)}, 8046.72, 2460, 148, 162, 174, 'Easy Aerobic Loop', 'Smooth breathing throughout.', 'manual', ${nowSec}, ${nowSec});`);

  lines.push(`INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, coach_read_at, client_read_at, updated_at) VALUES ('demo-conv-1', 'alex.rivera@example.com', 'Goblet Squat depth check', ${sqlLit(today)}, 'demo-occ-alex-today-1', 'Goblet Squat', ${nowSec}, ${nowSec}, ${nowSec});`);
  lines.push(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at, notification_status, send_intent) VALUES ('00000000-0000-4000-8000-000000000101', 'demo-conv-1', 'client', 'Felt steadier holding the bottom pause today.', ${nowSec - 1800}, 'sent', '{}');`);
  lines.push(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at, notification_status, send_intent) VALUES ('00000000-0000-4000-8000-000000000102', 'demo-conv-1', 'coach', 'Nice control. Keep that exact tempo on all three rounds.', ${nowSec - 900}, 'sent', '{}');`);

  lines.push(`INSERT INTO intake_links (token, prospect_email, prospect_name, expires_at, created_at) VALUES ('demo-intake-token-01', 'new.client@example.com', 'Taylor Morgan', ${nowSec + 30 * 86400}, ${nowSec});`);

  lines.push(`INSERT INTO session_recap_sessions (session_id, client_email) VALUES (${sqlLit(sessionPubPayload.sessionId)}, ${sqlLit(sessionPubPayload.clientEmail)});`);
  lines.push(`INSERT INTO session_recap_publications (publication_id, revision, session_id, client_email, payload, published_at) VALUES (${sqlLit(sessionPubPayload.publicationId)}, ${sessionPubPayload.revision}, ${sqlLit(sessionPubPayload.sessionId)}, ${sqlLit(sessionPubPayload.clientEmail)}, ${sqlLit(JSON.stringify(sessionPubPayload))}, ${nowSec * 1000});`);

  return lines.join('\n');
}

function seedCoachOsSqlite(fixtures, { coachDbPath, sessionDataDir, followUpsDir }) {
  const { nowSec, today, twoDaysAgo, tomorrow, clients, modalities, tags, exercises, mediaAssets, markerDefinitions, plans } = fixtures;

  mkdirSync(sessionDataDir, { recursive: true });
  mkdirSync(followUpsDir, { recursive: true });

  execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/upgrade-database.ts'], {
    cwd: coachOsDir,
    env: { ...process.env, COACH_OS_DB_PATH: coachDbPath },
    stdio: 'inherit',
  });

  const db = new DatabaseSync(coachDbPath);
  try {
    for (const c of clients) {
      db.prepare('INSERT INTO clients (email, name, phone, joined_on, status, display_order, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(c.email, c.name, c.phone, c.joinedOn, c.status, c.displayOrder, c.summary, nowSec, nowSec);
      db.prepare('INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, ?)')
        .run(c.email, JSON.stringify(plans.get(c.email)), nowSec);
    }

    for (const m of modalities) {
      db.prepare('INSERT INTO modalities (id, stable_id, name, normalized_name, governance_status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(m.id, m.stableId, m.name, m.normalizedName, m.status, nowSec);
    }
    for (const t of tags) {
      db.prepare('INSERT INTO tags (id, stable_id, name, normalized_name, governance_status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(t.id, t.stableId, t.name, t.normalizedName, t.status, nowSec);
    }
    for (const asset of mediaAssets) {
      const metadata = buildDemoMediaMetadata(asset);
      const agentNotesOrigin = asset.agentNotes ? 'reviewed' : null;
      db.prepare(
        `INSERT INTO media_assets (id, stable_id, provider, provider_asset_id, media_type, management_status, access_policy, lifecycle_status, title, description, original_filename, content_type, width, height, duration_seconds, provider_status, provider_metadata_json, adoption_review_status, ever_published_at, media_role, recorded_with, contains_spoken_instruction, agent_notes, agent_notes_origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'managed', 'private', 'active', ?, ?, ?, ?, ?, ?, ?, 'ready', ?, 'adopted', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        asset.id, asset.stableId, asset.provider, asset.providerAssetId, asset.mediaType,
        asset.title, asset.description, `${asset.providerAssetId}.dat`, asset.mediaType === 'image' ? 'image/png' : 'video/mp4',
        asset.width, asset.height, asset.durationSeconds, JSON.stringify(metadata), nowSec,
        asset.mediaRole, asset.recordedWith, asset.containsSpokenInstruction ? 1 : 0, asset.agentNotes, agentNotesOrigin, nowSec, nowSec,
      );
    }

    const vocabularyTerms = [
      ...tags.map((t) => ({
        stableId: t.stableId,
        type: 'tag',
        name: t.name,
        normalizedName: t.normalizedName,
        governanceStatus: t.status,
      })),
      ...modalities.map((m) => ({
        stableId: m.stableId,
        type: 'modality',
        name: m.name,
        normalizedName: m.normalizedName,
        governanceStatus: m.status,
      })),
    ];
    const termById = (type, id) => vocabularyTerms.find((term) => term.type === type && term.stableId.includes(
      type === 'tag' ? tags.find((t) => t.id === id).stableId : modalities.find((m) => m.id === id).stableId,
    ));

    const baselineExercises = [];
    for (const ex of exercises) {
      db.prepare('INSERT INTO exercises (id, name, tags, modality, default_demo_url, is_active) VALUES (?, ?, ?, ?, NULL, 1)')
        .run(ex.id, ex.name, JSON.stringify(ex.tagIds.map((id) => tags.find((t) => t.id === id).name)), modalities.find((m) => m.id === ex.modalityId)?.name ?? null);
      db.prepare('INSERT INTO exercise_identities (exercise_id, stable_id, created_at) VALUES (?, ?, ?)')
        .run(ex.id, `exercise:${ex.id}`, nowSec);
      if (ex.modalityId) {
        db.prepare('INSERT INTO exercise_modalities (exercise_id, modality_id, display_order) VALUES (?, ?, 0)').run(ex.id, ex.modalityId);
      }
      ex.tagIds.forEach((tagId, idx) => {
        db.prepare('INSERT INTO exercise_tags (exercise_id, tag_id, display_order) VALUES (?, ?, ?)').run(ex.id, tagId, idx);
      });
      if (ex.guideSlug) {
        db.prepare('INSERT INTO exercise_guides (exercise_id, guide_slug, display_order, created_at) VALUES (?, ?, 0, ?)').run(ex.id, ex.guideSlug, nowSec);
      }
      let mediaList = [];
      let primaryDemo = null;
      if (ex.mediaAssetId) {
        const asset = mediaAssets.find((a) => a.id === ex.mediaAssetId);
        const urn = `urn:${asset.stableId}`;
        const mediaStableId = `exercise-media:demo-${ex.id}`;
        const res = db.prepare('INSERT INTO exercise_media (exercise_id, url, media_type, is_primary, display_order, created_at) VALUES (?, ?, ?, 1, 0, ?)')
          .run(ex.id, urn, asset.mediaType, nowSec);
        db.prepare('INSERT INTO exercise_media_details (exercise_media_id, stable_id, media_asset_id, caption, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(res.lastInsertRowid, mediaStableId, asset.id, asset.description, nowSec, nowSec);
        primaryDemo = {
          stableId: mediaStableId,
          mediaAssetStableId: asset.stableId,
          url: urn,
          mediaType: asset.mediaType,
          thumbnail: null,
        };
        mediaList = [{
          stableId: mediaStableId,
          mediaAssetStableId: asset.stableId,
          url: urn,
          mediaType: asset.mediaType,
          isPrimary: true,
          displayOrder: 0,
          caption: asset.description,
          accessibilityDescription: null,
          thumbnail: null,
        }];
      }
      if (ex.anatomyDemo?.motionId) {
        db.prepare('INSERT INTO exercise_anatomy_demos (exercise_id, motion_id, camera_preset, default_phase, playback_config_json, poster_media_asset_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(ex.id, ex.anatomyDemo.motionId, ex.anatomyDemo.cameraPreset, ex.anatomyDemo.defaultPhase, JSON.stringify(ex.anatomyDemo.playbackConfig ?? {}), ex.posterMediaAssetId, nowSec, nowSec);
      }
      baselineExercises.push({
        sourceId: ex.id,
        stableId: `exercise:${ex.id}`,
        canonicalName: ex.name,
        aliases: [],
        tags: ex.tagIds.map((id) => termById('tag', id)),
        modalities: ex.modalityId ? [termById('modality', ex.modalityId)] : [],
        guides: ex.guideSlug ? [ex.guideSlug] : [],
        primaryDemo,
        media: mediaList,
        ...(ex.anatomyDemo ? { anatomyDemo: ex.anatomyDemo } : {}),
        isActive: true,
        historicalPrescriptionCount: 0,
        directAssignmentCount: 0,
        malformedLegacyFields: [],
      });
    }

    const baselineVersion = 'demo-baseline-v1';
    const mediaAssetTypes = Object.fromEntries(mediaAssets.map((a) => [a.stableId, a.mediaType]));
    const mediaAssetSpokenInstruction = Object.fromEntries(
      mediaAssets.filter((a) => a.containsSpokenInstruction).map((a) => [a.stableId, true]),
    );
    db.prepare('INSERT INTO library_baselines (version, snapshot_json, pulled_at) VALUES (?, ?, ?)')
      .run(baselineVersion, JSON.stringify({
        version: baselineVersion,
        exercises: baselineExercises,
        vocabulary: vocabularyTerms,
        mediaAssetTypes,
        mediaAssetSpokenInstruction,
        resolutions: [],
        unresolvedPrescriptions: [],
      }), nowSec);

    // One staged Library Change Set field and one exercise flagged needs-refilming.
    db.prepare('INSERT INTO library_change_fields (stable_id, field, baseline_value, proposed_value, baseline_version, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('exercise:2', 'canonicalName', JSON.stringify('Romanian Deadlift'), JSON.stringify('Romanian Deadlift (Tempo)'), baselineVersion, nowSec);
    db.prepare('INSERT INTO exercise_work_state (exercise_stable_id, status, updated_at) VALUES (?, ?, ?)')
      .run('exercise:3', 'needs-refilming', nowSec);

    // The version is the Worker's own hash of its definitions, so the demo starts
    // on the published baseline and can stage and publish vocabulary changes.
    const vocabularyVersion = createHash('sha256').update(JSON.stringify(markerDefinitions)).digest('hex');
    db.prepare('INSERT INTO instruction_vocabulary_baselines (version, snapshot_json, pulled_at) VALUES (?, ?, ?)')
      .run(vocabularyVersion, JSON.stringify({ version: vocabularyVersion, definitions: markerDefinitions }), nowSec);

    // Local draft week for active client in Plan Builder.
    db.prepare('INSERT INTO local_drafts (client_email, week_start, week_plan, coach_notes, saved_at) VALUES (?, ?, ?, ?, ?)')
      .run('alex.rivera@example.com', today, JSON.stringify(plans.get('alex.rivera@example.com').trainingPlan), 'Keep pause discipline before progressing Goblet Squat load.', nowSec);

    db.prepare('INSERT INTO client_notes (client_email, note_type, content, created_at) VALUES (?, ?, ?, ?)')
      .run('alex.rivera@example.com', 'static', 'Focus on slow eccentric descent and midfoot balance.', nowSec);
    db.prepare('INSERT INTO client_resources (client_email, title, type, url, description, created_at, stable_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('alex.rivera@example.com', 'Warm-up Tempo Checklist', 'article', 'https://coaching.example/guides/tempo', 'Key breathing cues before heavy sets.', nowSec, '00000000-0000-4000-8000-000000000301');
    db.prepare('INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('alex.rivera@example.com', twoDaysAgo, 'demo-occ-alex-main-1', 1, '', 1, 'Romanian Deadlift', `${twoDaysAgo}T14:15:00Z`);
    db.prepare('INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, level, exercise_stable_id, exercise_name, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)')
      .run('alex.rivera@example.com', twoDaysAgo, 'demo-occ-alex-main-1', 1, '', 135, 8, 'exercise:2', 'Romanian Deadlift', `${twoDaysAgo}T14:15:00Z`);
    db.prepare('INSERT INTO client_runs (id, client_email, run_date, distance_meters, duration_seconds, avg_hr, max_hr, avg_cadence, title, client_note, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('demo-run-1', 'alex.rivera@example.com', fixtures.yesterday, 8046.72, 2460, 148, 162, 174, 'Easy Aerobic Loop', 'Smooth breathing throughout.', 'manual', nowSec, nowSec);
  } finally {
    db.close();
  }

  execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/backfill-exercise-library.ts'], {
    cwd: coachOsDir,
    env: { ...process.env, COACH_OS_DB_PATH: coachDbPath },
    stdio: 'inherit',
  });

  // Seed a sample follow-up triage item.
  writeFileSync(
    path.join(followUpsDir, 'triage.json'),
    JSON.stringify({
      version: 1,
      items: [
        {
          key: 'session:demo-session-1#1',
          email: 'alex.rivera@example.com',
          client: 'Alex',
          kind: 'owed',
          title: 'Send tempo pacing note before Friday session',
          source: 'Sample session recap',
          prepared: { type: 'message', text: 'Hi Alex, keep the 3-second lower on tomorrow’s squats.' },
          state: 'open',
          returned: false,
          addedOn: today,
          deadline: tomorrow,
        },
      ],
    }, null, 2),
  );
}

function seedSessionsStore(fixtures, outPath, sessionDataDir) {
  execFileSync(process.execPath, ['--import', 'tsx', path.join(demoDir, 'seed-sessions.ts')], {
    cwd: coachOsDir,
    env: {
      ...process.env,
      COACH_OS_SESSION_DATA_DIR: sessionDataDir,
      DEMO_TWO_DAYS_AGO: fixtures.twoDaysAgo,
      DEMO_TOMORROW: fixtures.tomorrow,
      DEMO_NOW_SEC: String(fixtures.nowSec),
      DEMO_COACH_NAME: DEMO_COACH.displayName,
      DEMO_PUB_PAYLOAD_OUT: outPath,
    },
    stdio: 'inherit',
  });
  return JSON.parse(readFileSync(outPath, 'utf8'));
}

export async function runDemoSeed() {
  const fixtures = buildDemoFixtures();
  const stageDir = path.join(rootDir, `.demo-state.staging-${process.pid}-${Date.now()}`);
  const coachDbPath = path.join(stageDir, 'coach.db');
  const sessionDataDir = path.join(stageDir, 'session-data');
  const followUpsDir = path.join(sessionDataDir, 'follow-ups');
  const d1PersistDir = path.join(stageDir, 'wrangler-state');

  const sqlDir = mkdtempSync(path.join(tmpdir(), 'coach-os-demo-sql-'));
  try {
    mkdirSync(stageDir, { recursive: true });
    mkdirSync(d1PersistDir, { recursive: true });

    seedCoachOsSqlite(fixtures, { coachDbPath, sessionDataDir, followUpsDir });

    const pubPayloadPath = path.join(sqlDir, 'session-pub-payload.json');
    const sessionPubPayload = seedSessionsStore(fixtures, pubPayloadPath, sessionDataDir);
    const seedFile = path.join(sqlDir, 'seed.sql');
    writeFileSync(seedFile, buildDemoD1SeedSql(fixtures, sessionPubPayload), 'utf8');

    const wranglerEnv = { ...process.env, CI: 'true' };
    execFileSync(wranglerBin, ['d1', 'migrations', 'apply', 'coach-os-db', '--local', '--config', wranglerConfig, '--persist-to', d1PersistDir], {
      cwd: rootDir,
      env: wranglerEnv,
      stdio: 'inherit',
    });
    execFileSync(wranglerBin, ['d1', 'execute', 'coach-os-db', '--local', '--config', wranglerConfig, '--persist-to', d1PersistDir, '--file', seedFile, '--yes'], {
      cwd: rootDir,
      env: wranglerEnv,
      stdio: 'inherit',
    });

    writeFileSync(
      path.join(stageDir, 'ready.json'),
      JSON.stringify({ version: 1, mediaOrigin, seededAt: new Date().toISOString() }, null, 2),
    );
    rmSync(demoStateDir, { recursive: true, force: true });
    renameSync(stageDir, demoStateDir);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(sqlDir, { recursive: true, force: true });
  }

  console.log('✅ Demo D1 database, Coach OS SQLite, and SessionStore seeded cleanly in .demo-state/.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runDemoSeed();
}
