import type { D1Database } from '@cloudflare/workers-types';

export type PreAuthHook = (context: {
  request: Request;
  pathname: string;
  db?: D1Database;
}) => Promise<Response | null> | Response | null;

export type TableRule = readonly [table: string, where: string];

/**
 * Optional site-specific hooks registered by a private deployment overlay
 * (such as marketing redirects, private lead tables in erasure/retention, and
 * private admin navigation links). Default is empty in Coach OS Core.
 */
export interface SiteExtensions {
  preAuth?: PreAuthHook;
  erasureTables?: ReadonlyArray<TableRule>;
  retentionTables?: ReadonlyArray<TableRule>;
  leadsAdminPath?: string | null;
}

let activeExtensions: SiteExtensions = {};

export function registerSiteExtensions(extensions: SiteExtensions): void {
  activeExtensions = { ...extensions };
}

export function getSiteExtensions(): SiteExtensions {
  return activeExtensions;
}

export function resetSiteExtensions(): void {
  activeExtensions = {};
}

/** Combine static site-extension table rules with runtime tenant table rules, preserving order and first rule per table. */
export function mergeTableRules(
  primary: ReadonlyArray<TableRule> | undefined,
  secondary: ReadonlyArray<TableRule> | undefined,
): ReadonlyArray<TableRule> {
  const merged: TableRule[] = [];
  const seen = new Set<string>();
  for (const rule of [...(primary ?? []), ...(secondary ?? [])]) {
    if (seen.has(rule[0])) continue;
    seen.add(rule[0]);
    merged.push(rule);
  }
  return merged;
}
