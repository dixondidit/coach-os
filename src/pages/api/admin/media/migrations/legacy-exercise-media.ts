export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../../lib/logEvent';
import { configuredMediaDiscoveryAdapters } from '../../../../../lib/mediaDiscoveryRoutes';
import { authorizeMediaManagement } from '../../../../../lib/mediaImageRoutes';
import { migrateLegacyExerciseMedia } from '../../../../../lib/mediaMigration';

export const POST: APIRoute = async ({ locals }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const adapters = configuredMediaDiscoveryAdapters();
  if (!adapters) {
    return Response.json({ error: 'Media Catalogue provider access is not configured' }, { status: 503 });
  }
  try {
    return Response.json(await migrateLegacyExerciseMedia({
      db: env.DB,
      adapters,
    }));
  } catch (cause) {
    logEvent('media.legacy-migration-failed', { route: '/api/admin/media/migrations/legacy-exercise-media', status: 502 }, cause);
    return Response.json({ error: 'Legacy Exercise Media migration failed' }, { status: 502 });
  }
};
