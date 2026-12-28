export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { listClientVideosForArchive, listClientVideosForReview, clientVideoErrorResponse, startCoachVideoUpload } from '../../../../../lib/clientMessageVideos';
import { clientVideoBriefSource } from '../../../../../lib/clientVideoBriefSource';
import { coachRequest, refreshClientVideos, videoJson } from '../../../../../lib/clientVideoRoutes';
import { streamManagementAdapter } from '../../../../../lib/mediaStreamRoutes';

/**
 * Client videos across every client, for Coach OS: `filter=unarchived` is the
 * archive job's work list, `filter=at-risk` is what Today warns about. The
 * hourly archive job's call also catches up any video still processing, so a
 * missed Stream webhook costs at most an hour even if nobody opens the thread.
 * `filter=review` is what `client:videos` lists, and `filter=brief` is what a
 * review brief for one video is written from. Both only read.
 */
export const GET: APIRoute = async ({ locals, url }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  const filter = url.searchParams.get('filter');
  if (filter === 'review') {
    try { return videoJson(await listClientVideosForReview(env.DB, { email: coach.email, messageId: url.searchParams.get('messageId') })); }
    catch (error) { return clientVideoErrorResponse(error); }
  }
  if (filter === 'brief') {
    const messageId = url.searchParams.get('messageId');
    if (!coach.email || !messageId) return videoJson({ error: 'Missing email or messageId' }, 400);
    try { return videoJson(await clientVideoBriefSource(env.DB, coach.email, messageId)); }
    catch (error) { return clientVideoErrorResponse(error); }
  }
  if (filter !== 'unarchived' && filter !== 'at-risk') return videoJson({ error: 'filter must be unarchived, at-risk, review or brief' }, 400);
  await refreshClientVideos(locals, null);
  try { return videoJson({ videos: await listClientVideosForArchive(env.DB, filter) }); }
  catch (error) { return clientVideoErrorResponse(error); }
};

/** Start a coach reply with a video: store it and return a one-time tus upload URL for Cloudflare Stream (ADR 0043). */
export const POST: APIRoute = async ({ locals, url, request }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  if (!coach.email) return videoJson({ error: 'Missing email' }, 400);
  try {
    const body = await request.json().catch(() => null);
    return videoJson(await startCoachVideoUpload({ db: env.DB, stream: streamManagementAdapter(), email: coach.email, body }));
  } catch (error) { return clientVideoErrorResponse(error); }
};
