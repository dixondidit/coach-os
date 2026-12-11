export type MediaProvider = 'cloudflare-images' | 'cloudflare-stream';
export type MediaType = 'image' | 'animation' | 'video';
export type MediaManagementStatus = 'discovered' | 'managed';
export type MediaAccessPolicy = 'private' | 'public';
export type MediaLifecycleStatus = 'active' | 'retired';
export type MediaUploadStatus = 'awaiting-upload' | 'uploading' | 'processing' | 'verified' | 'failed' | 'indeterminate' | 'abandoned' | 'dismissed';
export type MediaActionStatus = 'requested' | 'succeeded' | 'failed' | 'indeterminate';

export interface MediaCaptionTrack {
  language: string;
  label: string;
  origin: 'generated' | 'supplied';
  status: 'ready' | 'processing' | 'error';
}

export const MISSING_READY_CAPTION_ISSUE = {
  id: 'missing-ready-caption',
  label: 'Missing Ready Caption Track',
} as const;

export type MediaCaptionIssue = typeof MISSING_READY_CAPTION_ISSUE;

export interface MediaCaptionState {
  stableId: string;
  containsSpokenInstruction: boolean;
  tracks: MediaCaptionTrack[];
  issues: MediaCaptionIssue[];
}

export function deriveMediaCaptionIssues(containsSpokenInstruction: boolean, tracks: MediaCaptionTrack[]): MediaCaptionIssue[] {
  return containsSpokenInstruction && !tracks.some((track) => track.status === 'ready')
    ? [MISSING_READY_CAPTION_ISSUE]
    : [];
}

export interface MediaProviderFacts {
  provider: MediaProvider;
  providerAssetId: string;
  mediaType: MediaType;
  originalFilename: string | null;
  contentType: string | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  providerCreatedAt: string | null;
  providerModifiedAt: string | null;
  providerStatus: string | null;
  providerMetadata: Record<string, unknown>;
}

interface MediaAssetBase {
  stableId: string;
  accessPolicy: MediaAccessPolicy;
  lifecycleStatus: MediaLifecycleStatus;
  description: string | null;
  sourceNote: string | null;
  contentFingerprint: string | null;
  catalogueVersion: number;
  providerFacts: MediaProviderFacts;
}

export interface DiscoveredMediaAsset extends MediaAssetBase {
  managementStatus: 'discovered';
  title: string | null;
}

export interface ManagedMediaAsset extends MediaAssetBase {
  managementStatus: 'managed';
  title: string;
}

export type MediaAsset = DiscoveredMediaAsset | ManagedMediaAsset;

export interface ThumbnailSelection {
  mediaAssetStableId: string | null;
  timeSeconds: number | null;
}

export interface ExerciseMediaSnapshot {
  stableId: string;
  mediaAssetStableId: string | null;
  url: string;
  /**
   * How this media is *projected* today. A public Managed Media Asset projects
   * as an External Media Reference (migration 0011), so this says `external`
   * while the asset behind it is an image or a video. What the asset actually
   * is lives in the snapshot's `mediaAssetTypes`, deliberately outside this
   * item — an Exercise Media composition is validated strictly, and its fields
   * are what a coach composes, not what the catalogue knows.
   */
  mediaType: string;
  isPrimary: boolean;
  displayOrder: number;
  caption: string | null;
  accessibilityDescription: string | null;
  thumbnail: ThumbnailSelection | null;
}

export interface MediaUploadReservation {
  id: string;
  intendedMediaAssetStableId: string;
  provider: MediaProvider;
  providerAssetId: string | null;
  status: MediaUploadStatus;
  commandKey: string;
  originalFilename: string | null;
  expectedContentType: string | null;
  expectedSizeBytes: number | null;
  expectedDurationSeconds: number | null;
  uploadUrlExpiresAt: number | null;
  abandonAfter: number;
}

export interface MediaActionRecord {
  id: string;
  commandKey: string;
  mediaAssetStableId: string | null;
  actionType: string;
  actorIdentity: string;
  status: MediaActionStatus;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  error: Record<string, unknown> | null;
}

export interface MediaCatalogueCacheSnapshot {
  version: string;
  assets: MediaAsset[];
  cachedAt: number;
  complete: boolean;
  continuationToken: string | null;
}

export function legacyExerciseMediaSnapshot(stableId: string, url: string): ExerciseMediaSnapshot {
  return {
    stableId,
    mediaAssetStableId: null,
    url,
    mediaType: 'external',
    isPrimary: true,
    displayOrder: 0,
    caption: null,
    accessibilityDescription: null,
    thumbnail: null,
  };
}

/**
 * Asset-level facts an agent can infer from one sentence of dictation and a
 * reviewer can check at a glance (issue #210). Kept deliberately small and
 * objective; anything subjective or multi-valued per clip belongs in
 * `agentNotes`, not in a column.
 */
export const MEDIA_ROLES = ['demonstration', 'instruction', 'session-recap', 'reference'] as const;
export type MediaRole = typeof MEDIA_ROLES[number];

export const MEDIA_RECORDED_WITH = ['coach', 'client-session', 'stock', 'ai-generated'] as const;
export type MediaRecordedWith = typeof MEDIA_RECORDED_WITH[number];

/** Mirrors Caption Track origin: agent-written notes stay `generated` until a person marks them `reviewed`. */
export const AGENT_NOTES_ORIGINS = ['generated', 'reviewed'] as const;
export type AgentNotesOrigin = typeof AGENT_NOTES_ORIGINS[number];

export const AGENT_NOTES_MAX_LENGTH = 20000;
