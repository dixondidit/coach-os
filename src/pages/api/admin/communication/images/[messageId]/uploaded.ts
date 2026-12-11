export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { afterCoachAttachmentLanded, coachAttachmentErrorResponse, finishCoachImagesUpload } from '../../../../../../lib/coachReplyAttachments';
import { coachRequest, videoJson } from '../../../../../../lib/clientVideoRoutes';
import { imagesManagementAdapter } from '../../../../../../lib/mediaImageRoutes';
import { notifyByPush, vapidKeys } from '../../../../../../lib/pushNotifications';
import { getWorkerTenantConfig } from '../../../../../../lib/workerTenant';

/**
 * The browser finished sending a reply's images. Once they are confirmed at
 * Cloudflare the client is told "Coach sent you feedback" (once), and the email
 * the composer asked for goes out.
 */
export const POST: APIRoute = async ({ locals, url, params }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  if (!coach.email) return videoJson({ error: 'Missing email' }, 400);
  try {
    const tenant = getWorkerTenantConfig();
    const finished = await finishCoachImagesUpload({ db: env.DB, images: imagesManagementAdapter(), email: coach.email, messageId: params.messageId || '' });
    if (finished.landed) {
      locals.cfContext.waitUntil(notifyByPush(env.DB, coach.email, 'feedback', vapidKeys(env), {
        coachName: tenant.branding.coachName,
        vapidSubject: tenant.vapidSubject,
      }));
    }
    const message = finished.landed
      ? await afterCoachAttachmentLanded({
          db: env.DB,
          email: coach.email,
          message: finished.message,
          resendApiKey: env.RESEND_API_KEY,
          emailOptions: {
            from: tenant.emailFrom,
            coachName: tenant.branding.coachName,
            publicOrigin: tenant.branding.publicOrigin,
          },
        })
      : finished.message;
    return videoJson({ message: { ...message, images: finished.message.images } });
  } catch (error) { return coachAttachmentErrorResponse(error); }
};
