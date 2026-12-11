export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { progressExerciseGet } from '../../../lib/clientProgressData';
import { getWorkerTenantConfig } from '../../../lib/workerTenant';

// One exercise's days for the Progress page, fetched when the client opens it (#524 L9). Under /api/feedback so the existing Access application covers it.
export const GET: APIRoute = ({ locals, url }) => progressExerciseGet({
  db: env.DB,
  locals,
  url,
  defaultTimeZone: getWorkerTenantConfig().defaultTimeZone,
});
