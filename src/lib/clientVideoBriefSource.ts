import type { D1Database } from '@cloudflare/workers-types';
import { coachVideoWorkouts, CommunicationError } from './clientCommunication';
import { coachVideoView, videoContextFromRow, type ClientVideoRow } from './clientVideoViews';
import { formatDateKey } from '../utils/date';
import type { BriefSource, PreviousVideo } from './videoBriefs';

type Row = ClientVideoRow & { sent_at: number; conversation_id: string; about_date: string | null; about_occurrence: string | null; about_name: string | null };
const CLIENT_VIDEOS = `SELECT v.*, m.created_at AS sent_at, c.id AS conversation_id, c.workout_date AS about_date, c.occurrence_id AS about_occurrence, c.exercise_name AS about_name
  FROM client_message_videos v
  JOIN client_messages m ON m.id = v.message_id AND m.sender = 'client'
  JOIN client_conversations c ON c.id = m.conversation_id AND c.client_email = v.client_email`;
const PLAYABLE = "v.status = 'ready' AND (v.scheduled_deletion_at > ? OR v.archived_at IS NOT NULL)";
const DAY_MS = 86_400_000;
const THREAD_LIMIT = 50;

/**
 * What a review brief is written from (issue #85): the video's exercise with
 * what was prescribed and logged, the previous video of it with the coach's
 * reply, and the conversation. For Coach OS only. Strictly a read: it moves no
 * read receipt.
 */
export async function clientVideoBriefSource(db: D1Database, email: string, messageId: string, now = Date.now()): Promise<BriefSource> {
  const row = await db.prepare(`${CLIENT_VIDEOS} WHERE v.message_id = ? AND v.client_email = ? AND ${PLAYABLE}`).bind(messageId, email, now).first<Row>();
  if (!row) throw new CommunicationError('This client has no such video ready to play', 404);
  // Untagged, the video is about whatever its conversation is.
  const tagged = videoContextFromRow(row);
  const about = tagged ?? (row.about_name ? { exerciseName: row.about_name, exerciseStableId: null, workoutDate: row.about_date, occurrenceId: row.about_occurrence, round: null, side: null } : null);
  // A failed lookup must not read as nothing logged.
  const workouts = about && !(about.workoutDate && about.occurrenceId) ? [] : await coachVideoWorkouts(db, email, { strict: true });
  const planned = about && workouts.find(({ date }) => date === about.workoutDate)?.exercises.find(({ occurrenceId }) => occurrenceId === about.occurrenceId);
  const thread = (await db.prepare(`SELECT m.id AS messageId, m.sender, m.body, m.created_at AS sentAt, v.message_id IS NOT NULL AS hasVideo
    FROM client_messages m LEFT JOIN client_message_videos v ON v.message_id = m.id
    WHERE m.conversation_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT ${THREAD_LIMIT}`)
    .bind(row.conversation_id).all<Omit<BriefSource['thread'][number], 'hasVideo' | 'sameTurn'> & { hasVideo: number }>()).results.reverse();
  const at = thread.findIndex(message => message.messageId === messageId);
  const before = thread.slice(0, Math.max(at, 0)).findLastIndex(({ sender }) => sender === 'coach');
  const after = thread.findIndex(({ sender }, index) => index > at && sender === 'coach');
  const sent = Date.parse(formatDateKey(new Date(row.sent_at)));
  return {
    messageId, streamUid: row.stream_uid, durationSeconds: row.duration_seconds,
    exercise: about && { name: about.exerciseName, workoutDate: about.workoutDate, round: about.round, side: about.side,
      sets: planned?.sets.filter(set => about.round === null || (set.round === about.round && set.side === (about.side ?? ''))) ?? [] },
    previous: about && await previousVideo(db, row, about.exerciseName, about.exerciseStableId ?? planned?.exerciseStableId ?? null, now),
    thread: thread.map((message, index) => ({ ...message, hasVideo: Boolean(message.hasVideo), sameTurn: at >= 0 && index > before && (after < 0 || index < after) })),
    workouts: about ? [] : workouts.filter(({ date }) => row.about_date ? date === row.about_date : Math.abs(Date.parse(date) - sent) <= 14 * DAY_MS),
  };
}

async function previousVideo(db: D1Database, current: Row, name: string, stableId: string | null, now: number): Promise<PreviousVideo | null> {
  const row = await db.prepare(`${CLIENT_VIDEOS}
    WHERE v.client_email = ? AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))
      AND ${PLAYABLE}
      AND (lower(trim(COALESCE(NULLIF(v.exercise_name, ''), c.exercise_name))) = lower(trim(?)) OR v.exercise_stable_id = ?)
    ORDER BY m.created_at DESC, m.id DESC LIMIT 1`)
    .bind(current.client_email, current.sent_at, current.sent_at, current.message_id, now, name, stableId).first<Row>();
  if (!row) return null;
  // A reply with this video's stills is about it. Without them, one with another video's is not, nor one after another video was sent there.
  const reply = await db.prepare(`SELECT m.body, m.created_at AS sentAt,
      EXISTS (SELECT 1 FROM client_message_images i WHERE i.message_id = m.id AND i.source_video_message_id = ?1) AS itsStills
    FROM client_messages m
    WHERE m.conversation_id = ?2 AND m.sender = 'coach' AND m.created_at >= ?3
      AND (itsStills OR (
        NOT EXISTS (SELECT 1 FROM client_message_images i WHERE i.message_id = m.id AND i.source_video_message_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM client_messages other JOIN client_message_videos ov ON ov.message_id = other.id
          WHERE other.conversation_id = ?2 AND other.sender = 'client' AND other.id != ?1 AND other.created_at BETWEEN ?3 AND m.created_at)))
    ORDER BY itsStills DESC, m.created_at, m.id LIMIT 1`)
    .bind(row.message_id, row.conversation_id, row.sent_at).first<{ body: string; sentAt: number }>();
  return { messageId: row.message_id, sentAt: row.sent_at, video: coachVideoView(row, now), reply: reply && { body: reply.body, sentAt: reply.sentAt } };
}
