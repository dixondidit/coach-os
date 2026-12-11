/**
 * Records the coach's answer to a brief's proposed Client File Note (issue #295,
 * ADR 0047) in production, so the note leaves the queue and is never proposed
 * again. Writes only the queue's state; it never touches a client file.
 */
import { libraryServiceHeaders } from './libraryApi';

export type FileNoteOutcome = 'approved' | 'declined';

export async function resolveClientFileNote(options: { apiUrl: string; email: string; messageId: string; outcome: FileNoteOutcome; fetch?: typeof fetch }) {
  const target = new URL('/api/admin/communication', options.apiUrl);
  target.searchParams.set('email', options.email);
  const response = await (options.fetch ?? fetch)(target, {
    method: 'POST',
    headers: { ...libraryServiceHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'file-note-resolve', messageId: options.messageId, outcome: options.outcome }),
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  const payload = await response.json().catch(() => null) as { error?: unknown; fileNote?: { state?: unknown } } | null;
  if (!response.ok) throw new Error(`message ${options.messageId}: ${typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`}`);
  if (payload?.fileNote?.state !== options.outcome) throw new Error(`message ${options.messageId}: production did not confirm the note as ${options.outcome}`);
}
