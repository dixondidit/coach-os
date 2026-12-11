import type { D1Database } from '@cloudflare/workers-types';

/**
 * A client message video's row and what each side of Communication sees of it
 * (issue #278, ADR 0042). A leaf module: the message read path and the video
 * rules both use it, and the browser imports its types.
 */

export type ClientVideoStatus = 'uploading' | 'processing' | 'ready' | 'error';
export type ClientVideoRow = {
  message_id: string;
  stream_uid: string;
  client_email: string;
  status: ClientVideoStatus;
  size_bytes: number;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  upload_url: string | null;
  upload_expires_at: number;
  preview_url: string | null;
  error_message: string | null;
  created_at: number;
  ready_at: number | null;
  scheduled_deletion_at: number;
  coach_notified_at: number | null;
  archived_at: number | null;
  archive_size_bytes: number | null;
};

/** What a message carries about its video. `expired` replaces the status once Stream has deleted it. */
export type ClientVideoView = {
  status: ClientVideoStatus | 'expired';
  duration_seconds: number | null;
  /** Width over height once Stream has measured it, for sizing the player. */
  aspect: number | null;
  expires_at: number;
  /** An upload that was never finished before its window closed. */
  abandoned: boolean;
};
export type CoachVideoView = ClientVideoView & {
  stream_uid: string;
  archived_at: number | null;
  ready_at: number | null;
  error_message: string | null;
};

export function clientVideoView(row: ClientVideoRow, now: number): ClientVideoView {
  const expired = row.scheduled_deletion_at <= now;
  return {
    status: expired ? 'expired' : row.status,
    duration_seconds: row.duration_seconds,
    aspect: row.width && row.height ? row.width / row.height : null,
    expires_at: row.scheduled_deletion_at,
    abandoned: row.status === 'uploading' && row.upload_expires_at <= now,
  };
}

export function coachVideoView(row: ClientVideoRow, now: number): CoachVideoView {
  return { ...clientVideoView(row, now), stream_uid: row.stream_uid, archived_at: row.archived_at, ready_at: row.ready_at, error_message: row.error_message };
}

export async function videosForMessages(db: D1Database, messageIds: string[]) {
  const videos = new Map<string, ClientVideoRow>();
  // D1 caps bound parameters per statement, so read a page at a time.
  for (let index = 0; index < messageIds.length; index += 90) {
    const ids = messageIds.slice(index, index + 90);
    const result = await db.prepare(`SELECT * FROM client_message_videos WHERE message_id IN (${ids.map(() => '?').join(', ')})`).bind(...ids).all<ClientVideoRow>();
    for (const row of result.results || []) videos.set(row.message_id, row);
  }
  return videos;
}
