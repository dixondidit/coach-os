import { DEFAULT_CLIENT_TIME_ZONE } from './clientTime';
import { logEvent } from './logEvent';

export type CoachAlert = { subject: string; text: string };

export type CoachAlertOptions = {
  timeZone?: string;
  coachOsPublicOrigin?: string | null;
};

function coachOsLink(origin?: string | null): string | null {
  const trimmed = origin?.trim().replace(/\/+$/, '');
  return trimmed ? `${trimmed}/` : null;
}

/**
 * The email the coach gets when a prospect submits the intake form (issue #383).
 * It names the prospect (and links Coach OS when `coachOsPublicOrigin` is configured);
 * the answers, phone number and pricing choice stay in D1, as the privacy notice promises.
 */
export function intakeAlert(name: string, submittedAt: Date, options?: CoachAlertOptions): CoachAlert {
  const timeZone = options?.timeZone || DEFAULT_CLIENT_TIME_ZONE;
  const date = submittedAt.toLocaleDateString('en-US', { timeZone, dateStyle: 'long' });
  const link = coachOsLink(options?.coachOsPublicOrigin);
  return {
    subject: `New intake from ${name}`,
    text: link
      ? `${name} submitted the intake form on ${date}.\nOpen it in Coach OS: ${link}`
      : `${name} submitted the intake form on ${date}.`,
  };
}

/**
 * The email the coach gets when a client sends workout feedback (issue #383). It
 * says who wrote and for which workout date, never the message itself.
 */
export function feedbackAlert(clientEmail: string, workoutDate: string, options?: CoachAlertOptions): CoachAlert {
  const link = coachOsLink(options?.coachOsPublicOrigin);
  return {
    subject: `New feedback from ${clientEmail}`,
    text: link
      ? `${clientEmail} sent feedback on their ${workoutDate} workout.\nOpen it in Coach OS: ${link}`
      : `${clientEmail} sent feedback on their ${workoutDate} workout.`,
  };
}

/**
 * Send the coach's workout feedback email alert via Resend without ever throwing:
 * a missing key, unconfigured mail settings, non-OK provider status, or network
 * error is logged and never fails or loses the saved dashboard message.
 */
export async function sendCoachFeedbackAlert(options: {
  clientEmail: string;
  workoutDate: string;
  messageId: string;
  apiKey: string | undefined;
  from?: string;
  to?: string;
  coachOsPublicOrigin?: string | null;
  send?: typeof fetch;
}): Promise<'sent' | 'skipped' | 'failed'> {
  if (!options.apiKey || !options.from || !options.to) {
    logEvent('communication.feedback-email-skipped', {
      level: 'warn',
      route: '/api/communication',
      reason: !options.apiKey ? 'RESEND_API_KEY is missing' : 'EMAIL_FROM or COACH_ALERT_EMAIL is missing',
    });
    return 'skipped';
  }
  try {
    const alert = feedbackAlert(options.clientEmail, options.workoutDate, {
      coachOsPublicOrigin: options.coachOsPublicOrigin,
    });
    const response = await (options.send ?? fetch)('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${options.apiKey}`,
        'Idempotency-Key': `client-feedback/${options.messageId}`,
      },
      body: JSON.stringify({
        from: options.from,
        to: options.to,
        reply_to: options.clientEmail,
        subject: alert.subject,
        text: alert.text,
      }),
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      logEvent('communication.feedback-email-failed', { route: '/api/communication', providerStatus: response.status, providerError: errText.slice(0, 500) });
      return 'failed';
    }
    return 'sent';
  } catch (error) {
    logEvent('communication.feedback-email-failed', { route: '/api/communication' }, error);
    return 'failed';
  }
}
