import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import type { CloudflareStreamManagementAdapter } from './cloudflareStreamManagement';
import { logEvent } from './logEvent';
import { activeClientCondition } from './activeClient';
import type { LibrarySubmission } from './clientExerciseLibrary';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import { MediaWorkflowError } from './mediaImageWorkflow';
import { CommunicationError, communicationMessage, clientCommunicationMessage, resolveSendContext, sendCommunication } from './clientCommunication';
import { CLIENT_SUBMISSION_KIND, COACH_REPLY_KIND } from './clientSubmissionKind';
import { replayAvailable } from './clientVideoReplays';
import { CLIENT_VIDEO_RETENTION_DAYS, CLIENT_VIDEO_ARCHIVE_WARNING_DAYS, CLIENT_VIDEO_LIMITS, COACH_VIDEO_LIMITS, videoProblem } from './clientVideoLimits';
import {
  clientVideoView,
  coachVideoView,
  formatVideoSetLabel,
  normalizeVideoSide,
  type AttachedWorkoutVideo,
  type ClientVideoRow,
  type ClientVideoStatus,
} from './clientVideoViews';
import { daySlots, MARK_SIDES } from './completionMarks';
import { prescriptionAt } from './loggedSets';
import type { ProgramDay } from './programGroups';

/**
 * Message videos (issue #278, ADR 0042; coach replies in issue #287, ADR 0043).
 *
 * A client attaches a short video to a dashboard message, or the coach attaches one
 * to a reply. The browser sends the bytes straight to Cloudflare Stream over
 * tus; this module owns everything else: the limits, the message and video
 * rows, the Stream webhook, who may play a video, and the Coach OS archive
 * hand-off. Whose video a row is comes from the message's `sender`. These
 * videos are message attachments, not Media Assets, so nothing here touches
 * the media tables.
 */

export { CLIENT_VIDEO_RETENTION_DAYS, CLIENT_VIDEO_ARCHIVE_WARNING_DAYS } from './clientVideoLimits';
/** ADR 0013's Stream upload window. Long enough to finish a large clip over a weak connection. */
export const CLIENT_VIDEO_UPLOAD_WINDOW_MS = 2 * 60 * 60 * 1000;
/** ADR 0017's signed-delivery lifetime. */
const PLAYBACK_LIFETIME_SECONDS = 4 * 60 * 60;
const DOWNLOAD_LIFETIME_SECONDS = 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = CLIENT_VIDEO_RETENTION_DAYS * DAY_MS;

export const clientVideoUploadSchema = z.object({
  messageId: z.string().uuid(),
  conversationId: z.string().min(1).max(100).optional(),
  workoutDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  occurrenceId: z.string().min(1).max(200).optional(),
  body: z.string().trim().max(4000).default(''),
  sizeBytes: z.number().int().positive(),
  // Null when the browser could not read the length; Stream still enforces it.
  durationSeconds: z.number().nonnegative().nullable().default(null),
}).strict();
export type ClientVideoUpload = z.infer<typeof clientVideoUploadSchema>;
/** A coach reply's video may also ask for the email notification the composer offers. */
export const coachVideoUploadSchema = clientVideoUploadSchema.extend({ notify: z.boolean().default(false) }).strict();

export type VideoSender = 'coach' | 'client';
/** The row with the message's sender and conversation beside it, which says whose video this is. */
export type SentVideoRow = ClientVideoRow & { sender: VideoSender; conversation_id?: string };
const SENT_VIDEO = 'SELECT v.*, m.sender, m.conversation_id FROM client_message_videos v JOIN client_messages m ON m.id = v.message_id';

export type ClientVideoStream = Pick<CloudflareStreamManagementAdapter,
  'createTusUpload' | 'inspectVideo' | 'signPlayback' | 'createDownload' | 'signDownload' | 'setScheduledDeletion' | 'setAccessPolicy'>;

async function videoFor(db: D1Database, email: string, messageId: string) {
  return db.prepare(`${SENT_VIDEO}
    JOIN client_conversations c ON c.id = m.conversation_id AND c.client_email = v.client_email
    WHERE v.message_id = ? AND v.client_email = ?`).bind(messageId, email).first<SentVideoRow>();
}

function uploadFor(row: ClientVideoRow, now: number) {
  if (row.status !== 'uploading' || !row.upload_url) return null;
  if (row.upload_expires_at <= now) throw new CommunicationError('The upload window for this video has closed. Send it again.', 410);
  return { url: row.upload_url, expiresAt: row.upload_expires_at };
}

/**
 * Store the message, reserve a one-time tus upload in Stream, and hand the
 * browser the URL. Repeating the same request for the same message returns the
 * same upload, so a reloaded page can resume instead of starting over; the same
 * message id with a different note or destination is refused (409). `email` is
 * always the client whose Conversation this is; `sender` says who is sending.
 */
async function startMessageVideoUpload(options: { db: D1Database; stream: ClientVideoStream; email: string; sender: VideoSender; body: unknown; now?: number }) {
  const coach = options.sender === 'coach';
  const parsed = (coach ? coachVideoUploadSchema : clientVideoUploadSchema).safeParse(options.body);
  if (!parsed.success) throw new CommunicationError('Invalid video upload');
  const input = parsed.data;
  const notify = coach && (input as z.infer<typeof coachVideoUploadSchema>).notify;
  const now = options.now ?? Date.now();
  const limits = coach ? COACH_VIDEO_LIMITS : CLIENT_VIDEO_LIMITS;
  const respond = async (row: SentVideoRow) => {
    const message = await communicationMessage(options.db, options.email, row.message_id);
    return {
      message: coach ? { ...message, video: coachVideoView(row, now) } : { ...clientCommunicationMessage(message), video: clientVideoView(row, now) },
      upload: uploadFor(row, now),
    };
  };

  const message = {
    messageId: input.messageId,
    conversationId: input.conversationId,
    body: input.body,
    workoutDate: input.workoutDate,
    occurrenceId: input.occurrenceId,
    notify,
  };
  const existing = await videoFor(options.db, options.email, input.messageId);
  // A client replaying a coach's message id (or the reverse) must not be handed the other side's upload.
  if (existing && existing.sender !== options.sender) throw new CommunicationError('Message identity already used for different content', 409);
  if (existing) {
    // A resume replays the message as first sent: the same note, conversation or workout (issue #518).
    await sendCommunication(options.db, options.email, options.sender, message, { intent: { video: true } });
    return respond(existing);
  }
  const problem = videoProblem(input, limits);
  if (problem) throw new CommunicationError(problem, input.durationSeconds !== null && input.durationSeconds > limits.maxDurationSeconds ? 422 : 413);
  // Refuse a conversation, workout or exercise that is not this client's before reserving anything in Stream.
  await resolveSendContext(options.db, options.email, input);

  const conversationId = input.conversationId || `message:${input.messageId}`;
  const scheduledDeletionAt = now + RETENTION_MS;
  const uploadExpiresAt = now + CLIENT_VIDEO_UPLOAD_WINDOW_MS;
  const upload = await options.stream.createTusUpload({
    filename: `${coach ? 'coach-reply' : 'client-submission'}-${input.messageId}`,
    sizeBytes: input.sizeBytes,
    expiresAt: new Date(uploadExpiresAt).toISOString(),
    maxDurationSeconds: limits.maxDurationSeconds,
    metadata: { kind: coach ? COACH_REPLY_KIND : CLIENT_SUBMISSION_KIND, conversationId, messageId: input.messageId },
    creator: coach ? 'coach' : options.email,
    scheduledDeletion: new Date(scheduledDeletionAt).toISOString(),
  });
  // If this insert loses a race or fails, the Stream video above is never
  // referenced; Stream's scheduled deletion removes it, and discovery skips it.
  const stored = await sendCommunication(options.db, options.email, options.sender, message, {
    intent: { video: true },
    label: 'Video',
    statements: [options.db.prepare(`INSERT INTO client_message_videos
      (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, upload_url, upload_expires_at, created_at, scheduled_deletion_at)
      VALUES (?, ?, ?, 'uploading', ?, ?, ?, ?, ?, ?)`).bind(input.messageId, upload.providerAssetId, options.email, input.sizeBytes, input.durationSeconds, upload.uploadUrl, uploadExpiresAt, now, scheduledDeletionAt)],
  });
  const row = await videoFor(options.db, options.email, stored.message.id);
  if (!row) throw new CommunicationError('Message identity already used for different content', 409);
  return respond(row);
}

/** A client's form check: two minutes, emails the coach when ready. */
export function startClientVideoUpload(options: { db: D1Database; stream: ClientVideoStream; email: string; body: unknown; now?: number }) {
  return startMessageVideoUpload({ ...options, sender: 'client' });
}

/** The coach's reply video to `email`'s Conversation: five minutes, kept out of the Media Catalogue like a client's (ADR 0043). */
export function startCoachVideoUpload(options: { db: D1Database; stream: ClientVideoStream; email: string; body: unknown; now?: number }) {
  return startMessageVideoUpload({ ...options, sender: 'coach' });
}

/**
 * The browser finished sending bytes; Stream is now processing. Only the side
 * that is sending may say so: the client's thread shows a coach video's message
 * id, and flipping it early would drop the coach's announcement.
 *
 * `landed` is true once per coach video: the call claims `coach_notified_at`,
 * which for a coach reply records when the client was told (for a client video
 * it records the coach's email). It is claimed whatever the status, because
 * Stream's webhook can move a short clip to processing or ready before the
 * browser's own call arrives. A client video's `landed` is its first move out
 * of uploading; nothing is announced for it here.
 */
export async function markClientVideoUploaded(db: D1Database, email: string, messageId: string, sender: VideoSender = 'client', now = Date.now()) {
  const row = await videoFor(db, email, messageId);
  // Refused like playback: another client's video, the other side's, and a missing one look the same.
  if (!row || row.sender !== sender) throw new CommunicationError('Forbidden', 403);
  const result = sender === 'coach'
    ? await db.prepare("UPDATE client_message_videos SET status = CASE WHEN status = 'uploading' THEN 'processing' ELSE status END, upload_url = NULL, coach_notified_at = ? WHERE message_id = ? AND coach_notified_at IS NULL").bind(now, messageId).run()
    : await db.prepare("UPDATE client_message_videos SET status = 'processing', upload_url = NULL WHERE message_id = ? AND status = 'uploading'").bind(messageId).run();
  return { video: clientVideoView((await videoFor(db, email, messageId))!, now), landed: (result.meta?.changes || 0) > 0 };
}

/**
 * A video Stream can play right now, and when a link to it must end. The caller
 * has already established who is asking; `email` is the client the video must
 * belong to. Anything else is refused the same way, whether or not it exists.
 */
async function playableVideo(options: { db: D1Database; email: string; messageId: string; now?: number }) {
  const now = options.now ?? Date.now();
  const row = await videoFor(options.db, options.email, options.messageId);
  if (!row) throw new CommunicationError('Forbidden', 403);
  const deletion = Math.min(row.scheduled_deletion_at, row.created_at + RETENTION_MS);
  if (deletion <= now) throw new CommunicationError('This video has expired', 410);
  if (row.status !== 'ready' || !row.preview_url) throw new CommunicationError('This video is still processing', 409);
  return {
    durationSeconds: row.duration_seconds,
    signing: { providerAssetId: row.stream_uid, previewUrl: row.preview_url, expiresAt: Math.min(Math.floor(deletion / 1000), Math.floor(now / 1000) + PLAYBACK_LIFETIME_SECONDS) },
  };
}

/** A signed playback link for the owning client or the coach. */
export async function signClientVideoPlayback(options: { db: D1Database; stream: ClientVideoStream | (() => ClientVideoStream); email: string; messageId: string; now?: number }) {
  const { signing } = await playableVideo(options);
  const stream = typeof options.stream === 'function' ? options.stream() : options.stream;
  return { delivery: await stream.signPlayback({ ...signing, autoplay: true }) };
}

/** A signed still from the video for the coach (issue #83), at a time within it. */
export async function signClientVideoPoster(options: { db: D1Database; stream: Pick<CloudflareStreamManagementAdapter, 'signThumbnail'>; email: string; messageId: string; timeSeconds: number; now?: number }) {
  const { signing, durationSeconds } = await playableVideo(options);
  const { timeSeconds } = options;
  if (!Number.isFinite(timeSeconds) || timeSeconds < 0 || (durationSeconds !== null && timeSeconds > durationSeconds)) throw new CommunicationError('That time is not in this video', 400);
  return { poster: await options.stream.signThumbnail({ ...signing, timeSeconds }) };
}

/** Read only playable client submissions. The exercise keys stay on the server. */
export async function loadLibrarySubmissions(db: D1Database, email: string, now = Date.now(), replays = false): Promise<LibrarySubmission[]> {
  const result = await db.prepare(`
    SELECT v.message_id, m.created_at, v.duration_seconds, v.width, v.height,
      v.exercise_name, v.exercise_stable_id, v.workout_date, v.occurrence_id, v.set_round, v.set_side,
      c.exercise_name AS original_name, c.workout_date AS original_date, c.occurrence_id AS original_occurrence,
      (SELECT MIN(s.exercise_stable_id) FROM logged_sets s
       WHERE s.client_email = v.client_email AND s.workout_date = c.workout_date AND s.occurrence_key = c.occurrence_id
       HAVING COUNT(DISTINCT s.exercise_stable_id) = 1) AS original_stable_id
    FROM client_message_videos v
    JOIN client_messages m ON m.id = v.message_id AND m.sender = 'client'
    JOIN client_conversations c ON c.id = m.conversation_id AND c.client_email = v.client_email
    ${replays ? 'LEFT JOIN client_video_replays r ON r.message_id = v.message_id' : ''}
    WHERE v.client_email = ?1 AND ${activeClientCondition('?1')}
      AND ((v.status = 'ready' AND NULLIF(trim(v.preview_url), '') IS NOT NULL AND v.stream_uid != ''
            AND v.scheduled_deletion_at > ?2 AND v.created_at > ?3)
        ${replays ? `OR ${replayAvailable('?2')}` : ''})
    ORDER BY m.created_at DESC, m.id DESC
  `).bind(email.trim().toLowerCase(), now, now - RETENTION_MS).all<Pick<ClientVideoRow,
    'message_id' | 'created_at' | 'duration_seconds' | 'width' | 'height' |
    'exercise_name' | 'exercise_stable_id' | 'workout_date' | 'occurrence_id' | 'set_round' | 'set_side'
  > & { original_name: string | null; original_date: string | null; original_occurrence: string | null; original_stable_id: string | null }>();

  return result.results.map(row => {
    // A manual tag replaces the entire original context, including a now-unrelated workout.
    const tagged = Boolean(row.exercise_name || row.exercise_stable_id || row.workout_date);
    return {
      // A removed workout can still have several logged sets for this occurrence.
      exerciseStableId: (tagged ? row.exercise_stable_id : row.original_stable_id)?.trim() || null,
      exerciseName: (tagged ? row.exercise_name : row.original_name)?.trim() || null,
      occurrenceId: (tagged ? row.occurrence_id : row.original_occurrence) || null,
      video: {
        messageId: row.message_id,
        createdAt: row.created_at,
        durationSeconds: row.duration_seconds,
        aspect: row.width && row.height ? row.width / row.height : null,
        workoutDate: (tagged ? row.workout_date : row.original_date) || null,
        setLabel: row.workout_date ? formatVideoSetLabel(row.set_round, normalizeVideoSide(row.set_side)) : null,
      },
    };
  });
}

export type ClientVideoWebhookOutcome = { kind: typeof CLIENT_SUBMISSION_KIND | typeof COACH_REPLY_KIND; messageId: string; status: ClientVideoStatus; notifyCoach: boolean };
const kindOf = (row: SentVideoRow) => row.sender === 'coach' ? COACH_REPLY_KIND : CLIENT_SUBMISSION_KIND;

/**
 * Handle a Stream notification for a client video. Returns null when the uid is
 * not a client video, so the caller can fall through to Media Asset
 * reconciliation. The webhook body is only a hint: the video is re-read from
 * Stream. `readyOnly` leaves the row alone unless the video can be played.
 */
export async function reconcileClientVideoWebhook(options: { db: D1Database; stream: () => ClientVideoStream; streamUid: string; now?: number; readyOnly?: boolean }): Promise<ClientVideoWebhookOutcome | null> {
  const row = await options.db.prepare(`${SENT_VIDEO} WHERE v.stream_uid = ?`).bind(options.streamUid).first<SentVideoRow>();
  if (!row) return null;
  const now = options.now ?? Date.now();
  // Built only for client videos, so a Media Asset notification never needs it here.
  const stream = options.stream();
  const video = await stream.inspectVideo(options.streamUid);
  const playable = video.state === 'ready' && video.readyToStream && video.previewUrl;
  if (options.readyOnly && !playable) return null;
  if (video.state === 'error') {
    const message = video.errorMessage || video.errorCode || 'Cloudflare Stream could not process this video';
    await options.db.prepare("UPDATE client_message_videos SET status = 'error', error_message = ?, upload_url = NULL WHERE message_id = ? AND status != 'ready'").bind(message, row.message_id).run();
    return { kind: kindOf(row), messageId: row.message_id, status: 'error', notifyCoach: false };
  }
  if (!playable) {
    await options.db.prepare("UPDATE client_message_videos SET status = 'processing', upload_url = NULL WHERE message_id = ? AND status = 'uploading'").bind(row.message_id).run();
    return { kind: kindOf(row), messageId: row.message_id, status: row.status === 'uploading' ? 'processing' : row.status, notifyCoach: false };
  }
  // The upload asked for both; confirm Stream applied them before calling it ready.
  if (!video.requireSignedUrls) await stream.setAccessPolicy(options.streamUid, 'private');
  let scheduledDeletionAt = video.scheduledDeletionAt ? Date.parse(video.scheduledDeletionAt) : NaN;
  if (!Number.isFinite(scheduledDeletionAt)) {
    const applied = await stream.setScheduledDeletion(options.streamUid, new Date(row.scheduled_deletion_at).toISOString());
    scheduledDeletionAt = applied.scheduledDeletionAt ? Date.parse(applied.scheduledDeletionAt) : row.scheduled_deletion_at;
  }
  await options.db.prepare(`UPDATE client_message_videos SET status = 'ready', duration_seconds = ?, width = ?, height = ?, preview_url = ?, scheduled_deletion_at = ?,
    ready_at = COALESCE(ready_at, ?), upload_url = NULL, error_message = NULL WHERE message_id = ?`)
    .bind(video.durationSeconds, video.width, video.height, video.previewUrl, Number.isFinite(scheduledDeletionAt) ? scheduledDeletionAt : row.scheduled_deletion_at, now, row.message_id).run();
  // The coach hears about a client's video, never about his own reply.
  return { kind: kindOf(row), messageId: row.message_id, status: 'ready', notifyCoach: row.sender === 'client' && row.coach_notified_at === null };
}

/**
 * Ask Stream about videos that finished uploading but are not ready yet, and
 * record what it says. Stream's webhook is only a hint and can stop arriving
 * (it had not reached production since July 2026 when the first real client
 * video stuck at "processing"), so reading a conversation and the Coach OS
 * archive job both call this. An `uploading` row may still be receiving bytes,
 * and treating it as done would drop its resumable upload, so it is checked only
 * for the day after its upload window closes. It changes only if Stream has a
 * playable video: Stream reports an abandoned upload as processing. A row past its scheduled deletion is left alone:
 * Stream has deleted the video, so asking again can never succeed. `email`
 * limits the check to one client.
 *
 * Returns the messages whose coach email is due, including ready videos whose
 * earlier email failed. One video Stream cannot answer for never fails the read.
 */
export async function refreshPendingClientVideos(options: { db: D1Database; stream: () => ClientVideoStream; email?: string | null; limit?: number; now?: number; log?: (message: string, error: unknown) => void }) {
  const scope = options.email ? ' AND client_email = ?' : '';
  const binds = options.email ? [options.email] : [];
  const now = options.now ?? Date.now();
  const limit = options.limit ?? 10;
  const pending = await options.db.prepare(`SELECT stream_uid FROM client_message_videos WHERE status = 'processing' AND scheduled_deletion_at > ?${scope} ORDER BY created_at LIMIT ?`)
    .bind(now, ...binds, limit).all<{ stream_uid: string }>();
  // A separate limit, newest first, so abandoned uploads cannot crowd out real work.
  const unconfirmed = await options.db.prepare(`SELECT stream_uid FROM client_message_videos WHERE status = 'uploading' AND upload_expires_at <= ? AND upload_expires_at > ?${scope} ORDER BY upload_expires_at DESC LIMIT ?`)
    .bind(now, now - DAY_MS, ...binds, limit).all<{ stream_uid: string }>();
  const checks = [...pending.results.map(row => ({ ...row, readyOnly: false })), ...unconfirmed.results.map(row => ({ ...row, readyOnly: true }))];
  for (const row of checks) {
    try { await reconcileClientVideoWebhook({ db: options.db, stream: options.stream, streamUid: row.stream_uid, now: options.now, readyOnly: row.readyOnly }); }
    catch (error) {
      if (options.log) options.log(`Could not check client video ${row.stream_uid} with Stream`, error);
      else logEvent('client-video.check-failed', { streamUid: row.stream_uid }, error);
    }
  }
  const due = await options.db.prepare(`SELECT v.message_id FROM client_message_videos v JOIN client_messages m ON m.id = v.message_id AND m.sender = 'client'
    WHERE v.status = 'ready' AND v.coach_notified_at IS NULL${scope.replace('client_email', 'v.client_email')} ORDER BY v.created_at LIMIT 10`)
    .bind(...binds).all<{ message_id: string }>();
  return due.results.map(row => row.message_id);
}

/**
 * Tell the coach a client's video is ready to watch. Resend's idempotency key keeps
 * a repeated webhook from sending twice within its 24-hour window.
 */
export async function notifyCoachOfClientVideo(options: {
  db: D1Database;
  messageId: string;
  apiKey: string | undefined;
  from?: string;
  to?: string;
  send?: typeof fetch;
  now?: number;
}) {
  const row = await options.db.prepare(`${SENT_VIDEO} WHERE v.message_id = ?`).bind(options.messageId).first<SentVideoRow>();
  if (!row || row.sender !== 'client' || row.coach_notified_at !== null || row.status !== 'ready') return 'skipped';
  const from = options.from?.trim();
  const to = options.to?.trim();
  if (!options.apiKey || !from || !to) return 'not-configured';
  const conversation = await options.db.prepare('SELECT c.title FROM client_messages m JOIN client_conversations c ON c.id = m.conversation_id WHERE m.id = ?').bind(row.message_id).first<{ title: string }>();
  const response = await (options.send ?? fetch)('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `client-video/${row.message_id}` },
    body: JSON.stringify({
      from,
      to: [to],
      subject: `New video from ${row.client_email}`,
      text: `${row.client_email} sent a video${conversation?.title ? ` about ${conversation.title}` : ''}. Open their Communication in Coach OS to watch it.`,
    }),
  });
  if (!response.ok) return 'failed';
  await options.db.prepare('UPDATE client_message_videos SET coach_notified_at = ? WHERE message_id = ? AND coach_notified_at IS NULL').bind(options.now ?? Date.now(), row.message_id).run();
  return 'sent';
}

export type ArchiveListFilter = 'unarchived' | 'at-risk';
export type ArchiveListItem = { messageId: string; clientEmail: string; sender: VideoSender; status: ClientVideoStatus; readyAt: number | null; scheduledDeletionAt: number; archivedAt: number | null; durationSeconds: number | null; sizeBytes: number; conversationTitle: string };

/**
 * Videos the Coach OS archive job still has to copy (`unarchived`), or the ones
 * The coach must hear about because Stream deletes them within two weeks and no
 * archive copy exists yet (`at-risk`).
 */
export async function listClientVideosForArchive(db: D1Database, filter: ArchiveListFilter, now = Date.now()): Promise<ArchiveListItem[]> {
  const where = filter === 'unarchived'
    ? "v.status = 'ready' AND v.archived_at IS NULL AND v.scheduled_deletion_at > ?"
    : "v.status IN ('ready', 'processing') AND v.archived_at IS NULL AND v.scheduled_deletion_at > ? AND v.scheduled_deletion_at <= ?";
  const bindings = filter === 'unarchived' ? [now] : [now, now + CLIENT_VIDEO_ARCHIVE_WARNING_DAYS * DAY_MS];
  const result = await db.prepare(`SELECT v.message_id AS messageId, v.client_email AS clientEmail, m.sender, v.status, v.ready_at AS readyAt,
      v.scheduled_deletion_at AS scheduledDeletionAt, v.archived_at AS archivedAt, v.duration_seconds AS durationSeconds, v.size_bytes AS sizeBytes,
      c.title AS conversationTitle
    FROM client_message_videos v JOIN client_messages m ON m.id = v.message_id JOIN client_conversations c ON c.id = m.conversation_id
    WHERE ${where} ORDER BY v.scheduled_deletion_at ASC LIMIT 200`).bind(...bindings).all<ArchiveListItem>();
  return result.results || [];
}

/** One client video as `client:videos` lists it (issue #78). */
export type ReviewVideo = {
  messageId: string;
  /** Names the footage itself, so what was written about it is not shown for another. */
  streamUid: string;
  clientEmail: string;
  conversationId: string;
  conversationTitle: string;
  exerciseName: string | null;
  /** What the client wrote with it. */
  note: string;
  sentAt: number;
  durationSeconds: number | null;
  archivedAt: number | null;
  /** The coach has not opened the thread since it arrived. */
  unread: boolean;
  /** The coach has written in the thread since it arrived. */
  answered: boolean;
};
const REVIEW_LIST_LIMIT = 200;

/**
 * Active clients' playable videos in conversations the coach has not marked
 * addressed, those still without an answer first, so the limit never drops one
 * for an answered one, then newest first. `messageId` instead looks up that one video,
 * whatever its conversation or client's status. Strictly a read: it moves no read receipt, imports no
 * feedback and asks Stream nothing.
 */
export async function listClientVideosForReview(db: D1Database, options: { email?: string | null; messageId?: string | null; now?: number } = {}) {
  const { email, messageId } = options;
  const result = await db.prepare(`SELECT v.message_id AS messageId, v.stream_uid AS streamUid, v.client_email AS clientEmail, c.id AS conversationId, c.title AS conversationTitle,
      COALESCE(NULLIF(v.exercise_name, ''), c.exercise_name) AS exerciseName, m.body AS note, m.created_at AS sentAt,
      v.duration_seconds AS durationSeconds, v.archived_at AS archivedAt, m.created_at > c.coach_read_at AS unread,
      EXISTS (SELECT 1 FROM client_messages reply WHERE reply.conversation_id = c.id AND reply.sender = 'coach' AND reply.created_at > m.created_at) AS answered
    FROM client_message_videos v
    JOIN client_messages m ON m.id = v.message_id AND m.sender = 'client'
    JOIN client_conversations c ON c.id = m.conversation_id AND c.client_email = v.client_email
    WHERE v.status = 'ready' AND (v.scheduled_deletion_at > ? OR v.archived_at IS NOT NULL)
      AND ${messageId ? 'v.message_id = ?' : `c.addressed_at IS NULL AND ${activeClientCondition('v.client_email')}`}${email ? ' AND v.client_email = ?' : ''}
    ORDER BY answered, m.created_at DESC, m.id DESC LIMIT ${REVIEW_LIST_LIMIT + 1}`)
    .bind(options.now ?? Date.now(), ...(messageId ? [messageId] : []), ...(email ? [email] : []))
    .all<Omit<ReviewVideo, 'unread' | 'answered'> & { unread: number; answered: number }>();
  const videos: ReviewVideo[] = result.results.slice(0, REVIEW_LIST_LIMIT).map(row => ({ ...row, unread: Boolean(row.unread), answered: Boolean(row.answered) }));
  return { videos, hasMore: result.results.length > REVIEW_LIST_LIMIT };
}

/**
 * Ask Stream for the MP4 of a ready video. While Stream builds it the answer is
 * `inprogress`; once ready it carries a one-hour signed download URL.
 */
export async function prepareClientVideoArchive(options: { db: D1Database; stream: ClientVideoStream; messageId: string; now?: number }) {
  const now = options.now ?? Date.now();
  const row = await options.db.prepare('SELECT * FROM client_message_videos WHERE message_id = ?').bind(options.messageId).first<ClientVideoRow>();
  if (!row) throw new CommunicationError('Video not found', 404);
  if (row.scheduled_deletion_at <= now) throw new CommunicationError('This video has expired', 410);
  if (row.status !== 'ready' || !row.preview_url) throw new CommunicationError('This video is not ready to archive', 409);
  const download = await options.stream.createDownload(row.stream_uid);
  const base = { messageId: row.message_id, clientEmail: row.client_email, status: download.status, percentComplete: download.percentComplete };
  if (download.status !== 'ready') return base;
  const signed = await options.stream.signDownload({ providerAssetId: row.stream_uid, previewUrl: row.preview_url, expiresAt: Math.floor(now / 1000) + DOWNLOAD_LIFETIME_SECONDS });
  return { ...base, url: signed.url, expiresAt: signed.expiresAt };
}

export const archivedReportSchema = z.object({ sizeBytes: z.number().int().positive() }).strict();

/** Coach actions to name an unscheduled exercise, attach a client video to a workout exercise/set, or clear it. */
export const videoContextActionSchema = z.discriminatedUnion('mode', [
  z.object({
    action: z.literal('video-context'),
    messageId: z.string().min(1).max(100),
    mode: z.literal('clear'),
  }).strict(),
  z.object({
    action: z.literal('video-context'),
    messageId: z.string().min(1).max(100),
    mode: z.literal('exercise'),
    exerciseName: z.string().trim().min(1).max(200),
    exerciseStableId: z.string().trim().min(1).max(200).nullable().optional(),
  }).strict(),
  z.object({
    action: z.literal('video-context'),
    messageId: z.string().min(1).max(100),
    mode: z.literal('set'),
    workoutDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    occurrenceId: z.string().min(1).max(200),
    round: z.number().int().min(1).max(50).nullable().optional(),
    side: z.enum(MARK_SIDES).nullable().optional(),
  }).strict(),
]);
export type VideoContextAction = z.infer<typeof videoContextActionSchema>;

/**
 * Tag a client's video with either an unscheduled exercise name (optionally
 * matched to the Exercise Library) or an exercise / specific set on one of
 * their published workouts, or clear that coach-assigned context.
 */
export async function setClientVideoContext(
  db: D1Database,
  email: string,
  input: VideoContextAction,
  now = Date.now(),
) {
  const row = await videoFor(db, email, input.messageId);
  if (!row) throw new CommunicationError('Video not found', 404);
  if (row.sender !== 'client') throw new CommunicationError('Only client videos can be tagged with an exercise or set', 400);

  let exerciseName: string | null = null;
  let exerciseStableId: string | null = null;
  let workoutDate: string | null = null;
  let occurrenceId: string | null = null;
  let setRound: number | null = null;
  let setSide: string | null = null;

  if (input.mode === 'exercise') {
    exerciseName = input.exerciseName;
    exerciseStableId = input.exerciseStableId ?? null;
  } else if (input.mode === 'set') {
    const planRow = await db.prepare('SELECT data FROM client_plans WHERE email = ?').bind(email).first<{ data: string }>();
    let days: ProgramDay[] | undefined;
    try { days = JSON.parse(planRow?.data || '{}').trainingPlan as ProgramDay[] | undefined; } catch { days = undefined; }
    const day = days?.find((candidate) => candidate.date === input.workoutDate);
    if (!day) throw new CommunicationError('Workout not found', 404);
    const matchingSlots = daySlots(day).filter((slot) => slot.occurrence === input.occurrenceId);
    if (matchingSlots.length === 0) throw new CommunicationError('Exercise not found in this workout', 404);
    const prescription = prescriptionAt(day, matchingSlots[0]!.path);
    exerciseName = matchingSlots[0]!.name;
    exerciseStableId = prescription?.exerciseStableId?.trim() || null;
    workoutDate = input.workoutDate;
    occurrenceId = input.occurrenceId;

    if (input.round != null) {
      const roundSlots = matchingSlots.filter((slot) => slot.round === input.round);
      const matched = input.side != null
        ? roundSlots.find((slot) => slot.side === input.side)
        : (roundSlots.find((slot) => slot.side === '') ?? (roundSlots.length === 1 ? roundSlots[0] : undefined));
      if (!matched) throw new CommunicationError('Set not found in this workout', 400);
      setRound = matched.round;
      setSide = matched.side;
    }
  }

  await db.prepare(`UPDATE client_message_videos
    SET exercise_name = ?, exercise_stable_id = ?, workout_date = ?, occurrence_id = ?, set_round = ?, set_side = ?
    WHERE message_id = ? AND client_email = ?`)
    .bind(exerciseName, exerciseStableId, workoutDate, occurrenceId, setRound, setSide, input.messageId, email)
    .run();

  const updated = (await videoFor(db, email, input.messageId))!;
  return {
    video: coachVideoView(updated, now),
    conversationId: updated.conversation_id ?? row.conversation_id ?? '',
  };
}

type AttachedVideoQueryRow = {
  message_id: string;
  conversation_id: string;
  effective_workout_date: string;
  effective_occurrence_id: string;
  effective_round: number | null;
  effective_side: string | null;
  effective_exercise_name: string | null;
  exercise_stable_id: string | null;
  duration_seconds: number | null;
  created_at: number;
};

/**
 * Client videos attached to a client's workout exercises/sets between two dates
 * (inclusive), for the Client Cockpit's Day Ledger. Includes both videos the
 * coach explicitly attached to a workout/set and client form-check videos sent
 * directly from an exercise unless the coach re-tagged them as unscheduled.
 */
export async function loadAttachedVideosForRange(
  db: D1Database,
  email: string,
  fromDate: string,
  toDate: string,
): Promise<AttachedWorkoutVideo[]> {
  const result = await db.prepare(`
    SELECT v.message_id, m.conversation_id,
      COALESCE(v.workout_date, CASE WHEN v.exercise_name IS NULL THEN c.workout_date ELSE NULL END) AS effective_workout_date,
      COALESCE(v.occurrence_id, CASE WHEN v.exercise_name IS NULL THEN c.occurrence_id ELSE NULL END) AS effective_occurrence_id,
      CASE WHEN v.workout_date IS NOT NULL THEN v.set_round ELSE NULL END AS effective_round,
      CASE WHEN v.workout_date IS NOT NULL THEN v.set_side ELSE NULL END AS effective_side,
      COALESCE(v.exercise_name, c.exercise_name, c.title) AS effective_exercise_name,
      v.exercise_stable_id,
      v.duration_seconds,
      m.created_at
    FROM client_message_videos v
    JOIN client_messages m ON m.id = v.message_id
    JOIN client_conversations c ON c.id = m.conversation_id
    WHERE lower(v.client_email) = ? AND m.sender = 'client' AND v.status != 'error'
      AND COALESCE(v.workout_date, CASE WHEN v.exercise_name IS NULL THEN c.workout_date ELSE NULL END) BETWEEN ? AND ?
      AND COALESCE(v.occurrence_id, CASE WHEN v.exercise_name IS NULL THEN c.occurrence_id ELSE NULL END) IS NOT NULL
    ORDER BY effective_workout_date, m.created_at, v.message_id
  `).bind(email.trim().toLowerCase(), fromDate, toDate).all<AttachedVideoQueryRow>();

  return (result.results || []).map((row) => {
    const round = row.effective_round != null && Number.isInteger(Number(row.effective_round)) && Number(row.effective_round) > 0
      ? Number(row.effective_round)
      : null;
    const side = normalizeVideoSide(row.effective_side);
    return {
      messageId: row.message_id,
      conversationId: row.conversation_id,
      workoutDate: row.effective_workout_date,
      occurrenceId: row.effective_occurrence_id,
      round,
      side: round !== null ? (side ?? '') : side,
      exerciseName: row.effective_exercise_name?.trim() || '',
      exerciseStableId: row.exercise_stable_id?.trim() || null,
      durationSeconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
      createdAt: Number(row.created_at),
    };
  });
}

/** The archive copy is on the VM's disk; record it once. */
export async function recordClientVideoArchived(options: { db: D1Database; messageId: string; body: unknown; now?: number }) {
  const parsed = archivedReportSchema.safeParse(options.body);
  if (!parsed.success) throw new CommunicationError('Invalid archive report');
  const row = await options.db.prepare('SELECT * FROM client_message_videos WHERE message_id = ?').bind(options.messageId).first<ClientVideoRow>();
  if (!row) throw new CommunicationError('Video not found', 404);
  if (row.status !== 'ready') throw new CommunicationError('Only a ready video can be archived', 409);
  await options.db.prepare('UPDATE client_message_videos SET archived_at = COALESCE(archived_at, ?), archive_size_bytes = COALESCE(archive_size_bytes, ?) WHERE message_id = ?')
    .bind(options.now ?? Date.now(), parsed.data.sizeBytes, options.messageId).run();
  const updated = await options.db.prepare('SELECT archived_at, archive_size_bytes FROM client_message_videos WHERE message_id = ?').bind(options.messageId).first<{ archived_at: number; archive_size_bytes: number }>();
  return { messageId: options.messageId, archivedAt: updated!.archived_at, archiveSizeBytes: updated!.archive_size_bytes };
}

/** The JSON answer for a failed client video request. Provider detail stays in the log. */
export function clientVideoErrorResponse(error: unknown) {
  const headers = { 'Cache-Control': 'private, no-store' };
  if (error instanceof CommunicationError) return Response.json({ error: error.message }, { status: error.status, headers });
  if (error instanceof MediaWorkflowError && error.status === 503) {
    return Response.json({ error: 'Video messages are not available right now. Try again later.', retryable: true }, { status: 503, headers });
  }
  if (error instanceof MediaProviderRequestError) {
    logEvent('client-video.provider-failed', { status: 502 }, error);
    return Response.json({ error: 'The video service did not respond. Try again.', retryable: true }, { status: 502, headers });
  }
  logEvent('client-video.failed', { status: 500 }, error);
  return Response.json({ error: 'Video request failed' }, { status: 500, headers });
}
