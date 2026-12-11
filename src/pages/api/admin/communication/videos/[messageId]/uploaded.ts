export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { clientVideoErrorResponse, markClientVideoUploaded } from '../../../../../../lib/clientMessageVideos';
import { afterCoachAttachmentLanded } from '../../../../../../lib/coachReplyAttachments';
import { communicationMessage } from '../../../../../../lib/clientCommunication';
import { coachRequest, videoJson } from '../../../../../../lib/clientVideoRoutes';
import { notifyByPush, vapidKeys } from '../../../../../../lib/pushNotifications';
import { getWorkerTenantConfig } from '../../../../../../lib/workerTenant';

/**
 * The browser finished the tus upload of a coach reply's video; Stream now
 * processes it. The client is told "Coach sent you feedback" (once), and the
 * email the composer asked for goes out.
 */
export const POST: APIRoute = async ({ locals, url, params }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  if (!coach.email) return videoJson({ error: 'Missing email' }, 400);
  const messageId = params.messageId || '';
  try {
    const tenant = getWorkerTenantConfig();
    const marked = await markClientVideoUploaded(env.DB, coach.email, messageId, 'coach');
    if (marked.landed) {
      locals.cfContext.waitUntil(notifyByPush(env.DB, coach.email, 'feedback', vapidKeys(env), {
        coachName: tenant.branding.coachName,
        vapidSubject: tenant.vapidSubject,
      }));
    }
    const stored = await communicationMessage(env.DB, coach.email, messageId);
    const message = marked.landed
      ? await afterCoachAttachmentLanded({
          db: env.DB,
          email: coach.email,
          message: stored,
          resendApiKey: env.RESEND_API_KEY,
          emailOptions: {
            from: tenant.emailFrom,
            coachName: tenant.branding.coachName,
            publicOrigin: tenant.branding.publicOrigin,
          },
        })
      : stored;
    return videoJson({ message: { ...message, video: marked.video } });
  } catch (error) { return clientVideoErrorResponse(error); }
};
