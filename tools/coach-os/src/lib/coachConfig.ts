import type { CoachBranding } from '../../../../src/lib/coachBranding';
import {
  getClientDashboardGuides,
  parseDashboardGuides,
  registerDashboardGuides,
  type ClientDashboardGuide,
} from '../../../../src/lib/dashboardGuides';
import { resolveTenantConfig, type TenantConfig } from '../../../../src/lib/tenantConfig';
import { applyCoachDefaults } from './coachDefaults';

function envSource(overrideEnv?: Record<string, unknown>): Record<string, unknown> {
  if (!overrideEnv) applyCoachDefaults();
  const base = typeof process !== 'undefined' ? (process.env as Record<string, unknown>) : {};
  return overrideEnv ? { ...base, ...overrideEnv } : base;
}

/** Resolve full tenant configuration for Coach OS SSR routes, APIs, and CLI scripts. */
export function coachTenantConfig(overrideEnv?: Record<string, unknown>): TenantConfig {
  return resolveTenantConfig(envSource(overrideEnv));
}

/** Resolve client/brand display configuration for Coach OS pages and preview views. */
export function coachBranding(overrideEnv?: Record<string, unknown>): CoachBranding {
  return coachTenantConfig(overrideEnv).branding;
}

/** Sync configured movement guides (when supplied via `COACH_DASHBOARD_GUIDES`) and return active guides. */
export function coachGuides(overrideEnv?: Record<string, unknown>): ClientDashboardGuide[] {
  const source = envSource(overrideEnv);
  const raw = typeof source.COACH_DASHBOARD_GUIDES === 'string' ? source.COACH_DASHBOARD_GUIDES : undefined;
  if (raw && raw.trim()) {
    registerDashboardGuides(parseDashboardGuides(raw));
  }
  return getClientDashboardGuides(source as { COACH_DASHBOARD_GUIDES?: string });
}

/** Resolve configured IANA time zone for Coach OS server-side day keys (default `UTC`). */
export function coachTimeZone(overrideEnv?: Record<string, unknown>): string {
  return coachTenantConfig(overrideEnv).defaultTimeZone;
}

/** Resolve the configured coach display name (default `Coach`). */
export function coachDisplayName(overrideEnv?: Record<string, unknown>): string {
  return coachBranding(overrideEnv).coachName;
}

/** Resolve the optional regex source matching client-session filenames during media upload/backfill. */
export function clientSessionFilenamePattern(overrideEnv?: Record<string, unknown>): string | null {
  return coachTenantConfig(overrideEnv).clientSessionFilenamePattern;
}

/** Resolve the configured base URL for external compiled anatomy-rig 3D assets. */
export function coachAnatomyRigAssetBaseUrl(overrideEnv?: Record<string, unknown>): string {
  return coachTenantConfig(overrideEnv).anatomyRigAssetBaseUrl;
}
