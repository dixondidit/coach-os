export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { signClientVideoPlayback, clientVideoErrorResponse } from '../../../../../lib/clientMessageVideos';
import { CommunicationError } from '../../../../../lib/clientCommunication';
import { findReplay } from '../../../../../lib/clientVideoReplays';
import { clientEmail, videoJson } from '../../../../../lib/clientVideoRoutes';
import { streamManagementAdapter } from '../../../../../lib/mediaStreamRoutes';
import { requireActiveClient } from '../../../../../lib/activeClient';

/** A signed playback link, only for the client who sent the video (ADR 0042). */
export const GET: APIRoute = async ({ locals, params, url }) => {
  const email = clientEmail(locals);
  if (!email) return videoJson({ error: 'Unauthorized' }, 401);
  const inactive = await requireActiveClient(env.DB, email);
  if (inactive) return inactive;
  const messageId = params.messageId || '';
  try {
    return videoJson(await signClientVideoPlayback({ db: env.DB, stream: streamManagementAdapter, email, messageId }));
  } catch (error) {
    // Resolve on tap so an already open Library can cross the Stream cutoff.
    // Messages and coach replies retain their original expiration behavior.
    if (error instanceof CommunicationError && error.status === 410 && env.VIDEO_REPLAYS && url.searchParams.has('library')) {
      try {
        if (await findReplay(env.DB, email, messageId)) return videoJson({ delivery: { mp4: true } });
      } catch { return videoJson({ error: 'Video temporarily unavailable' }, 503); }
    }
    return clientVideoErrorResponse(error);
  }
};
