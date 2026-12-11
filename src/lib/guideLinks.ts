import { anchorableGuide, type DashboardGuideSource } from './dashboardGuides';

/**
 * Whether a value is a valid Guide Link list for one Exercise: distinct slugs,
 * each naming an anchorable Guide in the registry (ADR 0041). The registry is
 * config-driven, so this check stands in for the foreign key `exercise_guides` cannot have.
 */
export function isGuideLinkSlugList(value: unknown, guides?: DashboardGuideSource): value is string[] {
  return Array.isArray(value)
    && value.every((slug) => typeof slug === 'string' && anchorableGuide(slug, guides) !== undefined)
    && new Set(value).size === value.length;
}

/** The same check over the JSON string a Library Change Set operation carries. */
export function isGuideLinkSlugListJson(value: string, guides?: DashboardGuideSource): boolean {
  try { return isGuideLinkSlugList(JSON.parse(value), guides); } catch { return false; }
}

/** Any JSON array of strings: a Guide Link baseline is production's value, whatever it holds. */
export function isGuideSlugArrayJson(value: string): boolean {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((slug) => typeof slug === 'string');
  } catch { return false; }
}
