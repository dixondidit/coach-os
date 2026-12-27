export const prerender = false;

import type { APIRoute } from 'astro';
import { clientVideoEmail, isClientVideoMessageId } from '../../../../../lib/clientVideoArchive';
import { LibraryApiError } from '../../../../../lib/libraryApi';
import { reviewVideos } from '../../../../../lib/reviewVideos';
import { SessionNotFoundError, SessionValidationError } from '../../../../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, readSessionJson, sessionErrorResponse, sessionResponse } from '../../../../../lib/sessionRoute';

/**
 * Where the movement starts and ends in one client video (issue #78). They
 * stay on this machine. GET answers `{ marks }`, null when there are none; POST takes:
 *
 *   { action: 'set', setBy, startMs?, endMs?, dryRun? }   an omitted field is kept; endMs null removes it
 *   { action: 'clear', setBy, dryRun? }
 *
 * `setBy` is `coach` from Messages and `agent` from `client:videos`. 409 when
 * an agent writes over the coach. The Worker is asked first whether this is the
 * client's video, so a page left open cannot bring back an erased client's
 * marks. An agent's marks must also fall inside it.
 */
export const GET: APIRoute = ({ params, url }) => {
  try {
    const { messageId } = params;
    const email = clientVideoEmail(url.searchParams.get('email'));
    if (!isClientVideoMessageId(messageId) || !email) throw new SessionValidationError('Invalid video request');
    return sessionResponse({ marks: getSessionStore().videoMarks.get(email, messageId) });
  } catch (error) { return sessionErrorResponse(error); }
};

export const POST: APIRoute = async ({ params, url, request }) => {
  try {
    assertSessionWriteOrigin(request);
    const { messageId } = params;
    const email = clientVideoEmail(url.searchParams.get('email'));
    if (!isClientVideoMessageId(messageId) || !email) throw new SessionValidationError('Invalid video request');
    const body = await readSessionJson(request);
    const [video] = (await reviewVideos({ email, messageId })).videos;
    if (!video) throw new SessionNotFoundError('This client has no such video ready to play');
    if (body.setBy === 'agent') {
      const seconds = video.durationSeconds;
      // The end may be read from a copy whose length differs slightly from Stream's.
      if (seconds !== null && (Number(body.startMs) >= seconds * 1000 || Number(body.endMs) > seconds * 1000 + 1000)) {
        throw new SessionValidationError(`The video is ${seconds} seconds long; mark a place inside it`);
      }
    }
    const { videoMarks } = getSessionStore();
    const options = { setBy: body.setBy, dryRun: body.dryRun === true };
    switch (body.action) {
      case 'set': return sessionResponse({ marks: videoMarks.set(email, messageId, body, options) });
      case 'clear': return sessionResponse({ marks: videoMarks.clear(email, messageId, options) });
      default: throw new SessionValidationError('Unknown marks action');
    }
  } catch (error) {
    if (error instanceof LibraryApiError) return sessionResponse({ error: error.message }, error.status);
    return sessionErrorResponse(error);
  }
};
