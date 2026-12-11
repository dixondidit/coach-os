export const prerender = false;

import type { APIRoute } from 'astro';
import { assertLiveImagePath, proxyLiveSessionImages } from '../../../../../lib/liveSessionImageProxy';
import { assertSessionWriteOrigin, sessionErrorResponse } from '../../../../../lib/sessionRoute';

/** Reserve an upload for an image the coach shows on the call (#601): answers `{ imageId, uploadUrl }`. Pinned Origin required. */
export const POST: APIRoute = ({ request, params }) => {
  try {
    assertSessionWriteOrigin(request);
    assertLiveImagePath(params.id);
  } catch (error) { return sessionErrorResponse(error); }
  return proxyLiveSessionImages('POST', `/api/admin/live-sessions/${params.id}/images`);
};
