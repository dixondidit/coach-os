import type { D1Database } from '@cloudflare/workers-types';
import type { MediaProvider, MediaType } from './mediaModel';

export interface MediaReuseEvidence {
  provider: MediaProvider;
  providerAssetId?: string | null;
  mediaType: MediaType;
  filename: string | null;
  sizeBytes: number | null;
  durationSeconds: number | null;
  contentFingerprint: string | null;
}

export interface MediaReuseCandidate {
  stableId: string;
  title: string;
  provider: MediaProvider;
  providerAssetId: string;
  mediaType: MediaType;
  filename: string | null;
  sizeBytes: number | null;
  durationSeconds: number | null;
  evidence: string[];
}

type CandidateRow = Omit<MediaReuseCandidate, 'evidence'> & { contentFingerprint: string | null };

export async function findMediaReuseCandidates(db: D1Database, evidence: MediaReuseEvidence) {
  const result = await db.prepare(`
    SELECT stable_id AS stableId, title, provider, provider_asset_id AS providerAssetId,
           media_type AS mediaType, original_filename AS filename, size_bytes AS sizeBytes,
           duration_seconds AS durationSeconds, content_fingerprint AS contentFingerprint
    FROM media_assets
    WHERE management_status = 'managed' AND lifecycle_status = 'active' AND provider_status = 'ready'
    ORDER BY lower(title), stable_id
  `).all<CandidateRow>();
  const exactMatches: MediaReuseCandidate[] = [];
  const possibleMatches: MediaReuseCandidate[] = [];

  for (const candidate of result.results || []) {
    if (evidence.contentFingerprint && candidate.contentFingerprint) {
      if (candidate.contentFingerprint === evidence.contentFingerprint) {
        exactMatches.push(withEvidence(candidate, ['content fingerprint']));
      }
      continue;
    }
    const weakEvidence = duplicateEvidence(evidence, candidate);
    if (weakEvidence.includes('provider identity') || weakEvidence.length >= 2) {
      possibleMatches.push(withEvidence(candidate, weakEvidence));
    }
  }

  possibleMatches.sort((left, right) => right.evidence.length - left.evidence.length
    || left.title.localeCompare(right.title)
    || left.stableId.localeCompare(right.stableId));
  return { exactMatches, possibleMatches };
}

function duplicateEvidence(incoming: MediaReuseEvidence, candidate: CandidateRow) {
  const evidence: string[] = [];
  if (incoming.mediaType !== candidate.mediaType) return evidence;
  if (incoming.providerAssetId
    && incoming.provider === candidate.provider
    && incoming.providerAssetId === candidate.providerAssetId) evidence.push('provider identity');
  if (incoming.filename && candidate.filename
    && incoming.filename.trim().toLocaleLowerCase() === candidate.filename.trim().toLocaleLowerCase()) evidence.push('filename');
  if (incoming.sizeBytes !== null && candidate.sizeBytes === incoming.sizeBytes) evidence.push('size');
  if (incoming.durationSeconds !== null && candidate.durationSeconds !== null
    && Math.abs(incoming.durationSeconds - candidate.durationSeconds) <= 0.05) evidence.push('duration');
  return evidence;
}

function withEvidence(candidate: CandidateRow, evidence: string[]): MediaReuseCandidate {
  return {
    stableId: candidate.stableId,
    title: candidate.title,
    provider: candidate.provider,
    providerAssetId: candidate.providerAssetId,
    mediaType: candidate.mediaType,
    filename: candidate.filename,
    sizeBytes: candidate.sizeBytes,
    durationSeconds: candidate.durationSeconds,
    evidence,
  };
}
