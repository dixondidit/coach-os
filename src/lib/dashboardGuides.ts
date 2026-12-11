// Built-in walkthrough registry shown under Resources and linked from Exercises (ADR 0041).
//
// Core Coach OS ships only the app install guide (`anchorable: false`) by default
// and resolves any movement guides from configuration (`COACH_DASHBOARD_GUIDES`,
// SSR `data-coach-guides`, or `registerDashboardGuides`), so Coach OS Core has
// zero dependency on proprietary guide modules or bundled 3D binaries.

export type ClientDashboardGuide = {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly path: string;
  readonly anchorable: boolean;
};

export const INSTALL_DASHBOARD_GUIDE: ClientDashboardGuide = {
  slug: 'install',
  title: 'Install the app',
  description: 'Put your dashboard on your phone’s home screen.',
  path: '/dashboard/guides/install',
  anchorable: false,
};

let registeredMovementGuides: ClientDashboardGuide[] = [];

function normalizeGuideEntry(candidate: unknown): ClientDashboardGuide | null {
  if (!candidate || typeof candidate !== 'object') return null;
  const item = candidate as Partial<ClientDashboardGuide>;
  const slug = typeof item.slug === 'string' ? item.slug.trim() : '';
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  const description = typeof item.description === 'string' ? item.description.trim() : '';
  const path = typeof item.path === 'string' ? item.path.trim() : '';
  if (!slug || !title || !path) return null;
  return {
    slug,
    title,
    description,
    path,
    anchorable: item.anchorable !== false,
  };
}

/** Parse a JSON string (e.g. `COACH_DASHBOARD_GUIDES`) into normalized guide definitions. */
export function parseDashboardGuides(raw: string | undefined): ClientDashboardGuide[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const guides: ClientDashboardGuide[] = [];
    for (const item of parsed) {
      const normalized = normalizeGuideEntry(item);
      if (!normalized || seen.has(normalized.slug)) continue;
      seen.add(normalized.slug);
      guides.push(normalized);
    }
    return guides;
  } catch {
    return [];
  }
}

/** Register fallback movement guides for the current runtime (used by host overlays or tests). */
export function registerDashboardGuides(guides: readonly ClientDashboardGuide[]): void {
  const normalized: ClientDashboardGuide[] = [];
  const seen = new Set<string>();
  for (const item of guides) {
    const entry = normalizeGuideEntry(item);
    if (!entry || entry.slug === INSTALL_DASHBOARD_GUIDE.slug || seen.has(entry.slug)) continue;
    seen.add(entry.slug);
    normalized.push(entry);
  }
  registeredMovementGuides = normalized;
}

/** Clear registered movement guides (restores empty OSS default). */
export function resetDashboardGuides(): void {
  registeredMovementGuides = [];
}

function guidesFromDocument(): ClientDashboardGuide[] | null {
  if (typeof document === 'undefined') return null;
  const raw = document.documentElement?.dataset?.coachGuides;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const guides: ClientDashboardGuide[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      const entry = normalizeGuideEntry(item);
      if (!entry || seen.has(entry.slug)) continue;
      seen.add(entry.slug);
      guides.push(entry);
    }
    return guides;
  } catch {
    return null;
  }
}

function withInstallGuide(guides: readonly ClientDashboardGuide[]): ClientDashboardGuide[] {
  const result = guides.filter((guide) => guide.slug !== INSTALL_DASHBOARD_GUIDE.slug);
  const customInstall = guides.find((guide) => guide.slug === INSTALL_DASHBOARD_GUIDE.slug);
  result.push(customInstall ?? INSTALL_DASHBOARD_GUIDE);
  return result;
}

export type DashboardGuideSource = readonly ClientDashboardGuide[] | { COACH_DASHBOARD_GUIDES?: string };

/**
 * Resolve the active dashboard guide registry (movement guides + `install`).
 * Defaults to only `INSTALL_DASHBOARD_GUIDE` when no guides are configured.
 */
export function resolveDashboardGuides(source?: DashboardGuideSource): ClientDashboardGuide[] {
  if (Array.isArray(source)) return withInstallGuide(source);
  if (source && typeof source === 'object' && 'COACH_DASHBOARD_GUIDES' in source) {
    const raw = source.COACH_DASHBOARD_GUIDES;
    if (typeof raw === 'string' && raw.trim()) return withInstallGuide(parseDashboardGuides(raw));
  }
  const fromDoc = guidesFromDocument();
  if (fromDoc) return withInstallGuide(fromDoc);
  const envRaw = typeof process !== 'undefined' ? process.env?.COACH_DASHBOARD_GUIDES : undefined;
  if (envRaw && envRaw.trim()) return withInstallGuide(parseDashboardGuides(envRaw));
  if (registeredMovementGuides.length > 0) return withInstallGuide(registeredMovementGuides);
  return [INSTALL_DASHBOARD_GUIDE];
}

/** Back-compat alias for callers reading the active registry. */
export function getClientDashboardGuides(source?: DashboardGuideSource): ClientDashboardGuide[] {
  return resolveDashboardGuides(source);
}

/** The Guides an Exercise can carry as Guide Links, in registry order. */
export function anchorableGuides(source?: DashboardGuideSource): ClientDashboardGuide[] {
  return resolveDashboardGuides(source).filter((guide) => guide.anchorable);
}

/** The anchorable Guide with this slug, or undefined for an unknown or non-anchorable slug. */
export function anchorableGuide(slug: string, source?: DashboardGuideSource): ClientDashboardGuide | undefined {
  return anchorableGuides(source).find((guide) => guide.slug === slug);
}
