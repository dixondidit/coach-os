import {
  indexedDbLiveAudioStore,
  stitchLiveAudioFile,
  type LiveAudioStore,
  type StoredLiveRecording,
} from './liveSessionAudioStore';

/**
 * Uploads stitched dual-channel live session audio to `POST /api/session-jobs`
 * and recovers unsent IndexedDB recordings after a browser refresh or crash (#581).
 *
 * Always re-checks BOTH `enabled` and `revision === meta.recordingRevision`
 * before uploading so a revoked or Off→On toggled client never uploads
 * recovered or in-flight audio from an earlier consent revision.
 */

/** A `status: 'recording'` entry updated more recently than this may still be live in another tab. */
export const ACTIVE_RECORDING_STALE_MS = 45_000;

export type LiveAudioUploadOutcome =
  | { status: 'uploaded'; sessionId: string; liveSessionId: string }
  | { status: 'skipped'; sessionId: string | null; liveSessionId: string; message: string }
  | { status: 'discarded-revoked'; liveSessionId: string; message: string }
  | { status: 'failed'; liveSessionId: string; message: string };

export type LiveAudioRecoveryResult = {
  uploaded: Array<{ liveSessionId: string; sessionId: string }>;
  skipped: number;
  discarded: number;
  failed: Array<{ meta: StoredLiveRecording; message: string }>;
  /** Milliseconds until a skipped fresh `recording` entry becomes eligible for recovery, or null. */
  nextRetryInMs: number | null;
};

type RecordingPreferenceSnapshot = { enabled: boolean; revision: number };

async function fetchRecordingPreference(email: string, fetchFn: typeof fetch): Promise<RecordingPreferenceSnapshot | null> {
  try {
    const response = await fetchFn(`/api/session-recording-settings?email=${encodeURIComponent(email)}`, {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null) as { recording?: { enabled?: boolean; revision?: number } } | null;
    if (typeof data?.recording?.enabled === 'boolean' && typeof data?.recording?.revision === 'number') {
      return { enabled: data.recording.enabled, revision: data.recording.revision };
    }
    return null;
  } catch {
    return null;
  }
}

function consentMatchesRecording(pref: RecordingPreferenceSnapshot, meta: StoredLiveRecording): boolean {
  return pref.enabled && pref.revision === meta.recordingRevision;
}

export async function uploadLiveSessionAudio(options: {
  meta: StoredLiveRecording;
  file: File;
  store?: LiveAudioStore;
  fetchFn?: typeof fetch;
}): Promise<LiveAudioUploadOutcome> {
  const store = options.store ?? indexedDbLiveAudioStore;
  const fetchFn = options.fetchFn ?? fetch;

  const pref = await fetchRecordingPreference(options.meta.clientEmail, fetchFn);
  if (pref === null) {
    return {
      status: 'failed',
      liveSessionId: options.meta.liveSessionId,
      message: 'Could not verify recording consent before uploading.',
    };
  }
  if (!consentMatchesRecording(pref, options.meta)) {
    await store.deleteRecording(options.meta.liveSessionId).catch(() => {});
    return {
      status: 'discarded-revoked',
      liveSessionId: options.meta.liveSessionId,
      message: 'Recording consent was turned off or changed; local audio was discarded.',
    };
  }

  const form = new FormData();
  form.set('email', options.meta.clientEmail);
  form.set('kind', 'session');
  form.set('date', options.meta.date);
  form.set('title', options.meta.title);
  form.set('idempotencyKey', `live-session:${options.meta.liveSessionId}`);
  form.set('liveSessionId', options.meta.liveSessionId);
  form.set('recordingStartedAtMs', String(options.meta.startedAt));
  form.set('audioLayout', 'stereo-coach-client');
  form.set('expectedRecordingRevision', String(options.meta.recordingRevision));
  form.set('file', options.file);

  try {
    const response = await fetchFn('/api/session-jobs', { method: 'POST', body: form });
    const data = await response.json().catch(() => null) as {
      sessionId?: string | null;
      audioArchived?: boolean;
      reason?: string;
      error?: string;
      code?: string;
    } | null;
    if (response.ok && data?.audioArchived === false) {
      await store.deleteRecording(options.meta.liveSessionId).catch(() => {});
      return {
        status: 'skipped',
        sessionId: typeof data.sessionId === 'string' ? data.sessionId : null,
        liveSessionId: options.meta.liveSessionId,
        message: data.reason === 'purged'
          ? 'This live recording was previously deleted; stale local copy discarded.'
          : 'This session was already finalized; stale local copy discarded.',
      };
    }
    if (response.ok && typeof data?.sessionId === 'string' && data.sessionId) {
      await store.deleteRecording(options.meta.liveSessionId).catch(() => {});
      return { status: 'uploaded', sessionId: data.sessionId, liveSessionId: options.meta.liveSessionId };
    }
    if (data?.code === 'recording_off' || data?.code === 'recording_changed') {
      await store.deleteRecording(options.meta.liveSessionId).catch(() => {});
      return {
        status: 'discarded-revoked',
        liveSessionId: options.meta.liveSessionId,
        message: data.error || 'Recording consent was turned off or changed; local audio was discarded.',
      };
    }
    return {
      status: 'failed',
      liveSessionId: options.meta.liveSessionId,
      message: data?.error || `Audio upload failed (${response.status}).`,
    };
  } catch (error) {
    return {
      status: 'failed',
      liveSessionId: options.meta.liveSessionId,
      message: error instanceof Error ? error.message : 'Audio upload failed.',
    };
  }
}

export async function recoverPendingLiveRecordings(options: {
  email: string;
  excludeSessionIds?: ReadonlySet<string>;
  store?: LiveAudioStore;
  fetchFn?: typeof fetch;
  now?: () => number;
  staleRecordingMs?: number;
}): Promise<LiveAudioRecoveryResult> {
  const store = options.store ?? indexedDbLiveAudioStore;
  const fetchFn = options.fetchFn ?? fetch;
  const nowMs = (options.now ?? Date.now)();
  const staleMs = options.staleRecordingMs ?? ACTIVE_RECORDING_STALE_MS;

  const pending: StoredLiveRecording[] = [];
  let nextRetryInMs: number | null = null;
  for (const item of await store.listForClient(options.email)) {
    if (options.excludeSessionIds?.has(item.liveSessionId)) continue;
    // Do not race an active recorder (in this tab or another tab) that is still flushing chunks.
    if (item.status === 'recording') {
      const remaining = staleMs - (nowMs - item.updatedAt);
      if (remaining > 0) {
        const waitMs = remaining + 500;
        nextRetryInMs = nextRetryInMs === null ? waitMs : Math.min(nextRetryInMs, waitMs);
        continue;
      }
    }
    pending.push(item);
  }

  if (!pending.length) {
    return { uploaded: [], skipped: 0, discarded: 0, failed: [], nextRetryInMs };
  }

  const pref = await fetchRecordingPreference(options.email, fetchFn);
  if (pref === null) {
    return {
      uploaded: [],
      skipped: 0,
      discarded: 0,
      failed: pending.map((meta) => ({ meta, message: 'Could not verify recording consent before uploading.' })),
      nextRetryInMs,
    };
  }

  const uploaded: Array<{ liveSessionId: string; sessionId: string }> = [];
  let skipped = 0;
  let discarded = 0;
  const failed: Array<{ meta: StoredLiveRecording; message: string }> = [];

  for (const item of pending) {
    if (!consentMatchesRecording(pref, item)) {
      await store.deleteRecording(item.liveSessionId).catch(() => {});
      discarded++;
      continue;
    }
    const loaded = await store.loadRecording(item.liveSessionId);
    if (!loaded) continue;
    const file = stitchLiveAudioFile(loaded.meta, loaded.blobs);
    if (!file) {
      await store.deleteRecording(item.liveSessionId).catch(() => {});
      discarded++;
      continue;
    }
    const outcome = await uploadLiveSessionAudio({ meta: loaded.meta, file, store, fetchFn });
    if (outcome.status === 'uploaded') {
      uploaded.push({ liveSessionId: item.liveSessionId, sessionId: outcome.sessionId });
    } else if (outcome.status === 'skipped') {
      skipped++;
    } else if (outcome.status === 'discarded-revoked') {
      discarded++;
    } else {
      failed.push({ meta: loaded.meta, message: outcome.message });
    }
  }

  return { uploaded, skipped, discarded, failed, nextRetryInMs };
}
