import type { CompareLayout, Shape } from './frameMarkup';

/**
 * Mark-up drafts as each browser kept them, in IndexedDB, before they moved to
 * Coach OS (issue #79). They are only read and deleted now: `replyDrafts.ts`
 * imports each one, and deletes it here once Coach OS has it.
 */
type BrowserPanel = { timeMs: number | null; label: string; width: number; height: number; image: Blob };
export type BrowserDraft = {
  sourceMessageId: string;
  /** The Communication endpoint with the client's email in its query, or `live-session:<email>`. */
  scope: string;
  conversationId: string;
  title: string;
  messageId: string;
  /** In a compare still, `image` is the panels put together. */
  frames: { timeMs: number; width: number; height: number; image: Blob; shapes: Shape[]; compare?: { layout: CompareLayout; panels: BrowserPanel[] } }[];
  body: string;
  notify: boolean;
  updatedAt: number;
};

const DATABASE = 'coach-os-frame-markup';
const STORE = 'drafts';

/** Null when this browser never kept a draft, so none is created. */
function open(): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { resolve(null); return; }
    const request = indexedDB.open(DATABASE);
    let absent = false;
    request.onupgradeneeded = () => { absent = true; request.transaction!.abort(); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => absent ? resolve(null) : reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  const db = await open();
  if (!db) return null;
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = act(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

function scopeEmail(scope: string) {
  const email = scope.startsWith('live-session:') ? scope.slice('live-session:'.length) : new URLSearchParams(scope.split('?')[1]).get('email');
  return email?.trim().toLowerCase();
}

/** One client's, from Messages and from live calls. */
export const listBrowserDrafts = async (email: string) => (await run<BrowserDraft[]>('readonly', store => store.getAll()) ?? []).filter(draft => scopeEmail(draft.scope) === email);
export const deleteBrowserDraft = (sourceMessageId: string) => run('readwrite', store => store.delete(sourceMessageId));
