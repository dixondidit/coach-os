/**
 * IndexedDB chunk durability for local dual-channel live session audio (#581).
 *
 * Mirrors the durability pattern of `src/lib/markupDrafts.ts`: every 10-second
 * `MediaRecorder` chunk is flushed to IndexedDB so a browser refresh or tab
 * crash never loses audio. On normal call end (or recovery on reload), chunks
 * are stitched into one `.webm` and uploaded to `POST /api/session-jobs`, then
 * deleted. Mid-call consent revocation deletes metadata and every chunk in a
 * single transaction.
 */

export type StoredLiveRecordingStatus = 'recording' | 'pending-upload';

export type StoredLiveRecording = {
  liveSessionId: string;
  clientEmail: string;
  date: string;
  title: string;
  mimeType: string;
  recordingRevision: number;
  startedAt: number;
  updatedAt: number;
  status: StoredLiveRecordingStatus;
};

export type StoredLiveAudioChunk = {
  liveSessionId: string;
  seq: number;
  blob: Blob;
  createdAt: number;
};

export interface LiveAudioStore {
  createRecording(meta: StoredLiveRecording): Promise<void>;
  appendChunk(liveSessionId: string, seq: number, blob: Blob, startedAt?: number): Promise<void>;
  markPendingUpload(liveSessionId: string): Promise<void>;
  loadRecording(liveSessionId: string): Promise<{ meta: StoredLiveRecording; blobs: Blob[] } | null>;
  listForClient(clientEmail: string): Promise<StoredLiveRecording[]>;
  deleteRecording(liveSessionId: string): Promise<void>;
}

const DATABASE = 'coach-os-live-audio';
const RECORDINGS_STORE = 'recordings';
const CHUNKS_STORE = 'chunks';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(RECORDINGS_STORE)) {
        const recordings = db.createObjectStore(RECORDINGS_STORE, { keyPath: 'liveSessionId' });
        recordings.createIndex('clientEmail', 'clientEmail');
      }
      if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
        const chunks = db.createObjectStore(CHUNKS_STORE, { keyPath: ['liveSessionId', 'seq'] });
        chunks.createIndex('liveSessionId', 'liveSessionId');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withTransaction<T>(
  stores: string[],
  mode: IDBTransactionMode,
  act: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  const db = await openDatabase();
  try {
    const tx = db.transaction(stores, mode);
    const completion = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    const result = await act(tx);
    await completion;
    return result;
  } finally {
    db.close();
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function createIndexedDbLiveAudioStore(): LiveAudioStore {
  return {
    async createRecording(meta) {
      await withTransaction([RECORDINGS_STORE], 'readwrite', async (tx) => {
        await requestResult(tx.objectStore(RECORDINGS_STORE).put(meta));
      });
    },
    async appendChunk(liveSessionId, seq, blob, startedAt) {
      const now = Date.now();
      await withTransaction([RECORDINGS_STORE, CHUNKS_STORE], 'readwrite', async (tx) => {
        const recordings = tx.objectStore(RECORDINGS_STORE);
        const existing = await requestResult(recordings.get(liveSessionId) as IDBRequest<StoredLiveRecording | undefined>);
        // If the recording was discarded before this chunk flushed, drop the chunk silently.
        if (!existing) return;
        const chunk: StoredLiveAudioChunk = { liveSessionId, seq, blob, createdAt: now };
        await requestResult(tx.objectStore(CHUNKS_STORE).put(chunk));
        await requestResult(recordings.put({ ...existing, startedAt: startedAt ?? existing.startedAt, updatedAt: now }));
      });
    },
    async markPendingUpload(liveSessionId) {
      await withTransaction([RECORDINGS_STORE], 'readwrite', async (tx) => {
        const recordings = tx.objectStore(RECORDINGS_STORE);
        const existing = await requestResult(recordings.get(liveSessionId) as IDBRequest<StoredLiveRecording | undefined>);
        if (!existing) return;
        await requestResult(recordings.put({ ...existing, status: 'pending-upload', updatedAt: Date.now() }));
      });
    },
    async loadRecording(liveSessionId) {
      return withTransaction([RECORDINGS_STORE, CHUNKS_STORE], 'readonly', async (tx) => {
        const meta = await requestResult(tx.objectStore(RECORDINGS_STORE).get(liveSessionId) as IDBRequest<StoredLiveRecording | undefined>);
        if (!meta) return null;
        const chunks = await requestResult(
          tx.objectStore(CHUNKS_STORE).index('liveSessionId').getAll(IDBKeyRange.only(liveSessionId)) as IDBRequest<StoredLiveAudioChunk[]>,
        );
        chunks.sort((a, b) => a.seq - b.seq);
        return { meta, blobs: chunks.map((chunk) => chunk.blob) };
      });
    },
    async listForClient(clientEmail) {
      const normalized = clientEmail.trim().toLowerCase();
      return withTransaction([RECORDINGS_STORE], 'readonly', async (tx) => {
        const rows = await requestResult(
          tx.objectStore(RECORDINGS_STORE).index('clientEmail').getAll(IDBKeyRange.only(normalized)) as IDBRequest<StoredLiveRecording[]>,
        );
        return rows.sort((a, b) => b.startedAt - a.startedAt);
      });
    },
    async deleteRecording(liveSessionId) {
      await withTransaction([RECORDINGS_STORE, CHUNKS_STORE], 'readwrite', async (tx) => {
        tx.objectStore(RECORDINGS_STORE).delete(liveSessionId);
        const chunkIndex = tx.objectStore(CHUNKS_STORE).index('liveSessionId');
        await new Promise<void>((resolve, reject) => {
          const cursorReq = chunkIndex.openKeyCursor(IDBKeyRange.only(liveSessionId));
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) { resolve(); return; }
            tx.objectStore(CHUNKS_STORE).delete(cursor.primaryKey);
            cursor.continue();
          };
          cursorReq.onerror = () => reject(cursorReq.error);
        });
      });
    },
  };
}

/** In-memory `LiveAudioStore` for Node unit tests. */
export function createMemoryLiveAudioStore(): LiveAudioStore {
  const recordings = new Map<string, StoredLiveRecording>();
  const chunks = new Map<string, StoredLiveAudioChunk[]>();

  return {
    async createRecording(meta) {
      recordings.set(meta.liveSessionId, { ...meta });
      if (!chunks.has(meta.liveSessionId)) chunks.set(meta.liveSessionId, []);
    },
    async appendChunk(liveSessionId, seq, blob, startedAt) {
      const existing = recordings.get(liveSessionId);
      if (!existing) return;
      const list = chunks.get(liveSessionId) ?? [];
      list.push({ liveSessionId, seq, blob, createdAt: Date.now() });
      chunks.set(liveSessionId, list);
      recordings.set(liveSessionId, { ...existing, startedAt: startedAt ?? existing.startedAt, updatedAt: Date.now() });
    },
    async markPendingUpload(liveSessionId) {
      const existing = recordings.get(liveSessionId);
      if (existing) recordings.set(liveSessionId, { ...existing, status: 'pending-upload', updatedAt: Date.now() });
    },
    async loadRecording(liveSessionId) {
      const meta = recordings.get(liveSessionId);
      if (!meta) return null;
      const list = [...(chunks.get(liveSessionId) ?? [])].sort((a, b) => a.seq - b.seq);
      return { meta: { ...meta }, blobs: list.map((item) => item.blob) };
    },
    async listForClient(clientEmail) {
      const normalized = clientEmail.trim().toLowerCase();
      return [...recordings.values()]
        .filter((row) => row.clientEmail === normalized)
        .sort((a, b) => b.startedAt - a.startedAt)
        .map((row) => ({ ...row }));
    },
    async deleteRecording(liveSessionId) {
      recordings.delete(liveSessionId);
      chunks.delete(liveSessionId);
    },
  };
}

export const indexedDbLiveAudioStore = createIndexedDbLiveAudioStore();

function extensionForMime(mimeType: string): string {
  const base = mimeType.split(';')[0].trim().toLowerCase();
  if (base === 'audio/mp4') return '.m4a';
  if (base === 'audio/ogg') return '.ogg';
  return '.webm';
}

/** Stitches persisted chunks into a single audio `File` ready for `POST /api/session-jobs`. */
export function stitchLiveAudioFile(meta: StoredLiveRecording, blobs: readonly Blob[]): File | null {
  const nonEmpty = blobs.filter((blob) => blob.size > 0);
  if (!nonEmpty.length) return null;
  const baseMime = meta.mimeType.split(';')[0].trim().toLowerCase() || 'audio/webm';
  const type = /^(audio|video)\//i.test(baseMime) ? baseMime : 'audio/webm';
  const filename = `live-session-${meta.date}-${meta.liveSessionId.slice(0, 8)}${extensionForMime(type)}`;
  return new File(nonEmpty, filename, { type });
}
