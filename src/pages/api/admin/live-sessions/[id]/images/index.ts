export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { reserveLiveSessionImage } from '../../../../../../lib/liveSessionImages';
import { imagesManagementAdapter } from '../../../../../../lib/mediaImageRoutes';

// Coach OS reserves an upload here for an image the coach shows on the call (#601). Service identity only.
export const POST: APIRoute = ({ locals, params }) =>
  reserveLiveSessionImage({ db: env.DB, images: imagesManagementAdapter, identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, id: params.id });
