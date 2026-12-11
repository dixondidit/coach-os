export const prerender = false;

import type { APIRoute } from 'astro';
import type { ClientRun } from '../../../../../src/lib/clientRuns';
import { deleteLocalClientRun, readClientRuns, upsertLocalClientRun } from '../../lib/clientRunsLoader';
import { libraryApiErrorResponse, libraryServiceHeaders } from '../../lib/libraryApi';
import { readProductionSyncStatus } from '../../lib/productionSyncStatus';

const privateHeaders = { 'Cache-Control': 'private, no-store' };
const LIVE_READ_TIMEOUT_MS = 4_000;

/**
 * Logged Runs in Coach OS (#570, ADR 0054): proxies writes to the Worker's
 * service-authenticated `/api/admin/runs` (production D1 is authoritative) and
 * mirrors confirmed changes into local `coach.db` immediately so Today,
 * Cockpit, Progress and `client:brief` stay current without waiting for sync:pull.
 * Writes must carry Coach OS's pinned Origin (see client-communication.ts).
 */

function checkWriteOrigin(request: Request): Response | null {
  const incoming = new URL(request.url);
  const expectedOrigin = process.env.COACH_OS_PUBLIC_ORIGIN || incoming.origin;
  if (request.headers.get('Origin') !== expectedOrigin) {
    return Response.json({ error: 'Forbidden: Origin mismatch' }, { status: 403, headers: privateHeaders });
  }
  return null;
}

function buildTarget(incoming: URL, configured: string): URL {
  const target = new URL('/api/admin/runs', configured);
  for (const param of ['email', 'from', 'to', 'id']) {
    const value = incoming.searchParams.get(param);
    if (value) target.searchParams.set(param, value);
  }
  return target;
}

export const GET: APIRoute = async ({ request }) => {
  const incoming = new URL(request.url);
  const email = incoming.searchParams.get('email')?.trim().toLowerCase();
  if (!email) return Response.json({ error: 'Missing email' }, { status: 400, headers: privateHeaders });
  const from = incoming.searchParams.get('from') ?? undefined;
  const to = incoming.searchParams.get('to') ?? undefined;
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (configured) {
    try {
      const response = await fetch(buildTarget(incoming, configured), {
        headers: libraryServiceHeaders(),
        signal: AbortSignal.timeout(LIVE_READ_TIMEOUT_MS),
        redirect: 'error',
      });
      if (response.ok) {
        const body = (await response.json()) as { runs?: ClientRun[] };
        if (Array.isArray(body.runs)) {
          return Response.json({ email, runs: body.runs, source: 'live', asOf: null }, { headers: privateHeaders });
        }
      }
    } catch {
      // Fall through to the local mirror when production is unreachable.
    }
  }
  const runs = readClientRuns(email, from, to);
  const asOf = readProductionSyncStatus()?.lastSucceededAt ?? null;
  return Response.json({ email, runs, source: 'mirror', asOf }, { headers: privateHeaders });
};

async function forwardWrite(request: Request): Promise<Response> {
  const originError = checkWriteOrigin(request);
  if (originError) return originError;
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) {
    return Response.json({ error: 'Runs service is not configured' }, { status: 503, headers: privateHeaders });
  }
  const incoming = new URL(request.url);
  const email = incoming.searchParams.get('email')?.trim().toLowerCase() ?? '';
  const bodyText = await request.text();
  try {
    const response = await fetch(buildTarget(incoming, configured), {
      method: request.method,
      headers: { ...libraryServiceHeaders(), ...(bodyText ? { 'Content-Type': 'application/json' } : {}) },
      ...(bodyText ? { body: bodyText } : {}),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
    const text = await response.text();
    if (response.ok && email) {
      try {
        const parsed = JSON.parse(text) as { run?: ClientRun; deleted?: boolean; id?: string };
        if (request.method === 'DELETE' && parsed.deleted && parsed.id) {
          deleteLocalClientRun(email, parsed.id);
        } else if ((request.method === 'POST' || request.method === 'PATCH') && parsed.run) {
          upsertLocalClientRun(parsed.run);
        }
      } catch {
        // Response was not JSON or mirror skipped; production write already succeeded.
      }
    }
    return new Response(text, {
      status: response.status,
      headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders },
    });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Runs service request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
}

export const POST: APIRoute = ({ request }) => forwardWrite(request);
export const PATCH: APIRoute = ({ request }) => forwardWrite(request);
export const DELETE: APIRoute = ({ request }) => forwardWrite(request);
