import type { D1Database } from '@cloudflare/workers-types';

/**
 * A coach reply image's row and what each side of Communication sees of it
 * (issue #287, ADR 0043). A leaf module like clientVideoViews: the message read
 * path and the image rules both use it, and the browser imports its types.
 */

export type CoachImageStatus = 'uploading' | 'ready' | 'error';
export type CoachImageRow = {
  message_id: string;
  position: number;
  image_id: string;
  client_email: string;
  status: CoachImageStatus;
  content_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  upload_url: string | null;
  upload_expires_at: number;
  delivery_url: string | null;
  error_message: string | null;
  created_at: number;
  ready_at: number | null;
  announced_at: number | null;
  source_video_message_id: string | null;
  source_time_ms: number | null;
};

/** What a message carries about one of its images; the bytes come from a separate signed delivery request. */
export type MessageImageView = {
  position: number;
  status: CoachImageStatus;
  /** Width over height as the browser read it before upload, for laying the grid out before the bytes arrive. */
  aspect: number | null;
  /** An upload that was never finished before its window closed. */
  abandoned: boolean;
  /**
   * The client video message and frame time a still was grabbed from (issue
   * #289); null for a picked image. The client sees it too, for the timestamp
   * chip (issue #290): the Worker only accepts the client's own video as a source.
   */
  source: { video_message_id: string; time_ms: number } | null;
};
export type CoachImageView = MessageImageView & {
  image_id: string;
  error_message: string | null;
};

/** A frame time as the chip shows it, in whole seconds: 34,500 ms is "0:34". */
export function sourceTimeLabel(timeMs: number) {
  const seconds = Math.floor(Math.max(0, timeMs) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function messageImageView(row: CoachImageRow, now: number): MessageImageView {
  return {
    position: row.position,
    status: row.status,
    aspect: row.width && row.height ? row.width / row.height : null,
    abandoned: row.status === 'uploading' && row.upload_expires_at <= now,
    source: row.source_video_message_id !== null && row.source_time_ms !== null
      ? { video_message_id: row.source_video_message_id, time_ms: row.source_time_ms }
      : null,
  };
}

export function coachImageView(row: CoachImageRow, now: number): CoachImageView {
  return { ...messageImageView(row, now), image_id: row.image_id, error_message: row.error_message };
}

/** Every image of the given messages, in attachment order, keyed by message. */
export async function imagesForMessages(db: D1Database, messageIds: string[]) {
  const images = new Map<string, CoachImageRow[]>();
  // D1 caps bound parameters per statement, so read a page at a time.
  for (let index = 0; index < messageIds.length; index += 90) {
    const ids = messageIds.slice(index, index + 90);
    const result = await db.prepare(`SELECT * FROM client_message_images WHERE message_id IN (${ids.map(() => '?').join(', ')}) ORDER BY message_id, position`).bind(...ids).all<CoachImageRow>();
    for (const row of result.results || []) images.set(row.message_id, [...(images.get(row.message_id) || []), row]);
  }
  return images;
}
