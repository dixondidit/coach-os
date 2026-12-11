export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { liveSessionKit } from '../../../../lib/liveSessionKit';
import { activeLiveSession } from '../../../../lib/liveSessions';

// The signed-in client's own active live session (#580), for the dashboard banner and /dashboard/session.
// It sits under /api/communication so the existing Access application covers it.
export const GET: APIRoute = ({ locals }) =>
  activeLiveSession({ db: env.DB, kit: liveSessionKit(), user: locals.user });
