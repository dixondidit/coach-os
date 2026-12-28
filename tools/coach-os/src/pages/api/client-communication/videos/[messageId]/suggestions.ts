export const prerender = false;

import { existsSync } from 'node:fs';
import type { APIRoute } from 'astro';
import { clientVideoArchivePath, clientVideoEmail, clientVideosDir, isClientVideoMessageId } from '../../../../../lib/clientVideoArchive';
import { LibraryApiError } from '../../../../../lib/libraryApi';
import { reviewVideos } from '../../../../../lib/reviewVideos';
import { SessionNotFoundError, SessionValidationError } from '../../../../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, readSessionJson, sessionErrorResponse, sessionResponse } from '../../../../../lib/sessionRoute';
import { FfmpegMissingError, readVideoFrames } from '../../../../../lib/videoFrames';
import { parseSuggestions } from '../../../../../lib/videoSuggestionStore';

/**
 * Stills an agent suggests for one client video (issue #84). They stay on this
 * machine. GET answers `{ suggestions }`; POST takes:
 *
 *   { action: 'suggest', suggestions: [{ timesMs, reason, frameSeconds }], dryRun? }   an agent's; replaces its last ones
 *   { action: 'withdraw', dryRun? }                                                    an agent's
 *   { action: 'dismiss', ids }                                                         the coach's
 *
 * Before anything is suggested, the Worker is asked whether this is the
 * client's video and how long it is.
 */
function target({ params, url }: Parameters<APIRoute>[0]) {
  const { messageId } = params;
  const email = clientVideoEmail(url.searchParams.get('email'));
  if (!isClientVideoMessageId(messageId) || !email) throw new SessionValidationError('Invalid video request');
  return { email, messageId };
}

/** How long the archive copy is, which the coach's browser plays. Null without a copy or FFmpeg here, when Stream's rounded length stands in. */
async function archivedSeconds(email: string, messageId: string): Promise<number | null> {
  const path = clientVideoArchivePath(clientVideosDir(), email, messageId)!;
  if (!existsSync(path)) return null;
  try { return (await readVideoFrames(path)).end; }
  catch (error) {
    if (error instanceof FfmpegMissingError) return null;
    throw new SessionValidationError('The archive copy of this video could not be read');
  }
}

export const GET: APIRoute = (context) => {
  try {
    const { email, messageId } = target(context);
    return sessionResponse({ suggestions: getSessionStore().videoSuggestions.list(email, messageId) });
  } catch (error) { return sessionErrorResponse(error); }
};

export const POST: APIRoute = async (context) => {
  try {
    assertSessionWriteOrigin(context.request);
    const { email, messageId } = target(context);
    const body = await readSessionJson(context.request);
    const { videoSuggestions } = getSessionStore();
    const dryRun = body.dryRun === true;
    switch (body.action) {
      case 'suggest': {
        const suggestions = parseSuggestions(body.suggestions);
        const archived = await archivedSeconds(email, messageId);
        // Asked last, so nothing is stored for a client erased in the meantime.
        const [video] = (await reviewVideos({ email, messageId })).videos;
        if (!video) throw new SessionNotFoundError('This client has no such video ready to play');
        const latest = Math.max(...suggestions.flatMap(({ timesMs }) => timesMs)) / 1000;
        const seconds = archived ?? video.durationSeconds ?? 0;
        if (latest >= seconds) throw new SessionValidationError(seconds ? `The video is ${Number(seconds.toFixed(2))} seconds long; suggest a still inside it` : 'The length of this video is not known yet. Archive it first');
        return sessionResponse(videoSuggestions.suggest(email, messageId, suggestions, { dryRun }));
      }
      case 'withdraw':
        videoSuggestions.withdraw(email, messageId, { dryRun });
        return sessionResponse({ suggestions: dryRun ? videoSuggestions.list(email, messageId) : [] });
      case 'dismiss': return sessionResponse({ suggestions: videoSuggestions.dismiss(email, messageId, body.ids) });
      default: throw new SessionValidationError('Unknown suggestions action');
    }
  } catch (error) {
    if (error instanceof LibraryApiError) return sessionResponse({ error: error.message }, error.status);
    return sessionErrorResponse(error);
  }
};
