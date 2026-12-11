import type { Page } from '@playwright/test';

/**
 * The text labels in the unsent mark-up draft FrameMarkup keeps in IndexedDB
 * for one client video, one list per still. FrameMarkup saves the draft after
 * every change without saying when the save lands, so a spec that reloads polls
 * this until its last change is stored (#380). Empty while there is no draft.
 */
export function savedDraftLabels(page: Page, sourceMessageId: string): Promise<string[][]> {
  return page.evaluate(sourceMessageId => new Promise<string[][]>((resolve, reject) => {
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
        const frames = (read.result?.frames ?? []) as { shapes: { tool: string; text?: string }[] }[];
        resolve(frames.map(frame => frame.shapes.filter(shape => shape.tool === 'text').map(shape => shape.text ?? '')));
      };
    };
  }), sourceMessageId);
}
