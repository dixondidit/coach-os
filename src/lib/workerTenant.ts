import { env } from 'cloudflare:workers';
import type { CoachBranding } from './coachBranding';
import {
  parseDashboardGuides,
  registerDashboardGuides,
  resolveDashboardGuides,
  type ClientDashboardGuide,
} from './dashboardGuides';
import { resolveTenantConfig, type TenantConfig } from './tenantConfig';

function mergedEnv(overrideEnv?: Record<string, unknown>): Record<string, unknown> {
  const runtimeEnv = env as unknown as Record<string, unknown>;
  return overrideEnv ? { ...runtimeEnv, ...overrideEnv } : runtimeEnv;
}

/**
 * Sync configured guide definitions (`COACH_DASHBOARD_GUIDES`) into the shared
 * registry so modules without `env` access (e.g. Zod schemas in `libraryPublicationSchema.ts`)
 * validate against the active deployment's guide slugs.
 */
export function syncWorkerGuides(overrideEnv?: Record<string, unknown>): ClientDashboardGuide[] {
  const source = mergedEnv(overrideEnv);
  const raw = source.COACH_DASHBOARD_GUIDES;
  if (typeof raw === 'string' && raw.trim()) {
    registerDashboardGuides(parseDashboardGuides(raw));
  }
  return resolveDashboardGuides(source as { COACH_DASHBOARD_GUIDES?: string });
}

/** Resolve `TenantConfig` from the active Cloudflare Worker `env`. */
export function getWorkerTenantConfig(overrideEnv?: Record<string, unknown>): TenantConfig {
  return resolveTenantConfig(mergedEnv(overrideEnv));
}

/** Resolve `CoachBranding` from the active Cloudflare Worker `env`. */
export function getWorkerBranding(overrideEnv?: Record<string, unknown>): CoachBranding {
  return getWorkerTenantConfig(overrideEnv).branding;
}
