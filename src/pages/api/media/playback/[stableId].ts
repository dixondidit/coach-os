export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../lib/logEvent';
import { requireActiveClient } from '../../../../lib/activeClient';
import { MEDIA_SIGNED_DELIVERY_ENABLED } from 'astro:env/server';
import { z } from 'zod';
import { ClientMediaNotFound, ClientMediaUnavailable, signClientVisibleStream } from '../../../../lib/clientMediaDelivery';
import { streamManagementAdapter } from '../../../../lib/mediaStreamRoutes';

const stableIdSchema = z.string().trim().regex(/^media-asset:/);

const posterTimeSchema = z.coerce.number().nonnegative().nullable();

export const GET: APIRoute = async ({ locals, params, url }) => {
  if (!locals.user?.email) return Response.json({ error: 'Media not found' }, { status: 404 });
  const inactive = await requireActiveClient(env.DB, locals.user.email);
  if (inactive) return inactive;
  const stableId = stableIdSchema.safeParse(decodeRouteParameter(params.stableId));
  if (!stableId.success) return Response.json({ error: 'Media not found' }, { status: 404 });
  const posterTime = url.searchParams.has('posterTimeSeconds')
    ? posterTimeSchema.safeParse(url.searchParams.get('posterTimeSeconds'))
    : { success: true as const, data: null };
  if (!posterTime.success) return Response.json({ error: 'Media not found' }, { status: 404 });
  try {
    const delivery = await signClientVisibleStream({
      db: env.DB,
      clientEmail: locals.user.email,
      mediaAssetStableId: stableId.data,
      adapter: streamManagementAdapter(),
      enabled: MEDIA_SIGNED_DELIVERY_ENABLED,
      posterTimeSeconds: posterTime.data,
      autoplay: isActivation(url.searchParams.get('autoplay')),
    });
    return Response.json({ delivery });
  } catch (error) {
    if (error instanceof ClientMediaNotFound) return Response.json({ error: 'Media not found' }, { status: 404 });
    if (error instanceof ClientMediaUnavailable) return Response.json({ error: 'Media temporarily unavailable', retryable: true }, { status: 503 });
    logEvent('media.playback-failed', { route: '/api/media/playback/[stableId]', status: 503, stableId: stableId.data }, error);
    return Response.json({ error: 'Media temporarily unavailable', retryable: true }, { status: 503 });
  }
};

/** The client's own tap asked for this player, so it may open playing. */
export function isActivation(value: string | null) {
  return value === '1' || value === 'true';
}

function decodeRouteParameter(value: string | undefined) {
  try {
    return decodeURIComponent(value || '');
  } catch {
    return '';
  }
}
