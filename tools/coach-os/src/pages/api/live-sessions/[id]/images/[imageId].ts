export const prerender = false;

import type { APIRoute } from 'astro';
import { assertLiveImagePath, proxyLiveSessionImages } from '../../../../../lib/liveSessionImageProxy';
import { sessionErrorResponse } from '../../../../../lib/sessionRoute';

/** The signed link of an image uploaded for the call (#601): answers `{ url, expiresAt }`, or 409 while the upload is unfinished. */
export const GET: APIRoute = ({ params }) => {
  try {
    assertLiveImagePath(params.id, params.imageId);
  } catch (error) { return sessionErrorResponse(error); }
  return proxyLiveSessionImages('GET', `/api/admin/live-sessions/${params.id}/images/${params.imageId}`);
};
