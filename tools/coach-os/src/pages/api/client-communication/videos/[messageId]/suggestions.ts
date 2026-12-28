export const prerender = false;

import type { APIRoute } from 'astro';
import { clientVideoEmail, isClientVideoMessageId } from '../../../../../lib/clientVideoArchive';
import { LibraryApiError } from '../../../../../lib/libraryApi';
import { reviewVideos } from '../../../../../lib/reviewVideos';
import { SessionNotFoundError, SessionValidationError } from '../../../../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, readSessionJson, sessionErrorResponse, sessionResponse } from '../../../../../lib/sessionRoute';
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
        const [video] = (await reviewVideos({ email, messageId })).videos;
        if (!video) throw new SessionNotFoundError('This client has no such video ready to play');
        const seconds = video.durationSeconds;
        if (seconds === null) throw new SessionValidationError('The length of this video is not known yet, so nothing can be suggested for it');
        // `client:videos` has checked the archive copy to the frame. Stream rounds the length it gives, which must not refuse the last one.
        if (suggestions.some(({ timesMs }) => timesMs.some(time => time >= seconds * 1000 + 100))) {
          throw new SessionValidationError(`The video is ${seconds} seconds long; suggest a still inside it`);
        }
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
