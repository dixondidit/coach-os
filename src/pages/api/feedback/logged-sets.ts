export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { loggedSetsPost } from '../../../lib/loggedSetsStore';

// Logged Sets (issue #330). Under /api/feedback so the existing Access application covers it.
export const POST: APIRoute = ({ locals, request, url }) => loggedSetsPost({ db: env.DB, locals, request, url });
