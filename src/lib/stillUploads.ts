import { COACH_IMAGE_UPLOAD_WINDOW_MS } from './coachReplyLimits';

/**
 * A still upload that had not finished (issue #604): a stored coach reply
 * whose images were still on their way to Cloudflare Images when the page
 * went away. The surface that sends it inserts it once the reply is stored and
 * before any bytes go, records each image as it lands, and deletes it when the
 * upload finishes, is refused, or is dismissed. After a reload the same surface
 * offers it again; Retry sends the unlanded images to the same upload URLs and
 * confirms the same message, so nothing is stored or uploaded twice. Once the
 * upload window closes the server takes no more bytes, so a job with images
 * still to send is deleted; one whose images all landed only needs its
 * confirmation, which the server still takes, so it is kept a day longer.
 * `scope` is the surface and client it belongs to: Messages' Communication
 * endpoint (which names the client) or the live tray's `live-session:<email>`.
 */
export type StillUpload = {
  messageId: string;
  scope: string;
  conversationId: string | null;
  files: File[];
  /** Each image's one-time upload URL, with when the server said it stops taking bytes. */
  uploads: { position: number; url: string; expiresAt?: number }[];
  landed: number[];
  savedAt: number;
  /** When the server stops taking the bytes: the earliest time it gave for the upload URLs. */
  expiresAt: number;
};

/** How long a job whose images all landed is kept for its confirmation after the upload window closes. */
export const STILL_CONFIRM_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * A new job's record. Its window closes when the server said the upload URLs
 * do (a start that was retried returns the first start's URLs, with less time
 * left), or a full window from now when the server gave no time.
 */
export function newStillUpload(job: Omit<StillUpload, 'savedAt' | 'expiresAt'>, now = Date.now()): StillUpload {
  const served = job.uploads.flatMap(upload => (typeof upload.expiresAt === 'number' ? [upload.expiresAt] : []));
  return { ...job, savedAt: now, expiresAt: served.length ? Math.min(...served) : now + COACH_IMAGE_UPLOAD_WINDOW_MS };
}

/** Whether a job can never finish: its upload window closed with images still to send, or its confirmation went unsent for a day after. */
export function stillUploadExpired(upload: Pick<StillUpload, 'expiresAt' | 'uploads' | 'landed'>, now: number) {
  const owed = upload.uploads.some(slot => !upload.landed.includes(slot.position));
  return (owed ? upload.expiresAt : upload.expiresAt + STILL_CONFIRM_RETRY_MS) <= now;
}

/** The unfinished upload a surface offers after a reload: the oldest unexpired one stored for exactly its scope, so one client's stills never go to another's thread. */
export function restorableStillUpload(uploads: StillUpload[], scope: string, now: number) {
  return uploads.filter(upload => upload.scope === scope && upload.files.length > 0 && !stillUploadExpired(upload, now)).sort((a, b) => a.savedAt - b.savedAt)[0] ?? null;
}

// Its own database, apart from the markup drafts, so adding it never has to upgrade (and so never blocks) theirs.
const DATABASE = 'coach-os-still-uploads';
const STORE = 'uploads';

/**
 * Opens the database and deletes every job whose window has closed, in every
 * scope. Settles as unavailable when an upgrade is blocked by another tab,
 * and closes when a newer tab wants to upgrade, so it never blocks one.
 */
function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'messageId' }).createIndex('scope', 'scope');
    request.onblocked = () => { blocked = true; reject(new Error('Still upload storage is blocked by another tab.')); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => db.close();
      const transaction = db.transaction(STORE, 'readwrite');
      const now = Date.now();
      transaction.objectStore(STORE).openCursor().onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
        if (!cursor) return;
        if (stillUploadExpired(cursor.value as StillUpload, now)) cursor.delete();
        cursor.continue();
      };
      transaction.oncomplete = () => resolve(db);
      transaction.onerror = transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  });
}

/** Runs `act` in one readwrite or readonly transaction and settles with what it returns once that commits. */
async function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      let result: T;
      act(transaction.objectStore(STORE), value => { result = value; });
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

// Storage is a convenience: when it is missing, blocked or fails, the upload carries on in memory as before.
/** Inserts a job, once, before its first byte goes. */
export const insertStillUpload = (upload: StillUpload) => run<void>('readwrite', store => void store.put(upload)).catch(() => undefined);
/** Adds a landed image to a job, merged with what other tabs recorded; a job another tab deleted stays deleted. */
export const recordStillLanded = (messageId: string, position: number) => run<void>('readwrite', store => {
  const read = store.get(messageId);
  read.onsuccess = () => {
    const stored = read.result as StillUpload | undefined;
    if (stored && !stored.landed.includes(position)) store.put({ ...stored, landed: [...stored.landed, position] });
  };
}).catch(() => undefined);
/** Deletes a job; resolves once the delete commits, and says so when it could not. */
export const forgetStillUpload = (messageId: string) => run<void>('readwrite', store => void store.delete(messageId))
  .catch(failure => console.warn('The stored still upload could not be deleted; it may be offered again after a reload.', failure));
/** The client's unfinished still upload on one surface, or null. */
export const loadStillUpload = (scope: string) => run<StillUpload[]>('readonly', (store, done) => {
  const read = store.index('scope').getAll(scope);
  read.onsuccess = () => done(read.result);
}).then(uploads => restorableStillUpload(uploads, scope, Date.now()), () => null);
