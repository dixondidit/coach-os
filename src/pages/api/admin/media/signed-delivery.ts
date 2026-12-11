export const prerender = false;

import type { APIRoute } from 'astro';
import {
  CF_ACCESS_LIBRARY_SERVICE_SUB,
  CF_IMAGES_SIGNING_KEY,
  CF_STREAM_API_TOKEN,
  MEDIA_SIGNED_DELIVERY_ENABLED,
} from 'astro:env/server';
import { importStreamSigningKey } from '../../../../lib/cloudflareStreamManagement';
import { streamSigningKey } from '../../../../lib/mediaStreamRoutes';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';

/**
 * What this deployment actually answers about signed media delivery.
 *
 * The repository declares the flag and the environment schema defaults it to
 * false, but Cloudflare Pages may override it in its dashboard and the Images
 * signing key is a secret that exists only in production. Only the running
 * deployment knows, so this route reports what it reads — and reports each fact
 * independently, so a missing Images key never masks the Stream answer.
 * `streamLocalSigning` says whether Stream tokens are signed in the Worker:
 * `ready` when the signing key imports, `unreadable` when it is set but does
 * not (the Worker then falls back to Stream's `/token` API, as with `absent`).
 *
 * It reads configuration only: no database, no provider call, no state change.
 * Importing the signing key never returns or logs its material.
 */
export const GET: APIRoute = async ({ locals }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return Response.json({
    signedDelivery: {
      enabled: MEDIA_SIGNED_DELIVERY_ENABLED,
      imagesSigningKeyPresent: Boolean(CF_IMAGES_SIGNING_KEY),
      streamSigningAvailable: Boolean(CF_STREAM_API_TOKEN),
      streamLocalSigning: await streamLocalSigningState(),
    },
  });
};

async function streamLocalSigningState() {
  const key = streamSigningKey();
  if (!key) return 'absent';
  try {
    await importStreamSigningKey(key.jwk);
    return 'ready';
  } catch {
    return 'unreadable';
  }
}
