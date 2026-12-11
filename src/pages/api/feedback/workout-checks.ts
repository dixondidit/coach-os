export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { workoutChecksPost } from '../../../lib/workoutChecks';

// Completion Marks (issue #312). Under /api/feedback so the existing Access application covers it.
export const POST: APIRoute = ({ locals, request, url }) => workoutChecksPost({ db: env.DB, locals, request, url });
