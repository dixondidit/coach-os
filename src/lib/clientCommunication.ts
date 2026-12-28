import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { z } from 'zod';
import { prescriptionLeaves, type ProgramDay } from './programGroups';
import { clientVideoView, coachVideoView, normalizeVideoSide, videosForMessages, type ClientVideoView } from './clientVideoViews';
import { activeClientCondition } from './activeClient';
import { DEFAULT_COACH_BRANDING } from './coachBranding';
import { coachImageView, imagesForMessages, messageImageView, type MessageImageView } from './coachReplyImageViews';
import { daySlots, markKey, type MarkSide, type Slot } from './completionMarks';
import { formatLoggedSet, formatPlannedSet, indexLoggedSets, prescriptionAt, slotDetail } from './loggedSets';
import { loadLoggedSets } from './loggedSetsStore';
import { loadCompletionMarksForPlan } from './workoutChecks';

/** Coach-only summary of coach-tagged client videos inside a conversation. */
export type ConversationVideoContext = {
  exercise_name: string | null;
  exercise_stable_id: string | null;
  workout_date: string | null;
  occurrence_id: string | null;
  set_round: number | null;
  set_side: MarkSide | null;
  tagged_exercises: string[];
};

/** Coach-only set picker option for attaching a client video to a workout exercise or set. */
export type CoachAttachableSet = {
  round: number;
  side: MarkSide;
  planned: string;
  done: string | null;
  ticked: boolean;
};
export type CoachAttachableExercise = {
  occurrenceId: string;
  name: string;
  exerciseStableId: string | null;
  sets: CoachAttachableSet[];
};
export type CoachAttachableWorkout = {
  date: string;
  title: string;
  exercises: CoachAttachableExercise[];
};

export const communicationSendSchema = z.object({
  messageId: z.string().uuid(),
  conversationId: z.string().min(1).max(100).optional(),
  body: z.string().trim().min(1).max(4000),
  workoutDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  occurrenceId: z.string().min(1).max(200).optional(),
  notify: z.boolean().default(false),
}).strict();
export type CommunicationSend = z.infer<typeof communicationSendSchema>;
export type Conversation = { id: string; client_email: string; title: string; workout_date: string | null; occurrence_id: string | null; exercise_name: string | null; coach_read_at: number; client_read_at: number; addressed_at: number | null; updated_at: number; unread?: number; excerpt?: string | null; /** Coach view only: when the client last wrote here. */ last_client_at?: number | null; video_context?: ConversationVideoContext };
export type CommunicationMessage = { id: string; conversation_id: string; sender: 'coach' | 'client'; body: string; created_at: number; notification_status: string; notification_started_at: number | null; notification_attempt_at: number | null; notification_error: string | null };
export type ClientConversation = Pick<Conversation, 'id' | 'title' | 'workout_date' | 'occurrence_id' | 'exercise_name' | 'updated_at' | 'unread' | 'excerpt'>;
export const clientConversation = (c: Conversation): ClientConversation => ({ id: c.id, title: c.title, workout_date: c.workout_date, occurrence_id: c.occurrence_id, exercise_name: c.exercise_name, updated_at: c.updated_at, unread: c.unread, ...(c.excerpt !== undefined ? { excerpt: c.excerpt } : {}) });
export type ClientCommunicationMessage = Pick<CommunicationMessage, 'id' | 'conversation_id' | 'sender' | 'body' | 'created_at'> & { video?: ClientVideoView; images?: MessageImageView[] };
export const clientCommunicationMessage = (message: CommunicationMessage & { video?: ClientVideoView; images?: MessageImageView[] }): ClientCommunicationMessage => ({
  id: message.id, conversation_id: message.conversation_id, sender: message.sender, body: message.body, created_at: message.created_at,
  ...(message.video ? { video: { status: message.video.status, duration_seconds: message.video.duration_seconds, aspect: message.video.aspect, expires_at: message.video.expires_at, abandoned: message.video.abandoned } } : {}),
  ...(message.images ? { images: message.images.map(image => ({ position: image.position, status: image.status, aspect: image.aspect, abandoned: image.abandoned, source: image.source })) } : {}),
});
const LAST_CLIENT_AT = "(SELECT MAX(client_message.created_at) FROM client_messages client_message WHERE client_message.conversation_id = c.id AND client_message.sender = 'client')";
// A message may be only its attachment, with no text. Lists show what it carries in its place.
const EXCERPT = (alias: string) => `COALESCE(NULLIF(substr(${alias}.body, 1, 160), ''), CASE WHEN EXISTS (SELECT 1 FROM client_message_images i WHERE i.message_id = ${alias}.id) THEN 'Images' ELSE 'Video' END)`;
export class CommunicationError extends Error { constructor(message: string, public status = 400) { super(message); } }

type PageCursor = { timestamp: number; id: string };
export function encodeCommunicationCursor(cursor: PageCursor) {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
export function decodeCommunicationCursor(value: string | undefined): PageCursor | undefined {
  if (!value) return undefined;
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
    const parsed = JSON.parse(atob(base64)) as Partial<PageCursor>;
    if (!Number.isSafeInteger(parsed.timestamp) || typeof parsed.id !== 'string' || !parsed.id) throw new Error();
    return parsed as PageCursor;
  } catch { throw new CommunicationError('Invalid pagination cursor'); }
}

// Import immutable legacy feedback once. IDs are deterministic, so concurrent
// first visits cannot duplicate conversations or their original message.
// /api/feedback still adds rows, so every ordinary read checks; it writes only
// when a row is missing its conversation or message.
export async function importClientFeedback(db: D1Database, email: string) {
  const pending = await db.prepare(`SELECT 1 FROM feedback f WHERE f.user_email = ? AND (
      NOT EXISTS (SELECT 1 FROM client_conversations c WHERE c.id = 'feedback:' || f.id)
      OR NOT EXISTS (SELECT 1 FROM client_messages m WHERE m.id = 'feedback:' || f.id)) LIMIT 1`).bind(email).first();
  if (!pending) return;
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO client_conversations (id, client_email, title, workout_date, exercise_name, updated_at)
      SELECT 'feedback:' || id, user_email, COALESCE(exercise_name, workout_date, 'Workout feedback'), workout_date, exercise_name, COALESCE(created_at, unixepoch()) * 1000 FROM feedback WHERE user_email = ?`).bind(email),
    db.prepare(`INSERT OR IGNORE INTO client_messages (id, conversation_id, sender, body, created_at)
      SELECT 'feedback:' || id, 'feedback:' || id, 'client', message, COALESCE(created_at, unixepoch()) * 1000 FROM feedback WHERE user_email = ?`).bind(email),
  ]);
}

/** The client's latest conversation about one Exercise Prescription occurrence, so a form check joins it. */
export async function conversationForOccurrence(db: D1Database, email: string, occurrenceId: string) {
  return db.prepare('SELECT id FROM client_conversations WHERE client_email = ? AND occurrence_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1').bind(email, occurrenceId).first<{ id: string }>();
}

const WORKOUT_CONVERSATION_LOOKUP = 'SELECT id FROM client_conversations WHERE client_email = ? AND workout_date = ? AND occurrence_id IS NULL AND exercise_name IS NULL ORDER BY updated_at DESC, id DESC LIMIT 1';

/** The client's latest workout-level conversation for one day, so post-workout feedback joins it. */
export async function conversationForWorkout(db: D1Database, email: string, workoutDate: string) {
  return db.prepare(WORKOUT_CONVERSATION_LOOKUP).bind(email, workoutDate).first<{ id: string }>();
}

export async function conversationFor(db: D1Database, email: string, id: string) {
  const row = await db.prepare('SELECT * FROM client_conversations WHERE id = ? AND client_email = ?').bind(id, email).first<Conversation>();
  if (!row) throw new CommunicationError('Conversation not found', 404);
  return row;
}

/** Load one coach-facing conversation enriched with when the client last wrote and its latest tagged client video context. */
export async function coachConversationFor(db: D1Database, email: string, id: string): Promise<Conversation> {
  const row = await db.prepare(`SELECT c.*, ${LAST_CLIENT_AT} AS last_client_at FROM client_conversations c WHERE c.id = ? AND c.client_email = ?`).bind(id, email).first<Conversation>();
  if (!row) throw new CommunicationError('Conversation not found', 404);
  const contexts = await videoContextsForConversations(db, [row.id]);
  const ctx = contexts.get(row.id);
  return ctx ? { ...row, video_context: ctx } : row;
}

async function videoContextsForConversations(db: D1Database, conversationIds: string[]): Promise<Map<string, ConversationVideoContext>> {
  const map = new Map<string, ConversationVideoContext>();
  if (conversationIds.length === 0) return map;
  type Row = {
    conversation_id: string;
    exercise_name: string | null;
    exercise_stable_id: string | null;
    workout_date: string | null;
    occurrence_id: string | null;
    set_round: number | null;
    set_side: string | null;
  };
  try {
    for (let index = 0; index < conversationIds.length; index += 90) {
      const ids = conversationIds.slice(index, index + 90);
      const result = await db.prepare(`
        SELECT m.conversation_id, v.exercise_name, v.exercise_stable_id, v.workout_date, v.occurrence_id, v.set_round, v.set_side
        FROM client_message_videos v
        JOIN client_messages m ON m.id = v.message_id
        WHERE m.conversation_id IN (${ids.map(() => '?').join(', ')})
          AND m.sender = 'client'
          AND (v.exercise_name IS NOT NULL OR v.workout_date IS NOT NULL)
        ORDER BY m.created_at DESC, m.id DESC
      `).bind(...ids).all<Row>();
      for (const row of result.results || []) {
        const name = row.exercise_name?.trim() || null;
        const existing = map.get(row.conversation_id);
        if (!existing) {
          const round = row.set_round != null && Number.isInteger(Number(row.set_round)) && Number(row.set_round) > 0 ? Number(row.set_round) : null;
          const side = normalizeVideoSide(row.set_side);
          map.set(row.conversation_id, {
            exercise_name: name,
            exercise_stable_id: row.exercise_stable_id?.trim() || null,
            workout_date: row.workout_date?.trim() || null,
            occurrence_id: row.occurrence_id?.trim() || null,
            set_round: round,
            set_side: round !== null ? (side ?? '') : side,
            tagged_exercises: name ? [name] : [],
          });
        } else if (name && !existing.tagged_exercises.includes(name)) {
          existing.tagged_exercises.push(name);
        }
      }
    }
  } catch (error) {
    // Databases that have not yet run migration 0004 still load conversations normally.
    if (/no such column|no such table/i.test(String(error))) return map;
    throw error;
  }
  return map;
}

async function buildCoachAttachableWorkouts(db: D1Database, email: string, days: ProgramDay[], strict = false): Promise<CoachAttachableWorkout[]> {
  if (!days.length) return [];
  const validDates = days.map((day) => day.date).filter((date) => typeof date === 'string' && date).sort();
  if (!validDates.length) return [];
  let checksByDate: Record<string, string[]> = {};
  let loggedByDate: ReturnType<typeof indexLoggedSets> = {};
  try {
    const [checks, logged] = await Promise.all([
      loadCompletionMarksForPlan(db, email, days),
      loadLoggedSets(db, email, validDates[0]!, validDates[validDates.length - 1]!),
    ]);
    checksByDate = checks;
    loggedByDate = indexLoggedSets(logged);
  } catch (error) {
    // Attachable workout picker still works with prescribed slots if recorded lookups fail.
    if (strict) throw error;
  }

  return [...days]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((day) => {
      const checkedKeys = new Set(checksByDate[day.date] ?? []);
      const dayLogged = loggedByDate[day.date] ?? {};
      const byOccurrence = new Map<string, { name: string; exerciseStableId: string | null; slots: Slot[] }>();
      for (const slot of daySlots(day)) {
        const group = byOccurrence.get(slot.occurrence);
        if (group) {
          group.slots.push(slot);
        } else {
          const prescription = prescriptionAt(day, slot.path);
          byOccurrence.set(slot.occurrence, {
            name: slot.name,
            exerciseStableId: prescription?.exerciseStableId?.trim() || null,
            slots: [slot],
          });
        }
      }
      const exercises: CoachAttachableExercise[] = [];
      for (const [occurrenceId, group] of byOccurrence) {
        const prescription = prescriptionAt(day, group.slots[0]!.path);
        const sets: CoachAttachableSet[] = group.slots.map((slot) => {
          const key = markKey(slot);
          const loggedRow = dayLogged[key];
          return {
            round: slot.round,
            side: slot.side,
            planned: prescription ? formatPlannedSet(slotDetail(prescription, slot)) : '—',
            done: loggedRow ? formatLoggedSet(loggedRow) : null,
            ticked: checkedKeys.has(key),
          };
        });
        exercises.push({ occurrenceId, name: group.name, exerciseStableId: group.exerciseStableId, sets });
      }
      return { date: day.date, title: day.title, exercises };
    });
}

/**
 * Count coach messages the client has not read yet across all conversations.
 * An archived or unknown client counts 0, by the same rule as
 * requireActiveClient, in the same query, so the dashboard layout adds no
 * lookup per tab (#524 L1). Strictly read-only: never invokes
 * `importClientFeedback` and never mutates `client_read_at`.
 */
export async function unreadClientMessageCount(db: D1Database, email: string): Promise<number> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return 0;
  const row = await db.prepare(`SELECT CASE WHEN ${activeClientCondition('?1')} THEN (SELECT COUNT(*)
    FROM client_messages m
    JOIN client_conversations c ON c.id = m.conversation_id
    WHERE c.client_email = ?1 AND m.sender = 'coach' AND m.created_at > c.client_read_at) ELSE 0 END AS unread`).bind(normalized).first<{ unread: number }>();
  return Number(row?.unread ?? 0);
}

const legacyFeedbackProjection = `WITH legacy_feedback AS (
  SELECT 'feedback:' || f.id AS id, f.user_email AS client_email,
    COALESCE(f.exercise_name, f.workout_date, 'Workout feedback') AS title,
    f.workout_date, NULL AS occurrence_id, f.exercise_name,
    0 AS coach_read_at, 0 AS client_read_at, NULL AS addressed_at,
    COALESCE(f.created_at, unixepoch()) * 1000 AS updated_at,
    'feedback:' || f.id AS message_id, 'client' AS sender, f.message AS body,
    COALESCE(f.created_at, unixepoch()) * 1000 AS created_at
  FROM feedback f WHERE f.user_email = ?
), projected_conversations AS (
  SELECT c.id, c.client_email, c.title, c.workout_date, c.occurrence_id, c.exercise_name,
    c.coach_read_at, c.client_read_at, c.addressed_at, c.updated_at
  FROM client_conversations c WHERE c.client_email = ?
  UNION ALL
  SELECT lf.id, lf.client_email, lf.title, lf.workout_date, lf.occurrence_id, lf.exercise_name,
    lf.coach_read_at, lf.client_read_at, lf.addressed_at, lf.updated_at
  FROM legacy_feedback lf WHERE NOT EXISTS (
    SELECT 1 FROM client_conversations c WHERE c.id = lf.id AND c.client_email = lf.client_email
  )
), projected_messages AS (
  SELECT m.id, m.conversation_id, m.sender, m.body, m.created_at,
    m.notification_status, m.notification_started_at, m.notification_attempt_at,
    m.notification_error, m.send_intent
  FROM client_messages m JOIN projected_conversations c ON c.id = m.conversation_id
  UNION ALL
  SELECT lf.message_id, lf.id, lf.sender, lf.body, lf.created_at,
    'not_requested', NULL, NULL, NULL, '{}'
  FROM legacy_feedback lf WHERE NOT EXISTS (
    SELECT 1 FROM client_messages m WHERE m.id = lf.message_id
  )
)`;

// One row per actionable conversation. Reading a thread and addressing it are separate actions.
export async function coachInbox(db: D1Database, email: string) {
  const rows = await db.prepare(`${legacyFeedbackProjection}
    SELECT c.id, c.title, c.updated_at, SUM(m.created_at > c.coach_read_at) AS unread, MAX(m.created_at) AS last_client_at,
      CASE WHEN c.addressed_at IS NULL THEN (
        SELECT v.message_id FROM client_message_videos v JOIN client_messages vm ON vm.id = v.message_id
        WHERE vm.conversation_id = c.id AND vm.sender = 'client' AND v.status = 'ready'
        ORDER BY vm.created_at DESC, vm.id DESC LIMIT 1
      ) END AS video
    FROM projected_conversations c JOIN projected_messages m ON m.conversation_id = c.id
    WHERE m.sender = 'client'
    GROUP BY c.id HAVING unread > 0 OR video IS NOT NULL
    ORDER BY c.updated_at DESC, c.id DESC`)
    .bind(email, email).all<{ id: string; title: string; updated_at: number; unread: number; last_client_at: number; video: string | null }>();
  return rows.results;
}

/** Count incoming messages without importing legacy feedback or advancing read receipts. */
export async function unreadCoachMessageCount(db: D1Database, email: string) {
  const row = await db.prepare(`${legacyFeedbackProjection}
    SELECT COUNT(*) AS unread FROM projected_messages m
    JOIN projected_conversations c ON c.id = m.conversation_id
    WHERE m.sender = 'client' AND m.created_at > c.coach_read_at`)
    .bind(email, email).first<{ unread: number }>();
  return Number(row?.unread ?? 0);
}

async function communicationPlan(db: D1Database, email: string): Promise<ProgramDay[]> {
  const plan = await db.prepare('SELECT data FROM client_plans WHERE email = ?').bind(email).first<{ data: string }>();
  try {
    const days = JSON.parse(plan?.data || '{}').trainingPlan;
    if (Array.isArray(days)) return days.filter(day => typeof day?.date === 'string');
  } catch { /* Historical conversations remain readable without a valid plan. */ }
  return [];
}

function exerciseChoices(day: ProgramDay) {
  try {
    return prescriptionLeaves(day).filter(({ prescription }) => prescription.occurrenceId)
      .map(({ prescription }) => ({ occurrenceId: prescription.occurrenceId!, name: prescription.name }));
  } catch { return []; } // A malformed historical day can't offer exercises.
}

/** `strict` fails when what was logged cannot be read, instead of leaving it out. */
export async function coachVideoWorkouts(db: D1Database, email: string, options: { strict?: boolean } = {}) {
  return buildCoachAttachableWorkouts(db, email, await communicationPlan(db, email), options.strict);
}

export async function workoutExercises(db: D1Database, email: string, date: string | null) {
  const days = await communicationPlan(db, email);
  const day = days.find(day => day.date === date);
  return day ? exerciseChoices(day) : [];
}

export async function readCommunication(db: D1Database, email: string, role: 'coach' | 'client', options: { conversationId?: string; cursor?: PageCursor; filter?: 'all' | 'unread' | 'review'; readOnly?: boolean; inbox?: boolean } = {}) {
  // Preview GETs project legacy feedback into the result without migrating it.
  // Ordinary reads retain the existing lazy, idempotent import behavior.
  if (!options.readOnly) await importClientFeedback(db, email);
  if (options.conversationId) {
    const conversation = options.readOnly
      ? await db.prepare(`${legacyFeedbackProjection} SELECT * FROM projected_conversations WHERE id = ? AND client_email = ?`).bind(email, email, options.conversationId, email).first<Conversation>()
      : await conversationFor(db, email, options.conversationId);
    if (!conversation) throw new CommunicationError('Conversation not found', 404);
    const cursor = options.cursor ?? { timestamp: Number.MAX_SAFE_INTEGER, id: '\uffff' };
    const result = await db.prepare(options.readOnly
      ? `${legacyFeedbackProjection} SELECT * FROM projected_messages WHERE conversation_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT 101`
      : 'SELECT * FROM client_messages WHERE conversation_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT 101')
      .bind(...(options.readOnly ? [email, email, conversation.id, cursor.timestamp, cursor.timestamp, cursor.id] : [conversation.id, cursor.timestamp, cursor.timestamp, cursor.id])).all<CommunicationMessage>();
    const messages = result.results.slice(0, 100).reverse();
    const oldest = messages[0];
    const ids = messages.map(message => message.id);
    const [videos, images] = await Promise.all([videosForMessages(db, ids), imagesForMessages(db, ids)]);
    const now = Date.now();
    const withAttachments = (message: CommunicationMessage) => {
      const video = videos.get(message.id);
      const stills = images.get(message.id);
      return {
        ...message,
        ...(video ? { video: role === 'coach' ? coachVideoView(video, now) : clientVideoView(video, now) } : {}),
        ...(stills ? { images: stills.map(image => role === 'coach' ? coachImageView(image, now) : messageImageView(image, now)) } : {}),
      };
    };
    const resolvedConversation = role === 'coach' ? await coachConversationFor(db, email, conversation.id) : clientConversation(conversation);
    return { conversation: resolvedConversation, messages: messages.map(message => role === 'coach' ? withAttachments(message) : clientCommunicationMessage(withAttachments(message))), hasMore: result.results.length > 100, nextCursor: result.results.length > 100 && oldest ? encodeCommunicationCursor({ timestamp: oldest.created_at, id: oldest.id }) : null };
  }
  const readField = role === 'coach' ? 'coach_read_at' : 'client_read_at';
  const sender = role === 'coach' ? 'client' : 'coach';
  const cursor = options.cursor ?? { timestamp: Number.MAX_SAFE_INTEGER, id: '\uffff' };
  const filter = options.filter || 'all';
  const messageTable = options.readOnly ? 'projected_messages' : 'client_messages';
  const filterSql = filter === 'unread'
    ? `AND EXISTS (SELECT 1 FROM ${messageTable} unread_message WHERE unread_message.conversation_id = c.id AND unread_message.sender = ? AND unread_message.created_at > c.${readField})`
    : filter === 'review' ? `AND c.addressed_at IS NULL AND EXISTS (SELECT 1 FROM ${messageTable} review_message WHERE review_message.conversation_id = c.id AND review_message.sender = 'client')` : '';
  const bindings: unknown[] = [sender, email];
  if (filter === 'unread') bindings.push(sender);
  bindings.push(cursor.timestamp, cursor.timestamp, cursor.id);
  const listSql = options.readOnly
    ? `${legacyFeedbackProjection} SELECT c.*,
      (SELECT COUNT(*) FROM projected_messages m WHERE m.conversation_id = c.id AND m.sender = ? AND m.created_at > c.${readField}) AS unread,
      (SELECT ${EXCERPT('latest')} FROM projected_messages latest WHERE latest.conversation_id = c.id ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1) AS excerpt
      FROM projected_conversations c WHERE c.client_email = ? ${filterSql}
      AND (c.updated_at < ? OR (c.updated_at = ? AND c.id < ?)) ORDER BY c.updated_at DESC, c.id DESC LIMIT 51`
    : `SELECT c.*,
      (SELECT COUNT(*) FROM client_messages m WHERE m.conversation_id = c.id AND m.sender = ? AND m.created_at > c.${readField}) AS unread,
      (SELECT ${EXCERPT('latest')} FROM client_messages latest WHERE latest.conversation_id = c.id ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1) AS excerpt${role === 'coach' ? `, ${LAST_CLIENT_AT} AS last_client_at` : ''}
      FROM client_conversations c WHERE c.client_email = ? ${filterSql}
      AND (c.updated_at < ? OR (c.updated_at = ? AND c.id < ?)) ORDER BY c.updated_at DESC, c.id DESC LIMIT 51`;
  if (options.readOnly) bindings.unshift(email, email);
  const result = await db.prepare(listSql).bind(...bindings).all<Conversation & { excerpt: string | null }>();
  const planDays = await communicationPlan(db, email);
  const inbox = role === 'coach' && options.inbox;
  const workouts = planDays.map(day => ({
    date: day.date, title: day.title, ...(inbox ? {} : { exercises: exerciseChoices(day) }),
  })).sort((a, b) => b.date.localeCompare(a.date));
  const brief = role === 'coach' ? await db.prepare('SELECT summary, private_note, updated_at FROM coach_client_briefs WHERE client_email = ?').bind(email).first() : undefined;
  const latestClientMessage = role === 'coach' ? await db.prepare(`SELECT COALESCE(NULLIF(m.body, ''), 'Video') AS body, m.created_at, c.workout_date FROM client_messages m JOIN client_conversations c ON c.id = m.conversation_id WHERE c.client_email = ? AND m.sender = 'client' ORDER BY m.created_at DESC, m.id DESC LIMIT 1`).bind(email).first() : undefined;
  const rawConversations = result.results.slice(0, 50);
  const oldest = rawConversations.at(-1);
  const [videoContexts, videoWorkouts] = role === 'coach'
    ? await Promise.all([
      videoContextsForConversations(db, rawConversations.map((c) => c.id)),
      inbox ? undefined : buildCoachAttachableWorkouts(db, email, planDays),
    ])
    : [null, undefined];
  const conversations = role === 'coach'
    ? rawConversations.map((c) => {
      const ctx = videoContexts?.get(c.id);
      return ctx ? { ...c, video_context: ctx } : c;
    })
    : rawConversations.map(clientConversation);
  return { conversations, hasMore: result.results.length > 50, nextCursor: result.results.length > 50 && oldest ? encodeCommunicationCursor({ timestamp: oldest.updated_at, id: oldest.id }) : null, workouts, ...(videoWorkouts ? { videoWorkouts } : {}), ...(role === 'coach' ? { brief, latestClientMessage } : {}) };
}

export async function saveClientBrief(db: D1Database, email: string, summary: string, privateNote: string) {
  const now = Date.now();
  await db.prepare(`INSERT INTO coach_client_briefs (client_email, summary, private_note, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(client_email) DO UPDATE SET summary = excluded.summary, private_note = excluded.private_note, updated_at = excluded.updated_at`).bind(email, summary, privateNote, now).run();
  return { summary, private_note: privateNote, updated_at: now };
}

// Stores a message once per messageId. `created` is false when this was a replay of one already stored.
/**
 * Check where a message is going before anything is stored: an existing
 * conversation must be this client's, and a new one's workout and exercise must
 * be in their plan.
 */
export async function resolveSendContext(db: D1Database, email: string, input: Pick<CommunicationSend, 'conversationId' | 'workoutDate' | 'occurrenceId'>) {
  let exerciseName: string | null = null;
  let workoutTitle: string | null = null;
  let workoutDate: string | null = input.workoutDate || null;
  let occurrenceId: string | null = input.occurrenceId || null;
  if (input.conversationId) {
    const existing = await conversationFor(db, email, input.conversationId);
    return { exerciseName: existing.exercise_name, workoutTitle: existing.title, workoutDate: existing.workout_date, occurrenceId: existing.occurrence_id };
  }
  if (input.occurrenceId && !input.workoutDate) throw new CommunicationError('Select the workout for this exercise');
  if (input.workoutDate) {
    const row = await db.prepare('SELECT data FROM client_plans WHERE email = ?').bind(email).first<{ data: string }>();
    const days = JSON.parse(row?.data || '{}').trainingPlan as ProgramDay[] | undefined;
    const day = days?.find(candidate => candidate.date === input.workoutDate);
    if (!day) throw new CommunicationError('Workout not found', 404);
    workoutTitle = day.title;
    if (input.occurrenceId) {
      const prescription = prescriptionLeaves(day).find(({ prescription }) => prescription.occurrenceId === input.occurrenceId)?.prescription;
      if (!prescription) throw new CommunicationError('Exercise occurrence not found in this workout', 404);
      exerciseName = prescription.name;
    }
  }
  return { exerciseName, workoutTitle, workoutDate, occurrenceId };
}

// `attach` adds rows that belong to the message, such as its video or images, to
// the same batch; `label` names the attachment when a text-less message opens
// a conversation; `joinWorkout` joins the day's existing workout-level thread
// atomically inside the same D1 batch so overlapping first sends cannot fork.
export async function sendCommunication(db: D1Database, email: string, role: 'coach' | 'client', input: CommunicationSend, attach: { intent?: Record<string, unknown>; statements?: D1PreparedStatement[]; label?: string; joinWorkout?: boolean } = {}) {
  const intent = JSON.stringify({ conversationId: input.conversationId || null, workoutDate: input.workoutDate || null, occurrenceId: input.occurrenceId || null, notify: input.notify, ...attach.intent });
  type Stored = CommunicationMessage & { send_intent: string };
  const findPrevious = () => db.prepare('SELECT m.* FROM client_messages m JOIN client_conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.client_email = ?').bind(input.messageId, email).first<Stored>();
  const validateReplay = (message: Stored) => {
    if (message.sender !== role || message.body !== input.body || message.send_intent !== intent) throw new CommunicationError('Message identity already used for different content', 409);
    return { message, created: false, workoutFeedbackDate: null as string | null };
  };
  const previous = await findPrevious();
  if (previous) return validateReplay(previous);
  if (role === 'client' && input.notify) throw new CommunicationError('Email notification is a coach action', 403);
  const now = Date.now();
  const context = await resolveSendContext(db, email, input);
  const joinWorkoutThread = !input.conversationId && Boolean(attach.joinWorkout) && Boolean(input.workoutDate) && !input.occurrenceId;
  if (joinWorkoutThread) await importClientFeedback(db, email);
  const conversationId = input.conversationId || `message:${input.messageId}`;
  const statements = [];
  if (joinWorkoutThread) {
    const { exerciseName, workoutTitle } = context;
    statements.push(db.prepare(`INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, updated_at)
      SELECT ?, ?, ?, ?, NULL, NULL, ?
      WHERE NOT EXISTS (${WORKOUT_CONVERSATION_LOOKUP})`)
      .bind(conversationId, email, exerciseName || workoutTitle || input.body.slice(0, 70) || attach.label || 'Video', input.workoutDate!, now, email, input.workoutDate!));
    statements.push(db.prepare(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at, notification_status, send_intent)
      VALUES (?, (${WORKOUT_CONVERSATION_LOOKUP}), ?, ?, MAX(?, COALESCE((SELECT MAX(created_at) + 1 FROM client_messages WHERE conversation_id = (${WORKOUT_CONVERSATION_LOOKUP})), ?)), ?, ?)`)
      .bind(input.messageId, email, input.workoutDate!, role, input.body, now, email, input.workoutDate!, now, input.notify ? 'pending' : 'not_requested', intent));
    statements.push(...(attach.statements || []));
    statements.push(db.prepare(`UPDATE client_conversations SET updated_at = (SELECT created_at FROM client_messages WHERE id = ?)${role === 'client' ? ', addressed_at = NULL' : ''} WHERE id = (SELECT conversation_id FROM client_messages WHERE id = ?) AND client_email = ?`).bind(input.messageId, input.messageId, email));
  } else {
    if (!input.conversationId) {
      const { exerciseName, workoutTitle } = context;
      statements.push(db.prepare('INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(conversationId, email, exerciseName || workoutTitle || input.body.slice(0, 70) || attach.label || 'Video', input.workoutDate || null, input.occurrenceId || null, exerciseName, now));
    }
    statements.push(db.prepare(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at, notification_status, send_intent)
      VALUES (?, ?, ?, ?, MAX(?, COALESCE((SELECT MAX(created_at) + 1 FROM client_messages WHERE conversation_id = ?), ?)), ?, ?)`).bind(input.messageId, conversationId, role, input.body, now, conversationId, now, input.notify ? 'pending' : 'not_requested', intent));
    statements.push(...(attach.statements || []));
    statements.push(db.prepare(`UPDATE client_conversations SET updated_at = (SELECT created_at FROM client_messages WHERE id = ?)${role === 'client' ? ', addressed_at = NULL' : ''} WHERE id = ? AND client_email = ?`).bind(input.messageId, conversationId, email));
  }
  try { await db.batch(statements); }
  catch (error) {
    const raced = await findPrevious();
    if (!raced) throw error;
    return validateReplay(raced);
  }
  const workoutFeedbackDate = input.workoutDate && !input.occurrenceId && context.workoutDate === input.workoutDate && !context.occurrenceId && !context.exerciseName
    ? input.workoutDate
    : null;
  return { message: (await findPrevious())!, created: true, workoutFeedbackDate };
}

export async function updateConversationState(db: D1Database, email: string, id: string, role: 'coach' | 'client', action: 'read' | 'addressed' | 'reopen', through?: number) {
  await conversationFor(db, email, id);
  if (action !== 'read' && role !== 'coach') throw new CommunicationError('Only the coach can address feedback', 403);
  // Mark only the messages actually fetched by the reader, not concurrent arrivals.
  if (action === 'read') await db.prepare(`UPDATE client_conversations SET ${role === 'coach' ? 'coach_read_at' : 'client_read_at'} = MAX(${role === 'coach' ? 'coach_read_at' : 'client_read_at'}, MIN(?, COALESCE((SELECT MAX(created_at) FROM client_messages WHERE conversation_id = ?), 0))) WHERE id = ? AND client_email = ?`).bind(through ?? 0, id, id, email).run();
  // `through` says what the coach had dealt with: a client message that arrived since, and has had no reply, keeps the conversation in To review.
  else await db.prepare(`UPDATE client_conversations SET addressed_at = ? WHERE id = ? AND client_email = ?
    AND NOT EXISTS (SELECT 1 FROM client_messages WHERE conversation_id = ? AND sender = 'client'
      AND created_at > MAX(?, COALESCE((SELECT MAX(created_at) FROM client_messages WHERE conversation_id = ? AND sender = 'coach'), 0)))`)
    .bind(action === 'addressed' ? Date.now() : null, id, email, id, action === 'addressed' && through !== undefined ? through : Number.MAX_SAFE_INTEGER, id).run();
}

export type CommunicationEmailOptions = {
  from?: string;
  coachName?: string;
  publicOrigin?: string;
};

export async function notifyCommunication(
  db: D1Database,
  email: string,
  messageId: string,
  apiKey: string | undefined,
  send: typeof fetch = fetch,
  emailOptions?: CommunicationEmailOptions,
) {
  const message = await db.prepare(`SELECT m.* FROM client_messages m JOIN client_conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.client_email = ? AND m.sender = 'coach'`).bind(messageId, email).first<CommunicationMessage>();
  if (!message) throw new CommunicationError('Message not found', 404);
  if (message.notification_status === 'sent') return message.notification_status;
  const now = Date.now();
  const startedAt = message.notification_started_at || now;
  // Resend retains idempotency keys for 24h. Do not repeat an uncertain send beyond that window.
  if (Date.now() - startedAt >= 23 * 60 * 60 * 1000) throw new CommunicationError('Notification retry window has expired; the dashboard message is still available.', 409);
  const leaseExpiredBefore = now - 60_000;
  const lease = await db.prepare("UPDATE client_messages SET notification_started_at = COALESCE(notification_started_at, ?), notification_attempt_at = ?, notification_status = 'sending', notification_error = NULL WHERE id = ? AND (notification_status IN ('not_requested', 'pending', 'failed') OR (notification_status = 'sending' AND COALESCE(notification_attempt_at, 0) < ?))").bind(startedAt, now, messageId, leaseExpiredBefore).run();
  if ((lease.meta?.changes || 0) === 0) return message.notification_status;
  try {
    const from = emailOptions?.from?.trim();
    if (!apiKey || !from) throw new Error('Email notification is not configured');
    const coachName = emailOptions?.coachName?.trim() || DEFAULT_COACH_BRANDING.coachName;
    const origin = emailOptions?.publicOrigin?.trim().replace(/\/+$/, '');
    const messagesLink = origin ? `${origin}/dashboard/messages` : 'your dashboard';
    const response = await send('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `coach-message/${messageId}` },
      body: JSON.stringify({
        from,
        to: [email],
        subject: `A new message from ${coachName}`,
        text: `You have a new message from ${coachName}. Open your dashboard to read and reply: ${messagesLink}`,
      }),
    });
    if (!response.ok) throw new Error('Email provider did not confirm notification; retry is available.');
    await db.prepare("UPDATE client_messages SET notification_status = 'sent', notification_error = NULL WHERE id = ?").bind(messageId).run();
    return 'sent';
  } catch (error) {
    await db.prepare("UPDATE client_messages SET notification_status = 'failed', notification_error = ? WHERE id = ? AND notification_status != 'sent'").bind(error instanceof Error ? error.message : 'Email notification failed', messageId).run();
    return 'failed';
  }
}

export async function communicationMessage(db: D1Database, email: string, messageId: string) {
  const message = await db.prepare('SELECT m.* FROM client_messages m JOIN client_conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.client_email = ?').bind(messageId, email).first<CommunicationMessage>();
  if (!message) throw new CommunicationError('Message not found', 404);
  return message;
}
