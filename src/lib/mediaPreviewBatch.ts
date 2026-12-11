import { z } from 'zod';
import { logEvent } from './logEvent';
import { MediaWorkflowError } from './mediaImageWorkflow';

export const MEDIA_PREVIEW_BATCH_LIMIT = 24;
export const MEDIA_PREVIEW_SIGNING_CONCURRENCY = 5;

const previewRequestSchema = z.object({
  stableId: z.string().trim().min(1).max(200),
  timeSeconds: z.number().finite().nonnegative().nullable(),
}).strict();

export const mediaPreviewBatchSchema = z.object({
  requests: z.array(previewRequestSchema).min(1).max(MEDIA_PREVIEW_BATCH_LIMIT),
}).strict();

export type MediaPreviewRequest = z.infer<typeof previewRequestSchema>;

export type MediaPreview = { url: string; expiresAt: number };

export type MediaPreviewBatchResult = {
  stableId: string;
  timeSeconds: number | null;
} & (
  | { preview: MediaPreview; error?: never; status?: never }
  | { preview?: never; error: string; status: number }
);

function previewRequestKey({ stableId, timeSeconds }: MediaPreviewRequest) {
  return `${stableId}\u0000${timeSeconds === null ? 'image' : String(timeSeconds)}`;
}

function previewFailure(request: MediaPreviewRequest, cause: unknown): MediaPreviewBatchResult {
  if (cause instanceof MediaWorkflowError) {
    return { ...request, error: cause.message, status: cause.status };
  }
  logEvent('media.preview-failed', { route: '/api/admin/media/assets/previews', status: 500, stableId: request.stableId }, cause);
  return { ...request, error: 'Managed media preview is unavailable', status: 500 };
}

/**
 * Signs each distinct preview once while preserving the caller's request order.
 * Per-asset failures are values so a bad or unavailable asset does not discard
 * the other short-lived URLs in the batch.
 */
export async function signMediaPreviewBatch(
  requests: MediaPreviewRequest[],
  sign: (request: MediaPreviewRequest) => Promise<MediaPreview>,
  concurrency = MEDIA_PREVIEW_SIGNING_CONCURRENCY,
): Promise<MediaPreviewBatchResult[]> {
  const distinct = [...new Map(requests.map((request) => [previewRequestKey(request), request])).values()];
  const results = new Map<string, MediaPreviewBatchResult>();
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), distinct.length) }, async () => {
    while (next < distinct.length) {
      const request = distinct[next++];
      try {
        results.set(previewRequestKey(request), { ...request, preview: await sign(request) });
      } catch (cause) {
        results.set(previewRequestKey(request), previewFailure(request, cause));
      }
    }
  });
  await Promise.all(workers);
  return requests.map((request) => results.get(previewRequestKey(request))!);
}
