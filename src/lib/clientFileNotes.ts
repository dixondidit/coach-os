import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import { CommunicationError } from './clientCommunication';

/**
 * Client File Notes (issue #295, ADR 0047): the queue between a coach reply
 * The coach marks in Coach OS and the next client brief, which proposes each
 * queued note as a client-file addition. Nothing here touches a client file;
 * a brief resolves a note once the coach has approved or declined it.
 */
export type FileNoteState = 'queued' | 'approved' | 'declined';
export type FileNoteRow = { message_id: string; client_email: string; note: string; state: FileNoteState; marked_at: number; resolved_at: number | null };
/** What Coach OS shows on a coach reply. */
export type FileNoteView = Pick<FileNoteRow, 'note' | 'state' | 'marked_at' | 'resolved_at'>;
/** A queued note as the brief proposes it, with the reply it came from. */
export type QueuedFileNote = {
  message_id: string; note: string; marked_at: number;
  message_created_at: number; message_body: string;
  conversation_id: string; title: string; workout_date: string | null; exercise_name: string | null;
  images: number; video: boolean;
};

export const FILE_NOTE_MAX = 4000;
export const fileNoteActions = [
  z.object({ action: z.literal('file-note'), messageId: z.string().min(1).max(100), note: z.string().trim().min(1).max(FILE_NOTE_MAX) }).strict(),
  z.object({ action: z.literal('file-note-resolve'), messageId: z.string().min(1).max(100), outcome: z.enum(['approved', 'declined']) }).strict(),
] as const;

export const fileNoteView = (row: FileNoteRow): FileNoteView => ({ note: row.note, state: row.state, marked_at: row.marked_at, resolved_at: row.resolved_at });

export async function fileNotesForMessages(db: D1Database, messageIds: string[]) {
  const notes = new Map<string, FileNoteView>();
  // D1 caps bound parameters per statement, so read a page at a time.
  for (let index = 0; index < messageIds.length; index += 90) {
    const ids = messageIds.slice(index, index + 90);
    let rows: FileNoteRow[];
    try { rows = (await db.prepare(`SELECT * FROM client_file_notes WHERE message_id IN (${ids.map(() => '?').join(', ')})`).bind(...ids).all<FileNoteRow>()).results || []; }
    catch (error) {
      // Before migration 0026 reaches a database, conversations still load; only marking fails.
      if (/no such table: client_file_notes/.test(String(error))) return notes;
      throw error;
    }
    for (const row of rows) notes.set(row.message_id, fileNoteView(row));
  }
  return notes;
}

async function fileNoteFor(db: D1Database, email: string, messageId: string) {
  return db.prepare('SELECT * FROM client_file_notes WHERE message_id = ? AND client_email = ?').bind(messageId, email).first<FileNoteRow>();
}

/** Queue a sent coach reply's note, or edit a note still queued. A note a brief already resolved is never queued again. */
export async function markFileNote(db: D1Database, email: string, messageId: string, note: string, now = Date.now()) {
  const message = await db.prepare(`SELECT m.id, m.sender FROM client_messages m JOIN client_conversations c ON c.id = m.conversation_id WHERE m.id = ? AND c.client_email = ?`).bind(messageId, email).first<{ id: string; sender: string }>();
  if (!message) throw new CommunicationError('Message not found', 404);
  if (message.sender !== 'coach') throw new CommunicationError('Only your own replies can be saved to the client file', 400);
  await db.prepare(`INSERT INTO client_file_notes (message_id, client_email, note, state, marked_at) VALUES (?, ?, ?, 'queued', ?)
    ON CONFLICT(message_id) DO UPDATE SET note = excluded.note WHERE client_file_notes.state = 'queued'`).bind(messageId, email, note, now).run();
  const stored = await fileNoteFor(db, email, messageId);
  if (!stored) throw new CommunicationError('Message not found', 404);
  if (stored.state !== 'queued') throw new CommunicationError(`A brief already ${stored.state} this note`, 409);
  return fileNoteView(stored);
}

/** Record the coach's answer to a brief's proposal. Repeating the same answer is a no-op; a different one is refused. */
export async function resolveFileNote(db: D1Database, email: string, messageId: string, outcome: 'approved' | 'declined', now = Date.now()) {
  await db.prepare(`UPDATE client_file_notes SET state = ?, resolved_at = ? WHERE message_id = ? AND client_email = ? AND state = 'queued'`).bind(outcome, now, messageId, email).run();
  const stored = await fileNoteFor(db, email, messageId);
  if (!stored) throw new CommunicationError('No saved note for that message', 404);
  if (stored.state !== outcome) throw new CommunicationError(`This note was already ${stored.state}`, 409);
  return fileNoteView(stored);
}

/** Every queued note for one client, oldest reply first, whatever its date. */
export async function queuedFileNotes(db: D1Database, email: string): Promise<QueuedFileNote[]> {
  const result = await db.prepare(`SELECT n.message_id, n.note, n.marked_at, m.created_at AS message_created_at, m.body AS message_body,
      c.id AS conversation_id, c.title, c.workout_date, c.exercise_name,
      (SELECT COUNT(*) FROM client_message_images i WHERE i.message_id = m.id) AS images,
      EXISTS (SELECT 1 FROM client_message_videos v WHERE v.message_id = m.id) AS video
    FROM client_file_notes n
    JOIN client_messages m ON m.id = n.message_id
    JOIN client_conversations c ON c.id = m.conversation_id AND c.client_email = n.client_email
    WHERE n.client_email = ? AND n.state = 'queued'
    ORDER BY m.created_at, m.id`).bind(email).all<Omit<QueuedFileNote, 'video'> & { video: number }>();
  return (result.results || []).map(row => ({ ...row, images: Number(row.images) || 0, video: Boolean(row.video) }));
}
