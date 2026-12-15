import { check, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const exercises = sqliteTable('exercises', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  tags: text('tags').default('[]'), // JSON array of tags
  modality: text('modality'), // e.g., "Barbell", "Dumbbell"
  default_demo_url: text('default_demo_url'),
  isActive: integer('is_active', { mode: 'boolean' }).default(true),
});

export const exerciseIdentities = sqliteTable('exercise_identities', {
  exerciseId: integer('exercise_id').primaryKey().references(() => exercises.id),
  stableId: text('stable_id').notNull().unique(),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
});

export const exerciseAliases = sqliteTable('exercise_aliases', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  exerciseId: integer('exercise_id').notNull().references(() => exercises.id),
  alias: text('alias').notNull(),
  normalizedAlias: text('normalized_alias').notNull().unique(),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
}, (table) => [
  uniqueIndex('exercise_aliases_exercise_alias_unique').on(table.exerciseId, table.alias),
]);

export const exerciseMedia = sqliteTable('exercise_media', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  exerciseId: integer('exercise_id').notNull().references(() => exercises.id),
  url: text('url').notNull(),
  mediaType: text('media_type').notNull().default('external'),
  isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(false),
  displayOrder: integer('display_order').notNull().default(0),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
}, (table) => [
  uniqueIndex('exercise_media_exercise_url_unique').on(table.exerciseId, table.url),
]);

export const mediaAssets = sqliteTable('media_assets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  stableId: text('stable_id').notNull().unique(),
  provider: text('provider').notNull(),
  providerAssetId: text('provider_asset_id').notNull(),
  mediaType: text('media_type').notNull(),
  managementStatus: text('management_status').notNull().default('discovered'),
  accessPolicy: text('access_policy').notNull().default('private'),
  lifecycleStatus: text('lifecycle_status').notNull().default('active'),
  title: text('title'),
  description: text('description'),
  sourceNote: text('source_note'),
  originalFilename: text('original_filename'),
  contentType: text('content_type'),
  width: integer('width'),
  height: integer('height'),
  durationSeconds: real('duration_seconds'),
  sizeBytes: integer('size_bytes'),
  providerCreatedAt: text('provider_created_at'),
  providerModifiedAt: text('provider_modified_at'),
  providerStatus: text('provider_status'),
  containsSpokenInstruction: integer('contains_spoken_instruction', { mode: 'boolean' }).notNull().default(false),
  providerMetadataJson: text('provider_metadata_json').notNull().default('{}'),
  contentFingerprint: text('content_fingerprint'),
  catalogueVersion: integer('catalogue_version').notNull().default(1),
  adoptionReviewStatus: text('adoption_review_status').notNull().default('pending'),
  everPublishedAt: integer('ever_published_at'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
  mediaRole: text('media_role'),
  recordedWith: text('recorded_with'),
  agentNotes: text('agent_notes'),
  agentNotesOrigin: text('agent_notes_origin'),
  supersededByMediaAssetId: integer('superseded_by_media_asset_id').references((): AnySQLiteColumn => mediaAssets.id, { onDelete: 'set null' }),
}, (table) => [
  uniqueIndex('media_assets_provider_asset_unique').on(table.provider, table.providerAssetId),
  check('media_assets_managed_title', sql`${table.managementStatus} != 'managed' OR nullif(trim(${table.title}), '') IS NOT NULL`),
]);

export const mediaMigrationEvidence = sqliteTable('media_migration_evidence', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  exerciseId: integer('exercise_id').notNull().references(() => exercises.id, { onDelete: 'cascade' }),
  mediaAssetId: integer('media_asset_id').notNull().references(() => mediaAssets.id),
  originalUrl: text('original_url').notNull(),
  provider: text('provider').notNull(),
  providerAssetId: text('provider_asset_id').notNull(),
  migratedAt: integer('migrated_at').notNull().default(sql`(unixepoch())`),
}, (table) => [uniqueIndex('media_migration_evidence_exercise_url_unique').on(table.exerciseId, table.originalUrl)]);

export const mediaCaptionTracks = sqliteTable('media_caption_tracks', {
  mediaAssetId: integer('media_asset_id').notNull().references(() => mediaAssets.id, { onDelete: 'cascade' }),
  language: text('language').notNull(),
  label: text('label').notNull(),
  origin: text('origin').notNull(),
  status: text('status').notNull(),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
}, (table) => [
  primaryKey({ columns: [table.mediaAssetId, table.language] }),
]);

export const exerciseMediaDetails = sqliteTable('exercise_media_details', {
  exerciseMediaId: integer('exercise_media_id').primaryKey().references(() => exerciseMedia.id),
  stableId: text('stable_id').notNull().unique(),
  mediaAssetId: integer('media_asset_id').references(() => mediaAssets.id),
  caption: text('caption'),
  accessibilityDescription: text('accessibility_description'),
  thumbnailMediaAssetId: integer('thumbnail_media_asset_id').references(() => mediaAssets.id),
  thumbnailTimeSeconds: real('thumbnail_time_seconds'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
});

export const mediaUploadReservations = sqliteTable('media_upload_reservations', {
  id: text('id').primaryKey(),
  intendedMediaAssetStableId: text('intended_media_asset_stable_id').notNull().unique(),
  provider: text('provider').notNull(),
  providerAssetId: text('provider_asset_id'),
  status: text('status').notNull().default('awaiting-upload'),
  commandKey: text('command_key').notNull().unique(),
  originalFilename: text('original_filename'),
  expectedContentType: text('expected_content_type'),
  expectedSizeBytes: integer('expected_size_bytes'),
  expectedDurationSeconds: real('expected_duration_seconds'),
  title: text('title'),
  description: text('description'),
  sourceNote: text('source_note'),
  remoteSourceUrl: text('remote_source_url'),
  contentFingerprint: text('content_fingerprint'),
  permissionConfirmed: integer('permission_confirmed', { mode: 'boolean' }).notNull().default(false),
  uploadUrlExpiresAt: integer('upload_url_expires_at'),
  abandonAfter: integer('abandon_after').notNull(),
  providerMetadataJson: text('provider_metadata_json').notNull().default('{}'),
  errorJson: text('error_json'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
});

export const mediaActionRecords = sqliteTable('media_action_records', {
  id: text('id').primaryKey(),
  commandKey: text('command_key').notNull().unique(),
  mediaAssetStableId: text('media_asset_stable_id'),
  actionType: text('action_type').notNull(),
  actorIdentity: text('actor_identity').notNull(),
  status: text('status').notNull(),
  beforeJson: text('before_json').notNull().default('{}'),
  afterJson: text('after_json').notNull().default('{}'),
  errorJson: text('error_json'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  completedAt: integer('completed_at'),
});

export const mediaCatalogueCache = sqliteTable('media_catalogue_cache', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  version: text('version').notNull().unique(),
  snapshotJson: text('snapshot_json').notNull(),
  isComplete: integer('is_complete', { mode: 'boolean' }).notNull().default(false),
  continuationToken: text('continuation_token'),
  cachedAt: integer('cached_at').notNull().default(sql`(unixepoch())`),
});

export const tags = sqliteTable('tags', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  stableId: text('stable_id').unique(),
  name: text('name').notNull().unique(),
  normalizedName: text('normalized_name').notNull(),
  governanceStatus: text('governance_status').notNull().default('provisional'),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
});

export const modalities = sqliteTable('modalities', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  stableId: text('stable_id').unique(),
  name: text('name').notNull().unique(),
  normalizedName: text('normalized_name').notNull(),
  governanceStatus: text('governance_status').notNull().default('provisional'),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
});

export const exerciseTags = sqliteTable('exercise_tags', {
  exerciseId: integer('exercise_id').notNull().references(() => exercises.id),
  tagId: integer('tag_id').notNull().references(() => tags.id),
  displayOrder: integer('display_order').notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.exerciseId, table.tagId] }),
]);

export const exerciseModalities = sqliteTable('exercise_modalities', {
  exerciseId: integer('exercise_id').notNull().references(() => exercises.id),
  modalityId: integer('modality_id').notNull().references(() => modalities.id),
  displayOrder: integer('display_order').notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.exerciseId, table.modalityId] }),
]);

// Guide Links (ADR 0041): mirrored from production by sync:pull, written there
// only by a Library Change Set publication. guide_slug names a Guide in the
// code registry (src/lib/dashboardGuides.ts), so it has no foreign key.
export const exerciseGuides = sqliteTable('exercise_guides', {
  exerciseId: integer('exercise_id').notNull().references(() => exercises.id, { onDelete: 'cascade' }),
  guideSlug: text('guide_slug').notNull(),
  displayOrder: integer('display_order').notNull().default(0),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
}, (table) => [
  primaryKey({ columns: [table.exerciseId, table.guideSlug] }),
  index('idx_exercise_guides_slug').on(table.guideSlug),
]);

// 3D Anatomy Demos (#632): mirrored from production by sync:pull, written there
// only by a Library Change Set publication.
export const exerciseAnatomyDemos = sqliteTable('exercise_anatomy_demos', {
  exerciseId: integer('exercise_id').primaryKey().references(() => exercises.id, { onDelete: 'cascade' }),
  motionId: text('motion_id').notNull(),
  cameraPreset: text('camera_preset'),
  defaultPhase: text('default_phase'),
  playbackConfigJson: text('playback_config_json').notNull().default('{}'),
  posterMediaAssetId: integer('poster_media_asset_id').references(() => mediaAssets.id),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').default(sql`(unixepoch())`),
}, (table) => [
  index('idx_exercise_anatomy_demos_motion').on(table.motionId),
  index('idx_exercise_anatomy_demos_poster_asset')
    .on(table.posterMediaAssetId)
    .where(sql`${table.posterMediaAssetId} IS NOT NULL`),
  check('chk_exercise_anatomy_demos_motion', sql`length(trim(${table.motionId})) > 0`),
  check('chk_exercise_anatomy_demos_camera', sql`${table.cameraPreset} IS NULL OR ${table.cameraPreset} IN ('three_quarter', 'front', 'side_right', 'side_left', 'back', 'top')`),
]);

export const libraryResolutions = sqliteTable('library_resolutions', {
  id: text('id').primaryKey(),
  resolutionType: text('resolution_type').notNull(),
  subjectType: text('subject_type').notNull(),
  subjectStableId: text('subject_stable_id').notNull(),
  detailsJson: text('details_json').notNull().default('{}'),
  resolvedBy: text('resolved_by'),
  resolvedAt: integer('resolved_at').default(sql`(unixepoch())`),
});

export const publicationRecords = sqliteTable('publication_records', {
  id: text('id').primaryKey(),
  actorIdentity: text('actor_identity').notNull(),
  baselineVersion: text('baseline_version').notNull(),
  operationsJson: text('operations_json').notNull(),
  beforeJson: text('before_json').notNull(),
  afterJson: text('after_json').notNull(),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
});

export const libraryBaselines = sqliteTable('library_baselines', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  version: text('version').notNull().unique(),
  snapshotJson: text('snapshot_json').notNull(),
  pulledAt: integer('pulled_at').notNull().default(sql`(unixepoch())`),
});

export const libraryChangeFields = sqliteTable('library_change_fields', {
  stableId: text('stable_id').notNull(),
  field: text('field').notNull(),
  baselineValue: text('baseline_value'),
  proposedValue: text('proposed_value'),
  baselineMediaAssetStableId: text('baseline_media_asset_stable_id'),
  proposedMediaAssetStableId: text('proposed_media_asset_stable_id'),
  baselineThumbnailTimeSeconds: real('baseline_thumbnail_time_seconds'),
  proposedThumbnailTimeSeconds: real('proposed_thumbnail_time_seconds'),
  baselineVersion: text('baseline_version').notNull(),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
}, (table) => [
  primaryKey({ columns: [table.stableId, table.field] }),
]);

/** Last published account-wide Instruction Marker Vocabulary snapshots pulled from production. */
export const instructionVocabularyBaselines = sqliteTable('instruction_vocabulary_baselines', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  version: text('version').notNull().unique(),
  snapshotJson: text('snapshot_json').notNull(),
  pulledAt: integer('pulled_at').notNull().default(sql`(unixepoch())`),
});

/** Dedicated Instruction Vocabulary Change Set; never shares Library or Program Draft state. */
export const instructionVocabularyChanges = sqliteTable('instruction_vocabulary_changes', {
  stableId: text('stable_id').primaryKey(),
  action: text('action').notNull(),
  baselineDefinitionJson: text('baseline_definition_json'),
  proposedDefinitionJson: text('proposed_definition_json'),
  survivorStableId: text('survivor_stable_id'),
  baselineVersion: text('baseline_version').notNull(),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
});

export const libraryDraftExercises = sqliteTable('library_draft_exercises', {
  stableId: text('stable_id').primaryKey(),
  canonicalName: text('canonical_name').notNull().default(''),
  primaryDemoUrl: text('primary_demo_url'),
  primaryDemoMediaAssetStableId: text('primary_demo_media_asset_stable_id'),
  primaryDemoThumbnailTimeSeconds: real('primary_demo_thumbnail_time_seconds'),
  mediaJson: text('media_json').notNull().default('[]'),
  anatomyDemoJson: text('anatomy_demo_json'),
  tagStableIds: text('tag_stable_ids').notNull().default('[]'),
  modalityStableIds: text('modality_stable_ids').notNull().default('[]'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
});

export const history = sqliteTable('history', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  client_email: text('client_email').notNull(),
  date: text('date').notNull(), // YYYY-MM-DD
  exercise_id: integer('exercise_id').references(() => exercises.id),
  sets: text('sets'),
  reps: text('reps'),
  load: text('load'),
  notes: text('notes'),
  prescription_occurrence_id: text('prescription_occurrence_id'),
  instruction_markers_json: text('instruction_markers_json'),
});

export const templates = sqliteTable('templates', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  data: text('data').notNull(), // JSON blob of the workout day structure
});

export const clientExercises = sqliteTable('client_exercises', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  clientEmail: text('client_email').notNull(),
  exerciseId: integer('exercise_id').notNull().references(() => exercises.id),
  assignedAt: integer('assigned_at').default(sql`(unixepoch())`),
});

export const clientNotes = sqliteTable('client_notes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  clientEmail: text('client_email').notNull(),
  noteType: text('note_type').notNull(), // 'static' or 'dynamic'
  content: text('content').notNull(),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
});

export const clientActivity = sqliteTable('client_activity', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  clientEmail: text('client_email').notNull(),
  path: text('path').notNull(),
  createdAt: integer('createdAt').default(sql`(unixepoch())`),
});

export const clientResources = sqliteTable('client_resources', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  clientEmail: text('client_email').notNull(),
  title: text('title').notNull(),
  type: text('type').notNull(), // 'video', 'link', 'article', 'equipment'
  url: text('url').notNull(),
  description: text('description'),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
  // Matches the production row on edit and delete (#225); local ids drift from production's.
  stableId: text('stable_id'),
}, (table) => [
  uniqueIndex('client_resources_stable_id').on(table.stableId),
]);

export const feedback = sqliteTable('feedback', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  clientEmail: text('client_email').notNull(),
  message: text('message').notNull(),
  workoutDate: text('workout_date'), // YYYY-MM-DD — links to session date
  exerciseName: text('exercise_name'),
  createdAt: integer('created_at'),
});

// What the client was shown: a read-only copy of production `client_plans`,
// replaced wholesale by every sync:pull. Never a draft (drafts live in
// local_drafts) and never written by Coach OS. Completion Marks (#312) are
// measured against these days, because they are what the client ticked.
export const publishedClientPlans = sqliteTable('published_client_plans', {
  email: text('email').primaryKey(),
  data: text('data').notNull(), // production client_plans.data JSON: { trainingPlan: ProgramDay[], ... }
  updatedAt: integer('updated_at'),
});

// Completion Marks (#312, ADR 0045): what a client ticked on a published
// workout, mirrored from production D1 by sync:pull. One row per exercise,
// round and side, holding the client's latest state; rounds and sides are
// derived from these rows by root src/lib/completionMarks.ts. The date index
// serves Today's every-client week reads (#524 L10); one client's reads use
// the primary key.
export const workoutChecks = sqliteTable('workout_checks', {
  clientEmail: text('client_email').notNull(),
  workoutDate: text('workout_date').notNull(), // YYYY-MM-DD
  occurrenceKey: text('occurrence_key').notNull(),
  round: integer('round').notNull(),
  side: text('side').notNull().default(''), // 'left' | 'right' | ''
  checked: integer('checked').notNull(), // 0 | 1
  exerciseName: text('exercise_name').notNull(),
  changedAt: text('changed_at').notNull(), // ISO
}, (table) => [
  primaryKey({ columns: [table.clientEmail, table.workoutDate, table.occurrenceKey, table.round, table.side] }),
  index('idx_workout_checks_workout_date').on(table.workoutDate),
]);

// Logged Sets (#330, ADR 0046): what a client entered for a set, mirrored from
// production D1 by sync:pull. Same key as a Completion Mark. A row with all
// three numbers empty is a cleared one and counts as not logged.
export const loggedSets = sqliteTable('logged_sets', {
  clientEmail: text('client_email').notNull(),
  workoutDate: text('workout_date').notNull(), // YYYY-MM-DD
  occurrenceKey: text('occurrence_key').notNull(),
  round: integer('round').notNull(),
  side: text('side').notNull().default(''), // 'left' | 'right' | ''
  weightLb: real('weight_lb'),
  reps: integer('reps'),
  holdSeconds: integer('hold_seconds'),
  level: integer('level'),
  rpm: integer('rpm'),
  exerciseStableId: text('exercise_stable_id'),
  exerciseName: text('exercise_name').notNull(),
  changedAt: text('changed_at').notNull(), // ISO
}, (table) => [
  primaryKey({ columns: [table.clientEmail, table.workoutDate, table.occurrenceKey, table.round, table.side] }),
  index('idx_logged_sets_workout_date').on(table.workoutDate),
]);

// Logged Runs (#570, ADR 0054): outside runs mirrored from production D1 by
// sync:pull and updated locally after confirmed writes through /api/client-runs.
export const clientRuns = sqliteTable('client_runs', {
  id: text('id').primaryKey(),
  clientEmail: text('client_email').notNull(),
  runDate: text('run_date').notNull(), // YYYY-MM-DD
  distanceMeters: real('distance_meters').notNull(),
  durationSeconds: integer('duration_seconds').notNull(),
  avgHr: integer('avg_hr'),
  maxHr: integer('max_hr'),
  avgCadence: integer('avg_cadence'),
  title: text('title'),
  clientNote: text('client_note'),
  source: text('source').notNull().default('manual'),
  sourceUrl: text('source_url'),
  externalId: text('external_id'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').notNull().default(sql`(unixepoch())`),
}, (table) => [
  index('idx_client_runs_client_date').on(table.clientEmail, table.runDate),
  index('idx_client_runs_date').on(table.runDate),
  uniqueIndex('idx_client_runs_source_external')
    .on(table.clientEmail, table.source, table.externalId)
    .where(sql`${table.externalId} IS NOT NULL`),
]);

export const intakeSubmissions = sqliteTable('intake_submissions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  token: text('token').notNull(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  phone: text('phone'),
  data: text('data').notNull(),
  pricingAck: integer('pricing_ack', { mode: 'boolean' }).default(false),
  status: text('status').default('new'),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
});

export const intakeFormConfigs = sqliteTable('intake_form_configs', {
  id: text('id').primaryKey(),
  data: text('data').notNull(),
  updatedAt: integer('updated_at').default(sql`(unixepoch())`),
});

export const clients = sqliteTable('clients', {
  email: text('email').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone'),
  joinedOn: text('joined_on'),
  status: text('status').notNull().default('active'),
  displayOrder: integer('display_order').notNull().default(0),
  summary: text('summary'),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
  updatedAt: integer('updated_at').default(sql`(unixepoch())`),
});

// Local-only draft state per client — never wiped by sync
export const localDrafts = sqliteTable('local_drafts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  clientEmail: text('client_email').notNull().unique(),
  weekStart: text('week_start').notNull(), // YYYY-MM-DD of the Monday being edited
  weekPlan: text('week_plan').notNull(), // JSON: DailySession[]
  coachNotes: text('coach_notes'),
  // Legacy (#340): no longer read or written; the column stays so no migration is needed.
  videoUploadUrl: text('video_upload_url'),
  savedAt: integer('saved_at').default(sql`(unixepoch())`),
});

export const libraryPublicationRecovery = sqliteTable('library_publication_recovery', {
  id: integer('id').primaryKey(),
  operationsJson: text('operations_json').notNull(),
  publicationId: text('publication_id'),
  createdAt: integer('created_at').notNull(),
});

export const exerciseWorkState = sqliteTable('exercise_work_state', {
  exerciseStableId: text('exercise_stable_id').primaryKey(),
  status: text('status', { enum: ['clear', 'needs-refilming'] }).notNull(),
  updatedAt: integer('updated_at').notNull(),
});
