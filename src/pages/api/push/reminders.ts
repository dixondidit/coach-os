export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { reminderMuteGet, reminderMutePost } from '../../../lib/reminderMute';

// The dashboard's "Remind me" toggle (#407): GET reads `{ offered, muted }`
// for the signed-in client, POST `{ muted }` saves their own mute.
export const GET: APIRoute = ({ locals }) => reminderMuteGet({ db: env.DB, locals });
export const POST: APIRoute = ({ locals, request, url }) => reminderMutePost({ db: env.DB, locals, request, url });
