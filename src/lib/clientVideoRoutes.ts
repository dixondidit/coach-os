import { env } from 'cloudflare:workers';
import { logEvent } from './logEvent';
import type { APIContext } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { notifyCoachOfClientVideo, refreshPendingClientVideos } from './clientMessageVideos';
import { isLibraryServiceIdentity } from './libraryServiceAuth';
import { streamManagementAdapter } from './mediaStreamRoutes';
import { getWorkerTenantConfig } from './workerTenant';

/** Shared plumbing for the client video routes under /api/communication/videos and /api/admin/communication/videos. */

const headers = { 'Cache-Control': 'private, no-store' };
export const videoJson = (body: unknown, status = 200) => Response.json(body, { status, headers });

/** The signed-in client's email, or null when nobody is signed in. */
export function clientEmail(locals: APIContext['locals']) {
  return locals.user?.email?.trim().toLowerCase() || null;
}

/** Coach OS's service identity, plus the client the request is about. */
export function coachRequest(locals: APIContext['locals'], url: URL) {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) return { error: videoJson({ error: 'Unauthorized' }, 401) };
  return { email: url.searchParams.get('email')?.trim().toLowerCase() || null };
}

/**
 * Bring processing videos up to date with Stream, then email the coach about any
 * that are ready (after the response, so a slow email never delays the page).
 * Coach routes await it before their read; the client's Messages read runs it
 * after the response instead. `email` limits it to one client. Never throws:
 * the read goes ahead with whatever the table already says.
 */
export async function refreshClientVideos(locals: APIContext['locals'], email: string | null) {
  try {
    const due = await refreshPendingClientVideos({ db: env.DB, stream: streamManagementAdapter, email });
    const tenant = getWorkerTenantConfig();
    for (const messageId of due) {
      locals.cfContext.waitUntil(notifyCoachOfClientVideo({
        db: env.DB,
        messageId,
        apiKey: env.RESEND_API_KEY,
        from: tenant.emailFrom,
        to: tenant.coachAlertEmail,
      })
        .catch((error) => logEvent('client-video.notify-failed', { messageId }, error)));
    }
  } catch (error) {
    logEvent('client-video.refresh-failed', {}, error);
  }
}
