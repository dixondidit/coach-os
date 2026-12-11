export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { feedbackAlert } from '../../lib/coachAlerts';
import { requireSameOrigin } from '../../lib/sameOrigin';
import { requireActiveClient } from '../../lib/activeClient';
import { logEvent } from '../../lib/logEvent';
import { getWorkerTenantConfig } from '../../lib/workerTenant';

const feedbackSchema = z.object({
  message: z.string().min(1).max(2000),
  workout_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date format (YYYY-MM-DD)"),
  exercise_name: z.string().max(200).optional(),
});

export const POST: APIRoute = async (context) => {
  const { request, locals, url } = context;

  // 1. Auth Check: Ensure user is logged in via Middleware
  if (!locals.user || !locals.user.email) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  }

  // 2. Origin Check: CSRF Protection
  const forbidden = requireSameOrigin(request, url);
  if (forbidden) {
      logEvent('request.cross-origin', { level: 'warn', route: '/api/feedback', status: 403, origin: request.headers.get('Origin') });
      return forbidden;
  }

  // 3. Database Check
  const db = env.DB;
  if (!db) {
    logEvent('feedback.no-database', { route: '/api/feedback', status: 500 });
    return new Response(JSON.stringify({ error: "Server Configuration Error" }), { status: 500 });
  }
  const inactive = await requireActiveClient(db, locals.user.email);
  if (inactive) return inactive;

  try {
    // 4. Payload Validation
    const body = await request.json();
    const result = feedbackSchema.safeParse(body);

    if (!result.success) {
      return new Response(JSON.stringify({ error: "Invalid Data", details: result.error.format() }), { status: 400 });
    }

    const { message, workout_date, exercise_name } = result.data;

    // 5. Database Insertion
    const insert = await db.prepare(
      `INSERT INTO feedback (user_email, message, workout_date, exercise_name) VALUES (?, ?, ?, ?)`
    ).bind(locals.user.email, message, workout_date, exercise_name || null).run();

    if (!insert.success) {
        throw new Error("Database insertion failed");
    }

    // 6. Send Email Notification (Async/Fire-and-forget logic if possible, or await to be safe in serverless)
    const apiKey = env.RESEND_API_KEY;
    const tenant = getWorkerTenantConfig();
    if (apiKey && tenant.emailFrom && tenant.coachAlertEmail) {
        try {
            const alert = feedbackAlert(locals.user.email, workout_date, {
                coachOsPublicOrigin: tenant.coachOsPublicOrigin,
            });
            const emailResponse = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify({
                    from: tenant.emailFrom,
                    to: tenant.coachAlertEmail,
                    reply_to: locals.user.email,
                    subject: alert.subject,
                    text: alert.text,
                })
            });

            if (!emailResponse.ok) {
                const errText = await emailResponse.text();
                logEvent('feedback.email-failed', { route: '/api/feedback', providerStatus: emailResponse.status, providerError: errText.slice(0, 500) });
            }
        } catch (emailErr) {
            logEvent('feedback.email-failed', { route: '/api/feedback' }, emailErr);
            // Non-blocking: We still return success to the user since the DB save worked.
        }
    } else {
        logEvent('feedback.email-skipped', { level: 'warn', route: '/api/feedback', reason: 'RESEND_API_KEY is missing' });
    }

    return new Response(JSON.stringify({ success: true }), { status: 200 });

  } catch (err) {
    logEvent('feedback.failed', { route: '/api/feedback', status: 500 }, err);
    return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
  }
};
