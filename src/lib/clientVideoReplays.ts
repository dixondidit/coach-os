import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { activeClientCondition } from './activeClient';
import { parseByteRange } from './byteRange';
import { CLIENT_VIDEO_RETENTION_DAYS, CLIENT_VIDEO_ARCHIVE_WARNING_DAYS } from './clientVideoLimits';

const DAY = 86_400_000;
const STREAM_MS = CLIENT_VIDEO_RETENTION_DAYS * DAY;
const LEAD_MS = CLIENT_VIDEO_ARCHIVE_WARNING_DAYS * DAY;

const SUBMISSIONS = `client_message_videos v
  JOIN client_messages m ON m.id = v.message_id AND m.sender = 'client'
  JOIN client_conversations c ON c.id = m.conversation_id AND c.client_email = v.client_email`;

// UTC anniversary of the original upload, clamping Feb 29 to Feb 28.
// SQLite's default '+2 years' rolls leap day forward to March 1.
const EXPIRES = `(unixepoch(v.created_at / 1000, 'unixepoch', '+2 years',
  CASE strftime('%m%d', v.created_at / 1000, 'unixepoch') WHEN '0229' THEN '-1 day' ELSE '+0 days' END)
  * 1000 + v.created_at % 1000)`;

// A manual exercise tag or an exercise conversation. Workout-only messages,
// coach replies and files in other archives never qualify.
const eligible = (now: string) => `v.status = 'ready' AND v.archived_at IS NOT NULL AND v.archive_size_bytes > 0
  AND (NULLIF(trim(v.exercise_name), '') IS NOT NULL OR NULLIF(trim(v.exercise_stable_id), '') IS NOT NULL
    OR NULLIF(trim(c.exercise_name), '') IS NOT NULL OR (c.workout_date IS NOT NULL AND c.occurrence_id IS NOT NULL))
  AND v.created_at + ${STREAM_MS - LEAD_MS} <= ${now} AND ${EXPIRES} > ${now}`;

// Shared by the signed-in Library query and the media route. Both join the
// submission to its client conversation and require current client access.
export const replayAvailable = (now: string) =>
  `(r.state = 'ready' AND v.created_at + ${STREAM_MS} <= ${now} AND ${eligible(now)})`;

export async function findReplay(db: D1Database, email: string, messageId: string, now = Date.now()) {
  return db.prepare(`SELECT r.object_key, r.etag, v.archive_size_bytes AS size FROM ${SUBMISSIONS}
    JOIN client_video_replays r ON r.message_id = v.message_id
    WHERE v.client_email = ?1 AND v.message_id = ?2 AND ${activeClientCondition('?1')}
      AND ${replayAvailable('?3')}`).bind(email, messageId, now)
    .first<{ object_key: string; etag: string; size: number }>();
}

export async function serveReplay(
  db: D1Database, bucket: R2Bucket | undefined, email: string | null, messageId: string, request: Request, now = Date.now(),
) {
  const headers = new Headers({ 'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin' });
  const empty = (status: number) => new Response(null, { status, headers });
  if (!email) return empty(401);
  if (!bucket) return empty(404);
  try {
    const replay = await findReplay(db, email, messageId, now);
    if (!replay) return empty(404);
    const { object_key: key, size, etag } = replay;
    const range = parseByteRange(request.headers.get('Range'), size);
    headers.set('Accept-Ranges', 'bytes');
    if (range === 'unsatisfiable') {
      headers.set('Content-Range', `bytes */${size}`);
      return empty(416);
    }

    const length = range ? range.end - range.start + 1 : size;
    const object = request.method === 'HEAD' ? await bucket.head(key) : await bucket.get(key, {
      onlyIf: { etagMatches: etag },
      ...(range ? { range: { offset: range.start, length } } : {}),
    });
    if (!object || object.size !== size || object.etag !== etag) {
      // A deleted/replaced object must not turn back into upload work.
      await db.prepare("UPDATE client_video_replays SET state = 'deleting' WHERE object_key = ? AND state = 'ready'").bind(key).run();
      return empty(404);
    }
    const body = 'body' in object ? object.body as ReadableStream : null;
    if (request.method !== 'HEAD' && !body) return empty(503);
    if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    headers.set('Content-Length', String(length));
    headers.set('Content-Type', 'video/mp4');
    return new Response(body, { status: range ? 206 : 200, headers });
  } catch {
    return empty(503);
  }
}

type Copy = { object_key: string; upload_id: string | null };
export async function abortReplayUpload(bucket: R2Bucket, copy: Copy) {
  if (!copy.upload_id) return;
  try {
    await bucket.resumeMultipartUpload(copy.object_key, copy.upload_id).abort();
  } catch (error) {
    // R2 NoSuchUpload. Completion or the multipart lifecycle rule won.
    if (!(error instanceof Error && error.message.endsWith('(10024)'))) throw error;
  }
}

/** Revoke before touching R2. An erased, replaced or missing copy keeps a
 * tombstone, so neither a stale completion nor a later archive run can undo it.
 * A copy that only stopped being eligible loses its row instead: restoring the
 * client or the exercise tag lets the hourly job prepare it again. */
export async function cleanReplays(db: D1Database, bucket: R2Bucket, now = Date.now(), erase?: { where: string; email: string }) {
  const errors: unknown[] = [];
  async function remove(where: string, binds: Array<string | number>, tombstone: boolean) {
    const copies = await db.prepare(`UPDATE client_video_replays SET state = 'deleting', ticket = NULL
      WHERE ${where} RETURNING object_key, upload_id`).bind(...binds).all<Copy>();
    // One stuck upload must not keep the other files in storage.
    const removable: string[] = [];
    for (const copy of copies.results) {
      try {
        await abortReplayUpload(bucket, copy);
        removable.push(copy.object_key);
      } catch (error) { errors.push(error); }
    }
    // Respect D1's bound parameter limit and R2's batch-delete limit.
    for (let i = 0; i < removable.length; i += 90) {
      const keys = removable.slice(i, i + 90);
      const batch = `object_key IN (${keys.map(() => '?').join(', ')})`;
      try {
        await bucket.delete(keys);
        await db.prepare(tombstone
          ? `UPDATE client_video_replays SET state = 'deleted', upload_id = NULL, etag = NULL WHERE ${batch}`
          : `DELETE FROM client_video_replays WHERE state = 'deleting' AND ${batch}`).bind(...keys).run();
      } catch (error) { errors.push(error); }
    }
  }
  if (erase) {
    await remove(`state != 'deleted' AND message_id IN (SELECT message_id FROM client_message_videos WHERE ${erase.where})`, [erase.email], true);
  } else {
    // A row already being deleted may belong to a failed erasure, so it stays retired.
    await remove(`object_key IN (SELECT object_key FROM client_video_replays
      WHERE state = 'deleting' ORDER BY attempted_at LIMIT 100)`, [], true);
    await remove(`object_key IN (SELECT r.object_key FROM client_video_replays r
      WHERE r.state IN ('pending', 'ready') AND NOT EXISTS (
        SELECT 1 FROM ${SUBMISSIONS} WHERE v.message_id = r.message_id
          AND ${activeClientCondition('v.client_email')} AND ${eligible('?1')}
      ) ORDER BY r.attempted_at LIMIT 100)`, [now], false);
  }
  await db.prepare("DELETE FROM client_video_replays WHERE state = 'deleted' AND message_id IS NULL").run();
  if (errors.length) throw errors[0];
}

// Claim a small batch atomically. Give upcoming Stream expiries priority,
// then pick up still-eligible earlier archives. Rotate failed work to the back.
// Only a rotating attempt ticket leaves the Worker, never an R2 key.
export async function claimReplays(db: D1Database, now = Date.now()) {
  const rows = await db.prepare(`INSERT INTO client_video_replays (message_id, ticket, attempted_at)
    SELECT v.message_id, lower(hex(randomblob(16))), ?1 FROM ${SUBMISSIONS}
    LEFT JOIN client_video_replays r ON r.message_id = v.message_id
    WHERE ${eligible('?1')} AND ${activeClientCondition('v.client_email')}
      AND (r.state IS NULL OR (r.state = 'pending' AND r.attempted_at <= ?2))
    ORDER BY (r.state IS NULL AND v.created_at + ${STREAM_MS} > ?1) DESC,
      r.attempted_at, v.created_at LIMIT 12
    ON CONFLICT(message_id) DO UPDATE SET ticket = excluded.ticket, attempted_at = excluded.attempted_at
    RETURNING message_id AS messageId, ticket,
      (SELECT client_email FROM client_message_videos WHERE message_id = client_video_replays.message_id) AS clientEmail,
      (SELECT archive_size_bytes FROM client_message_videos WHERE message_id = client_video_replays.message_id) AS sizeBytes`)
    .bind(now, now - 30 * 60_000).all();
  return rows.results;
}

const PENDING = `ticket = ?1 AND state = 'pending' AND EXISTS (
  SELECT 1 FROM ${SUBMISSIONS} WHERE v.message_id = client_video_replays.message_id
    AND ${activeClientCondition('v.client_email')} AND ${eligible('?2')})`;

export function pendingReplay(db: D1Database, ticket: string, now = Date.now()) {
  return db.prepare(`SELECT object_key, upload_id,
      (SELECT archive_size_bytes FROM client_message_videos WHERE message_id = client_video_replays.message_id) AS size
    FROM client_video_replays WHERE ${PENDING}`).bind(ticket, now).first<Copy & { size: number }>();
}

export async function recordReplayUpload(db: D1Database, ticket: string, uploadId: string, now = Date.now()) {
  const result = await db.prepare(`UPDATE client_video_replays SET upload_id = ?3 WHERE ${PENDING}`)
    .bind(ticket, now, uploadId).run();
  return result.meta.changes > 0;
}

export async function publishReplay(db: D1Database, ticket: string, etag: string, now = Date.now()) {
  const result = await db.prepare(`UPDATE client_video_replays SET state = 'ready', etag = ?3, upload_id = NULL,
    ticket = NULL WHERE ${PENDING}`).bind(ticket, now, etag).run();
  return result.meta.changes > 0;
}
