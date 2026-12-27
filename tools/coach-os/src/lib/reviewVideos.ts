import type { ReviewVideo } from '../../../../src/lib/clientMessageVideos';
import type { VideoMarks } from '../../../../src/lib/videoMarks';
import { LibraryApiError, libraryServiceHeaders } from './libraryApi';
import { getSessionStore } from './sessionRoute';

export type MarkedReviewVideo = ReviewVideo & { marks: VideoMarks | null };

/**
 * Client videos waiting for review, or the one named by `messageId`, from the
 * Worker, with this store's marks beside each (issue #78). The Worker route
 * only reads, so no message is marked read.
 */
export async function reviewVideos(filter: { email?: string | null; messageId?: string }): Promise<{ videos: MarkedReviewVideo[]; hasMore: boolean }> {
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) throw new LibraryApiError(503, 'Communication service is not configured');
  const target = new URL('/api/admin/communication/videos', configured);
  target.searchParams.set('filter', 'review');
  if (filter.email) target.searchParams.set('email', filter.email);
  if (filter.messageId) target.searchParams.set('messageId', filter.messageId);
  const response = await fetch(target, { headers: libraryServiceHeaders(), signal: AbortSignal.timeout(30_000), redirect: 'error' });
  const payload = await response.json().catch(() => null) as { videos?: ReviewVideo[]; hasMore?: boolean; error?: string } | null;
  if (!response.ok || !Array.isArray(payload?.videos)) throw new LibraryApiError(response.ok ? 502 : response.status, payload?.error || 'Communication service request failed');
  const { videoMarks } = getSessionStore();
  return { videos: payload.videos.map(video => ({ ...video, marks: videoMarks.get(video.clientEmail, video.messageId) })), hasMore: Boolean(payload.hasMore) };
}

type Thread = { messages?: { id: string; sender: string; video?: object }[] };

/** Adds the marks to a conversation the coach is reading, as `video.marks`. Without them the conversation still opens. */
export function withVideoMarks<T extends Thread>(thread: T, email: string): T {
  if (!thread.messages) return thread;
  try {
    const { videoMarks } = getSessionStore();
    return { ...thread, messages: thread.messages.map(message => message.video && message.sender === 'client'
      ? { ...message, video: { ...message.video, marks: videoMarks.get(email, message.id) } }
      : message) };
  } catch (error) {
    console.error(`video marks could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return thread;
  }
}
