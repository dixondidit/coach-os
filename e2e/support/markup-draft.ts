import type { Page } from '@playwright/test';

type DraftShape = { tool: string; text?: string; at?: { x: number; y: number }; points?: { x: number; y: number }[] };

/**
 * The marks in the unsent mark-up Coach OS holds for one client video (issue
 * #79), one list per still, for the client whose workspace `page` shows. A
 * spec that reloads polls this until its last change is stored (#380). Empty
 * while there is no draft.
 */
export async function savedDraftShapes(page: Page, sourceMessageId: string): Promise<DraftShape[][]> {
  const email = decodeURIComponent(new URL(page.url()).pathname.split('/')[2]!);
  const response = await page.request.get(new URL(`/api/client-communication/drafts?${new URLSearchParams({ email, key: `video:${sourceMessageId}` })}`, page.url()).href);
  const { draft } = await response.json() as { draft: { content: { frames: { shapes: DraftShape[] }[] } } | null };
  return draft?.content.frames.map(frame => frame.shapes) ?? [];
}

/** The draft's text labels, one list per still. */
export async function savedDraftLabels(page: Page, sourceMessageId: string): Promise<string[][]> {
  return (await savedDraftShapes(page, sourceMessageId)).map(shapes => shapes.filter(shape => shape.tool === 'text').map(shape => shape.text ?? ''));
}
