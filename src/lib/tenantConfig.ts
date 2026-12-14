import { normalizeAnatomyRigAssetBaseUrl } from './anatomyDemo';
import { DEFAULT_CLIENT_TIME_ZONE, isTimeZone } from './clientTime';
import { brandingFromEnv, type CoachBranding } from './coachBranding';

/**
 * Full runtime tenant configuration resolved from environment variables / bindings.
 * Keeps auth identity, outbound mail, alert links, timezone defaults, and media
 * metadata prefixes out of Coach OS Core source files.
 */
export interface TenantConfig {
  branding: CoachBranding;
  /** Lowercased coach admin email address (empty when unconfigured). */
  coachEmail: string;
  /** Optional role claim value granting coach admin access (empty when unset). */
  coachRoleClaim: string;
  /** Verified sender address for outbound emails (empty skips outbound email). */
  emailFrom: string;
  /** Recipient email for coach alerts (defaults to `coachEmail` if unset). */
  coachAlertEmail: string;
  /** Optional Coach OS browser origin linked from coach alert emails (empty omits links). */
  coachOsPublicOrigin: string;
  /** VAPID subject URL/mailto for Web Push (falls back to `branding.publicOrigin`). */
  vapidSubject: string;
  /** Default IANA time zone when a client/server does not supply one ("UTC" default). */
  defaultTimeZone: string;
  /** Cloudflare Images/Stream metadata key prefix (default "coachOs"). */
  mediaMetadataPrefix: string;
  /** Optional legacy Cloudflare metadata key prefix for dual-read migration compatibility. */
  mediaLegacyMetadataPrefix: string | null;
  /** Optional regex source matching client-session filenames in media metadata inference. */
  clientSessionFilenamePattern: string | null;
  /** Whether intake submissions may bypass Turnstile when TURNSTILE_SECRET_KEY is unset. */
  intakeTurnstileOptional: boolean;
  /** Optional relative path to a companion private leads admin page (e.g. "/dashboard/admin/leads"). */
  leadsAdminPath: string | null;
  /** Optional extra `table:column` email-erasure rules configured via EXTRA_EMAIL_ERASURE_TABLES. */
  extraEmailErasureTables: ReadonlyArray<readonly [table: string, where: string]>;
  /** Optional extra `table:column` retention rules configured via EXTRA_RETENTION_TABLES. */
  extraRetentionTables: ReadonlyArray<readonly [table: string, where: string]>;
  /** Configured public CDN/R2 base URL for compiled anatomy-rig 3D assets (empty when unset). */
  anatomyRigAssetBaseUrl: string;
}

const TABLE_COLUMN_SPEC = /^[a-z_][a-z0-9_]*:[a-z_][a-z0-9_]*$/i;

function parseConfiguredTableRules(
  raw: string,
  envKey: string,
  buildWhere: (column: string) => string,
): ReadonlyArray<readonly [table: string, where: string]> {
  if (!raw) return [];
  const rules: Array<readonly [table: string, where: string]> = [];
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    if (!trimmed) {
      throw new Error(`Invalid empty entry in ${envKey}; expected comma-separated table:column pairs`);
    }
    if (!TABLE_COLUMN_SPEC.test(trimmed)) {
      throw new Error(`Invalid entry "${trimmed}" in ${envKey}; expected table:column identifier`);
    }
    const [table, column] = trimmed.split(':');
    rules.push([table, buildWhere(column)]);
  }
  return rules;
}

function sanitizeRelativeRootPath(raw: string): string | null {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null;
  return raw;
}

function readString(env: Record<string, unknown> | undefined, key: string): string {
  const value = env?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Resolve `TenantConfig` from Cloudflare Worker `env`, `process.env`, or an explicit map. */
export function resolveTenantConfig(env?: Record<string, unknown>): TenantConfig {
  const source = env ?? (typeof process !== 'undefined' ? (process.env as Record<string, unknown>) : undefined);
  const branding = brandingFromEnv(source);
  const coachEmail = readString(source, 'COACH_EMAIL').toLowerCase();
  const coachRoleClaim = readString(source, 'COACH_ROLE_CLAIM');
  const emailFrom = readString(source, 'EMAIL_FROM');
  const coachAlertEmail = readString(source, 'COACH_ALERT_EMAIL').toLowerCase() || coachEmail;
  const coachOsPublicOrigin = stripTrailingSlash(
    readString(source, 'COACH_OS_PUBLIC_ORIGIN') || readString(source, 'COACH_OS_PUBLIC_URL'),
  );
  const vapidSubject = readString(source, 'VAPID_SUBJECT') || branding.publicOrigin;
  const rawTimeZone = readString(source, 'COACH_DEFAULT_TIME_ZONE');
  const defaultTimeZone = rawTimeZone && isTimeZone(rawTimeZone) ? rawTimeZone : DEFAULT_CLIENT_TIME_ZONE;
  const mediaMetadataPrefix = readString(source, 'MEDIA_METADATA_PREFIX') || 'coachOs';
  const rawLegacyMediaPrefix = readString(source, 'MEDIA_LEGACY_METADATA_PREFIX');
  const mediaLegacyMetadataPrefix = rawLegacyMediaPrefix && rawLegacyMediaPrefix !== mediaMetadataPrefix
    ? rawLegacyMediaPrefix
    : null;
  const clientSessionFilenamePattern = readString(source, 'CLIENT_SESSION_FILENAME_PATTERN') || null;
  const intakeTurnstileOptional = readString(source, 'INTAKE_TURNSTILE_OPTIONAL') === 'true';
  const leadsAdminPath = sanitizeRelativeRootPath(readString(source, 'COACH_LEADS_ADMIN_PATH'));
  const extraEmailErasureTables = parseConfiguredTableRules(
    readString(source, 'EXTRA_EMAIL_ERASURE_TABLES'),
    'EXTRA_EMAIL_ERASURE_TABLES',
    (column) => `lower(${column}) = ?1`,
  );
  const extraRetentionTables = parseConfiguredTableRules(
    readString(source, 'EXTRA_RETENTION_TABLES'),
    'EXTRA_RETENTION_TABLES',
    (column) => `${column} IS NOT NULL AND ${column} < ?1`,
  );
  const anatomyRigAssetBaseUrl = normalizeAnatomyRigAssetBaseUrl(readString(source, 'ANATOMY_RIG_ASSET_BASE_URL'));

  return {
    branding,
    coachEmail,
    coachRoleClaim,
    emailFrom,
    coachAlertEmail,
    coachOsPublicOrigin,
    vapidSubject,
    defaultTimeZone,
    mediaMetadataPrefix,
    mediaLegacyMetadataPrefix,
    clientSessionFilenamePattern,
    intakeTurnstileOptional,
    leadsAdminPath,
    extraEmailErasureTables,
    extraRetentionTables,
    anatomyRigAssetBaseUrl,
  };
}

export type AdminCandidateUser = {
  email?: unknown;
  role?: unknown;
  roles?: unknown;
  custom?: {
    role?: unknown;
    roles?: unknown;
  };
};

function matchesRoleClaim(source: { role?: unknown; roles?: unknown } | undefined, claim: string): boolean {
  if (!source) return false;
  if (typeof source.role === 'string' && source.role.trim() === claim) return true;
  if (Array.isArray(source.roles) && source.roles.some((role) => typeof role === 'string' && role.trim() === claim)) {
    return true;
  }
  return false;
}

/**
 * Authorize a coach admin session by configured `coachRoleClaim` or `coachEmail`.
 * Fails closed (`false`) when neither is configured on the tenant.
 */
export function isCoachAdmin(
  user: AdminCandidateUser | undefined,
  config: Pick<TenantConfig, 'coachEmail' | 'coachRoleClaim'>,
): boolean {
  if (!user) return false;
  if (config.coachRoleClaim) {
    if (matchesRoleClaim(user, config.coachRoleClaim) || matchesRoleClaim(user.custom, config.coachRoleClaim)) {
      return true;
    }
  }
  if (config.coachEmail && typeof user.email === 'string') {
    return user.email.trim().toLowerCase() === config.coachEmail;
  }
  return false;
}
