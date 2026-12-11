export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../lib/logEvent';
import { requireActiveClient } from '../../../../lib/activeClient';
import { CF_IMAGES_SIGNING_KEY, MEDIA_SIGNED_DELIVERY_ENABLED, MEDIA_STILL_TRANSFORM_ORIGIN } from 'astro:env/server';
import { ClientMediaNotFound, ClientMediaUnavailable, signClientVisibleImage } from '../../../../lib/clientMediaDelivery';
import { z } from 'zod';

const stableIdSchema = z.string().trim().regex(/^media-asset:/);

const variantSchema = z.enum(['full', 'still']).default('full');

export const GET: APIRoute = async ({ locals, params, url }) => {
  if (!locals.user?.email) return Response.json({ error: 'Media not found' }, { status: 404 });
  const inactive = await requireActiveClient(env.DB, locals.user.email);
  if (inactive) return inactive;
  const stableId = stableIdSchema.safeParse(decodeRouteParameter(params.stableId));
  const variant = variantSchema.safeParse(url.searchParams.get('variant') ?? undefined);
  if (!stableId.success || !variant.success) return Response.json({ error: 'Media not found' }, { status: 404 });
  try {
    const delivery = await signClientVisibleImage({
      db: env.DB,
      clientEmail: locals.user.email,
      mediaAssetStableId: stableId.data,
      signingKey: CF_IMAGES_SIGNING_KEY,
      enabled: MEDIA_SIGNED_DELIVERY_ENABLED,
      variant: variant.data,
      stillTransformOrigin: MEDIA_STILL_TRANSFORM_ORIGIN,
    });
    return Response.json({ delivery });
  } catch (error) {
    if (error instanceof ClientMediaNotFound) return Response.json({ error: 'Media not found' }, { status: 404 });
    if (error instanceof ClientMediaUnavailable) return Response.json({ error: 'Media temporarily unavailable', retryable: true }, { status: 503 });
    logEvent('media.delivery-failed', { route: '/api/media/delivery/[stableId]', status: 503, stableId: stableId.data }, error);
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
