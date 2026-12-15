import { eq } from 'drizzle-orm';
import { db } from '../db';
import { exercises, exerciseAliases, exerciseAnatomyDemos, exerciseIdentities, exerciseMedia, exerciseMediaDetails, mediaActionRecords, mediaAssets, mediaCaptionTracks, mediaMigrationEvidence, mediaUploadReservations, exerciseTags, exerciseModalities, exerciseGuides, tags, modalities, history, clientExercises, clientNotes, clientResources, clientActivity, feedback, intakeSubmissions, clients, publishedClientPlans, workoutChecks, loggedSets, clientRuns } from '../db/schema';
import { resolvePrescriptionExerciseId } from './prescriptionIdentity';
import { materializePrescribedHistory } from './prescribedHistory';
import { productionD1 } from './productionD1';

/** Runs one read-only SQL statement against production D1 and returns its result rows. */
export type RemoteRows = (sql: string) => any[];

export interface IngestHooks {
    /** Runs inside the replacement transaction, after every row is written and before it commits. */
    beforeCommit?: () => void | Promise<void>;
}

/**
 * Columns the replacement reads without a fallback, for tables fetched with
 * `SELECT *`. Explicit column lists are validated from the SQL itself.
 */
const REQUIRED_COLUMNS: Record<string, string[]> = {
    clients: ['email', 'name', 'created_at', 'updated_at'],
    exercises: ['id', 'name', 'is_active'],
    client_exercises: ['client_email', 'exercise_id'],
    client_notes: ['id', 'client_email', 'note_type', 'content', 'created_at'],
    client_resources: ['id', 'client_email', 'title', 'type', 'url', 'description', 'created_at', 'stable_id'],
    client_activity: ['id', 'client_email', 'path', 'created_at'],
    client_plans: ['email', 'data'],
    feedback: ['id', 'user_email', 'message', 'created_at'],
    intake_submissions: ['id', 'token', 'name', 'email', 'data', 'created_at'],
    workout_checks: ['client_email', 'workout_date', 'occurrence_key', 'round', 'side', 'checked', 'exercise_name', 'changed_at'],
    logged_sets: ['client_email', 'workout_date', 'occurrence_key', 'round', 'side', 'weight_lb', 'reps', 'hold_seconds', 'exercise_stable_id', 'exercise_name', 'changed_at'],
    client_runs: ['id', 'client_email', 'run_date', 'distance_meters', 'duration_seconds', 'source', 'created_at', 'updated_at'],
};

/**
 * Production D1 through Wrangler. Throws on a failed command or any response
 * that is not a successful result set. The ingest reads through Wrangler only,
 * synchronously, whatever `productionD1` would pick for other SQL.
 */
export function wranglerRows(sql: string): any[] {
    return parseWranglerRows(productionD1.wranglerCommand(sql), sql);
}

export function parseWranglerRows(output: string, sql: string): any[] {
    let parsed: any;
    try {
        parsed = JSON.parse(output);
    } catch (error) {
        throw new Error(`Production returned unparseable JSON for "${sql}": ${(error as Error).message}`);
    }
    const first = Array.isArray(parsed) ? parsed[0] : undefined;
    if (!first || first.success === false || !Array.isArray(first.results)) {
        const reason = first?.error ?? parsed?.error;
        throw new Error(`Production returned no result set for "${sql}"${reason ? `: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}` : ''}`);
    }
    const table = sql.match(/\bFROM\s+(\w+)/i)?.[1] ?? '';
    const selected = sql.match(/^\s*SELECT\s+([\s\S]+?)\s+FROM\b/i)?.[1];
    const required = selected && selected.trim() !== '*'
        ? selected.split(',').map((column) => {
            const trimmed = column.trim();
            const aliased = trimmed.match(/\bAS\s+(\w+)\s*$/i)?.[1];
            if (aliased) return aliased;
            const qualified = trimmed.match(/(\w+)\s*$/)?.[1];
            return qualified ?? trimmed;
        })
        : REQUIRED_COLUMNS[table] ?? [];
    for (const [index, row] of first.results.entries()) {
        if (row === null || typeof row !== 'object') throw new Error(`Production row ${index} of ${table} is not an object`);
        const missing = required.filter((column) => !(column in row));
        if (missing.length > 0) throw new Error(`Production ${table} is missing column(s) ${missing.join(', ')}`);
    }
    return first.results;
}

type Snapshot = ReturnType<typeof fetchProductionSnapshot>;

/**
 * Replaces the local production mirror with a fresh copy of D1.
 *
 * Every production table is fetched, parsed, and validated before the first
 * local write. The local mirror tables are then cleared and refilled inside one
 * IMMEDIATE transaction, checked for foreign-key integrity, and committed
 * together. Any failure leaves the previous mirror exactly as it was, and
 * readers on other connections see either the old or the new complete mirror.
 * Local-only tables (drafts, work state, recovery receipts) are never touched.
 */
export async function ingestFromProduction(remote: RemoteRows = wranglerRows, hooks: IngestHooks = {}) {
    const snapshot = fetchProductionSnapshot(remote);
    console.log('🧹 Replacing local library, history and assignments...');
    await replaceLocalMirror(snapshot, hooks);
    return {
        clients: snapshot.prodClients.length,
        exercises: snapshot.prodExercises.length,
        plans: snapshot.plans.length,
        feedback: snapshot.prodFeedback.length + snapshot.prodFeedbackMessages.length,
        workoutChecks: snapshot.prodWorkoutChecks.length,
        loggedSets: snapshot.prodLoggedSets.length,
        clientRuns: snapshot.prodClientRuns.length,
    };
}

export function fetchProductionSnapshot(remote: RemoteRows) {
    console.log('👥 Fetching Client Registry...');
    const prodClients = remote('SELECT * FROM clients ORDER BY display_order, name');
    console.log(`   Found ${prodClients.length} clients in Production.`);

    console.log('📚 Fetching Exercise Library...');
    const prodExercises = remote('SELECT * FROM exercises');
    console.log(`   Found ${prodExercises.length} exercises in Production.`);
    const library = {
        identities: remote('SELECT exercise_id, stable_id FROM exercise_identities'),
        aliases: remote('SELECT exercise_id, alias, normalized_alias FROM exercise_aliases'),
        tags: remote('SELECT id, stable_id, name, normalized_name, governance_status FROM tags'),
        modalities: remote('SELECT id, stable_id, name, normalized_name, governance_status FROM modalities'),
        exerciseTags: remote('SELECT exercise_id, tag_id, display_order FROM exercise_tags'),
        exerciseModalities: remote('SELECT exercise_id, modality_id, display_order FROM exercise_modalities'),
        exerciseGuides: remote('SELECT exercise_id, guide_slug, display_order, created_at FROM exercise_guides'),
        exerciseAnatomyDemos: fetchExerciseAnatomyDemos(remote),
        mediaAssets: remote('SELECT id, stable_id, provider, provider_asset_id, media_type, management_status, access_policy, lifecycle_status, title, description, source_note, original_filename, content_type, width, height, duration_seconds, size_bytes, provider_created_at, provider_modified_at, provider_status, contains_spoken_instruction, provider_metadata_json, content_fingerprint, catalogue_version, adoption_review_status, ever_published_at, created_at, updated_at, media_role, recorded_with, agent_notes, agent_notes_origin, superseded_by_media_asset_id FROM media_assets'),
        captionTracks: remote('SELECT media_asset_id, language, label, origin, status, updated_at FROM media_caption_tracks'),
        uploadReservations: remote('SELECT id, intended_media_asset_stable_id, provider, provider_asset_id, status, command_key, original_filename, expected_content_type, expected_size_bytes, expected_duration_seconds, title, description, source_note, remote_source_url, content_fingerprint, permission_confirmed, upload_url_expires_at, abandon_after, provider_metadata_json, error_json, created_at, updated_at FROM media_upload_reservations'),
        actionRecords: remote('SELECT id, command_key, media_asset_stable_id, action_type, actor_identity, status, before_json, after_json, error_json, created_at, completed_at FROM media_action_records'),
        exerciseMedia: remote('SELECT id, exercise_id, url, media_type, is_primary, display_order, created_at FROM exercise_media'),
        mediaDetails: remote('SELECT exercise_media_id, stable_id, media_asset_id, caption, accessibility_description, thumbnail_media_asset_id, thumbnail_time_seconds, created_at, updated_at FROM exercise_media_details'),
        migrationEvidence: remote('SELECT id, exercise_id, media_asset_id, original_url, provider, provider_asset_id, migrated_at FROM media_migration_evidence'),
    };

    console.log('🔖 Fetching Manual Library Assignments...');
    const prodAssignments = remote('SELECT * FROM client_exercises');
    console.log(`   Found ${prodAssignments.length} manual assignments in Production.`);

    console.log('📝 Fetching Client Notes...');
    const prodNotes = remote('SELECT * FROM client_notes');
    console.log(`   Found ${prodNotes.length} notes in Production.`);

    console.log('🔗 Fetching Client Resources...');
    const prodResources = remote('SELECT * FROM client_resources');
    console.log(`   Found ${prodResources.length} resources in Production.`);

    console.log('📊 Fetching Client Activity...');
    const prodActivity = remote('SELECT * FROM client_activity');
    console.log(`   Found ${prodActivity.length} activity logs in Production.`);

    console.log('📦 Fetching Client Plans...');
    // Parse now so a malformed plan fails before any local table is touched.
    const plans = remote('SELECT * FROM client_plans').map((planRow) => {
        const data = JSON.parse(planRow.data);
        return { email: planRow.email as string, data: planRow.data as string, updatedAt: (planRow.updated_at ?? null) as number | null, trainingPlan: (data?.trainingPlan || []) as any[] };
    });
    console.log(`   Found ${plans.length} client plans in Production.`);

    console.log('💬 Fetching Client Feedback...');
    const prodFeedback = remote('SELECT * FROM feedback');
    // Mirrors the SQL filter defensively for synthetic remote stubs that return raw table rows.
    const prodFeedbackMessages = fetchWorkoutFeedbackMessages(remote).filter((msg: any) => {
        if (msg.id && String(msg.id).startsWith('feedback:')) return false;
        return typeof msg.message === 'string' && msg.message.trim().length > 0 && Boolean(msg.workout_date);
    });
    console.log(`   Found ${prodFeedback.length} legacy feedback entries and ${prodFeedbackMessages.length} workout message(s) in Production.`);

    console.log('📋 Fetching Intake Submissions...');
    const prodIntakes = remote('SELECT * FROM intake_submissions');
    console.log(`   Found ${prodIntakes.length} intake submission(s) in Production.`);

    console.log('✅ Fetching Completion Marks...');
    const prodWorkoutChecks = fetchWorkoutChecks(remote);
    console.log(`   Found ${prodWorkoutChecks.length} completion mark(s) in Production.`);

    console.log('🔢 Fetching Logged Sets...');
    const prodLoggedSets = fetchLoggedSets(remote);
    console.log(`   Found ${prodLoggedSets.length} logged set(s) in Production.`);

    console.log('🏃 Fetching Logged Runs...');
    const prodClientRuns = fetchClientRuns(remote);
    console.log(`   Found ${prodClientRuns.length} logged run(s) in Production.`);

    return { prodClients, prodExercises, library, prodAssignments, prodNotes, prodResources, prodActivity, plans, prodFeedback, prodFeedbackMessages, prodIntakes, prodWorkoutChecks, prodLoggedSets, prodClientRuns };
}

/**
 * Messages-backed post-workout feedback (#489). Post-workout feedback lands in
 * `client_messages` under a workout-level conversation (`occurrence_id IS NULL`
 * and `exercise_name IS NULL`) with `send_intent.workoutDate` matching the
 * workout date and no exercise/video/image intent. Filtering to those rows
 * keeps Coach OS Build's dated feedback badge/panel current without counting
 * ordinary replies, exercise questions, video captions, or imported legacy rows (`feedback:<id>`).
 */
export function fetchWorkoutFeedbackMessages(remote: RemoteRows): any[] {
    try {
        return remote(`SELECT m.id, c.client_email AS user_email, m.body AS message, c.workout_date, c.exercise_name, CAST(m.created_at / 1000 AS INTEGER) AS created_at
            FROM client_messages m
            JOIN client_conversations c ON c.id = m.conversation_id
            WHERE m.sender = 'client'
              AND c.workout_date IS NOT NULL
              AND c.occurrence_id IS NULL
              AND c.exercise_name IS NULL
              AND TRIM(m.body) != ''
              AND m.id NOT LIKE 'feedback:%'
              AND json_valid(m.send_intent)
              AND json_extract(m.send_intent, '$.workoutDate') = c.workout_date
              AND json_extract(m.send_intent, '$.occurrenceId') IS NULL
              AND json_extract(m.send_intent, '$.video') IS NULL
              AND json_extract(m.send_intent, '$.images') IS NULL`);
    } catch (error) {
        if (/no such table:\s*(client_messages|client_conversations)\b/i.test(error instanceof Error ? error.message : String(error))) {
            console.log('   Production has no client_messages table yet; mirroring legacy feedback only.');
            return [];
        }
        throw error;
    }
}

/**
 * Completion Marks (#312). Production gains `workout_checks` through D1
 * migration 0024, applied before this Coach OS ships; until it exists there
 * are no marks to mirror, so "no such table: workout_checks" reads as zero
 * rows instead of failing the whole sync. Any other failure still aborts the
 * pull and keeps the last known good mirror.
 */
export function fetchWorkoutChecks(remote: RemoteRows): any[] {
    try {
        return remote('SELECT * FROM workout_checks');
    } catch (error) {
        if (/no such table:\s*workout_checks\b/i.test(error instanceof Error ? error.message : String(error))) {
            console.log('   Production has no workout_checks table yet (migration 0024 not applied); mirroring none.');
            return [];
        }
        throw error;
    }
}

/**
 * Logged Sets (#330). Production gains `logged_sets` through D1 migration
 * 0025, applied before the code that writes it ships; until it exists there is
 * nothing to mirror, so "no such table: logged_sets" reads as zero rows. Any
 * other failure still aborts the pull and keeps the last known good mirror.
 */
export function fetchLoggedSets(remote: RemoteRows): any[] {
    try {
        return remote('SELECT * FROM logged_sets');
    } catch (error) {
        if (/no such table:\s*logged_sets\b/i.test(error instanceof Error ? error.message : String(error))) {
            console.log('   Production has no logged_sets table yet (migration 0025 not applied); mirroring none.');
            return [];
        }
        throw error;
    }
}

/**
 * 3D Anatomy Demos (#632). Production gains `exercise_anatomy_demos` through
 * D1 migration 0002 (or companion migration); until it exists there are no
 * anatomy rows to mirror, so "no such table: exercise_anatomy_demos" reads as
 * zero rows instead of failing the sync.
 */
export function fetchExerciseAnatomyDemos(remote: RemoteRows): any[] {
    try {
        return remote('SELECT exercise_id, motion_id, camera_preset, default_phase, playback_config_json, poster_media_asset_id, created_at, updated_at FROM exercise_anatomy_demos');
    } catch (error) {
        if (/no such table:\s*exercise_anatomy_demos\b/i.test(error instanceof Error ? error.message : String(error))) {
            console.log('   Production has no exercise_anatomy_demos table yet; mirroring none.');
            return [];
        }
        throw error;
    }
}

/**
 * Logged Runs (#570, ADR 0054). Production gains `client_runs` through D1
 * migration 0040; until it exists there is nothing to mirror, so
 * "no such table: client_runs" reads as zero rows.
 */
export function fetchClientRuns(remote: RemoteRows): any[] {
    try {
        return remote('SELECT * FROM client_runs');
    } catch (error) {
        if (/no such table:\s*client_runs\b/i.test(error instanceof Error ? error.message : String(error))) {
            console.log('   Production has no client_runs table yet (migration 0040 not applied); mirroring none.');
            return [];
        }
        throw error;
    }
}

async function replaceLocalMirror(snapshot: Snapshot, hooks: IngestHooks) {
    // Drizzle's better-sqlite3 queries run synchronously on this one connection,
    // so an explicit transaction spans the awaited writes and the exercise
    // lookups history resolution makes against the freshly inserted library.
    db.$client.exec('BEGIN IMMEDIATE');
    try {
        // Only violations the refresh introduces block it; a pre-existing dangling
        // local row must not wedge every future pull.
        const existingViolations = new Set(foreignKeyViolations());
        await writeLocalMirror(snapshot);
        // Foreign keys are enforced per statement; this also catches anything left
        // dangling relative to local-only tables, so a broken mirror never publishes.
        const violations = foreignKeyViolations().filter((violation) => !existingViolations.has(violation));
        if (violations.length > 0) throw new Error(`Replacement would leave ${violations.length} foreign key violation(s)`);
        await hooks.beforeCommit?.();
        db.$client.exec('COMMIT');
    } catch (error) {
        if (db.$client.inTransaction) db.$client.exec('ROLLBACK');
        throw error;
    }
}

function foreignKeyViolations() {
    return (db.$client.pragma('foreign_key_check') as unknown[]).map((violation) => JSON.stringify(violation));
}

async function writeLocalMirror({ prodClients, prodExercises, library, prodAssignments, prodNotes, prodResources, prodActivity, plans, prodFeedback, prodFeedbackMessages, prodIntakes, prodWorkoutChecks, prodLoggedSets, prodClientRuns }: Snapshot) {
    // Clear dependent tables first: exercise IDs are realigned with production,
    // which would fail while local rows still reference the old IDs.
    await db.delete(history);
    await db.delete(clientExercises);
    await db.delete(mediaActionRecords);
    await db.delete(mediaUploadReservations);
    await db.delete(mediaCaptionTracks);
    await db.delete(mediaMigrationEvidence);
    await db.delete(exerciseMediaDetails);
    await db.delete(exerciseMedia);
    await db.delete(exerciseAnatomyDemos);
    await db.delete(mediaAssets);
    await db.delete(exerciseTags);
    await db.delete(exerciseModalities);
    await db.delete(exerciseGuides);
    await db.delete(tags);
    await db.delete(modalities);
    await db.delete(exerciseAliases);
    await db.delete(exerciseIdentities);
    await db.delete(exercises);
    await db.delete(clientNotes);
    await db.delete(clientResources);
    await db.delete(clientActivity);
    await db.delete(feedback);
    await db.delete(workoutChecks);
    await db.delete(loggedSets);
    await db.delete(clientRuns);
    await db.delete(publishedClientPlans);
    await db.delete(intakeSubmissions);
    await db.delete(clients);

    for (const client of prodClients) {
        await db.insert(clients).values({
            email: client.email,
            name: client.name,
            phone: client.phone || null,
            joinedOn: client.joined_on || null,
            status: client.status || 'active',
            displayOrder: client.display_order || 0,
            summary: client.summary || null,
            createdAt: client.created_at,
            updatedAt: client.updated_at,
        }).onConflictDoNothing();
    }

    for (const ex of prodExercises) {
        await db.insert(exercises)
            .values({
                id: ex.id,
                name: ex.name,
                tags: '[]',
                modality: null,
                default_demo_url: null,
                isActive: ex.is_active === 1
            });
    }

    for (const identity of library.identities) await db.insert(exerciseIdentities).values({ exerciseId: identity.exercise_id, stableId: identity.stable_id });
    for (const alias of library.aliases) await db.insert(exerciseAliases).values({ exerciseId: alias.exercise_id, alias: alias.alias, normalizedAlias: alias.normalized_alias });
    for (const row of library.tags) await db.insert(tags).values({ id: row.id, stableId: row.stable_id, name: row.name, normalizedName: row.normalized_name, governanceStatus: row.governance_status });
    for (const row of library.modalities) await db.insert(modalities).values({ id: row.id, stableId: row.stable_id, name: row.name, normalizedName: row.normalized_name, governanceStatus: row.governance_status });
    for (const row of library.exerciseTags) await db.insert(exerciseTags).values({ exerciseId: row.exercise_id, tagId: row.tag_id, displayOrder: row.display_order });
    for (const row of library.exerciseModalities) await db.insert(exerciseModalities).values({ exerciseId: row.exercise_id, modalityId: row.modality_id, displayOrder: row.display_order });
    for (const row of library.exerciseGuides) await db.insert(exerciseGuides).values({ exerciseId: row.exercise_id, guideSlug: row.guide_slug, displayOrder: row.display_order, createdAt: row.created_at });
    // Rows arrive in no particular order and better-sqlite3 enforces foreign keys, so the
    // self-referencing supersession link is written in a second pass, after every row exists.
    for (const row of library.mediaAssets) await db.insert(mediaAssets).values({ id: row.id, stableId: row.stable_id, provider: row.provider, providerAssetId: row.provider_asset_id, mediaType: row.media_type, managementStatus: row.management_status, accessPolicy: row.access_policy, lifecycleStatus: row.lifecycle_status, title: row.title, description: row.description, sourceNote: row.source_note, originalFilename: row.original_filename, contentType: row.content_type, width: row.width, height: row.height, durationSeconds: row.duration_seconds, sizeBytes: row.size_bytes, providerCreatedAt: row.provider_created_at, providerModifiedAt: row.provider_modified_at, providerStatus: row.provider_status, containsSpokenInstruction: row.contains_spoken_instruction === 1, providerMetadataJson: row.provider_metadata_json, contentFingerprint: row.content_fingerprint, catalogueVersion: row.catalogue_version, adoptionReviewStatus: row.adoption_review_status, everPublishedAt: row.ever_published_at, createdAt: row.created_at, updatedAt: row.updated_at, mediaRole: row.media_role, recordedWith: row.recorded_with, agentNotes: row.agent_notes, agentNotesOrigin: row.agent_notes_origin, supersededByMediaAssetId: null });
    for (const row of library.mediaAssets) if (row.superseded_by_media_asset_id != null) await db.update(mediaAssets).set({ supersededByMediaAssetId: row.superseded_by_media_asset_id }).where(eq(mediaAssets.id, row.id));
    for (const row of library.captionTracks) await db.insert(mediaCaptionTracks).values({ mediaAssetId: row.media_asset_id, language: row.language, label: row.label, origin: row.origin, status: row.status, updatedAt: row.updated_at });
    for (const row of library.uploadReservations) await db.insert(mediaUploadReservations).values({ id: row.id, intendedMediaAssetStableId: row.intended_media_asset_stable_id, provider: row.provider, providerAssetId: row.provider_asset_id, status: row.status, commandKey: row.command_key, originalFilename: row.original_filename, expectedContentType: row.expected_content_type, expectedSizeBytes: row.expected_size_bytes, expectedDurationSeconds: row.expected_duration_seconds, title: row.title, description: row.description, sourceNote: row.source_note, remoteSourceUrl: row.remote_source_url, contentFingerprint: row.content_fingerprint, permissionConfirmed: row.permission_confirmed === 1, uploadUrlExpiresAt: row.upload_url_expires_at, abandonAfter: row.abandon_after, providerMetadataJson: row.provider_metadata_json, errorJson: row.error_json, createdAt: row.created_at, updatedAt: row.updated_at });
    for (const row of library.actionRecords) await db.insert(mediaActionRecords).values({ id: row.id, commandKey: row.command_key, mediaAssetStableId: row.media_asset_stable_id, actionType: row.action_type, actorIdentity: row.actor_identity, status: row.status, beforeJson: row.before_json, afterJson: row.after_json, errorJson: row.error_json, createdAt: row.created_at, completedAt: row.completed_at });
    for (const row of library.exerciseMedia) await db.insert(exerciseMedia).values({ id: row.id, exerciseId: row.exercise_id, url: row.url, mediaType: row.media_type, isPrimary: row.is_primary === 1, displayOrder: row.display_order, createdAt: row.created_at });
    for (const row of library.mediaDetails) await db.insert(exerciseMediaDetails).values({ exerciseMediaId: row.exercise_media_id, stableId: row.stable_id, mediaAssetId: row.media_asset_id, caption: row.caption, accessibilityDescription: row.accessibility_description, thumbnailMediaAssetId: row.thumbnail_media_asset_id, thumbnailTimeSeconds: row.thumbnail_time_seconds, createdAt: row.created_at, updatedAt: row.updated_at }).onConflictDoUpdate({ target: exerciseMediaDetails.exerciseMediaId, set: { stableId: row.stable_id, mediaAssetId: row.media_asset_id, caption: row.caption, accessibilityDescription: row.accessibility_description, thumbnailMediaAssetId: row.thumbnail_media_asset_id, thumbnailTimeSeconds: row.thumbnail_time_seconds, updatedAt: row.updated_at } });
    for (const row of library.exerciseAnatomyDemos) await db.insert(exerciseAnatomyDemos).values({ exerciseId: row.exercise_id, motionId: row.motion_id, cameraPreset: row.camera_preset ?? null, defaultPhase: row.default_phase ?? null, playbackConfigJson: row.playback_config_json ?? '{}', posterMediaAssetId: row.poster_media_asset_id ?? null, createdAt: row.created_at ?? null, updatedAt: row.updated_at ?? null });
    for (const row of library.migrationEvidence) await db.insert(mediaMigrationEvidence).values({ id: row.id, exerciseId: row.exercise_id, mediaAssetId: row.media_asset_id, originalUrl: row.original_url, provider: row.provider, providerAssetId: row.provider_asset_id, migratedAt: row.migrated_at });

    for (const assign of prodAssignments) {
        await db.insert(clientExercises).values({
            clientEmail: assign.client_email,
            exerciseId: assign.exercise_id,
        }).onConflictDoNothing();
    }

    for (const note of prodNotes) {
        await db.insert(clientNotes).values({
            id: note.id,
            clientEmail: note.client_email,
            noteType: note.note_type,
            content: note.content,
            createdAt: note.created_at
        }).onConflictDoNothing();
    }

    for (const res of prodResources) {
        await db.insert(clientResources).values({
            id: res.id,
            clientEmail: res.client_email,
            title: res.title,
            type: res.type,
            url: res.url,
            description: res.description,
            createdAt: res.created_at,
            stableId: res.stable_id,
        }).onConflictDoNothing();
    }

    for (const act of prodActivity) {
        await db.insert(clientActivity).values({
            id: act.id,
            clientEmail: act.client_email,
            path: act.path,
            createdAt: act.created_at
        }).onConflictDoNothing();
    }

    for (const { email, data, updatedAt, trainingPlan } of plans) {
        console.log(`  Processing ${email}...`);
        // The plan exactly as published: what the client was shown, never a draft.
        await db.insert(publishedClientPlans).values({ email, data, updatedAt });

        for (const session of trainingPlan) {
            // The same derivation `/api/publish` writes, so a pulled row and a
            // published row are the same history row (#141 §3).
            for (const row of materializePrescribedHistory(session)) {
                const exerciseId = await resolvePrescriptionExerciseId(row.prescription);
                if (exerciseId !== null) {
                    await db.insert(history).values({
                        client_email: email,
                        date: row.date,
                        exercise_id: exerciseId,
                        sets: row.sets,
                        reps: row.reps,
                        load: row.load,
                        notes: row.notes,
                        prescription_occurrence_id: row.prescription_occurrence_id,
                        instruction_markers_json: row.instruction_markers_json,
                    });
                }
            }
        }
    }

    for (const fb of prodFeedback) {
        await db.insert(feedback).values({
            id: fb.id,
            clientEmail: fb.user_email,
            message: fb.message,
            workoutDate: fb.workout_date || null,
            exerciseName: fb.exercise_name || null,
            createdAt: fb.created_at,
        }).onConflictDoNothing();
    }

    for (const msg of prodFeedbackMessages) {
        await db.insert(feedback).values({
            clientEmail: msg.user_email,
            message: msg.message.trim(),
            workoutDate: msg.workout_date,
            exerciseName: msg.exercise_name || null,
            createdAt: msg.created_at ?? null,
        });
    }

    for (const mark of prodWorkoutChecks) {
        await db.insert(workoutChecks).values({
            clientEmail: String(mark.client_email).toLowerCase(),
            workoutDate: mark.workout_date,
            occurrenceKey: mark.occurrence_key,
            round: mark.round,
            side: mark.side ?? '',
            checked: mark.checked ? 1 : 0,
            exerciseName: mark.exercise_name,
            changedAt: mark.changed_at,
        });
    }

    for (const set of prodLoggedSets) {
        await db.insert(loggedSets).values({
            clientEmail: String(set.client_email).toLowerCase(),
            workoutDate: set.workout_date,
            occurrenceKey: set.occurrence_key,
            round: set.round,
            side: set.side ?? '',
            weightLb: set.weight_lb ?? null,
            reps: set.reps ?? null,
            holdSeconds: set.hold_seconds ?? null,
            // Absent until production has the level / rpm migrations.
            level: set.level ?? null,
            rpm: set.rpm ?? null,
            exerciseStableId: set.exercise_stable_id ?? null,
            exerciseName: set.exercise_name,
            changedAt: set.changed_at,
        });
    }

    for (const run of prodClientRuns) {
        await db.insert(clientRuns).values({
            id: String(run.id),
            clientEmail: String(run.client_email).toLowerCase(),
            runDate: String(run.run_date),
            distanceMeters: Number(run.distance_meters),
            durationSeconds: Number(run.duration_seconds),
            avgHr: run.avg_hr ?? null,
            maxHr: run.max_hr ?? null,
            avgCadence: run.avg_cadence ?? null,
            title: run.title ?? null,
            clientNote: run.client_note ?? null,
            source: run.source === 'garmin' ? 'garmin' : 'manual',
            sourceUrl: run.source_url ?? null,
            externalId: run.external_id ?? null,
            createdAt: Number(run.created_at ?? Math.floor(Date.now() / 1000)),
            updatedAt: Number(run.updated_at ?? Math.floor(Date.now() / 1000)),
        });
    }

    for (const intake of prodIntakes) {
        await db.insert(intakeSubmissions).values({
            id: intake.id,
            token: intake.token,
            name: intake.name,
            email: intake.email,
            phone: intake.phone || null,
            data: intake.data,
            pricingAck: intake.pricing_ack === 1,
            status: intake.status || 'new',
            createdAt: intake.created_at,
        }).onConflictDoNothing();
    }
}
