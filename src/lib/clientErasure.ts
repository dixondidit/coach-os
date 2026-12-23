import type { D1Database, D1PreparedStatement, R2Bucket } from '@cloudflare/workers-types';
import { cleanReplays } from './clientVideoReplays';
import { z } from 'zod';
import { MediaProviderRequestError } from './cloudflareManagementTransport';

/**
 * Erase one client from production (issue #384). Coach OS's `client:erase`
 * script calls this through `POST /api/admin/clients/erasure`, first without
 * `execute` to list what would go, then with it. The Worker does this part
 * because it holds the Stream and Images tokens and private playback binding.
 *
 * The plan is read fresh on every call, so a repeated erase finds nothing and
 * changes nothing. Provider assets go first: a provider failure stops the run
 * before any row is deleted, so the rows that name those assets survive for
 * the retry. An asset the provider no longer has counts as deleted.
 */

export const clientErasureRequestSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  execute: z.boolean().default(false),
}).strict();

export type ClientErasureStream = { deleteAsset(providerAssetId: string): Promise<void> };
export type ClientErasureImages = { deleteAsset(providerAssetId: string): Promise<void> };

/** Row counts per D1 table, plus the provider assets, for one client. No content. */
export type ClientErasurePlan = {
  email: string;
  tables: Record<string, number>;
  streamVideos: string[];
  images: string[];
};

export type ClientErasureResult = ClientErasurePlan & { executed: boolean };

// The client's conversations and messages, which carry no email of their own.
const CONVERSATIONS = 'SELECT id FROM client_conversations WHERE lower(client_email) = ?1';
const MESSAGES = `SELECT id FROM client_messages WHERE conversation_id IN (${CONVERSATIONS})`;
const VIDEOS = `lower(client_email) = ?1 OR message_id IN (${MESSAGES})`;

/**
 * Every D1 table that holds a client's data, keyed to the client, in a safe
 * delete order (children before the rows they reference). `?1` is the
 * lowercased email. A new per-client table belongs here; the erasure test
 * fails when one holds the email after an erase.
 */
const ERASED_TABLES: ReadonlyArray<readonly [table: string, where: string]> = [
  ['feedback', 'lower(user_email) = ?1'],
  ['intake_submissions', 'lower(email) = ?1'],
  ['session_recap_publications', 'lower(client_email) = ?1'],
  ['session_recap_sessions', 'lower(client_email) = ?1'],
  ['client_exercises', 'lower(client_email) = ?1'],
  ['client_notes', 'lower(client_email) = ?1'],
  ['client_activity', 'lower(client_email) = ?1'],
  ['client_resources', 'lower(client_email) = ?1'],
  ['client_file_notes', `lower(client_email) = ?1 OR message_id IN (${MESSAGES})`],
  ['client_message_videos', VIDEOS],
  ['client_message_images', `lower(client_email) = ?1 OR message_id IN (${MESSAGES})`],
  ['client_messages', `conversation_id IN (${CONVERSATIONS})`],
  ['client_conversations', 'lower(client_email) = ?1'],
  ['coach_client_briefs', 'lower(client_email) = ?1'],
  ['push_subscriptions', 'lower(client_email) = ?1'],
  ['workout_checks', 'lower(client_email) = ?1'],
  ['logged_sets', 'lower(client_email) = ?1'],
  ['client_runs', 'lower(client_email) = ?1'],
  ['session_appointment_requests', 'lower(client_email) = ?1'],
  ['session_appointment_calls', 'lower(client_email) = ?1'],
  ['session_appointments', 'lower(client_email) = ?1'],
  ['live_sessions', 'lower(client_email) = ?1'],
  ['client_reminders', 'lower(client_email) = ?1'],
  ['client_habits', 'lower(client_email) = ?1'],
  ['plan_migration_evidence', 'lower(email) = ?1'],
  ['client_plans', 'lower(email) = ?1'],
  ['clients', 'lower(email) = ?1'],
];

/**
 * An intake link names its prospect. One that another person's submission
 * still uses is kept with the name and email cleared, since the submission
 * needs its token.
 */
const INTAKE_LINKS = 'lower(prospect_email) = ?1';

function resolvedTables(extraTables?: ReadonlyArray<readonly [table: string, where: string]>) {
  if (!extraTables?.length) return ERASED_TABLES;
  const seen = new Set(ERASED_TABLES.map(([table]) => table));
  return [...ERASED_TABLES, ...extraTables.filter(([table]) => !seen.has(table))];
}

export async function planClientErasure(
  db: D1Database,
  email: string,
  options?: { extraTables?: ReadonlyArray<readonly [table: string, where: string]> },
): Promise<ClientErasurePlan> {
  const key = email.trim().toLowerCase();
  const tablesToErase = resolvedTables(options?.extraTables);
  const tables: Record<string, number> = {};
  const counts = await db.batch([
    ...tablesToErase.map(([table, where]) => db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`).bind(key)),
    db.prepare(`SELECT COUNT(*) AS count FROM intake_links WHERE ${INTAKE_LINKS}`).bind(key),
  ]);
  tablesToErase.forEach(([table], index) => { tables[table] = countOf(counts[index]); });
  tables.intake_links = countOf(counts[tablesToErase.length]);
  const replays = await db.prepare(`SELECT COUNT(*) AS count FROM client_video_replays
    WHERE message_id IN (SELECT message_id FROM client_message_videos WHERE ${VIDEOS}) AND state != 'deleted'`)
    .bind(key).first<{ count: number }>();
  if (replays?.count) tables.client_video_replays = replays.count;
  const imageWhere = tablesToErase.find(([table]) => table === 'client_message_images')![1];
  const videos = await db.prepare(`SELECT stream_uid FROM client_message_videos WHERE ${VIDEOS} ORDER BY stream_uid`).bind(key).all<{ stream_uid: string }>();
  const images = await db.prepare(`SELECT image_id FROM client_message_images WHERE ${imageWhere} ORDER BY image_id`).bind(key).all<{ image_id: string }>();
  return {
    email: key,
    tables,
    streamVideos: videos.results.map((row) => row.stream_uid),
    images: images.results.map((row) => row.image_id),
  };
}

function countOf(result: unknown) {
  const rows = (result as { results?: Array<{ count?: number }> }).results;
  return Number(rows?.[0]?.count ?? 0);
}

/** Delete one provider asset; one the provider no longer has is already gone. */
async function deleteProviderAsset(remove: () => Promise<void>) {
  try { await remove(); }
  catch (error) {
    if (error instanceof MediaProviderRequestError && error.status === 404) return;
    throw error;
  }
}

/**
 * Plan, and with `execute` erase: provider assets first, then every row in one
 * D1 batch (one transaction). Returns the plan that was acted on.
 */
export async function eraseClient(options: {
  db: D1Database;
  stream: ClientErasureStream;
  replays?: R2Bucket;
  images: ClientErasureImages;
  email: string;
  execute: boolean;
  extraTables?: ReadonlyArray<readonly [table: string, where: string]>;
}): Promise<ClientErasureResult> {
  const tablesToErase = resolvedTables(options.extraTables);
  const plan = await planClientErasure(options.db, options.email, { extraTables: options.extraTables });
  if (!options.execute) return { ...plan, executed: false };
  if (plan.tables.client_video_replays && !options.replays) throw new Error('Playback storage required for erasure');
  for (const uid of plan.streamVideos) await deleteProviderAsset(() => options.stream.deleteAsset(uid));
  for (const id of plan.images) await deleteProviderAsset(() => options.images.deleteAsset(id));
  if (options.replays) await cleanReplays(options.db, options.replays, Date.now(), { where: VIDEOS, email: plan.email });
  const statements: D1PreparedStatement[] = tablesToErase.map(([table, where]) => options.db.prepare(`DELETE FROM ${table} WHERE ${where}`).bind(plan.email));
  // Keep tombstones until this same transaction drops their source rows.
  statements.unshift(options.db.prepare(`DELETE FROM client_video_replays WHERE state = 'deleted'
    AND message_id IN (SELECT message_id FROM client_message_videos WHERE ${VIDEOS})`).bind(plan.email));
  statements.push(
    options.db.prepare(`DELETE FROM intake_links WHERE ${INTAKE_LINKS} AND token NOT IN (SELECT token FROM intake_submissions)`).bind(plan.email),
    options.db.prepare(`UPDATE intake_links SET prospect_email = NULL, prospect_name = NULL WHERE ${INTAKE_LINKS}`).bind(plan.email),
  );
  await options.db.batch(statements);
  return { ...plan, executed: true };
}
