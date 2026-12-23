export const prerender = false;

import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { clientAppointments } from '../../../lib/appointments';
import { liveSessionKit } from '../../../lib/liveSessionKit';

export const GET: APIRoute = ({ locals, url }) =>
  clientAppointments({ db: env.DB, identity: locals.user, url, configured: !!liveSessionKit() });
