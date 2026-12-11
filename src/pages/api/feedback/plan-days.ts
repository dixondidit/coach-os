export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { planDaysGet } from '../../../lib/dashboardPlanWindow';

// The weeks the dashboard fetches beyond the ones it rendered with (issue #503). Under /api/feedback so the existing Access application covers it.
export const GET: APIRoute = ({ locals, url }) => planDaysGet({ db: env.DB, locals, url });
