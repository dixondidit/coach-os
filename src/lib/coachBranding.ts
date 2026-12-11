/**
 * Pure brand & tenant display configuration for Coach OS and the client dashboard.
 *
 * Intentionally free of Node, Astro, and Cloudflare imports so browser islands,
 * Cloudflare Workers, and Node SSR routes share one contract and default cleanly
 * when no custom tenant configuration is supplied.
 */

export interface CoachBranding {
  /** Coach's display name shown in client copy (e.g. "Coach Alex", default "Coach"). */
  coachName: string;
  /** Short product/app wordmark in headers & PWA titles (e.g. "Acme Coaching", default "Coach OS"). */
  appName: string;
  /** Human-readable brand name for page `<title>` & headings (e.g. "Acme Coaching", default "Coach OS"). */
  displayName: string;
  /** Home-screen icon label for iOS/Android install instructions (default "Coach OS"). */
  shortName: string;
  /** Canonical public origin without trailing slash (e.g. "https://coaching.example.com", default ""). */
  publicOrigin: string;
  /** Human-readable address clients type when installing the PWA (e.g. "coaching.example.com/dashboard"). */
  dashboardAddress: string;
  /** Brand wordmark link destination inside the client dashboard (default "/dashboard"). */
  publicHomeUrl: string;
  /** Unauthenticated redirect destination for protected Worker pages (default "/"). */
  loginRedirectUrl: string;
  /** Support/contact URL shown on UnauthorizedView when configured (default ""). */
  supportUrl: string;
  /** Support/contact email shown on unavailable intake pages when configured (default ""). */
  supportEmail: string;
  /** Privacy notice URL shown on the intake consent checkbox when configured (default ""). */
  privacyUrl: string;
  /** Prefix for browser localStorage and dev mock-auth cookie keys (default "coach-os"). */
  storagePrefix: string;
  /** Optional legacy storage key prefix for one-way client storage read migration (default null). */
  legacyStoragePrefix: string | null;
}

export const DEFAULT_COACH_BRANDING: CoachBranding = {
  coachName: 'Coach',
  appName: 'Coach OS',
  displayName: 'Coach OS',
  shortName: 'Coach OS',
  publicOrigin: '',
  dashboardAddress: 'your dashboard',
  publicHomeUrl: '/dashboard',
  loginRedirectUrl: '/',
  supportUrl: '',
  supportEmail: '',
  privacyUrl: '',
  storagePrefix: 'coach-os',
  legacyStoragePrefix: null,
};

function readString(env: Record<string, unknown> | undefined, key: string): string {
  const value = env?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function deriveDashboardAddress(publicOrigin: string): string {
  if (!publicOrigin) return DEFAULT_COACH_BRANDING.dashboardAddress;
  try {
    const parsed = new URL(publicOrigin);
    return `${parsed.host}/dashboard`;
  } catch {
    return DEFAULT_COACH_BRANDING.dashboardAddress;
  }
}

function sanitizePrefix(raw: string, fallback: string): string {
  const trimmed = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return trimmed || fallback;
}

/**
 * Build a `CoachBranding` object from any environment dictionary (Cloudflare Worker
 * `env`, `process.env`, or test overrides). Unset fields fall back to neutral OSS defaults.
 */
export function brandingFromEnv(env?: Record<string, unknown>): CoachBranding {
  const source = env ?? (typeof process !== 'undefined' ? (process.env as Record<string, unknown>) : undefined);
  const explicitCoachName = readString(source, 'COACH_DISPLAY_NAME');
  const coachName = explicitCoachName || DEFAULT_COACH_BRANDING.coachName;
  const appName = readString(source, 'COACH_APP_NAME') || DEFAULT_COACH_BRANDING.appName;
  const displayName = readString(source, 'COACH_BRAND_TITLE') || appName || DEFAULT_COACH_BRANDING.displayName;
  const shortName = readString(source, 'COACH_APP_SHORT_NAME') || explicitCoachName || DEFAULT_COACH_BRANDING.shortName;
  const publicOrigin = stripTrailingSlash(readString(source, 'PUBLIC_ORIGIN'));
  const dashboardAddress = readString(source, 'COACH_DASHBOARD_ADDRESS') || deriveDashboardAddress(publicOrigin);
  const publicHomeUrl = readString(source, 'PUBLIC_HOME_URL') || DEFAULT_COACH_BRANDING.publicHomeUrl;
  const loginRedirectUrl = readString(source, 'LOGIN_REDIRECT_URL') || DEFAULT_COACH_BRANDING.loginRedirectUrl;
  const supportEmail = readString(source, 'SUPPORT_EMAIL');
  const rawSupportUrl = readString(source, 'SUPPORT_URL');
  const supportUrl = rawSupportUrl || (supportEmail ? `mailto:${supportEmail}` : '');
  const privacyUrl = readString(source, 'PRIVACY_URL');
  const storagePrefix = sanitizePrefix(readString(source, 'COACH_STORAGE_PREFIX'), DEFAULT_COACH_BRANDING.storagePrefix);
  const rawLegacy = readString(source, 'COACH_LEGACY_STORAGE_PREFIX');
  const legacyStoragePrefix = rawLegacy ? sanitizePrefix(rawLegacy, '') || null : null;

  return {
    coachName,
    appName,
    displayName,
    shortName,
    publicOrigin,
    dashboardAddress,
    publicHomeUrl,
    loginRedirectUrl,
    supportUrl,
    supportEmail,
    privacyUrl,
    storagePrefix,
    legacyStoragePrefix: legacyStoragePrefix && legacyStoragePrefix !== storagePrefix ? legacyStoragePrefix : null,
  };
}

/** Merge a partial branding payload with `DEFAULT_COACH_BRANDING`. */
export function normalizeCoachBranding(partial?: Partial<CoachBranding> | null): CoachBranding {
  if (!partial || typeof partial !== 'object') return DEFAULT_COACH_BRANDING;
  const publicOrigin = typeof partial.publicOrigin === 'string' ? stripTrailingSlash(partial.publicOrigin.trim()) : DEFAULT_COACH_BRANDING.publicOrigin;
  const explicitCoachName = typeof partial.coachName === 'string' && partial.coachName.trim() ? partial.coachName.trim() : '';
  const coachName = explicitCoachName || DEFAULT_COACH_BRANDING.coachName;
  const appName = typeof partial.appName === 'string' && partial.appName.trim() ? partial.appName.trim() : DEFAULT_COACH_BRANDING.appName;
  const displayName = typeof partial.displayName === 'string' && partial.displayName.trim() ? partial.displayName.trim() : appName;
  const shortName = typeof partial.shortName === 'string' && partial.shortName.trim()
    ? partial.shortName.trim()
    : (explicitCoachName || DEFAULT_COACH_BRANDING.shortName);
  const storagePrefix = typeof partial.storagePrefix === 'string' ? sanitizePrefix(partial.storagePrefix, DEFAULT_COACH_BRANDING.storagePrefix) : DEFAULT_COACH_BRANDING.storagePrefix;
  const legacyRaw = typeof partial.legacyStoragePrefix === 'string' ? sanitizePrefix(partial.legacyStoragePrefix, '') : '';
  const supportEmail = typeof partial.supportEmail === 'string' ? partial.supportEmail.trim() : '';
  const supportUrl = typeof partial.supportUrl === 'string' && partial.supportUrl.trim()
    ? partial.supportUrl.trim()
    : (supportEmail ? `mailto:${supportEmail}` : '');

  return {
    coachName,
    appName,
    displayName,
    shortName,
    publicOrigin,
    dashboardAddress: typeof partial.dashboardAddress === 'string' && partial.dashboardAddress.trim()
      ? partial.dashboardAddress.trim()
      : deriveDashboardAddress(publicOrigin),
    publicHomeUrl: typeof partial.publicHomeUrl === 'string' && partial.publicHomeUrl.trim() ? partial.publicHomeUrl.trim() : DEFAULT_COACH_BRANDING.publicHomeUrl,
    loginRedirectUrl: typeof partial.loginRedirectUrl === 'string' && partial.loginRedirectUrl.trim() ? partial.loginRedirectUrl.trim() : DEFAULT_COACH_BRANDING.loginRedirectUrl,
    supportUrl,
    supportEmail,
    privacyUrl: typeof partial.privacyUrl === 'string' ? partial.privacyUrl.trim() : '',
    storagePrefix,
    legacyStoragePrefix: legacyRaw && legacyRaw !== storagePrefix ? legacyRaw : null,
  };
}

/** Read serialized branding placed on `<html>` by SSR layouts (`data-coach-branding`). */
export function brandingFromDocument(): CoachBranding {
  if (typeof document === 'undefined') return DEFAULT_COACH_BRANDING;
  const raw = document.documentElement?.dataset?.coachBranding;
  if (!raw) return DEFAULT_COACH_BRANDING;
  try {
    return normalizeCoachBranding(JSON.parse(raw) as Partial<CoachBranding>);
  } catch {
    return DEFAULT_COACH_BRANDING;
  }
}

/** Build a namespaced browser storage key (`<storagePrefix>:<suffix>`). */
export function storageKey(suffix: string, branding?: Pick<CoachBranding, 'storagePrefix'>): string {
  const prefix = sanitizePrefix(branding?.storagePrefix ?? DEFAULT_COACH_BRANDING.storagePrefix, DEFAULT_COACH_BRANDING.storagePrefix);
  return `${prefix}:${suffix}`;
}

/** Legacy storage key when `legacyStoragePrefix` is configured, else `null`. */
export function legacyStorageKey(
  suffix: string,
  branding?: Pick<CoachBranding, 'storagePrefix' | 'legacyStoragePrefix'>,
): string | null {
  const legacy = branding?.legacyStoragePrefix?.trim();
  if (!legacy || legacy === branding?.storagePrefix) return null;
  return `${sanitizePrefix(legacy, legacy)}:${suffix}`;
}

/** Cookie name for dev-only mock email switching (`<storagePrefix>-mock-email`). */
export function mockEmailCookieName(branding?: Pick<CoachBranding, 'storagePrefix'>): string {
  const prefix = sanitizePrefix(branding?.storagePrefix ?? DEFAULT_COACH_BRANDING.storagePrefix, DEFAULT_COACH_BRANDING.storagePrefix);
  return `${prefix}-mock-email`;
}

/**
 * Read a storage item by current prefix, falling back to `legacyStoragePrefix` if present.
 * When found only under the legacy key, copies it to the current key and removes the old key.
 */
export function readStorageWithLegacy(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  suffix: string,
  branding?: Pick<CoachBranding, 'storagePrefix' | 'legacyStoragePrefix'>,
): string | null {
  const primaryKey = storageKey(suffix, branding);
  const current = storage.getItem(primaryKey);
  if (current !== null) return current;
  const legacyKey = legacyStorageKey(suffix, branding);
  if (!legacyKey) return null;
  const legacyValue = storage.getItem(legacyKey);
  if (legacyValue === null) return null;
  try {
    storage.setItem(primaryKey, legacyValue);
    storage.removeItem(legacyKey);
  } catch {
    // Storage quota or restricted mode: still return the legacy value.
  }
  return legacyValue;
}
