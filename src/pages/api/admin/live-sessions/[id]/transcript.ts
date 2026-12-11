export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { liveSessionKit } from '../../../../../lib/liveSessionKit';
import { acknowledgeLiveSessionTranscript, fetchLiveSessionTranscript } from '../../../../../lib/liveSessions';

// Coach OS session worker fetches `transcript.csv` and acknowledges ingestion or revocation (#581). Service identity only.
export const GET: APIRoute = ({ locals, params }) =>
  fetchLiveSessionTranscript({ db: env.DB, kit: liveSessionKit(), identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, id: params.id });

export const POST: APIRoute = ({ locals, params, request }) =>
  acknowledgeLiveSessionTranscript({ db: env.DB, kit: liveSessionKit(), identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, id: params.id, request });
