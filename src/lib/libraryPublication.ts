import type { D1Database } from '@cloudflare/workers-types';
import { serializeAnatomyDemo, serializeAnatomyPlaybackConfig, type AnatomyDemoSpec } from './anatomyDemo';
import { readLibrarySnapshot, type LibrarySnapshot } from './librarySnapshot';
import { applyVocabularyDecisionToTerms, deserializeVocabularyDecision, type VocabularyDecision } from './libraryVocabularyModel';
import { duplicateEvidenceFingerprint, isLibraryReady } from './libraryQuality';
import { normalizePrescriptionName, unresolvedPrescriptionResolutionId, type PrescriptionResolutionDecision } from './prescriptionResolution';
import { legacyExerciseMediaSnapshot, type ExerciseMediaSnapshot } from './mediaModel';
import type { ExerciseMediaComposition } from './exerciseMediaComposition';
import { isMediaPublicationFenceError, MEDIA_PUBLICATION_UNAVAILABLE_MESSAGE } from './mediaPublicationFence';
import { isGuideLinkSlugList } from './guideLinks';

export type LibraryPublicationOperation =
  | {
      stableId: string;
      field: 'canonicalName';
      baselineValue: string;
      proposedValue: string;
      baselineVersion: string;
    }
  | {
      stableId: string;
      field: 'exerciseMedia';
      baselineValue: ExerciseMediaComposition;
      proposedValue: ExerciseMediaComposition;
      baselineVersion: string;
    }
  | {
      stableId: string;
      field: 'primaryDemo';
      baselineValue: string | null;
      proposedValue: string | null;
      baselineMediaAssetStableId?: string | null;
      proposedMediaAssetStableId?: string | null;
      baselineThumbnailTimeSeconds?: number | null;
      proposedThumbnailTimeSeconds?: number | null;
      baselineVersion: string;
    }
  | {
      stableId: string;
      field: 'tags' | 'modalities';
      baselineValue: string;
      proposedValue: string;
      baselineVersion: string;
    }
  | {
      /** Guide Links: a JSON array of anchorable Guide slugs, in display order (ADR 0041). */
      stableId: string;
      field: 'guides';
      baselineValue: string;
      proposedValue: string;
      baselineVersion: string;
    }
  | {
      /** Dedicated 3D anatomy demo mapping (#632). */
      stableId: string;
      field: 'anatomyDemo';
      baselineValue: AnatomyDemoSpec | null;
      proposedValue: AnatomyDemoSpec | null;
      baselineVersion: string;
    }
  | {
      stableId: string;
      field: 'vocabulary';
      baselineValue: string | null;
      proposedValue: string;
      baselineVersion: string;
    }
  | {
      stableId: string;
      field: 'lifecycle';
      baselineValue: boolean;
      proposedValue: boolean;
      baselineVersion: string;
    }
  | {
      stableId: string;
      field: 'newExercise';
      baselineValue: null;
      proposedValue: { canonicalName: string; primaryDemo: string | null; primaryDemoMediaAssetStableId?: string | null; primaryDemoThumbnailTimeSeconds?: number | null; media?: ExerciseMediaComposition; anatomyDemo?: AnatomyDemoSpec | null; tagStableIds: string[]; modalityStableIds: string[] };
      baselineVersion: string;
    }
  | {
      stableId: string;
      field: 'resolution';
      baselineValue: string | null;
      proposedValue: { action: 'not-duplicates' | 'reverse'; subjectStableId: string; otherStableId: string; evidenceFingerprint: string };
      baselineVersion: string;
    }
  | {
      stableId: string;
      field: 'exerciseMerge';
      baselineValue: string;
      proposedValue: { survivorStableId: string; losingStableId: string; primaryDemoSourceStableId: string };
      baselineVersion: string;
    }
  | {
      stableId: string;
      field: 'prescriptionResolution';
      baselineValue: string;
      proposedValue: PrescriptionResolutionDecision;
      baselineVersion: string;
    };

export class PublicationConflict extends Error {}

export async function publishLibraryChange(
  db: D1Database,
  actorIdentity: string,
  operation: LibraryPublicationOperation,
): Promise<{ publicationId: string; snapshot: LibrarySnapshot }> {
  return publishLibraryChanges(db, actorIdentity, [operation]);
}

export async function publishLibraryChanges(
  db: D1Database,
  actorIdentity: string,
  operations: LibraryPublicationOperation[],
): Promise<{ publicationId: string; snapshot: LibrarySnapshot }> {
  if (operations.length === 0) throw new PublicationConflict('Publication Batch must contain at least one operation');
  // Read the receipt head BEFORE the snapshot. A publication that lands in
  // between makes the head stale, so the batch guard rejects it; reading it
  // afterwards could pair a stale snapshot with a fresh head and accept it.
  const publicationHead = await readPublicationHead(db);
  const snapshot = await readLibrarySnapshot(db);
  const prospectiveVocabulary = operations.filter((operation): operation is Extract<LibraryPublicationOperation, { field: 'vocabulary' }> => operation.field === 'vocabulary').reduce((terms, operation) => applyVocabularyDecisionToTerms(terms, deserializeVocabularyDecision(operation.proposedValue)), snapshot.vocabulary);
  const prospectiveSnapshot = { ...snapshot, vocabulary: prospectiveVocabulary };
  const operationKeys = operations.map((operation) => `${operation.stableId}:${operation.field}`);
  if (new Set(operationKeys).size !== operationKeys.length) throw new PublicationConflict('Publication Batch contains the same Exercise field more than once');
  if (operations.some((operation) => snapshot.version !== operation.baselineVersion)) {
    throw new PublicationConflict('Library Baseline is stale; pull the latest baseline before publishing');
  }
  const prospectiveExercises = prospectiveBatchExercises(prospectiveSnapshot, operations);
  const publicationId = crypto.randomUUID();
  const statements = [];
  const beforeValues = [];
  const afterValues = [];
  const commitGuards: CommitGuard[] = [{
    sql: `COALESCE((SELECT id FROM publication_records ORDER BY rowid DESC LIMIT 1), '') = ?`,
    bindings: [publicationHead],
  }];

  for (const operation of operations) {
    const exercise = snapshot.exercises.find((candidate) => candidate.stableId === operation.stableId);
    if (!['vocabulary', 'newExercise', 'resolution', 'exerciseMerge', 'prescriptionResolution'].includes(operation.field) && !exercise) throw new PublicationConflict('Exercise no longer exists in the Exercise Library');

    const currentValue = operation.field === 'prescriptionResolution'
      ? prescriptionResolutionBaseline(snapshot, operation)
      : operation.field === 'resolution'
      ? resolutionBaseline(snapshot, operation)
      : operation.field === 'exerciseMerge'
        ? mergeBaseline(snapshot, operation)
      : operation.field === 'vocabulary'
      ? vocabularyBaseline(snapshot, operation)
      : operation.field === 'newExercise'
        ? null
        : operation.field === 'canonicalName'
          ? exercise!.canonicalName
          : operation.field === 'exerciseMedia'
            ? exercise!.media
          : operation.field === 'primaryDemo'
            ? exercise!.primaryDemo?.url || null
            : operation.field === 'lifecycle'
              ? exercise!.isActive
              : operation.field === 'guides'
                ? JSON.stringify(exercise!.guides)
                : operation.field === 'anatomyDemo'
                  ? (exercise!.anatomyDemo ?? null)
              : JSON.stringify((operation.field === 'tags' ? exercise!.tags : exercise!.modalities).map((term) => term.stableId));
    if (operation.field === 'exerciseMedia') {
      if (JSON.stringify(currentValue) !== JSON.stringify(operation.baselineValue)) throw new PublicationConflict('The production Exercise Media changed since this composition was staged');
    } else if (operation.field === 'anatomyDemo') {
      if (serializeAnatomyDemo(currentValue as AnatomyDemoSpec | null) !== serializeAnatomyDemo(operation.baselineValue)) {
        throw new PublicationConflict('The production 3D Anatomy Demo changed since this field was staged');
      }
    } else if (currentValue !== operation.baselineValue) throw new PublicationConflict('The production value changed since this field was staged');
    if (operation.field === 'primaryDemo'
      && operation.baselineMediaAssetStableId !== undefined
      && (exercise!.primaryDemo?.mediaAssetStableId || null) !== operation.baselineMediaAssetStableId) {
      throw new PublicationConflict('The production Media Asset changed since this field was staged');
    }
    if (operation.field === 'primaryDemo'
      && operation.baselineThumbnailTimeSeconds !== undefined
      && (exercise!.primaryDemo?.thumbnail?.timeSeconds ?? null) !== operation.baselineThumbnailTimeSeconds) {
      throw new PublicationConflict('The production Thumbnail Selection changed since this field was staged');
    }
    if (operation.field === 'vocabulary') {
      const decision = deserializeVocabularyDecision(operation.proposedValue);
      if (operation.stableId !== decision.term.stableId) throw new PublicationConflict('Vocabulary operation identity does not match its term');
      await validateVocabularyDecision(db, snapshot, decision);
    }
    if (operation.field === 'lifecycle' && !operation.baselineValue && operation.proposedValue) {
      const prospective = prospectiveExercises.find((candidate) => candidate.stableId === operation.stableId)!;
      if (!isLibraryReady(prospective, prospectiveExercises, snapshot.resolutions)) throw new PublicationConflict('Restored Exercise must be Library-Ready');
    }
    if (operation.field === 'newExercise') await validateNewExercise(db, prospectiveSnapshot, operation);
    if (operation.field === 'exerciseMedia') await validateExerciseMediaComposition(db, exercise!.sourceId, operation.proposedValue);
    if (operation.field === 'primaryDemo') await validateMediaAssetReference(db, operation.proposedValue, operation.proposedMediaAssetStableId, operation.proposedThumbnailTimeSeconds);
    if (operation.field === 'resolution') validateResolution(snapshot, operation);
    if (operation.field === 'exerciseMerge') validateExerciseMerge(snapshot, operation);
    if (operation.field === 'guides' && !isGuideLinkSlugList(JSON.parse(operation.proposedValue))) throw new PublicationConflict('Guide Links must name distinct Guides that can be linked to an Exercise');
    if (operation.field === 'anatomyDemo' && operation.proposedValue?.poster?.mediaAssetStableId) {
      await validateThumbnailMediaAsset(db, operation.proposedValue.poster.mediaAssetStableId, 'Anatomy Demo poster requires an Association-Ready managed image');
    }
    if (operation.field === 'prescriptionResolution') await validatePrescriptionResolution(db, prospectiveSnapshot, operation);

    if (operation.field === 'canonicalName') {
      const duplicate = await db.prepare(`SELECT id FROM exercises WHERE lower(name) = lower(?) AND id != ? LIMIT 1`).bind(operation.proposedValue, exercise!.sourceId).first<{ id: number }>();
      if (duplicate) throw new PublicationConflict('Another Exercise already uses that Canonical Name');
      // An alias owned by the same Exercise is reusable; one owned by another is an identity conflict.
      const foreignAlias = await db.prepare(`SELECT exercise_id AS exerciseId FROM exercise_aliases WHERE normalized_alias IN (?, ?) AND exercise_id != ? LIMIT 1`)
        .bind(normalizeName(operation.proposedValue), normalizeName(operation.baselineValue), exercise!.sourceId).first<{ exerciseId: number }>();
      if (foreignAlias) throw new PublicationConflict('Another Exercise already uses that name as an Alias');
      commitGuards.push({ sql: '(SELECT name FROM exercises WHERE id = ?) = ?', bindings: [exercise!.sourceId, operation.baselineValue] });
    }
    if (operation.field === 'lifecycle') {
      commitGuards.push({ sql: '(SELECT COALESCE(is_active, 0) = 1 FROM exercises WHERE id = ?) = ?', bindings: [exercise!.sourceId, operation.baselineValue ? 1 : 0] });
    }

    const before = { stableId: operation.stableId, field: operation.field, value: currentValue, ...(operation.field === 'primaryDemo' ? { mediaAssetStableId: exercise!.primaryDemo?.mediaAssetStableId || null, thumbnailTimeSeconds: exercise!.primaryDemo?.thumbnail?.timeSeconds ?? null } : {}) };
    const after = { stableId: operation.stableId, field: operation.field, value: operation.proposedValue, ...(operation.field === 'primaryDemo' ? { mediaAssetStableId: operation.proposedMediaAssetStableId ?? null, thumbnailTimeSeconds: operation.proposedThumbnailTimeSeconds ?? null } : {}) };
    beforeValues.push(before);
    afterValues.push(after);
    statements.push(...publicationStatements(db, exercise?.sourceId, prospectiveSnapshot, operation, actorIdentity));
  }

  // The receipt is the first statement of the batch and carries the optimistic
  // check. D1 batches are one transaction, so a failing check rolls back every
  // mutation that follows it; no stale writer can leave a partial effect.
  statements.unshift(db.prepare(`
    INSERT INTO publication_records (id, actor_identity, baseline_version, operations_json, before_json, after_json)
    SELECT ?, CASE WHEN ${commitGuards.map((guard) => guard.sql).join(' AND ')} THEN ? ELSE NULL END, ?, ?, ?, ?
  `).bind(publicationId, ...commitGuards.flatMap((guard) => guard.bindings), actorIdentity, snapshot.version, JSON.stringify(operations), JSON.stringify(beforeValues), JSON.stringify(afterValues)));

  const publishedMediaAssetStableIds = new Set(prospectiveExercises.flatMap((exercise) => [
    ...exercise.media.flatMap((media) => [
      media.mediaAssetStableId,
      media.thumbnail?.mediaAssetStableId,
    ]),
    exercise.anatomyDemo?.poster?.mediaAssetStableId,
  ]).filter((stableId): stableId is string => Boolean(stableId)));
  for (const stableId of publishedMediaAssetStableIds) {
    statements.push(db.prepare('UPDATE media_assets SET ever_published_at = COALESCE(ever_published_at, unixepoch()) WHERE stable_id = ?').bind(stableId));
  }

  try {
    await db.batch(statements);
  } catch (cause) {
    if (isMediaPublicationFenceError(cause)) throw new PublicationConflict(MEDIA_PUBLICATION_UNAVAILABLE_MESSAGE);
    if (errorChainMatches(cause, STALE_BASELINE_FAILURE)) throw new PublicationConflict('Library changed while the Publication Batch was being committed; pull the latest baseline before publishing');
    if (errorChainMatches(cause, IDENTITY_CONSTRAINT_FAILURE)) throw new PublicationConflict('Another Exercise or Alias already uses that name');
    throw cause;
  }
  return { publicationId, snapshot: await readLibrarySnapshot(db) };
}

type CommitGuard = { sql: string; bindings: Array<string | number | null> };

/** The receipt's NOT NULL actor column is the guard's abort signal: the guard yields NULL when stale. */
const STALE_BASELINE_FAILURE = /NOT NULL constraint failed: publication_records\.actor_identity/;
const IDENTITY_CONSTRAINT_FAILURE = /UNIQUE constraint failed: (?:exercises\.name|exercise_aliases\.normalized_alias)/;

async function readPublicationHead(db: D1Database) {
  const row = await db.prepare('SELECT id FROM publication_records ORDER BY rowid DESC LIMIT 1').first<{ id: string }>();
  return row?.id ?? '';
}

function errorChainMatches(error: unknown, pattern: RegExp) {
  const seen = new Set<unknown>();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error && pattern.test(current.message)) return true;
    if (typeof current === 'string' && pattern.test(current)) return true;
    current = typeof current === 'object' && 'cause' in current ? current.cause : null;
  }
  return false;
}

function prospectiveBatchExercises(snapshot: LibrarySnapshot, operations: LibraryPublicationOperation[]) {
  return snapshot.exercises.map((exercise) => operations.filter((operation) => operation.stableId === exercise.stableId).reduce<LibrarySnapshot['exercises'][number]>((prospective, operation) => {
    if (operation.field === 'canonicalName') return { ...prospective, canonicalName: operation.proposedValue };
    if (operation.field === 'exerciseMedia') return { ...prospective, media: operation.proposedValue, primaryDemo: operation.proposedValue[0] || null };
    if (operation.field === 'primaryDemo') return withLegacyPrimaryDemo(prospective, operation.proposedValue, operation.proposedMediaAssetStableId, operation.proposedThumbnailTimeSeconds, operation.baselineValue);
    if (operation.field === 'lifecycle') return { ...prospective, isActive: operation.proposedValue };
    if (operation.field === 'guides') return { ...prospective, guides: JSON.parse(operation.proposedValue) as string[] };
    if (operation.field === 'anatomyDemo') return { ...prospective, anatomyDemo: operation.proposedValue };
    if (operation.field === 'tags' || operation.field === 'modalities') {
      const type = operation.field === 'tags' ? 'tag' : 'modality';
      const terms = (JSON.parse(operation.proposedValue) as string[]).map((stableId) => snapshot.vocabulary.find((term) => term.stableId === stableId && term.type === type)).filter((term): term is LibrarySnapshot['vocabulary'][number] => Boolean(term));
      return { ...prospective, [operation.field]: terms, malformedLegacyFields: prospective.malformedLegacyFields.filter((field) => field !== operation.field) };
    }
    return prospective;
  }, exercise));
}

function withLegacyPrimaryDemo(exercise: LibrarySnapshot['exercises'][number], url: string | null, mediaAssetStableId?: string | null, thumbnailTimeSeconds?: number | null, baselineUrl?: string | null): LibrarySnapshot['exercises'][number] {
  const withoutPrimary = exercise.media.map((media) => ({ ...media, isPrimary: false }));
  if (url === null) return { ...exercise, primaryDemo: null, media: withoutPrimary };
  // A URL-changing publish (adopting a raw-URL demo into a managed asset)
  // migrates the baseline row rather than adding a second one beside it, so
  // the exercise-media identity survives the adoption.
  const existing = withoutPrimary.find((media) => media.url === url)
    ?? (baselineUrl != null ? withoutPrimary.find((media) => media.url === baselineUrl) : undefined);
  const primaryDemo: ExerciseMediaSnapshot = existing
    ? { ...existing, url, mediaAssetStableId: mediaAssetStableId === undefined ? existing.mediaAssetStableId : mediaAssetStableId, isPrimary: true, displayOrder: 0 }
    : legacyExerciseMediaSnapshot(`exercise-media:pending:${exercise.stableId}`, url);
  if (!existing && mediaAssetStableId !== undefined) primaryDemo.mediaAssetStableId = mediaAssetStableId;
  if (thumbnailTimeSeconds !== undefined) {
    primaryDemo.thumbnail = thumbnailTimeSeconds === null ? null : { mediaAssetStableId: null, timeSeconds: thumbnailTimeSeconds };
  }
  const media = existing
    ? withoutPrimary.map((item) => item.stableId === existing.stableId ? primaryDemo : item)
    : [primaryDemo, ...withoutPrimary];
  return { ...exercise, primaryDemo, media };
}

function publicationStatements(
  db: D1Database,
  exerciseId: number | undefined,
  snapshot: LibrarySnapshot,
  operation: LibraryPublicationOperation,
  actorIdentity: string,
) {
  let statements = operation.field === 'prescriptionResolution'
    ? prescriptionResolutionStatements(db, snapshot, operation, actorIdentity)
    : operation.field === 'resolution'
    ? resolutionStatements(db, operation, actorIdentity)
    : operation.field === 'exerciseMerge'
      ? exerciseMergeStatements(db, snapshot, operation)
    : operation.field === 'canonicalName'
    ? [
        db.prepare('UPDATE exercises SET name = ?, updated_at = unixepoch() WHERE id = ?').bind(operation.proposedValue, exerciseId!),
        // Insert-if-absent: a reversal or repeated rename revisits a name this
        // Exercise already holds as an Alias. Another Exercise's Alias is not
        // matched here, so it still trips the uniqueness constraint.
        db.prepare(`
          INSERT INTO exercise_aliases (exercise_id, alias, normalized_alias)
          SELECT ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM exercise_aliases
            WHERE exercise_id = ? AND (normalized_alias = ? OR alias = ?)
          )
        `).bind(exerciseId!, operation.baselineValue, normalizeName(operation.baselineValue), exerciseId!, normalizeName(operation.baselineValue), operation.baselineValue),
      ]
    : operation.field === 'exerciseMedia'
      ? exerciseMediaCompositionStatements(db, exerciseId!, operation.proposedValue)
    : operation.field === 'primaryDemo' ? [
        db.prepare('UPDATE exercise_media SET is_primary = 0 WHERE exercise_id = ?').bind(exerciseId!),
        ...(operation.proposedValue === null ? [] : [
          // A URL-changing publish migrates the baseline row to the new URL in
          // place (preserving its exercise-media identity) instead of leaving
          // it stranded beside a freshly inserted primary. Guarded so it
          // no-ops when a row with the new URL already exists — the upsert
          // below then takes over.
          ...(operation.baselineValue !== null && operation.baselineValue !== operation.proposedValue ? [
            operation.proposedMediaAssetStableId
              ? db.prepare(`
                  UPDATE exercise_media SET
                    url = (SELECT CASE WHEN access_policy = 'public' THEN ? ELSE ? END FROM media_assets WHERE stable_id = ?),
                    media_type = (SELECT CASE WHEN access_policy = 'public' THEN 'external' ELSE media_type END FROM media_assets WHERE stable_id = ?)
                  WHERE exercise_id = ? AND url = ?
                    AND NOT EXISTS (
                      SELECT 1 FROM exercise_media other
                      WHERE other.exercise_id = exercise_media.exercise_id
                        AND other.url = (SELECT CASE WHEN access_policy = 'public' THEN ? ELSE ? END FROM media_assets WHERE stable_id = ?)
                    )
                `).bind(
                  operation.proposedValue, mediaIdentityProjection(operation.proposedMediaAssetStableId), operation.proposedMediaAssetStableId,
                  operation.proposedMediaAssetStableId,
                  exerciseId!, operation.baselineValue,
                  operation.proposedValue, mediaIdentityProjection(operation.proposedMediaAssetStableId), operation.proposedMediaAssetStableId,
                )
              : db.prepare(`
                  UPDATE exercise_media SET url = ?, media_type = 'external'
                  WHERE exercise_id = ? AND url = ?
                    AND NOT EXISTS (SELECT 1 FROM exercise_media other WHERE other.exercise_id = exercise_media.exercise_id AND other.url = ?)
                `).bind(operation.proposedValue, exerciseId!, operation.baselineValue, operation.proposedValue),
          ] : []),
          operation.proposedMediaAssetStableId
            ? db.prepare(`
                INSERT INTO exercise_media (exercise_id, url, media_type, is_primary, display_order)
                VALUES (
                  ?,
                  (SELECT CASE WHEN access_policy = 'public' THEN ? ELSE ? END FROM media_assets WHERE stable_id = ?),
                  (SELECT CASE WHEN access_policy = 'public' THEN 'external' ELSE media_type END FROM media_assets WHERE stable_id = ?),
                  1,
                  0
                )
                ON CONFLICT(exercise_id, url) DO UPDATE SET media_type = excluded.media_type, is_primary = 1, display_order = 0
              `).bind(
                exerciseId!, operation.proposedValue, mediaIdentityProjection(operation.proposedMediaAssetStableId),
                operation.proposedMediaAssetStableId, operation.proposedMediaAssetStableId,
              )
            : db.prepare(`
                INSERT INTO exercise_media (exercise_id, url, media_type, is_primary, display_order)
                VALUES (?, ?, 'external', 1, 0)
                ON CONFLICT(exercise_id, url) DO UPDATE SET media_type = 'external', is_primary = 1, display_order = 0
              `).bind(exerciseId!, operation.proposedValue),
          ...mediaAssetAssociationStatements(db, operation.proposedMediaAssetStableId, operation.proposedValue, {
            exerciseMediaIdSql: 'SELECT id FROM exercise_media WHERE exercise_id = ? AND is_primary = 1',
            exerciseMediaIdBindings: [exerciseId!],
            thumbnailTimeSeconds: operation.proposedThumbnailTimeSeconds ?? null,
          }),
        ]),
        db.prepare('UPDATE exercises SET updated_at = unixepoch() WHERE id = ?').bind(exerciseId!),
      ] : operation.field === 'tags' || operation.field === 'modalities'
        ? assignmentStatements(db, exerciseId!, operation.field, JSON.parse(operation.proposedValue), snapshot)
        : operation.field === 'guides'
          ? guideLinkStatements(db, exerciseId!, JSON.parse(operation.proposedValue) as string[])
        : operation.field === 'anatomyDemo'
          ? anatomyDemoStatements(db, exerciseId!, operation.proposedValue)
        : operation.field === 'lifecycle'
          ? [db.prepare('UPDATE exercises SET is_active = ?, updated_at = unixepoch() WHERE id = ?').bind(operation.proposedValue ? 1 : 0, exerciseId!)]
          : operation.field === 'newExercise'
            ? newExerciseStatements(db, operation)
            : vocabularyStatements(db, deserializeVocabularyDecision(operation.proposedValue));

  return statements;
}

function vocabularyBaseline(snapshot: LibrarySnapshot, operation: Extract<LibraryPublicationOperation, { field: 'vocabulary' }>) {
  const proposed = deserializeVocabularyDecision(operation.proposedValue);
  if (proposed.action === 'create') return null;
  const term = snapshot.vocabulary.find((candidate) => candidate.stableId === operation.stableId);
  if (!term) throw new PublicationConflict('Vocabulary term no longer exists');
  return JSON.stringify(term);
}

type ResolutionOperation = Extract<LibraryPublicationOperation, { field: 'resolution' }>;
type ExerciseMergeOperation = Extract<LibraryPublicationOperation, { field: 'exerciseMerge' }>;
type PrescriptionResolutionOperation = Extract<LibraryPublicationOperation, { field: 'prescriptionResolution' }>;

function prescriptionResolutionBaseline(snapshot: LibrarySnapshot, operation: PrescriptionResolutionOperation) {
  const unresolved = snapshot.unresolvedPrescriptions.find((item) => normalizePrescriptionName(item.name) === normalizePrescriptionName(operation.proposedValue.unresolvedName));
  return unresolved ? JSON.stringify(unresolved.occurrences) : null;
}

async function validatePrescriptionResolution(db: D1Database, snapshot: LibrarySnapshot, operation: PrescriptionResolutionOperation) {
  if (operation.stableId !== unresolvedPrescriptionResolutionId(operation.proposedValue.unresolvedName)) throw new PublicationConflict('Unresolved Prescription identity does not match its name');
  const unresolved = snapshot.unresolvedPrescriptions.find((item) => normalizePrescriptionName(item.name) === normalizePrescriptionName(operation.proposedValue.unresolvedName));
  if (!unresolved) throw new PublicationConflict('Unresolved Prescription no longer exists');
  const decision = operation.proposedValue;
  if (decision.action === 'alias') {
    const target = snapshot.exercises.find((exercise) => exercise.stableId === decision.targetStableId && exercise.isActive);
    if (!target) throw new PublicationConflict('Alias target must be an active Exercise');
    const existing = await db.prepare(`SELECT id FROM exercise_aliases WHERE normalized_alias = ?`).bind(normalizePrescriptionName(operation.proposedValue.unresolvedName)).first();
    if (existing) throw new PublicationConflict('That Prescription name is already an Exercise Alias');
  }
  if (decision.action === 'create-exercise') {
    await validateNewExercise(db, snapshot, { stableId: decision.exerciseStableId, field: 'newExercise', baselineValue: null, proposedValue: { canonicalName: decision.unresolvedName, primaryDemo: decision.primaryDemo, tagStableIds: decision.tagStableIds, modalityStableIds: decision.modalityStableIds }, baselineVersion: operation.baselineVersion });
  }
}

function prescriptionResolutionStatements(db: D1Database, snapshot: LibrarySnapshot, operation: PrescriptionResolutionOperation, actorIdentity: string) {
  const decision = operation.proposedValue;
  if (decision.action === 'alias') {
    const target = snapshot.exercises.find((exercise) => exercise.stableId === decision.targetStableId)!;
    return [db.prepare(`INSERT INTO exercise_aliases (exercise_id, alias, normalized_alias) VALUES (?, ?, ?)`).bind(target.sourceId, decision.unresolvedName.trim(), normalizePrescriptionName(decision.unresolvedName))];
  }
  if (decision.action === 'historical-only') {
    return [db.prepare(`INSERT INTO library_resolutions (id, resolution_type, subject_type, subject_stable_id, details_json, resolved_by, resolved_at) VALUES (?, 'historical-only', 'unresolved-prescription', ?, ?, ?, unixepoch()) ON CONFLICT(id) DO UPDATE SET details_json = excluded.details_json, resolved_by = excluded.resolved_by, resolved_at = excluded.resolved_at`).bind(operation.stableId, normalizePrescriptionName(decision.unresolvedName), JSON.stringify({ unresolvedName: decision.unresolvedName, occurrences: JSON.parse(operation.baselineValue) }), actorIdentity)];
  }
  return newExerciseStatements(db, { stableId: decision.exerciseStableId, field: 'newExercise', baselineValue: null, proposedValue: { canonicalName: decision.unresolvedName, primaryDemo: decision.primaryDemo, tagStableIds: decision.tagStableIds, modalityStableIds: decision.modalityStableIds }, baselineVersion: operation.baselineVersion });
}

function resolutionBaseline(snapshot: LibrarySnapshot, operation: ResolutionOperation) {
  return snapshot.resolutions.find((resolution) => resolution.id === operation.stableId)?.detailsJson || null;
}

function validateResolution(snapshot: LibrarySnapshot, operation: ResolutionOperation) {
  const { subjectStableId, otherStableId, evidenceFingerprint, action } = operation.proposedValue;
  const subject = snapshot.exercises.find((exercise) => exercise.stableId === subjectStableId);
  const other = snapshot.exercises.find((exercise) => exercise.stableId === otherStableId);
  if (!subject || !other || subjectStableId === otherStableId) throw new PublicationConflict('Duplicate resolution pair no longer exists');
  if (action === 'not-duplicates' && duplicateEvidenceFingerprint(subject, other) !== evidenceFingerprint) throw new PublicationConflict('Possible Duplicate evidence changed; review the pair again');
  if (action === 'reverse') {
    const resolution = snapshot.resolutions.find((candidate) => candidate.id === operation.stableId && candidate.resolutionType === 'not-duplicates');
    if (!resolution) throw new PublicationConflict('Not-duplicates resolution no longer exists');
    try {
      const details = JSON.parse(resolution.detailsJson) as { otherStableId?: string; evidenceFingerprint?: string };
      if (resolution.subjectStableId !== subjectStableId || details.otherStableId !== otherStableId || details.evidenceFingerprint !== evidenceFingerprint) throw new PublicationConflict('Not-duplicates reversal does not match the stored resolution');
    } catch (error) {
      if (error instanceof PublicationConflict) throw error;
      throw new PublicationConflict('Stored not-duplicates resolution is invalid');
    }
  }
}

function resolutionStatements(db: D1Database, operation: ResolutionOperation, actorIdentity: string) {
  const details = JSON.stringify({ otherStableId: operation.proposedValue.otherStableId, evidenceFingerprint: operation.proposedValue.evidenceFingerprint });
  return operation.proposedValue.action === 'reverse'
    ? [db.prepare(`DELETE FROM library_resolutions WHERE id = ? AND resolution_type = 'not-duplicates'`).bind(operation.stableId)]
    : [db.prepare(`INSERT INTO library_resolutions (id, resolution_type, subject_type, subject_stable_id, details_json, resolved_by, resolved_at) VALUES (?, 'not-duplicates', 'exercise-pair', ?, ?, ?, unixepoch()) ON CONFLICT(id) DO UPDATE SET details_json = excluded.details_json, resolved_by = excluded.resolved_by, resolved_at = excluded.resolved_at`).bind(operation.stableId, operation.proposedValue.subjectStableId, details, actorIdentity)];
}

function mergeBaseline(snapshot: LibrarySnapshot, operation: ExerciseMergeOperation) {
  const survivor = snapshot.exercises.find((exercise) => exercise.stableId === operation.proposedValue.survivorStableId);
  const losing = snapshot.exercises.find((exercise) => exercise.stableId === operation.proposedValue.losingStableId);
  return survivor && losing ? duplicateEvidenceFingerprint(survivor, losing) : null;
}

function validateExerciseMerge(snapshot: LibrarySnapshot, operation: ExerciseMergeOperation) {
  const survivor = snapshot.exercises.find((exercise) => exercise.stableId === operation.proposedValue.survivorStableId);
  const losing = snapshot.exercises.find((exercise) => exercise.stableId === operation.proposedValue.losingStableId);
  if (!survivor || !losing || survivor.stableId === losing.stableId || !survivor.isActive || !losing.isActive) throw new PublicationConflict('Merge pair must contain two active Exercises');
  if (duplicateEvidenceFingerprint(survivor, losing) !== operation.baselineValue) throw new PublicationConflict('Possible Duplicate evidence changed; review the pair again');
  const demos = [survivor, losing].filter((exercise) => exercise.primaryDemo?.url);
  if (operation.proposedValue.primaryDemoSourceStableId && ![survivor.stableId, losing.stableId].includes(operation.proposedValue.primaryDemoSourceStableId)) throw new PublicationConflict('Primary Demo outcome must come from the merge pair');
  if (demos.length > 1 && survivor.primaryDemo?.url !== losing.primaryDemo?.url && !demos.some((exercise) => exercise.stableId === operation.proposedValue.primaryDemoSourceStableId)) throw new PublicationConflict('Conflicting Primary Demos require an explicit outcome');
}

function exerciseMergeStatements(db: D1Database, snapshot: LibrarySnapshot, operation: ExerciseMergeOperation) {
  const survivor = snapshot.exercises.find((exercise) => exercise.stableId === operation.proposedValue.survivorStableId)!;
  const losing = snapshot.exercises.find((exercise) => exercise.stableId === operation.proposedValue.losingStableId)!;
  const chosenDemo = snapshot.exercises.find((exercise) => exercise.stableId === operation.proposedValue.primaryDemoSourceStableId)?.primaryDemo
    || survivor.primaryDemo
    || losing.primaryDemo
    || null;
  const chosenDemoReference = chosenDemo ? storedMediaReference(chosenDemo.url, chosenDemo.mediaAssetStableId, chosenDemo.mediaType) : null;
  return [
    db.prepare(`DELETE FROM exercise_aliases WHERE exercise_id = ? AND normalized_alias IN (SELECT normalized_alias FROM exercise_aliases WHERE exercise_id = ?)`).bind(losing.sourceId, survivor.sourceId),
    db.prepare(`UPDATE exercise_aliases SET exercise_id = ? WHERE exercise_id = ?`).bind(survivor.sourceId, losing.sourceId),
    db.prepare(`INSERT OR IGNORE INTO exercise_aliases (exercise_id, alias, normalized_alias) VALUES (?, ?, ?)`).bind(survivor.sourceId, losing.canonicalName, normalizeName(losing.canonicalName)),
    db.prepare(`INSERT OR IGNORE INTO exercise_tags (exercise_id, tag_id, display_order) SELECT ?, tag_id, display_order FROM exercise_tags WHERE exercise_id = ?`).bind(survivor.sourceId, losing.sourceId),
    db.prepare(`INSERT OR IGNORE INTO exercise_modalities (exercise_id, modality_id, display_order) SELECT ?, modality_id, display_order FROM exercise_modalities WHERE exercise_id = ?`).bind(survivor.sourceId, losing.sourceId),
    // Guide Links combine like Modalities; the survivor's own Guides stay first.
    db.prepare(`INSERT OR IGNORE INTO exercise_guides (exercise_id, guide_slug, display_order) SELECT ?, guide_slug, display_order + 1000000 FROM exercise_guides WHERE exercise_id = ?`).bind(survivor.sourceId, losing.sourceId),
    // Keep the survivor's own 3D anatomy demo if set; otherwise inherit the losing exercise's.
    db.prepare(`
      INSERT OR IGNORE INTO exercise_anatomy_demos (
        exercise_id, motion_id, camera_preset, default_phase, playback_config_json, poster_media_asset_id, created_at, updated_at
      )
      SELECT ?, motion_id, camera_preset, default_phase, playback_config_json, poster_media_asset_id, created_at, unixepoch()
      FROM exercise_anatomy_demos
      WHERE exercise_id = ?
    `).bind(survivor.sourceId, losing.sourceId),
    db.prepare(`UPDATE exercise_media SET is_primary = 0 WHERE exercise_id IN (?, ?)`).bind(survivor.sourceId, losing.sourceId),
    db.prepare(`
      UPDATE exercise_media AS losing_media
      SET exercise_id = ?, display_order = display_order + 1000000
      WHERE exercise_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM exercise_media AS survivor_media
          WHERE survivor_media.exercise_id = ? AND survivor_media.url = losing_media.url
        )
    `).bind(survivor.sourceId, losing.sourceId, survivor.sourceId),
    ...(chosenDemoReference ? [db.prepare(`
      WITH ranked AS (
        SELECT id,
               ROW_NUMBER() OVER (
                 ORDER BY CASE WHEN url = ? THEN 0 ELSE 1 END, display_order, id
               ) - 1 AS next_display_order
        FROM exercise_media
        WHERE exercise_id = ?
      )
      UPDATE exercise_media
      SET is_primary = CASE WHEN url = ? THEN 1 ELSE 0 END,
          display_order = (SELECT next_display_order FROM ranked WHERE ranked.id = exercise_media.id)
      WHERE exercise_id = ?
    `).bind(chosenDemoReference, survivor.sourceId, chosenDemoReference, survivor.sourceId)] : []),
    db.prepare(`DELETE FROM client_exercises WHERE exercise_id = ? AND client_email IN (SELECT client_email FROM client_exercises WHERE exercise_id = ?)`).bind(losing.sourceId, survivor.sourceId),
    db.prepare(`UPDATE client_exercises SET exercise_id = ? WHERE exercise_id = ?`).bind(survivor.sourceId, losing.sourceId),
    db.prepare(`UPDATE exercises SET is_active = 0, updated_at = unixepoch() WHERE id = ?`).bind(losing.sourceId),
    db.prepare(`UPDATE exercises SET updated_at = unixepoch() WHERE id = ?`).bind(survivor.sourceId),
    db.prepare(`DELETE FROM library_resolutions WHERE resolution_type = 'not-duplicates' AND ((subject_stable_id = ? AND json_extract(details_json, '$.otherStableId') = ?) OR (subject_stable_id = ? AND json_extract(details_json, '$.otherStableId') = ?))`).bind(survivor.stableId, losing.stableId, losing.stableId, survivor.stableId),
  ];
}

function assignmentStatements(db: D1Database, exerciseId: number, field: 'tags' | 'modalities', stableIds: string[], snapshot: LibrarySnapshot) {
  const table = field === 'tags' ? 'exercise_tags' : 'exercise_modalities';
  const vocabularyTable = field === 'tags' ? 'tags' : 'modalities';
  const terms = stableIds.map((stableId) => snapshot.vocabulary.find((term) => term.stableId === stableId && term.type === (field === 'tags' ? 'tag' : 'modality') && (term.governanceStatus === 'canonical' || term.governanceStatus === 'provisional'))).filter(Boolean);
  if (terms.length !== stableIds.length) throw new PublicationConflict('Classification contains an unknown vocabulary term');
  return [
    db.prepare(`DELETE FROM ${table} WHERE exercise_id = ?`).bind(exerciseId),
    ...stableIds.map((stableId, index) => db.prepare(`INSERT INTO ${table} (exercise_id, ${field === 'tags' ? 'tag_id' : 'modality_id'}, display_order) SELECT ?, id, ? FROM ${vocabularyTable} WHERE stable_id = ? AND governance_status IN ('canonical', 'provisional')`).bind(exerciseId, index, stableId)),
    db.prepare(`UPDATE exercises SET updated_at = unixepoch() WHERE id = ?`).bind(exerciseId),
  ];
}

function guideLinkStatements(db: D1Database, exerciseId: number, slugs: string[]) {
  return [
    db.prepare('DELETE FROM exercise_guides WHERE exercise_id = ?').bind(exerciseId),
    ...slugs.map((slug, index) => db.prepare('INSERT INTO exercise_guides (exercise_id, guide_slug, display_order) VALUES (?, ?, ?)').bind(exerciseId, slug, index)),
    db.prepare('UPDATE exercises SET updated_at = unixepoch() WHERE id = ?').bind(exerciseId),
  ];
}

function anatomyDemoStatements(db: D1Database, exerciseId: number, anatomyDemo: AnatomyDemoSpec | null) {
  if (!anatomyDemo) {
    return [
      db.prepare('DELETE FROM exercise_anatomy_demos WHERE exercise_id = ?').bind(exerciseId),
      db.prepare('UPDATE exercises SET updated_at = unixepoch() WHERE id = ?').bind(exerciseId),
    ];
  }
  const posterStableId = anatomyDemo.poster?.mediaAssetStableId ?? null;
  const posterSql = posterStableId
    ? `COALESCE((
        SELECT id FROM media_assets
        WHERE stable_id = ?
          AND provider = 'cloudflare-images'
          AND media_type IN ('image', 'animation')
          AND management_status = 'managed'
          AND lifecycle_status = 'active'
          AND provider_status = 'ready'
          AND access_policy = 'private'
          AND json_extract(provider_metadata_json, '$.requireSignedURLs') = 1
      ), -1)`
    : 'NULL';
  return [
    db.prepare(`
      INSERT INTO exercise_anatomy_demos (
        exercise_id, motion_id, camera_preset, default_phase, playback_config_json, poster_media_asset_id, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ${posterSql}, unixepoch(), unixepoch())
      ON CONFLICT(exercise_id) DO UPDATE SET
        motion_id = excluded.motion_id,
        camera_preset = excluded.camera_preset,
        default_phase = excluded.default_phase,
        playback_config_json = excluded.playback_config_json,
        poster_media_asset_id = excluded.poster_media_asset_id,
        updated_at = unixepoch()
    `).bind(
      exerciseId,
      anatomyDemo.motionId,
      anatomyDemo.cameraPreset ?? null,
      anatomyDemo.defaultPhase ?? null,
      serializeAnatomyPlaybackConfig(anatomyDemo.playbackConfig),
      ...(posterStableId ? [posterStableId] : []),
    ),
    db.prepare('UPDATE exercises SET updated_at = unixepoch() WHERE id = ?').bind(exerciseId),
  ];
}

type NewExerciseOperation = Extract<LibraryPublicationOperation, { field: 'newExercise' }>;

async function validateNewExercise(db: D1Database, snapshot: LibrarySnapshot, operation: NewExerciseOperation) {
  if (snapshot.exercises.some((exercise) => exercise.stableId === operation.stableId)) throw new PublicationConflict('Exercise stable identity already exists');
  const duplicateName = await db.prepare('SELECT id FROM exercises WHERE lower(name) = lower(?) LIMIT 1').bind(operation.proposedValue.canonicalName).first();
  if (duplicateName) throw new PublicationConflict('Another Exercise already uses that Canonical Name');
  const tags = operation.proposedValue.tagStableIds.map((id) => snapshot.vocabulary.find((term) => term.stableId === id && term.type === 'tag')).filter((term): term is LibrarySnapshot['vocabulary'][number] => Boolean(term));
  const modalities = operation.proposedValue.modalityStableIds.map((id) => snapshot.vocabulary.find((term) => term.stableId === id && term.type === 'modality')).filter((term): term is LibrarySnapshot['vocabulary'][number] => Boolean(term));
  if (tags.length !== operation.proposedValue.tagStableIds.length || modalities.length !== operation.proposedValue.modalityStableIds.length) throw new PublicationConflict('New Exercise contains unknown governed terms');
  if (operation.proposedValue.media) {
    const compositionPrimary = operation.proposedValue.media[0] || null;
    if ((compositionPrimary?.url || null) !== operation.proposedValue.primaryDemo
      || (compositionPrimary?.mediaAssetStableId || null) !== (operation.proposedValue.primaryDemoMediaAssetStableId || null)
      || (compositionPrimary?.thumbnail?.timeSeconds ?? null) !== (operation.proposedValue.primaryDemoThumbnailTimeSeconds ?? null)) {
      throw new PublicationConflict('New Exercise Primary Demo compatibility fields do not match its Exercise Media composition');
    }
    await validateExerciseMediaComposition(db, -1, operation.proposedValue.media);
  } else {
    await validateMediaAssetReference(db, operation.proposedValue.primaryDemo, operation.proposedValue.primaryDemoMediaAssetStableId, operation.proposedValue.primaryDemoThumbnailTimeSeconds);
  }
  const primaryDemo = operation.proposedValue.media?.[0] || (operation.proposedValue.primaryDemo ? legacyExerciseMediaSnapshot(`exercise-media:pending:${operation.stableId}`, operation.proposedValue.primaryDemo) : null);
  if (!operation.proposedValue.media && primaryDemo && operation.proposedValue.primaryDemoMediaAssetStableId !== undefined) {
    primaryDemo.mediaAssetStableId = operation.proposedValue.primaryDemoMediaAssetStableId;
    primaryDemo.thumbnail = operation.proposedValue.primaryDemoThumbnailTimeSeconds === undefined || operation.proposedValue.primaryDemoThumbnailTimeSeconds === null
      ? null
      : { mediaAssetStableId: null, timeSeconds: operation.proposedValue.primaryDemoThumbnailTimeSeconds };
  }
  if (operation.proposedValue.anatomyDemo?.poster?.mediaAssetStableId) {
    await validateThumbnailMediaAsset(db, operation.proposedValue.anatomyDemo.poster.mediaAssetStableId, 'Anatomy Demo poster requires an Association-Ready managed image');
  }
  const prospective: LibrarySnapshot['exercises'][number] = { sourceId: -1, stableId: operation.stableId, canonicalName: operation.proposedValue.canonicalName, isActive: true, primaryDemo, media: operation.proposedValue.media || (primaryDemo ? [primaryDemo] : []), tags, modalities, guides: [], anatomyDemo: operation.proposedValue.anatomyDemo ?? null, aliases: [], historicalPrescriptionCount: 0, directAssignmentCount: 0, malformedLegacyFields: [] };
  if (!isLibraryReady(prospective, [...snapshot.exercises, prospective], snapshot.resolutions)) throw new PublicationConflict('New Exercise must be Library-Ready');
}

function newExerciseStatements(db: D1Database, operation: NewExerciseOperation) {
  const proposed = operation.proposedValue;
  const anatomyPosterStableId = proposed.anatomyDemo?.poster?.mediaAssetStableId ?? null;
  return [
    db.prepare(`INSERT INTO exercises (name, tags, modality, default_demo_url, is_active, updated_at) VALUES (?, '[]', NULL, NULL, 1, unixepoch())`).bind(proposed.canonicalName),
    db.prepare(`INSERT INTO exercise_identities (exercise_id, stable_id) SELECT id, ? FROM exercises WHERE lower(name) = lower(?)`).bind(operation.stableId, proposed.canonicalName),
    ...(proposed.media ? newExerciseMediaCompositionStatements(db, proposed.canonicalName, proposed.media) : proposed.primaryDemo ? [
      proposed.primaryDemoMediaAssetStableId
        ? db.prepare(`
            INSERT INTO exercise_media (exercise_id, url, media_type, is_primary, display_order)
            SELECT id,
                   (SELECT CASE WHEN access_policy = 'public' THEN ? ELSE ? END FROM media_assets WHERE stable_id = ?),
                   (SELECT CASE WHEN access_policy = 'public' THEN 'external' ELSE media_type END FROM media_assets WHERE stable_id = ?),
                   1,
                   0
            FROM exercises WHERE lower(name) = lower(?)
          `).bind(
            proposed.primaryDemo, mediaIdentityProjection(proposed.primaryDemoMediaAssetStableId),
            proposed.primaryDemoMediaAssetStableId, proposed.primaryDemoMediaAssetStableId, proposed.canonicalName,
          )
        : db.prepare(`INSERT INTO exercise_media (exercise_id, url, media_type, is_primary, display_order) SELECT id, ?, 'external', 1, 0 FROM exercises WHERE lower(name) = lower(?)`).bind(proposed.primaryDemo, proposed.canonicalName),
      ...mediaAssetAssociationStatements(db, proposed.primaryDemoMediaAssetStableId, proposed.primaryDemo, {
        exerciseMediaIdSql: 'SELECT exercise_media.id FROM exercise_media JOIN exercises ON exercises.id = exercise_media.exercise_id WHERE lower(exercises.name) = lower(?) AND exercise_media.is_primary = 1',
        exerciseMediaIdBindings: [proposed.canonicalName],
        thumbnailTimeSeconds: proposed.primaryDemoThumbnailTimeSeconds,
      }),
    ] : []),
    ...(proposed.anatomyDemo ? [
      db.prepare(`
        INSERT INTO exercise_anatomy_demos (
          exercise_id, motion_id, camera_preset, default_phase, playback_config_json, poster_media_asset_id, created_at, updated_at
        )
        SELECT id, ?, ?, ?, ?, ${anatomyPosterStableId ? `COALESCE((
          SELECT id FROM media_assets
          WHERE stable_id = ?
            AND provider = 'cloudflare-images'
            AND media_type IN ('image', 'animation')
            AND management_status = 'managed'
            AND lifecycle_status = 'active'
            AND provider_status = 'ready'
            AND access_policy = 'private'
            AND json_extract(provider_metadata_json, '$.requireSignedURLs') = 1
        ), -1)` : 'NULL'}, unixepoch(), unixepoch()
        FROM exercises WHERE lower(name) = lower(?)
      `).bind(
        proposed.anatomyDemo.motionId,
        proposed.anatomyDemo.cameraPreset ?? null,
        proposed.anatomyDemo.defaultPhase ?? null,
        serializeAnatomyPlaybackConfig(proposed.anatomyDemo.playbackConfig),
        ...(anatomyPosterStableId ? [anatomyPosterStableId] : []),
        proposed.canonicalName,
      ),
    ] : []),
    ...proposed.tagStableIds.map((stableId, index) => db.prepare(`INSERT INTO exercise_tags (exercise_id, tag_id, display_order) SELECT exercises.id, tags.id, ? FROM exercises JOIN tags ON tags.stable_id = ? WHERE lower(exercises.name) = lower(?)`).bind(index, stableId, proposed.canonicalName)),
    ...proposed.modalityStableIds.map((stableId, index) => db.prepare(`INSERT INTO exercise_modalities (exercise_id, modality_id, display_order) SELECT exercises.id, modalities.id, ? FROM exercises JOIN modalities ON modalities.stable_id = ? WHERE lower(exercises.name) = lower(?)`).bind(index, stableId, proposed.canonicalName)),
  ];
}

function newExerciseMediaCompositionStatements(db: D1Database, canonicalName: string, composition: ExerciseMediaComposition) {
  const statements = [];
  for (const item of composition) {
    statements.push(
      db.prepare(`
        INSERT INTO exercise_media (exercise_id, url, media_type, is_primary, display_order)
        SELECT id, ?, ?, ?, ? FROM exercises WHERE lower(name) = lower(?)
      `).bind(storedMediaReference(item.url, item.mediaAssetStableId, item.mediaType), item.mediaType, item.isPrimary ? 1 : 0, item.displayOrder, canonicalName),
      db.prepare(`
        UPDATE exercise_media_details
        SET stable_id = ?,
            media_asset_id = ${item.mediaAssetStableId === null ? 'NULL' : mediaAssetAssociationIdSql(item.mediaType)},
            caption = ?, accessibility_description = ?,
            thumbnail_media_asset_id = ${item.thumbnail?.mediaAssetStableId ? `COALESCE((
              SELECT id FROM media_assets
              WHERE stable_id = ?
                AND provider = 'cloudflare-images'
                AND media_type IN ('image', 'animation')
                AND management_status = 'managed'
                AND lifecycle_status = 'active'
                AND provider_status = 'ready'
                AND access_policy = 'private'
                AND json_extract(provider_metadata_json, '$.requireSignedURLs') = 1
            ), -1)` : 'NULL'},
            thumbnail_time_seconds = ?, updated_at = unixepoch()
        WHERE exercise_media_id = (
          SELECT exercise_media.id FROM exercise_media
          JOIN exercises ON exercises.id = exercise_media.exercise_id
          WHERE lower(exercises.name) = lower(?) AND exercise_media.url = ?
        )
      `).bind(
        item.stableId,
        ...(item.mediaAssetStableId === null ? [] : mediaAssetAssociationBindings(item)),
        item.caption,
        item.accessibilityDescription,
        ...(item.thumbnail?.mediaAssetStableId ? [item.thumbnail.mediaAssetStableId] : []),
        item.thumbnail?.timeSeconds ?? null,
        canonicalName,
        storedMediaReference(item.url, item.mediaAssetStableId, item.mediaType),
      ),
    );
  }
  return statements;
}

function mediaAssetAssociationStatements(
  db: D1Database,
  mediaAssetStableId: string | null | undefined,
  deliveryUrl: string,
  target: { exerciseMediaIdSql: string; exerciseMediaIdBindings: unknown[]; thumbnailTimeSeconds?: number | null },
) {
  if (mediaAssetStableId === undefined) return [];
  if (mediaAssetStableId === null) {
    return [db.prepare(`
      UPDATE exercise_media_details
      SET media_asset_id = NULL, thumbnail_media_asset_id = NULL, thumbnail_time_seconds = NULL, updated_at = unixepoch()
      WHERE exercise_media_id = (${target.exerciseMediaIdSql})
    `).bind(...target.exerciseMediaIdBindings)];
  }
  return [db.prepare(`
    UPDATE exercise_media_details
    SET media_asset_id = COALESCE((
      SELECT id
      FROM media_assets
      WHERE stable_id = ?
        AND lifecycle_status = 'active'
        AND provider_status = 'ready'
        AND (
          (
            management_status = 'managed'
            AND access_policy = 'private'
            AND json_extract(provider_metadata_json, '$.requireSignedURLs') = 1
            AND (
              (provider = 'cloudflare-images' AND media_type IN ('image', 'animation') AND json_extract(provider_metadata_json, '$.deliveryUrl') = ?)
              OR
              (provider = 'cloudflare-stream' AND media_type = 'video' AND json_extract(provider_metadata_json, '$.previewUrl') = ?)
            )
          )
          OR (
            management_status IN ('discovered', 'managed')
            AND access_policy = 'public'
            AND COALESCE(json_extract(provider_metadata_json, '$.requireSignedURLs'), 0) = 0
            AND EXISTS (
              SELECT 1 FROM media_migration_evidence
              WHERE media_migration_evidence.media_asset_id = media_assets.id
                AND media_migration_evidence.original_url = ?
            )
          )
        )
    ), -1), thumbnail_media_asset_id = NULL, thumbnail_time_seconds = ?, updated_at = unixepoch()
    WHERE exercise_media_id = (${target.exerciseMediaIdSql})
  `).bind(mediaAssetStableId, deliveryUrl, deliveryUrl, deliveryUrl, target.thumbnailTimeSeconds ?? null, ...target.exerciseMediaIdBindings)];
}

function exerciseMediaCompositionStatements(db: D1Database, exerciseId: number, composition: ExerciseMediaComposition) {
  const statements = [
    db.prepare(`
      DELETE FROM exercise_media_details
      WHERE exercise_media_id IN (SELECT id FROM exercise_media WHERE exercise_id = ?)
    `).bind(exerciseId),
    db.prepare('DELETE FROM exercise_media WHERE exercise_id = ?').bind(exerciseId),
  ];
  for (const item of composition) {
    statements.push(
      db.prepare(`
        INSERT INTO exercise_media (exercise_id, url, media_type, is_primary, display_order)
        VALUES (?, ?, ?, ?, ?)
      `).bind(exerciseId, storedMediaReference(item.url, item.mediaAssetStableId, item.mediaType), item.mediaType, item.isPrimary ? 1 : 0, item.displayOrder),
      db.prepare(`
        UPDATE exercise_media_details
        SET stable_id = ?,
            media_asset_id = ${item.mediaAssetStableId === null ? 'NULL' : mediaAssetAssociationIdSql(item.mediaType)},
            caption = ?, accessibility_description = ?,
            thumbnail_media_asset_id = ${item.thumbnail?.mediaAssetStableId ? `COALESCE((
              SELECT id FROM media_assets
              WHERE stable_id = ?
                AND provider = 'cloudflare-images'
                AND media_type IN ('image', 'animation')
                AND management_status = 'managed'
                AND lifecycle_status = 'active'
                AND provider_status = 'ready'
                AND access_policy = 'private'
                AND json_extract(provider_metadata_json, '$.requireSignedURLs') = 1
            ), -1)` : 'NULL'},
            thumbnail_time_seconds = ?, updated_at = unixepoch()
        WHERE exercise_media_id = (SELECT id FROM exercise_media WHERE exercise_id = ? AND url = ?)
      `).bind(
        item.stableId,
        ...(item.mediaAssetStableId === null ? [] : mediaAssetAssociationBindings(item)),
        item.caption,
        item.accessibilityDescription,
        ...(item.thumbnail?.mediaAssetStableId ? [item.thumbnail.mediaAssetStableId] : []),
        item.thumbnail?.timeSeconds ?? null,
        exerciseId,
        storedMediaReference(item.url, item.mediaAssetStableId, item.mediaType),
      ),
    );
  }
  statements.push(db.prepare('UPDATE exercises SET updated_at = unixepoch() WHERE id = ?').bind(exerciseId));
  return statements;
}

async function validateExerciseMediaComposition(db: D1Database, exerciseId: number, composition: ExerciseMediaComposition) {
  for (const item of composition) {
    const identityOwner = await db.prepare(`
      SELECT exercise_media.exercise_id AS exerciseId
      FROM exercise_media_details
      JOIN exercise_media ON exercise_media.id = exercise_media_details.exercise_media_id
      WHERE exercise_media_details.stable_id = ?
      LIMIT 1
    `).bind(item.stableId).first<{ exerciseId: number }>();
    if (identityOwner && identityOwner.exerciseId !== exerciseId) throw new PublicationConflict('Exercise Media identity already belongs to another Exercise');
    await validateMediaAssetReference(db, item.url, item.mediaAssetStableId, item.thumbnail?.timeSeconds, item.mediaType);
    if (item.thumbnail?.mediaAssetStableId) await validateThumbnailMediaAsset(db, item.thumbnail.mediaAssetStableId);
  }
}

async function validateThumbnailMediaAsset(
  db: D1Database,
  stableId: string,
  errorMessage = 'Thumbnail Selection requires an Association-Ready managed image',
) {
  const asset = await db.prepare(`
    SELECT provider, media_type AS mediaType, management_status AS managementStatus,
           access_policy AS accessPolicy, lifecycle_status AS lifecycleStatus,
           provider_status AS providerStatus, provider_metadata_json AS providerMetadataJson
    FROM media_assets WHERE stable_id = ?
      AND NOT EXISTS (SELECT 1 FROM media_asset_publication_fences WHERE stable_id = media_assets.stable_id)
    LIMIT 1
  `).bind(stableId).first<{
    provider: string;
    mediaType: string;
    managementStatus: string;
    accessPolicy: string;
    lifecycleStatus: string;
    providerStatus: string | null;
    providerMetadataJson: string;
  }>();
  const metadata = asset ? parseMediaProviderMetadata(asset.providerMetadataJson) : {};
  if (!asset
    || asset.provider !== 'cloudflare-images'
    || !['image', 'animation'].includes(asset.mediaType)
    || asset.managementStatus !== 'managed'
    || asset.lifecycleStatus !== 'active'
    || asset.providerStatus !== 'ready'
    || asset.accessPolicy !== 'private'
    || metadata.requireSignedURLs !== true
    || typeof metadata.deliveryUrl !== 'string') {
    throw new PublicationConflict(errorMessage);
  }
}

async function validateMediaAssetReference(db: D1Database, url: string | null, mediaAssetStableId?: string | null, thumbnailTimeSeconds?: number | null, expectedMediaType?: string) {
  if (mediaAssetStableId === undefined || mediaAssetStableId === null) {
    if (thumbnailTimeSeconds !== undefined && thumbnailTimeSeconds !== null) throw new PublicationConflict('Thumbnail Selection requires managed Stream Exercise Media');
    return;
  }
  if (url === null) throw new PublicationConflict('The URL compatibility value is required during Media Asset identity expansion');
  const asset = await db.prepare(`
    SELECT provider, media_type AS mediaType, management_status AS managementStatus,
           access_policy AS accessPolicy, lifecycle_status AS lifecycleStatus,
           provider_status AS providerStatus, provider_metadata_json AS providerMetadataJson,
           duration_seconds AS durationSeconds
    FROM media_assets WHERE stable_id = ?
      AND NOT EXISTS (SELECT 1 FROM media_asset_publication_fences WHERE stable_id = media_assets.stable_id)
    LIMIT 1
  `).bind(mediaAssetStableId).first<{
    provider: string;
    mediaType: string;
    managementStatus: string;
    accessPolicy: string;
    lifecycleStatus: string;
    providerStatus: string | null;
    providerMetadataJson: string;
    durationSeconds: number | null;
  }>();
  if (!asset) throw new PublicationConflict('Media Asset no longer exists in the Media Catalogue');
  const metadata = parseMediaProviderMetadata(asset.providerMetadataJson);
  const rawDeliveryReference = expectedMediaType === 'external' || (expectedMediaType === undefined && asset.accessPolicy === 'public');
  if (rawDeliveryReference) {
    if (thumbnailTimeSeconds !== undefined && thumbnailTimeSeconds !== null) throw new PublicationConflict('Thumbnail Selection requires managed Stream Exercise Media');
    const evidence = await db.prepare(`
      SELECT original_url AS originalUrl
      FROM media_migration_evidence
      WHERE media_asset_id = (SELECT id FROM media_assets WHERE stable_id = ?)
    `).bind(mediaAssetStableId).all<{ originalUrl: string }>();
    const providerReady = (asset.provider === 'cloudflare-images' && ['image', 'animation'].includes(asset.mediaType))
      || (asset.provider === 'cloudflare-stream' && asset.mediaType === 'video');
    const linkedExternalReady = providerReady
      && ['discovered', 'managed'].includes(asset.managementStatus)
      && asset.lifecycleStatus === 'active'
      && asset.providerStatus === 'ready'
      && asset.accessPolicy === 'public'
      && metadata.requireSignedURLs !== true
      && (evidence.results || []).some((row) => row.originalUrl === url);
    if (!linkedExternalReady) throw new PublicationConflict('Linked external Media requires an active public migrated Media Asset and its retained delivery URL');
    return;
  }
  if (expectedMediaType && asset.mediaType !== expectedMediaType) throw new PublicationConflict('Exercise Media type does not match the Media Asset');
  const deliveryUrl = asset.provider === 'cloudflare-stream'
    ? typeof metadata.previewUrl === 'string' ? metadata.previewUrl : null
    : typeof metadata.deliveryUrl === 'string' ? metadata.deliveryUrl : null;
  const providerReady = (asset.provider === 'cloudflare-images' && ['image', 'animation'].includes(asset.mediaType))
    || (asset.provider === 'cloudflare-stream' && asset.mediaType === 'video');
  const associationReady = providerReady
    && asset.managementStatus === 'managed'
    && asset.lifecycleStatus === 'active'
    && asset.providerStatus === 'ready'
    && deliveryUrl === url
    && asset.accessPolicy === 'private'
    && metadata.requireSignedURLs === true;
  if (!associationReady) throw new PublicationConflict('Only an Association-Ready Media Asset can be added as Exercise Media');
  if (asset.provider !== 'cloudflare-stream' && thumbnailTimeSeconds !== undefined && thumbnailTimeSeconds !== null) {
    throw new PublicationConflict('Thumbnail Selection requires managed Stream Exercise Media');
  }
  if (asset.provider === 'cloudflare-stream'
    && thumbnailTimeSeconds !== undefined
    && thumbnailTimeSeconds !== null
    && (thumbnailTimeSeconds < 0 || asset.durationSeconds === null || thumbnailTimeSeconds > asset.durationSeconds)) {
    throw new PublicationConflict('Thumbnail Selection must fall within the Stream video duration');
  }
}

function mediaAssetAssociationIdSql(mediaType: ExerciseMediaComposition[number]['mediaType']) {
  if (mediaType === 'external') {
    return `COALESCE((
      SELECT id FROM media_assets
      WHERE stable_id = ?
        AND management_status IN ('discovered', 'managed')
        AND lifecycle_status = 'active'
        AND provider_status = 'ready'
        AND access_policy = 'public'
        AND COALESCE(json_extract(provider_metadata_json, '$.requireSignedURLs'), 0) = 0
        AND EXISTS (
          SELECT 1 FROM media_migration_evidence
          WHERE media_migration_evidence.media_asset_id = media_assets.id
            AND media_migration_evidence.original_url = ?
        )
    ), -1)`;
  }
  return `COALESCE((
    SELECT id FROM media_assets
    WHERE stable_id = ?
      AND management_status = 'managed'
      AND lifecycle_status = 'active'
      AND provider_status = 'ready'
      AND access_policy = 'private'
      AND media_type = ?
      AND json_extract(provider_metadata_json, '$.requireSignedURLs') = 1
      AND (
        (provider = 'cloudflare-images' AND json_extract(provider_metadata_json, '$.deliveryUrl') = ?)
        OR (provider = 'cloudflare-stream' AND json_extract(provider_metadata_json, '$.previewUrl') = ?)
      )
  ), -1)`;
}

function mediaAssetAssociationBindings(item: ExerciseMediaComposition[number]) {
  return item.mediaType === 'external'
    ? [item.mediaAssetStableId, item.url]
    : [item.mediaAssetStableId, item.mediaType, item.url, item.url];
}

function storedMediaReference(url: string, mediaAssetStableId: string | null | undefined, mediaType: string) {
  return mediaAssetStableId && mediaType !== 'external' ? mediaIdentityProjection(mediaAssetStableId) : url;
}

function mediaIdentityProjection(mediaAssetStableId: string) {
  return `urn:${mediaAssetStableId}`;
}

function parseMediaProviderMetadata(value: string) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function validateVocabularyDecision(db: D1Database, snapshot: LibrarySnapshot, decision: VocabularyDecision) {
  const source = snapshot.vocabulary.find((term) => term.stableId === decision.term.stableId);
  if (decision.action !== 'create' && !source) throw new PublicationConflict('Vocabulary term no longer exists');
  if (source && (source.type !== decision.term.type || (source.governanceStatus !== 'provisional' && !isCarrierFreeCanonicalArchive(snapshot, source, decision)))) throw new PublicationConflict('Only the current Provisional Term can be resolved');
  if (decision.action === 'merge') {
    const target = snapshot.vocabulary.find((term) => term.stableId === decision.targetStableId);
    if (!target || target.stableId === decision.term.stableId || target.type !== decision.term.type || !['canonical', 'provisional'].includes(target.governanceStatus)) {
      throw new PublicationConflict('Merge target must be an active term of the same type');
    }
  }
  if (decision.action === 'reclassify' && decision.targetType === decision.term.type) throw new PublicationConflict('Reclassification must change term type');
  const proposedName = decision.action === 'rename' ? decision.name : ['create', 'reclassify', 'keep'].includes(decision.action) ? decision.term.name : undefined;
  if (!proposedName) return;
  const type = decision.action === 'reclassify' ? decision.targetType : decision.term.type;
  const table = type === 'tag' ? 'tags' : 'modalities';
  const duplicate = await db.prepare(`SELECT stable_id FROM ${table} WHERE normalized_name = ? AND stable_id != ? LIMIT 1`).bind(normalizeName(proposedName), decision.term.stableId).first();
  if (duplicate) throw new PublicationConflict('Another vocabulary term already uses that Canonical Name');
}

/**
 * The one resolution a canonical term accepts: archiving it once no active Exercise
 * carries it. Everything else on a canonical term (keep, rename, merge, reclassify)
 * stays refused, and "carries" is read from the committed snapshot, so clearing the
 * last carrier and archiving the term are separate Publication Batches.
 */
function isCarrierFreeCanonicalArchive(snapshot: LibrarySnapshot, term: LibrarySnapshot['vocabulary'][number], decision: VocabularyDecision) {
  if (decision.action !== 'archive' || term.governanceStatus !== 'canonical') return false;
  return !snapshot.exercises.some((exercise) => exercise.isActive && (term.type === 'tag' ? exercise.tags : exercise.modalities).some((carried) => carried.stableId === term.stableId));
}

function vocabularyStatements(db: D1Database, operation: VocabularyDecision) {
  const table = operation.term.type === 'tag' ? 'tags' : 'modalities';
  const joinTable = operation.term.type === 'tag' ? 'exercise_tags' : 'exercise_modalities';
  const idColumn = operation.term.type === 'tag' ? 'tag_id' : 'modality_id';
  switch (operation.action) {
    case 'create': return [db.prepare(`INSERT INTO ${table} (stable_id, name, normalized_name, governance_status) VALUES (?, ?, ?, 'provisional')`).bind(operation.term.stableId, operation.term.name, normalizeName(operation.term.name))];
    case 'keep': return [db.prepare(`UPDATE ${table} SET governance_status = 'canonical' WHERE stable_id = ?`).bind(operation.term.stableId)];
    case 'rename': return [db.prepare(`UPDATE ${table} SET name = ?, normalized_name = ?, governance_status = 'canonical' WHERE stable_id = ?`).bind(operation.name, normalizeName(operation.name), operation.term.stableId)];
    case 'archive': return [db.prepare(`UPDATE ${table} SET governance_status = 'archived' WHERE stable_id = ?`).bind(operation.term.stableId), db.prepare(`DELETE FROM ${joinTable} WHERE ${idColumn} = (SELECT id FROM ${table} WHERE stable_id = ?)` ).bind(operation.term.stableId)];
    case 'merge': return [
      db.prepare(`INSERT OR IGNORE INTO ${joinTable} (exercise_id, ${idColumn}, display_order) SELECT source.exercise_id, target.id, source.display_order FROM ${joinTable} source JOIN ${table} old ON old.id = source.${idColumn} JOIN ${table} target ON target.stable_id = ? WHERE old.stable_id = ?`).bind(operation.targetStableId, operation.term.stableId),
      db.prepare(`DELETE FROM ${joinTable} WHERE ${idColumn} = (SELECT id FROM ${table} WHERE stable_id = ?)` ).bind(operation.term.stableId),
      db.prepare(`UPDATE ${table} SET governance_status = 'merged' WHERE stable_id = ?`).bind(operation.term.stableId),
    ];
    case 'reclassify': {
      const targetTable = operation.targetType === 'tag' ? 'tags' : 'modalities';
      const targetJoin = operation.targetType === 'tag' ? 'exercise_tags' : 'exercise_modalities';
      const targetId = operation.targetType === 'tag' ? 'tag_id' : 'modality_id';
      return [
        db.prepare(`INSERT INTO ${targetTable} (stable_id, name, normalized_name, governance_status) SELECT stable_id, name, normalized_name, 'canonical' FROM ${table} WHERE stable_id = ?`).bind(operation.term.stableId),
        db.prepare(`INSERT OR IGNORE INTO ${targetJoin} (exercise_id, ${targetId}, display_order) SELECT source.exercise_id, target.id, source.display_order FROM ${joinTable} source JOIN ${table} old ON old.id = source.${idColumn} JOIN ${targetTable} target ON target.stable_id = old.stable_id WHERE old.stable_id = ?`).bind(operation.term.stableId),
        db.prepare(`DELETE FROM ${joinTable} WHERE ${idColumn} = (SELECT id FROM ${table} WHERE stable_id = ?)` ).bind(operation.term.stableId),
        db.prepare(`DELETE FROM ${table} WHERE stable_id = ?`).bind(operation.term.stableId),
      ];
    }
  }
}

function normalizeName(value: string) {
  return value.trim().toLocaleLowerCase();
}
