/**
 * The Stream and Images `meta.kind` values of message attachments, which share
 * the Cloudflare account with Media Assets but are not Media Assets: a client's
 * message video (ADR 0042) and a coach reply's images or video (ADR 0043).
 * Live-session images (#601, ADR 0055) are not Media Assets either. Media
 * discovery skips all three, so they stay out of the Media Catalogue, adoption
 * and cleanup.
 */
export const CLIENT_SUBMISSION_KIND = 'client_submission';
export const COACH_REPLY_KIND = 'coach_reply';
export const LIVE_SESSION_KIND = 'live_session';

export function isMessageAttachmentKind(kind: unknown): kind is typeof CLIENT_SUBMISSION_KIND | typeof COACH_REPLY_KIND {
  return kind === CLIENT_SUBMISSION_KIND || kind === COACH_REPLY_KIND;
}

/** Whether media discovery skips a provider asset with this `meta.kind`: a message attachment or an image shown on a live call. */
export function isNotMediaAssetKind(kind: unknown): boolean {
  return isMessageAttachmentKind(kind) || kind === LIVE_SESSION_KIND;
}
