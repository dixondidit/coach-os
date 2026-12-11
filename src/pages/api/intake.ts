export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import {
  DEFAULT_INTAKE_FORM_CONFIG,
  getIntakeFields,
  INTAKE_CONSENT_VERSION,
  normalizeIntakeFormConfig,
  type IntakeField,
  type IntakeFormConfig,
} from '../../lib/intakeConfig';
import { verifyTurnstile } from '../../lib/turnstile';
import { intakeAlert } from '../../lib/coachAlerts';
import { logEvent } from '../../lib/logEvent';
import { getWorkerTenantConfig } from '../../lib/workerTenant';

const intakeSchema = z.object({
  token: z.string().min(12).max(160),
  name: z.string().min(1).max(100),
  email: z.string().email().max(160),
  phone: z.string().max(60).optional(),
  answers: z.record(z.string(), z.string()).default({}),
  pricingInterest: z.string().min(1).max(80),
  pricingAck: z.boolean(),
  consent: z.boolean().optional(),
  cf_turnstile_token: z.string().optional(),
  confirm_email: z.string().optional(),
});

async function loadFormConfig(db: Env['DB']): Promise<IntakeFormConfig> {
  try {
    const row = await db.prepare(
      `SELECT data FROM intake_form_configs WHERE id = 'default'`
    ).first() as { data?: string } | null;

    if (!row?.data) return DEFAULT_INTAKE_FORM_CONFIG;
    return normalizeIntakeFormConfig(JSON.parse(row.data));
  } catch (error) {
    logEvent('intake.config-failed', { route: '/api/intake' }, error);
    return DEFAULT_INTAKE_FORM_CONFIG;
  }
}

function validateAnswers(fields: IntakeField[], answers: Record<string, string>) {
  for (const field of fields) {
    const value = (answers[field.id] || '').trim();
    if (field.required && !value) {
      return `${field.label} is required.`;
    }

    const maxLength = field.maxLength || (field.type === 'textarea' ? 2500 : 500);
    if (value.length > maxLength) {
      return `${field.label} is too long.`;
    }

    if (field.type === 'select' && value) {
      const validValues = new Set((field.options || []).map((option) => option.value));
      if (!validValues.has(value)) {
        return `${field.label} has an invalid selection.`;
      }
    }
  }

  return null;
}

function getPricingLabel(config: IntakeFormConfig, value: string) {
  return config.pricing.options.find((option) => option.value === value)?.label || value;
}

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const body = await request.json();

    if (body.confirm_email) {
      logEvent('intake.honeypot', { level: 'info', route: '/api/intake' });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }

    const tenant = getWorkerTenantConfig();
    const skipTurnstile = tenant.intakeTurnstileOptional && !env.TURNSTILE_SECRET_KEY;
    const captchaRejection = skipTurnstile
      ? null
      : await verifyTurnstile({
          request,
          token: body.cf_turnstile_token,
          secret: env.TURNSTILE_SECRET_KEY,
          dev: import.meta.env?.DEV === true,
        });
    if (captchaRejection) return captchaRejection;

    const validationResult = intakeSchema.safeParse(body);
    if (!validationResult.success) {
      return new Response(JSON.stringify({ error: 'Invalid intake data', details: validationResult.error.format() }), { status: 400 });
    }

    const intake = validationResult.data;
    if (!intake.pricingAck) {
      return new Response(JSON.stringify({ error: 'Please acknowledge the pricing note before submitting.' }), { status: 400 });
    }
    if (!intake.consent) {
      return new Response(JSON.stringify({ error: 'Please agree to the privacy statement before submitting.' }), { status: 400 });
    }

    const db = env.DB;
    if (!db) {
      throw new Error("Database binding 'DB' not found.");
    }

    const formConfig = await loadFormConfig(db);
    const fields = getIntakeFields(formConfig);
    const answerError = validateAnswers(fields, intake.answers);
    if (answerError) {
      return new Response(JSON.stringify({ error: answerError }), { status: 400 });
    }

    const pricingValues = new Set(formConfig.pricing.options.map((option) => option.value));
    if (!pricingValues.has(intake.pricingInterest)) {
      return new Response(JSON.stringify({ error: 'Please choose a valid pricing option.' }), { status: 400 });
    }

    const now = Math.floor(Date.now() / 1000);
    const link = await db.prepare(
      `SELECT token, expires_at, used_at
       FROM intake_links
       WHERE token = ?`
    ).bind(intake.token).first() as { token: string; expires_at?: number | null; used_at?: number | null } | null;

    if (!link || link.used_at || (link.expires_at && link.expires_at < now)) {
      return new Response(JSON.stringify({ error: 'This intake link is no longer available.' }), { status: 410 });
    }

    const ip = request.headers.get('cf-connecting-ip');
    const userAgent = request.headers.get('user-agent');
    const data = {
      formVersion: formConfig.version,
      answers: intake.answers,
      pricingInterest: intake.pricingInterest,
      pricingInterestLabel: getPricingLabel(formConfig, intake.pricingInterest),
    };

    // The SELECT above only picks the friendly answer. Two submits can both
    // pass it, so the batch (one D1 transaction) claims the link itself: the
    // insert runs only while the link is unused, and the second submit stores
    // nothing and sends no email.
    const [claim] = await db.batch([
      db.prepare(
        `INSERT INTO intake_submissions
          (token, name, email, phone, data, pricing_ack, consent_version, ip, user_agent)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM intake_links WHERE token = ? AND used_at IS NULL)`
      ).bind(
        intake.token,
        intake.name,
        intake.email.toLowerCase(),
        intake.phone || null,
        JSON.stringify(data),
        intake.pricingAck ? 1 : 0,
        INTAKE_CONSENT_VERSION,
        ip,
        userAgent,
        intake.token
      ),
      db.prepare(`UPDATE intake_links SET used_at = ? WHERE token = ? AND used_at IS NULL`).bind(now, intake.token),
    ]);
    if (claim?.meta.changes !== 1) {
      return new Response(JSON.stringify({ error: 'This intake link is no longer available.' }), { status: 410 });
    }

    const resendKey = env.RESEND_API_KEY;
    if (resendKey && tenant.emailFrom && tenant.coachAlertEmail) {
      try {
        const alert = intakeAlert(intake.name, new Date(now * 1000), {
          timeZone: tenant.defaultTimeZone,
          coachOsPublicOrigin: tenant.coachOsPublicOrigin,
        });
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${resendKey}`,
          },
          body: JSON.stringify({
            from: tenant.emailFrom,
            to: tenant.coachAlertEmail,
            reply_to: intake.email,
            subject: alert.subject,
            text: alert.text,
          }),
        });
      } catch (error) {
        logEvent('intake.email-failed', { route: '/api/intake' }, error);
      }
    }

    return new Response(JSON.stringify({ success: true }), { status: 200 });
  } catch (error) {
    logEvent('intake.failed', { route: '/api/intake', status: 500 }, error);
    return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
  }
};
