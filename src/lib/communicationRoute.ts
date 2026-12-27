import type { D1Database } from '@cloudflare/workers-types';
import { logEvent } from './logEvent';
import { z } from 'zod';
import {
  CommunicationError,
  type CommunicationMessage,
  clientConversation,
  clientCommunicationMessage,
  coachConversationFor,
  coachVideoWorkouts,
  workoutExercises,
  communicationMessage,
  communicationSendSchema,
  conversationFor,
  conversationForOccurrence, conversationForWorkout,
  decodeCommunicationCursor,
  notifyCommunication,
  readCommunication,
  saveClientBrief,
  sendCommunication,
  updateConversationState,
  type CommunicationEmailOptions,
} from './clientCommunication';
import { setClientVideoContext, videoContextActionSchema } from './clientMessageVideos';
import { sendCoachFeedbackAlert } from './coachAlerts';
import { fileNoteActions, fileNotesForMessages, markFileNote, queuedFileNotes, resolveFileNote } from './clientFileNotes';
import { emailRepliesByDefault, setEmailRepliesByDefault } from './clientEmailDefault';
import { roundsWrittenOut, setRoundsWrittenOut } from './clientRoundsWrittenOut';
import { autoRestTimer, setAutoRestTimer } from './clientAutoRestTimer';

const actionSchema = z.discriminatedUnion('action', [
  communicationSendSchema.extend({ action: z.literal('send') }),
  z.object({ action: z.literal('read'), conversationId: z.string().min(1).max(100), through: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal('addressed'), conversationId: z.string().min(1).max(100), through: z.number().int().nonnegative().optional() }).strict(),
  z.object({ action: z.literal('reopen'), conversationId: z.string().min(1).max(100) }).strict(),
  z.object({ action: z.literal('brief'), summary: z.string().max(12000), privateNote: z.string().max(12000) }).strict(),
  z.object({ action: z.literal('notify'), messageId: z.string().uuid() }).strict(),
  ...fileNoteActions,
  z.object({ action: z.literal('email-replies-default'), on: z.boolean() }).strict(),
  z.object({ action: z.literal('rounds-written-out'), on: z.boolean() }).strict(),
  z.object({ action: z.literal('auto-rest-timer'), on: z.boolean() }).strict(),
]);

export async function communicationGet(db: D1Database, email: string, role: 'coach' | 'client', url: URL, options: { readOnly?: boolean } = {}) {
  const filter = url.searchParams.get('filter') || 'all';
  if (role === 'client' && filter === 'review') throw new CommunicationError('Review is a coach view', 403);
  if (!['all', 'unread', 'review'].includes(filter)) throw new CommunicationError('Invalid conversation filter');
  // The client brief's read of one client's Client File Note queue (issue #295).
  if (url.searchParams.get('view') === 'file-notes') {
    if (role !== 'coach') throw new CommunicationError('Client File Notes are a coach view', 403);
    return { fileNotes: await queuedFileNotes(db, email) };
  }
  // The client page's Always notify by email (#337), Write workouts out round by round (#419), and Auto-start rest timer (#485) settings.
  if (url.searchParams.get('view') === 'settings') {
    if (role !== 'coach') throw new CommunicationError('Client settings are a coach view', 403);
    return {
      emailRepliesByDefault: await emailRepliesByDefault(db, email),
      roundsWrittenOut: await roundsWrittenOut(db, email),
      autoRestTimer: await autoRestTimer(db, email),
    };
  }
  const view = url.searchParams.get('view');
  if (view === 'workout-exercises' || view === 'video-workouts') {
    if (role !== 'coach') throw new CommunicationError('Workout choices are a coach view', 403);
    if (view === 'video-workouts') return { videoWorkouts: await coachVideoWorkouts(db, email) };
    return { exercises: await workoutExercises(db, email, url.searchParams.get('workoutDate')) };
  }
  let conversationId = url.searchParams.get('conversationId') || undefined;
  const occurrenceId = url.searchParams.get('occurrenceId');
  const workoutDate = url.searchParams.get('workoutDate');
  if (!conversationId && occurrenceId) {
    // "Send a form check" opens the exercise's conversation when there is one.
    conversationId = (await conversationForOccurrence(db, email, occurrenceId))?.id;
    if (!conversationId) return { conversation: null, messages: [], hasMore: false, nextCursor: null };
  } else if (!conversationId && workoutDate) {
    // A workout-level form check, from a row without an occurrence id (#524 L12), opens the workout's conversation.
    conversationId = (await conversationForWorkout(db, email, workoutDate))?.id;
    if (!conversationId) return { conversation: null, messages: [], hasMore: false, nextCursor: null };
  }
  const result = await readCommunication(db, email, role, {
    conversationId,
    cursor: decodeCommunicationCursor(url.searchParams.get('cursor') || undefined),
    filter: filter as 'all' | 'unread' | 'review',
    readOnly: options.readOnly,
    inbox: view === 'inbox',
  });
  // The coach composers open with Also notify by email ticked when this is on (issue #337).
  if (role === 'coach' && 'conversations' in result) return { ...result, emailRepliesByDefault: await emailRepliesByDefault(db, email) };
  const messages = 'messages' in result ? result.messages : undefined;
  if (role !== 'coach' || !messages?.length) return result;
  // Coach OS shows which replies are saved to the client file.
  const notes = await fileNotesForMessages(db, messages.map(message => message.id));
  return { ...result, messages: messages.map(message => notes.has(message.id) ? { ...message, file_note: notes.get(message.id) } : message) };
}

export async function communicationPost(options: {
  db: D1Database;
  email: string;
  role: 'coach' | 'client';
  body: unknown;
  resendApiKey?: string;
  emailFrom?: string;
  coachAlertEmail?: string;
  coachName?: string;
  publicOrigin?: string;
  coachOsPublicOrigin?: string | null;
  send?: typeof fetch;
  // Called once when a new coach message is stored, not on replays.
  onCoachMessage?: () => void;
  // Schedules non-blocking post-response work (e.g. Cloudflare Workers waitUntil).
  waitUntil?: (promise: Promise<unknown>) => void;
}) {
  const emailOptions: CommunicationEmailOptions = {
    from: options.emailFrom,
    coachName: options.coachName,
    publicOrigin: options.publicOrigin,
  };
  if (options.body && typeof options.body === 'object' && (options.body as { action?: unknown }).action === 'video-context') {
    const parsedVideo = videoContextActionSchema.safeParse(options.body);
    if (!parsedVideo.success) throw new CommunicationError('Invalid video exercise context');
    if (options.role !== 'coach') throw new CommunicationError('Only the coach can tag client videos', 403);
    const updated = await setClientVideoContext(options.db, options.email, parsedVideo.data);
    const conversation = updated.conversationId ? await coachConversationFor(options.db, options.email, updated.conversationId) : null;
    return { video: updated.video, ...(conversation ? { conversation } : {}) };
  }
  const parsed = actionSchema.safeParse(options.body);
  if (!parsed.success) throw new CommunicationError('Invalid communication action');
  const input = parsed.data;
  if (input.action === 'send') {
    const stored = await sendCommunication(options.db, options.email, options.role, input, {
      joinWorkout: options.role === 'client',
    });
    let message: CommunicationMessage = stored.message;
    if (stored.created && options.role === 'coach') options.onCoachMessage?.();
    if (stored.created && options.role === 'client' && stored.workoutFeedbackDate) {
      const alert = sendCoachFeedbackAlert({
        clientEmail: options.email,
        workoutDate: stored.workoutFeedbackDate,
        messageId: message.id,
        apiKey: options.resendApiKey,
        from: options.emailFrom,
        to: options.coachAlertEmail,
        coachOsPublicOrigin: options.coachOsPublicOrigin,
        send: options.send,
      });
      if (options.waitUntil) options.waitUntil(alert);
      else await alert;
    }
    if (input.notify) {
      if (options.role !== 'coach') throw new CommunicationError('Email notification is a coach action', 403);
      try { await notifyCommunication(options.db, options.email, message.id, options.resendApiKey, options.send, emailOptions); }
      catch (error) {
        // The dashboard message is already durable. Its returned status tells
        // the coach notification needs a separate retry.
        if (!(error instanceof CommunicationError)) throw error;
      }
      message = await communicationMessage(options.db, options.email, message.id);
    }
    return { message: options.role === 'coach' ? message : clientCommunicationMessage(message) };
  }
  if (input.action === 'brief') {
    if (options.role !== 'coach') throw new CommunicationError('Only the coach can edit the client brief', 403);
    return { brief: await saveClientBrief(options.db, options.email, input.summary, input.privateNote) };
  }
  if (input.action === 'file-note' || input.action === 'file-note-resolve') {
    if (options.role !== 'coach') throw new CommunicationError('Only the coach can save notes to the client file', 403);
    return { fileNote: input.action === 'file-note'
      ? await markFileNote(options.db, options.email, input.messageId, input.note)
      : await resolveFileNote(options.db, options.email, input.messageId, input.outcome) };
  }
  if (input.action === 'email-replies-default') {
    if (options.role !== 'coach') throw new CommunicationError('Only the coach can change email defaults', 403);
    return { emailRepliesByDefault: await setEmailRepliesByDefault(options.db, options.email, input.on) };
  }
  if (input.action === 'rounds-written-out') {
    if (options.role !== 'coach') throw new CommunicationError('Only the coach can change how workouts are written', 403);
    return { roundsWrittenOut: await setRoundsWrittenOut(options.db, options.email, input.on) };
  }
  if (input.action === 'auto-rest-timer') {
    if (options.role !== 'coach') throw new CommunicationError('Only the coach can change rest timer settings', 403);
    return { autoRestTimer: await setAutoRestTimer(options.db, options.email, input.on) };
  }
  if (input.action === 'notify') {
    if (options.role !== 'coach') throw new CommunicationError('Only the coach can send notifications', 403);
    await notifyCommunication(options.db, options.email, input.messageId, options.resendApiKey, options.send, emailOptions);
    return { message: await communicationMessage(options.db, options.email, input.messageId) };
  }
  await updateConversationState(options.db, options.email, input.conversationId, options.role, input.action, input.action === 'reopen' ? undefined : input.through);
  const conversation = options.role === 'coach'
    ? await coachConversationFor(options.db, options.email, input.conversationId)
    : clientConversation(await conversationFor(options.db, options.email, input.conversationId));
  return { conversation };
}

export function communicationErrorResponse(error: unknown) {
  const headers = { 'Cache-Control': 'private, no-store' };
  if (error instanceof CommunicationError) return Response.json({ error: error.message }, { status: error.status, headers });
  logEvent('communication.failed', { status: 500 }, error);
  return Response.json({ error: 'Communication request failed' }, { status: 500, headers });
}
