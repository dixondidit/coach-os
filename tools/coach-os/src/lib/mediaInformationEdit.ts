import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import { deriveMediaCaptionIssues, type AgentNotesOrigin, type MediaRecordedWith, type MediaRole } from '../../../../src/lib/mediaModel';
import { clearMediaCommandKey, retainMediaCommandKey } from './mediaCommandState';

/** What the Worker's edit command returns as `asset`, and as `currentAsset` on a 409. */
export interface ManagedInformationResponse {
  stableId: string;
  title: string;
  description: string | null;
  sourceNote: string | null;
  containsSpokenInstruction: boolean;
  accessPolicy: 'private' | 'public';
  lifecycleStatus: 'active' | 'retired';
  catalogueVersion: number;
  mediaRole: MediaRole | null;
  recordedWith: MediaRecordedWith | null;
  agentNotes: string | null;
  agentNotesOrigin: AgentNotesOrigin | null;
}

/** The body of `PATCH /api/media-assets/{stableId}` minus the command key and version. */
export interface ManagedInformation {
  title: string;
  description: string | null;
  sourceNote: string | null;
  containsSpokenInstruction: boolean;
  accessPolicy: 'private' | 'public';
  lifecycleStatus: 'active' | 'retired';
  mediaRole: MediaRole | null;
  recordedWith: MediaRecordedWith | null;
  agentNotes: string | null;
  agentNotesOrigin: AgentNotesOrigin | null;
}

export type AgentFactEdits = Pick<ManagedInformation, 'title' | 'mediaRole' | 'recordedWith' | 'agentNotes' | 'agentNotesOrigin'>;

/**
 * A full edit command that changes only the agent-facing facts. The route is
 * strict: an omitted description or source note CLEARS it, and the lifecycle
 * must equal the current one, so every other field echoes the asset as it is.
 */
export function informationWithAgentFacts(asset: MediaCatalogueItem, facts: AgentFactEdits): ManagedInformation {
  const notes = facts.agentNotes?.trim() || null;
  return {
    title: facts.title.trim() || asset.title || asset.filename || asset.providerAssetId,
    description: asset.description || null,
    sourceNote: asset.sourceNote || null,
    containsSpokenInstruction: asset.provider === 'cloudflare-stream' ? asset.containsSpokenInstruction : false,
    accessPolicy: asset.accessPolicy || 'private',
    lifecycleStatus: asset.lifecycleStatus,
    mediaRole: facts.mediaRole,
    recordedWith: facts.recordedWith,
    agentNotes: notes,
    agentNotesOrigin: notes ? facts.agentNotesOrigin ?? 'generated' : null,
  };
}

export type MediaInformationSaveResult =
  | { status: 'saved'; asset: MediaCatalogueItem }
  | { status: 'conflict'; currentAsset: MediaCatalogueItem };

/**
 * One audited edit through the Coach OS proxy, with the same retained command
 * key as Manage information so an uncertain request replays rather than
 * applying twice. A 409 hands back the current asset for the caller to decide.
 */
export async function saveMediaInformation(asset: MediaCatalogueItem, information: ManagedInformation): Promise<MediaInformationSaveResult> {
  if (asset.catalogueVersion === null) throw new Error('Only a Managed Media Asset can be edited');
  const storageKey = `coach-os-edit-media-information:${asset.stableId}`;
  const commandKey = retainMediaCommandKey(storageKey, JSON.stringify(information), 'edit-media-information');
  const response = await fetch(`/api/media-assets/${encodeURIComponent(asset.stableId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commandKey, expectedCatalogueVersion: asset.catalogueVersion, ...information }),
  });
  const payload = await response.json().catch(() => ({})) as { error?: string; asset?: ManagedInformationResponse; currentAsset?: ManagedInformationResponse };
  if (response.status === 409 && payload.currentAsset) {
    clearMediaCommandKey(storageKey);
    return { status: 'conflict', currentAsset: mergeManagedInformation(asset, payload.currentAsset) };
  }
  if (!response.ok || !payload.asset) throw new Error(payload.error || 'Could not save Media Asset information');
  clearMediaCommandKey(storageKey);
  return { status: 'saved', asset: mergeManagedInformation(asset, payload.asset) };
}

export function mergeManagedInformation(asset: MediaCatalogueItem, information: ManagedInformationResponse): MediaCatalogueItem {
  const cleanupStates: MediaCatalogueItem['cleanupStates'] = asset.cleanupStates.filter((state) => state !== 'retired');
  if (information.lifecycleStatus === 'retired') cleanupStates.push('retired');
  return {
    ...asset,
    title: information.title,
    description: information.description,
    sourceNote: information.sourceNote,
    containsSpokenInstruction: information.containsSpokenInstruction,
    accessPolicy: information.accessPolicy,
    accessState: information.accessPolicy === 'private' ? 'signed' : 'public',
    lifecycleStatus: information.lifecycleStatus,
    // `?? null`: Coach OS can outrun the Worker's deploy, and an older response
    // omits these fields rather than sending null.
    mediaRole: information.mediaRole ?? null,
    recordedWith: information.recordedWith ?? null,
    agentNotes: information.agentNotes ?? null,
    agentNotesOrigin: information.agentNotesOrigin ?? null,
    catalogueVersion: information.catalogueVersion,
    cleanupStates,
    mediaIssues: deriveMediaCaptionIssues(information.containsSpokenInstruction, asset.captionTracks),
  };
}
