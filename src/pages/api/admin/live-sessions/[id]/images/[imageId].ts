export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { signLiveSessionImage } from '../../../../../../lib/liveSessionImages';
import { imagesManagementAdapter } from '../../../../../../lib/mediaImageRoutes';

// Coach OS asks here for the signed link of an image it uploaded for the call (#601). Service identity only.
export const GET: APIRoute = ({ locals, params }) =>
  signLiveSessionImage({ db: env.DB, images: imagesManagementAdapter, identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, id: params.id, imageId: params.imageId });
