import { existsSync } from 'node:fs';
import type { ReviewVideo } from '../../../../src/lib/clientMessageVideos';
import { inReviewOrder, noteSignals, type BriefSource, type VideoBrief } from '../../../../src/lib/videoBriefs';
import type { VideoMarks } from '../../../../src/lib/videoMarks';
import type { VideoSuggestion } from '../../../../src/lib/videoSuggestions';
import { clientVideoArchivePath, clientVideosDir } from './clientVideoArchive';
import { LibraryApiError, libraryServiceHeaders } from './libraryApi';
import { SessionValidationError } from './sessionReview';
import { getSessionStore } from './sessionRoute';
import { FfmpegMissingError, readVideoFrames } from './videoFrames';

export type MarkedReviewVideo = ReviewVideo & { marks: VideoMarks | null; suggestions: VideoSuggestion[]; brief: VideoBrief | null; /** The coach is done with the whole brief: a new one is not shown. */ briefDismissed: boolean; /** What puts it first: a direct question, then reported pain. */ asks: boolean; hurts: boolean };

async function askWorker<T>(query: Record<string, string>): Promise<T | null> {
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) throw new LibraryApiError(503, 'Communication service is not configured');
  const target = new URL('/api/admin/communication/videos', configured);
  for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
  const response = await fetch(target, { headers: libraryServiceHeaders(), signal: AbortSignal.timeout(30_000), redirect: 'error' });
  const payload = await response.json().catch(() => null) as T & { error?: string } | null;
  if (!response.ok) throw new LibraryApiError(response.status, payload?.error || 'Communication service request failed');
  return payload;
}

/**
 * Client videos waiting for review, or the one named by `messageId`, from the
 * Worker, with this store's marks (issue #78), waiting suggestions (issue
 * #84) and review brief (issue #85) beside each. The list is in the order to
 * answer them. The Worker route only reads, so no message is marked read.
 */
export async function reviewVideos(filter: { email?: string | null; messageId?: string }): Promise<{ videos: MarkedReviewVideo[]; hasMore: boolean }> {
  const payload = await askWorker<{ videos?: ReviewVideo[]; hasMore?: boolean }>({ filter: 'review', ...(filter.email ? { email: filter.email } : {}), ...(filter.messageId ? { messageId: filter.messageId } : {}) });
  if (!Array.isArray(payload?.videos)) throw new LibraryApiError(502, 'Communication service request failed');
  const { videoMarks, videoSuggestions, videoBriefs } = getSessionStore();
  const videos = payload.videos.map((video): MarkedReviewVideo => {
    const { clientEmail: email, messageId: id } = video;
    const { brief, dismissed, signals } = videoBriefs.get(email, id, video.streamUid);
    return { ...video, marks: videoMarks.get(email, id), suggestions: videoSuggestions.list(email, id), brief, briefDismissed: dismissed, ...signals ?? noteSignals(video.note) };
  });
  return { videos: filter.messageId ? videos : inReviewOrder(videos), hasMore: Boolean(payload.hasMore) };
}

/** What a review brief is written from, and what is shown beside it (issue #85). The Worker only reads. */
export async function briefSource(email: string, messageId: string): Promise<BriefSource> {
  const source = await askWorker<BriefSource>({ filter: 'brief', email, messageId });
  if (!source?.streamUid) throw new LibraryApiError(502, 'Communication service request failed');
  return source;
}

/** How long the archive copy is, which the coach's browser plays. Null without a copy or FFmpeg here, when Stream's rounded length stands in. */
export async function archivedSeconds(email: string, messageId: string): Promise<number | null> {
  const path = clientVideoArchivePath(clientVideosDir(), email, messageId)!;
  if (!existsSync(path)) return null;
  try { return (await readVideoFrames(path)).end; }
  catch (error) {
    if (error instanceof FfmpegMissingError) return null;
    throw new SessionValidationError('The archive copy of this video could not be read');
  }
}

/** Refuses a time an agent gives at or past the end of the video. */
export function requireInside(timesMs: number[], seconds: number | null) {
  if (!timesMs.length || Math.max(...timesMs) / 1000 < (seconds ?? 0)) return;
  throw new SessionValidationError(seconds ? `The video is ${Number(seconds.toFixed(2))} seconds long; choose a time inside it` : 'The length of this video is not known yet. Archive it first');
}

type Thread = { messages?: { id: string; sender: string; video?: { stream_uid?: string } }[] };

/** Adds the marks, waiting suggestions and review brief to a conversation the coach is reading, as `video.marks`, `video.suggestions` and `video.brief`. Without them the conversation still opens. */
export function withVideoMarks<T extends Thread>(thread: T, email: string): T {
  if (!thread.messages) return thread;
  try {
    const { videoMarks, videoSuggestions, videoBriefs } = getSessionStore();
    return { ...thread, messages: thread.messages.map(message => message.video && message.sender === 'client'
      ? { ...message, video: { ...message.video, marks: videoMarks.get(email, message.id), suggestions: videoSuggestions.list(email, message.id), brief: videoBriefs.get(email, message.id, message.video.stream_uid).brief } }
      : message) };
  } catch (error) {
    console.error(`video marks, suggestions and briefs could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return thread;
  }
}
