import type { CompareLayout, Shape } from './frameMarkup';

/**
 * Unsent frame markup survives a reload (issue #289). One draft per client
 * video: the stills grabbed from it, keyed within the draft by frame time, each
 * with its marks, plus the reply's text. The grabbed frame is kept as a
 * lossless PNG so the sent still is the frame the coach saw. Sending or discarding
 * the reply deletes the draft. `messageId` is the reply's identity, chosen when
 * the draft starts, so a retried send stores the reply once.
 */
export type MarkupDraftFrame = {
  timeMs: number; width: number; height: number; image: Blob; shapes: Shape[];
  /**
   * A compare still (issue #293): `image` is the panels put together in
   * `layout`, and `shapes` are drawn over that. The panels are kept so the
   * layout can still change after a reload. Older drafts have none.
   */
  compare?: { layout: CompareLayout; panels: MarkupDraftPanel[] };
};
/** One picture in a compare still: a grabbed frame (its time) or a library demo still (`timeMs` null). */
export type MarkupDraftPanel = { timeMs: number | null; label: string; width: number; height: number; image: Blob };
export type MarkupDraft = {
  sourceMessageId: string;
  /** The Communication endpoint the draft belongs to, which names the client. */
  scope: string;
  conversationId: string;
  title: string;
  messageId: string;
  frames: MarkupDraftFrame[];
  body: string;
  notify: boolean;
  updatedAt: number;
};

const DATABASE = 'coach-os-frame-markup';
const STORE = 'drafts';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE, { keyPath: 'sourceMessageId' });
      store.createIndex('scope', 'scope');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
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

export const loadMarkupDraft = (sourceMessageId: string) => run<MarkupDraft | undefined>('readonly', store => store.get(sourceMessageId));
export const saveMarkupDraft = (draft: MarkupDraft) => run('readwrite', store => store.put(draft)).then(() => undefined);
export const deleteMarkupDraft = (sourceMessageId: string) => run('readwrite', store => store.delete(sourceMessageId)).then(() => undefined);
/** This client's unsent markup, newest first. */
export const listMarkupDrafts = (scope: string) => run<MarkupDraft[]>('readonly', store => store.index('scope').getAll(scope))
  .then(drafts => drafts.sort((a, b) => b.updatedAt - a.updatedAt));
