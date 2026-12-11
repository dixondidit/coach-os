import { anchorableGuide, anchorableGuides, getClientDashboardGuides } from '../../../../src/lib/dashboardGuides';

/**
 * Guide Links as the Exercise Library edits them (ADR 0041). An Exercise's
 * Guide Links are an ordered list of Guide slugs; the registry in
 * `src/lib/dashboardGuides.ts` supplies every title, so nothing here stores one.
 */

/** The Library's Guide filter: every Exercise, those without a Guide Link, or those linked to one Guide. */
export type GuideFilter = 'all' | 'none' | string;

/** The Guides an Exercise can be linked to, in registry order, as the editor and filters list them. */
export function guideLinkOptions(): Array<{ slug: string; title: string }> {
  return anchorableGuides().map((guide) => ({ slug: guide.slug, title: guide.title }));
}

/** A Guide's registry title; a slug the registry no longer knows is shown as itself. */
export function guideTitle(slug: string): string {
  return getClientDashboardGuides().find((guide) => guide.slug === slug)?.title ?? slug;
}

/** Whether an Exercise with these Guide Links passes the Library's Guide filter. */
export function matchesGuideFilter(slugs: readonly string[], filter: GuideFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'none') return slugs.length === 0;
  return slugs.includes(filter);
}

/** Reads a `guide` query parameter: an anchorable slug, `none`, or anything else as `all`. */
export function parseGuideFilter(value: string | null | undefined): GuideFilter {
  if (value === 'none') return 'none';
  return value && anchorableGuide(value) ? value : 'all';
}

/**
 * The Guide Links an edit proposes. Production accepts only distinct
 * anchorable slugs, so a slug retired from the registry is dropped by any
 * edit (ADR 0041 consequence: the Coach removes a stale link this way).
 * Adding a Guide already linked, or removing one that is not, changes nothing.
 */
export function withGuideLink(slugs: readonly string[], slug: string, mode: 'add' | 'remove'): string[] {
  const kept = [...new Set(slugs)].filter((candidate) => anchorableGuide(candidate) && !(mode === 'remove' && candidate === slug));
  return mode === 'add' && anchorableGuide(slug) && !kept.includes(slug) ? [...kept, slug] : kept;
}

/**
 * The survivor's Guide Links after an Exercise Merge, as production writes
 * them: the survivor's own first, then the merged-away Exercise's, each once.
 */
export function mergedGuideSlugs(survivor: readonly string[], losing: readonly string[]): string[] {
  return [...new Set([...survivor, ...losing])];
}

/** The working Guide Links for an Exercise: a staged `guides` value wins over the baseline. */
export function stagedGuideSlugs(stagedValue: string | null | undefined, baseline: readonly string[]): string[] {
  if (stagedValue === undefined || stagedValue === null) return [...baseline];
  try {
    const parsed = JSON.parse(stagedValue);
    return Array.isArray(parsed) && parsed.every((slug) => typeof slug === 'string') ? parsed : [...baseline];
  } catch { return [...baseline]; }
}

/** A Guide Links value for review and history: registry titles in display order. */
export function describeGuideLinks(value: string | null | undefined): string {
  const slugs = stagedGuideSlugs(value, []);
  return slugs.length ? slugs.map(guideTitle).join(', ') : 'No Guides';
}
