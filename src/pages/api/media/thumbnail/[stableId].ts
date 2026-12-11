export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../lib/logEvent';
import { requireActiveClient } from '../../../../lib/activeClient';
import { MEDIA_SIGNED_DELIVERY_ENABLED } from 'astro:env/server';
import { z } from 'zod';
import { ClientMediaNotFound, ClientMediaUnavailable, signClientVisibleStreamThumbnail } from '../../../../lib/clientMediaDelivery';
import { streamManagementAdapter } from '../../../../lib/mediaStreamRoutes';

const stableIdSchema = z.string().trim().regex(/^media-asset:/);
const timeSecondsSchema = z.coerce.number().nonnegative();

export const GET: APIRoute = async ({ locals, params, url }) => {
  if (!locals.user?.email) return Response.json({ error: 'Media not found' }, { status: 404 });
  const inactive = await requireActiveClient(env.DB, locals.user.email);
  if (inactive) return inactive;
  const stableId = stableIdSchema.safeParse(decodeRouteParameter(params.stableId));
  const timeSeconds = timeSecondsSchema.safeParse(url.searchParams.get('timeSeconds'));
  if (!stableId.success || !timeSeconds.success) return Response.json({ error: 'Media not found' }, { status: 404 });
  try {
    const delivery = await signClientVisibleStreamThumbnail({
      db: env.DB,
      clientEmail: locals.user.email,
      mediaAssetStableId: stableId.data,
      adapter: streamManagementAdapter(),
      enabled: MEDIA_SIGNED_DELIVERY_ENABLED,
      timeSeconds: timeSeconds.data,
    });
    return Response.json({ delivery });
  } catch (error) {
    if (error instanceof ClientMediaNotFound) return Response.json({ error: 'Media not found' }, { status: 404 });
    if (error instanceof ClientMediaUnavailable) return Response.json({ error: 'Media temporarily unavailable', retryable: true }, { status: 503 });
    logEvent('media.thumbnail-failed', { route: '/api/media/thumbnail/[stableId]', status: 503, stableId: stableId.data }, error);
    return Response.json({ error: 'Media temporarily unavailable', retryable: true }, { status: 503 });
  }
};

function decodeRouteParameter(value: string | undefined) {
  try {
    return decodeURIComponent(value || '');
  } catch {
    return '';
  }
}
