import type { Page } from '@playwright/test';

type DraftShape = { tool: string; text?: string; at?: { x: number; y: number }; points?: { x: number; y: number }[] };

/**
 * The marks in the unsent mark-up draft FrameMarkup keeps in IndexedDB
 * for one client video, one list per still. FrameMarkup saves the draft after
 * every change without saying when the save lands, so a spec that reloads polls
 * this until its last change is stored (#380). Empty while there is no draft.
 */
export function savedDraftShapes(page: Page, sourceMessageId: string): Promise<DraftShape[][]> {
  return page.evaluate(sourceMessageId => new Promise<DraftShape[][]>((resolve, reject) => {
    const opened = indexedDB.open('coach-os-frame-markup');
    // Never create the database here: FrameMarkup's own open would then skip
    // the upgrade that makes its store.
    let absent = false;
    opened.onupgradeneeded = () => { absent = true; opened.transaction!.abort(); };
    opened.onerror = () => absent ? resolve([]) : reject(opened.error);
    opened.onsuccess = () => {
      const db = opened.result;
      const read = db.transaction('drafts', 'readonly').objectStore('drafts').get(sourceMessageId);
      read.onerror = () => { db.close(); reject(read.error); };
      read.onsuccess = () => {
        db.close();
        const frames = (read.result?.frames ?? []) as { shapes: DraftShape[] }[];
        resolve(frames.map(frame => frame.shapes));
      };
    };
  }), sourceMessageId);
}

/** The draft's text labels, one list per still. */
export async function savedDraftLabels(page: Page, sourceMessageId: string): Promise<string[][]> {
  return (await savedDraftShapes(page, sourceMessageId)).map(shapes => shapes.filter(shape => shape.tool === 'text').map(shape => shape.text ?? ''));
}
