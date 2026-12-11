export const prerender = false;

import type { APIRoute } from 'astro';
import { currentProductionSyncStatus, startProductionSync } from '../../lib/productionSyncRunner';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

/** The last production sync, or `{ status: null }` before the first one. */
export const GET: APIRoute = () => json({ status: currentProductionSyncStatus() });

/** Starts a production sync in the background. Poll GET for the outcome. */
export const POST: APIRoute = () => {
    const result = startProductionSync();
    if (result.started) return json({ status: result.status }, 202);
    return json({ status: result.status, error: result.reason }, result.status?.state === 'running' ? 409 : 500);
};
