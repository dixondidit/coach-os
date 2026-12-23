import type { D1Database, R2Bucket, ReadableStream as WorkerStream } from '@cloudflare/workers-types';
import { z } from 'zod';
import { abortReplayUpload, claimReplays, pendingReplay, publishReplay, recordReplayUpload } from './clientVideoReplays';

const PART_SIZE = 16 * 1024 ** 2;
const ticket = z.string().regex(/^[0-9a-f]{32}$/);
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }),
  z.object({ action: z.literal('start'), ticket }),
  z.object({ action: z.literal('complete'), ticket, parts: z.array(z.object({
    partNumber: z.number().int().positive(), etag: z.string().min(1),
  })).min(1).max(10_000) }),
]);

const reply = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } });
const stale = () => reply({ error: 'Playback copy no longer pending' }, 409);

/** Only the archive service can call this. Every step resolves the current
 * attempt in D1. Neither an object key nor a multipart ID is an input. */
export async function replayUpload(db: D1Database, bucket: R2Bucket, request: Request) {
  if (request.method === 'PUT') {
    const attempt = request.headers.get('X-Replay-Ticket') ?? '';
    const part = Number(request.headers.get('X-Replay-Part'));
    const copy = await pendingReplay(db, attempt);
    if (!copy?.upload_id) return stale();
    const length = Math.min(PART_SIZE, copy.size - (part - 1) * PART_SIZE);
    if (!Number.isSafeInteger(part) || part < 1 || length <= 0 || !request.body ||
        Number(request.headers.get('Content-Length')) !== length) return reply({ error: 'Invalid part' }, 400);
    const upload = bucket.resumeMultipartUpload(copy.object_key, copy.upload_id);
    return reply(await upload.uploadPart(part, request.body as unknown as WorkerStream));
  }

  const parsed = command.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return reply({ error: 'Invalid replay request' }, 400);
  const input = parsed.data;
  if (input.action === 'claim') return reply({ videos: await claimReplays(db) });

  const copy = await pendingReplay(db, input.ticket);
  if (!copy) return stale();

  if (input.action === 'start') {
    // The last run may have completed the object and lost its D1 acknowledgement.
    const existing = await bucket.head(copy.object_key);
    if (existing?.size === copy.size) {
      return await publishReplay(db, input.ticket, existing.etag) ? reply({ ready: true }) : stale();
    }
    await abortReplayUpload(bucket, copy);
    const upload = await bucket.createMultipartUpload(copy.object_key, { httpMetadata: { contentType: 'video/mp4' } });
    if (!await recordReplayUpload(db, input.ticket, upload.uploadId)) {
      await upload.abort();
      return stale();
    }
    return reply({ partSize: PART_SIZE });
  }

  if (!copy.upload_id) return stale();
  if (input.parts.length !== Math.ceil(copy.size / PART_SIZE) ||
      input.parts.some((part, index) => part.partNumber !== index + 1)) return reply({ error: 'Invalid parts' }, 400);
  const object = await bucket.resumeMultipartUpload(copy.object_key, copy.upload_id).complete(input.parts);
  if (object.size !== copy.size) return reply({ error: 'Incomplete playback copy' }, 409);
  // Re-check access after the R2 operation too. An interrupted publish stays
  // private until the next job recovers it or the deletion sweep removes it.
  if (await publishReplay(db, input.ticket, object.etag)) return reply({ ready: true });
  // Deletion may have run while complete() was in flight. Remove any late
  // object, but leave a newer attempt's copy alone.
  const retained = await db.prepare(`SELECT 1 FROM client_video_replays
    WHERE object_key = ? AND message_id IS NOT NULL AND state IN ('ready', 'pending')`)
    .bind(copy.object_key).first();
  if (!retained) await bucket.delete(copy.object_key);
  return stale();
}
