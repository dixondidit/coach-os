import { eq } from 'drizzle-orm';
import { db as defaultDb } from '../db';
import { libraryChangeFields, libraryDraftExercises, localDrafts, mediaAssets } from '../db/schema';
import { mediaAssetReferencesInJson, providerAssetIdMentionsInJson, type MediaAssetReference } from '../../../../src/lib/mediaLifecycle';

export type LocalMediaTarget = { stableId?: string | null; providerAssetId?: string | null };

/**
 * What Coach OS's unpublished work still points at, for production's ADR 0037
 * deletion checks: staged Library changes, Exercise drafts and plan drafts.
 * Counts identity references to `stableId` and raw text naming the provider id
 * (a delivery URL pasted into a draft). A managed target's provider id comes
 * from the local catalogue when the caller does not pass one. The Library's
 * delete and inspect routes call it, and so does `scripts/media-cleanup.mjs`
 * through `GET /api/media-assets/local-references`.
 */
export async function collectLocalMediaReferences(target: string | LocalMediaTarget, database = defaultDb): Promise<MediaAssetReference[]> {
  const { stableId = null, providerAssetId: givenProviderAssetId = null } = typeof target === 'string' ? { stableId: target } : target;
  const [changes, exerciseDrafts, planDrafts, catalogued] = await Promise.all([
    database.select().from(libraryChangeFields),
    database.select().from(libraryDraftExercises),
    database.select().from(localDrafts),
    stableId && !givenProviderAssetId
      ? database.select({ providerAssetId: mediaAssets.providerAssetId }).from(mediaAssets).where(eq(mediaAssets.stableId, stableId))
      : Promise.resolve([]),
  ]);
  const providerAssetId = givenProviderAssetId || catalogued[0]?.providerAssetId || null;
  const count = (value: string | null) => (stableId ? identityReferences(value, stableId) : 0)
    + (providerAssetId ? providerIdMentions(value, providerAssetId) : 0);

  const stagedLabels: string[] = [];
  let stagedCount = 0;
  for (const change of changes) {
    const found = (stableId && change.proposedMediaAssetStableId === stableId ? 1 : 0) + count(change.proposedValue);
    if (found) { stagedCount += found; stagedLabels.push(`${change.stableId}:${change.field}`); }
  }
  const draftLabels: string[] = [];
  let draftCount = 0;
  for (const draft of exerciseDrafts) {
    const found = (stableId && draft.primaryDemoMediaAssetStableId === stableId ? 1 : 0)
      + (providerAssetId && draft.primaryDemoUrl?.includes(providerAssetId) ? 1 : 0)
      + count(draft.mediaJson)
      + count(draft.anatomyDemoJson);
    if (found) { draftCount += found; draftLabels.push(draft.stableId); }
  }
  const planLabels: string[] = [];
  let planCount = 0;
  for (const draft of planDrafts) {
    const found = count(draft.weekPlan);
    if (found) { planCount += found; planLabels.push(draft.clientEmail); }
  }
  return [
    { class: 'staged-exercise-media', count: stagedCount, labels: stagedLabels },
    { class: 'draft-exercise-media', count: draftCount, labels: draftLabels },
    { class: 'draft-prescription', count: planCount, labels: planLabels },
  ].filter((reference) => reference.count > 0) as MediaAssetReference[];
}

// Unparseable text that still names the id counts once: a draft must never
// hide a reference by being malformed.
function identityReferences(value: string | null, stableId: string) {
  if (!value || !value.includes(stableId)) return 0;
  try { return mediaAssetReferencesInJson(JSON.parse(value), stableId); } catch { return 1; }
}

function providerIdMentions(value: string | null, providerAssetId: string) {
  if (!value || !value.includes(providerAssetId)) return 0;
  try { return providerAssetIdMentionsInJson(JSON.parse(value), providerAssetId) || 1; } catch { return 1; }
}
