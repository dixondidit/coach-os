export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../lib/logEvent';
import { CF_STREAM_WEBHOOK_SECRET, MEDIA_CATALOGUE_MANAGE_ENABLED } from 'astro:env/server';
import { verifyStreamWebhookSignature } from '../../../../lib/cloudflareStreamManagement';
import { clientVideoErrorResponse, notifyCoachOfClientVideo, reconcileClientVideoWebhook } from '../../../../lib/clientMessageVideos';
import { isMessageAttachmentKind } from '../../../../lib/clientSubmissionKind';
import { mediaMetadataConfig, mediaWorkflowErrorResponse, streamManagementAdapter, streamUploadLimits } from '../../../../lib/mediaStreamRoutes';
import { reconcileStreamWebhook } from '../../../../lib/mediaStreamWorkflow';
import { getWorkerTenantConfig } from '../../../../lib/workerTenant';

export const POST: APIRoute = async ({ locals, request }) => {
  if (!CF_STREAM_WEBHOOK_SECRET) {
    return Response.json({ error: 'Stream notifications are not configured' }, { status: 503 });
  }
  const body = await request.text();
  const authentic = await verifyStreamWebhookSignature({
    body,
    signatureHeader: request.headers.get('Webhook-Signature'),
    secret: CF_STREAM_WEBHOOK_SECRET,
  });
  if (!authentic) return Response.json({ error: 'Invalid Stream notification signature' }, { status: 401 });
  let payload: { uid?: unknown; modified?: unknown; status?: { state?: unknown }; meta?: { kind?: unknown } };
  try {
    payload = JSON.parse(body);
  } catch {
    return Response.json({ error: 'Invalid Stream notification payload' }, { status: 400 });
  }
  if (typeof payload.uid !== 'string' || !payload.uid) return Response.json({ error: 'Invalid Stream notification payload' }, { status: 400 });

  // Message videos, a client's (ADR 0042) or a coach reply's (ADR 0043), share
  // the Stream account but are not Media Assets. Route them on their own
  // table, never into reconciliation.
  try {
    const outcome = await reconcileClientVideoWebhook({ db: env.DB, stream: streamManagementAdapter, streamUid: payload.uid });
    if (outcome) {
      if (outcome.notifyCoach) {
        const tenant = getWorkerTenantConfig();
        locals.cfContext.waitUntil(notifyCoachOfClientVideo({
          db: env.DB,
          messageId: outcome.messageId,
          apiKey: env.RESEND_API_KEY,
          from: tenant.emailFrom,
          to: tenant.coachAlertEmail,
        })
          .catch((error) => logEvent('client-video.notify-failed', { route: '/api/media/stream/webhook', messageId: outcome.messageId }, error)));
      }
      return Response.json(outcome);
    }
  } catch (cause) {
    return clientVideoErrorResponse(cause);
  }
  if (isMessageAttachmentKind(payload.meta?.kind)) {
    // A message upload whose message was never stored. Stream deletes it on its schedule.
    return Response.json({ kind: payload.meta!.kind, ignored: true });
  }

  if (!MEDIA_CATALOGUE_MANAGE_ENABLED) {
    return Response.json({ error: 'Stream notifications are not configured' }, { status: 503 });
  }
  const eventKey = [
    typeof payload.modified === 'string' ? payload.modified : '',
    typeof payload.status?.state === 'string' ? payload.status.state : '',
  ].join(':');
  try {
    return Response.json(await reconcileStreamWebhook({
      db: env.DB,
      adapter: streamManagementAdapter(),
      providerAssetId: payload.uid,
      eventKey,
      ...streamUploadLimits(),
      metadataConfig: mediaMetadataConfig(),
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
