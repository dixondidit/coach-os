import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';

/**
 * Retention for contact-form, intake and dashboard-visit rows (issue #384).
 * Coach OS's daily `data:retention` cron calls this through
 * `POST /api/admin/retention`: without `execute` it counts what is due, with it
 * it deletes every row created more than 24 months before `now`. A row with no
 * `created_at` is kept, since its age is unknown.
 */

export const RETENTION_MONTHS = 24;

export const retentionRequestSchema = z.object({ execute: z.boolean().default(false) }).strict();

export type RetentionResult = { cutoff: string; executed: boolean; tables: Record<string, number> };

/** Unix seconds 24 calendar months before `now` (UTC). */
export function retentionCutoff(now: Date) {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCMonth(cutoff.getUTCMonth() - RETENTION_MONTHS);
  return Math.floor(cutoff.getTime() / 1000);
}

const OLD = 'created_at IS NOT NULL AND created_at < ?1';
// A link stays while a submission that survives this run still uses its
// token, so that newer submission keeps its foreign key.
const RETAINED: ReadonlyArray<readonly [table: string, where: string]> = [
  ['intake_submissions', OLD],
  ['intake_links', `${OLD} AND token NOT IN (SELECT token FROM intake_submissions WHERE created_at IS NULL OR created_at >= ?1)`],
  ['client_activity', OLD],
];

export async function applyRetention(options: {
  db: D1Database;
  execute: boolean;
  now?: Date;
  extraTables?: ReadonlyArray<readonly [table: string, where: string]>;
}): Promise<RetentionResult> {
  const cutoff = retentionCutoff(options.now ?? new Date());
  const tables: Record<string, number> = {};
  const seen = new Set(RETAINED.map(([table]) => table));
  const targetTables = options.extraTables?.length
    ? [...RETAINED, ...options.extraTables.filter(([table]) => !seen.has(table))]
    : RETAINED;
  if (!options.execute) {
    const counts = await options.db.batch(targetTables.map(([table, where]) => options.db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`).bind(cutoff)));
    targetTables.forEach(([table], index) => {
      tables[table] = Number((counts[index] as { results?: Array<{ count?: number }> }).results?.[0]?.count ?? 0);
    });
  } else {
    // In order, so submissions go before the links they reference.
    const results = await options.db.batch(targetTables.map(([table, where]) => options.db.prepare(`DELETE FROM ${table} WHERE ${where}`).bind(cutoff)));
    targetTables.forEach(([table], index) => { tables[table] = Number(results[index]?.meta?.changes ?? 0); });
  }
  return { cutoff: new Date(cutoff * 1000).toISOString(), executed: options.execute, tables };
}
