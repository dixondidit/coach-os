import type { D1Database } from '@cloudflare/workers-types';
import {
  clientRunCreateSchema,
  clientRunDeleteSchema,
  clientRunUpdateSchema,
  extractGarminActivityId,
  type ClientRun,
  type ClientRunCreateInput,
  type ClientRunUpdateInput,
  type RunSource,
} from './clientRuns';
import { isLibraryServiceIdentity, type AccessIdentity } from './libraryServiceAuth';
import { isDateKey } from './planWeeks';

/**
 * D1 persistence and service-authenticated admin route handlers for Logged Runs
 * (issue #570, ADR 0054). Every query scopes to lowercased `client_email`.
 */

type ClientRunRow = {
  id: string;
  client_email: string;
  run_date: string;
  distance_meters: number;
  duration_seconds: number;
  avg_hr: number | null;
  max_hr: number | null;
  avg_cadence: number | null;
  title: string | null;
  client_note: string | null;
  source: string;
  source_url: string | null;
  external_id: string | null;
  created_at: number;
  updated_at: number;
};

export class DuplicateRunError extends Error {
  constructor(message = 'A run with that Garmin activity link is already logged for this client.') {
    super(message);
    this.name = 'DuplicateRunError';
  }
}

const isMissingTable = (error: unknown) =>
  /no such table:\s*client_runs\b/i.test(error instanceof Error ? error.message : String(error));

const isUniqueConflict = (error: unknown) =>
  /UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error));

function toClientRun(row: ClientRunRow): ClientRun {
  const source: RunSource = row.source === 'garmin' ? 'garmin' : 'manual';
  return {
    id: String(row.id),
    clientEmail: String(row.client_email).toLowerCase(),
    runDate: String(row.run_date),
    distanceMeters: Number(row.distance_meters),
    durationSeconds: Number(row.duration_seconds),
    avgHr: row.avg_hr === null || row.avg_hr === undefined ? null : Number(row.avg_hr),
    maxHr: row.max_hr === null || row.max_hr === undefined ? null : Number(row.max_hr),
    avgCadence: row.avg_cadence === null || row.avg_cadence === undefined ? null : Number(row.avg_cadence),
    title: row.title ?? null,
    clientNote: row.client_note ?? null,
    source,
    sourceUrl: row.source_url ?? null,
    externalId: row.external_id ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Reads one client's logged runs, newest first, optionally bounded by YYYY-MM-DD dates. */
export async function loadClientRuns(
  db: D1Database,
  email: string,
  options: { from?: string; to?: string } = {},
): Promise<ClientRun[]> {
  const key = email.trim().toLowerCase();
  const clauses = ['lower(client_email) = ?'];
  const params: unknown[] = [key];
  if (options.from) {
    clauses.push('run_date >= ?');
    params.push(options.from);
  }
  if (options.to) {
    clauses.push('run_date <= ?');
    params.push(options.to);
  }
  try {
    const result = await db.prepare(`
      SELECT id, client_email, run_date, distance_meters, duration_seconds, avg_hr, max_hr, avg_cadence,
             title, client_note, source, source_url, external_id, created_at, updated_at
      FROM client_runs
      WHERE ${clauses.join(' AND ')}
      ORDER BY run_date DESC, created_at DESC, id DESC
    `).bind(...params).all<ClientRunRow>();
    return (result.results ?? []).map(toClientRun);
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

async function clientRegistered(db: D1Database, email: string): Promise<boolean> {
  const row = await db.prepare('SELECT 1 AS ok FROM clients WHERE lower(email) = ?').bind(email).first<{ ok: number }>();
  return Boolean(row?.ok);
}

export async function createClientRun(
  db: D1Database,
  email: string,
  input: ClientRunCreateInput,
  options: { now?: number; id?: string } = {},
): Promise<ClientRun | null> {
  const key = email.trim().toLowerCase();
  if (!(await clientRegistered(db, key))) return null;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const id = options.id ?? crypto.randomUUID();
  const externalId = input.externalId ?? extractGarminActivityId(input.sourceUrl);
  try {
    await db.prepare(`
      INSERT INTO client_runs (
        id, client_email, run_date, distance_meters, duration_seconds,
        avg_hr, max_hr, avg_cadence, title, client_note, source, source_url, external_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      id, key, input.runDate, input.distanceMeters, input.durationSeconds,
      input.avgHr, input.maxHr, input.avgCadence, input.title, input.clientNote,
      input.source, input.sourceUrl, externalId, now, now,
    ).run();
  } catch (error) {
    if (isUniqueConflict(error)) throw new DuplicateRunError();
    throw error;
  }
  return {
    id,
    clientEmail: key,
    runDate: input.runDate,
    distanceMeters: input.distanceMeters,
    durationSeconds: input.durationSeconds,
    avgHr: input.avgHr,
    maxHr: input.maxHr,
    avgCadence: input.avgCadence,
    title: input.title,
    clientNote: input.clientNote,
    source: input.source,
    sourceUrl: input.sourceUrl,
    externalId,
    createdAt: now,
    updatedAt: now,
  };
}

export async function updateClientRun(
  db: D1Database,
  email: string,
  input: ClientRunUpdateInput,
  options: { now?: number } = {},
): Promise<ClientRun | null> {
  const key = email.trim().toLowerCase();
  const existing = await db.prepare(`
    SELECT id, client_email, run_date, distance_meters, duration_seconds, avg_hr, max_hr, avg_cadence,
           title, client_note, source, source_url, external_id, created_at, updated_at
    FROM client_runs
    WHERE id = ? AND lower(client_email) = ?
  `).bind(input.id, key).first<ClientRunRow>();
  if (!existing) return null;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const externalId = input.externalId ?? extractGarminActivityId(input.sourceUrl);
  try {
    await db.prepare(`
      UPDATE client_runs
      SET run_date = ?, distance_meters = ?, duration_seconds = ?,
          avg_hr = ?, max_hr = ?, avg_cadence = ?,
          title = ?, client_note = ?, source = ?, source_url = ?, external_id = ?,
          updated_at = ?
      WHERE id = ? AND lower(client_email) = ?
    `).bind(
      input.runDate, input.distanceMeters, input.durationSeconds,
      input.avgHr, input.maxHr, input.avgCadence,
      input.title, input.clientNote, input.source, input.sourceUrl, externalId,
      now, input.id, key,
    ).run();
  } catch (error) {
    if (isUniqueConflict(error)) throw new DuplicateRunError();
    throw error;
  }
  return {
    id: existing.id,
    clientEmail: key,
    runDate: input.runDate,
    distanceMeters: input.distanceMeters,
    durationSeconds: input.durationSeconds,
    avgHr: input.avgHr,
    maxHr: input.maxHr,
    avgCadence: input.avgCadence,
    title: input.title,
    clientNote: input.clientNote,
    source: input.source,
    sourceUrl: input.sourceUrl,
    externalId,
    createdAt: Number(existing.created_at),
    updatedAt: now,
  };
}

export async function deleteClientRun(db: D1Database, email: string, id: string): Promise<boolean> {
  const key = email.trim().toLowerCase();
  const result = await db.prepare('DELETE FROM client_runs WHERE id = ? AND lower(client_email) = ?').bind(id, key).run();
  return Number(result.meta?.changes ?? 0) > 0;
}

const json = (body: unknown, init: ResponseInit = {}) =>
  Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseEmail(url: URL): string | null {
  const email = url.searchParams.get('email')?.trim().toLowerCase() ?? '';
  return email && email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

export type AdminRunsRouteOptions = {
  db: D1Database;
  identity?: AccessIdentity;
  serviceSub?: string;
  url: URL;
  request: Request;
};

export async function adminRunsGet({ db, identity, serviceSub, url }: Omit<AdminRunsRouteOptions, 'request'>): Promise<Response> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = parseEmail(url);
  if (!email) return json({ error: 'Invalid or missing email' }, { status: 400 });
  const from = url.searchParams.get('from') ?? undefined;
  const to = url.searchParams.get('to') ?? undefined;
  if ((from && !isDateKey(from)) || (to && !isDateKey(to)) || (from && to && from > to)) {
    return json({ error: 'Invalid date range' }, { status: 400 });
  }
  if (!(await clientRegistered(db, email))) return json({ error: 'Client is not in the client registry' }, { status: 404 });
  const runs = await loadClientRuns(db, email, { from, to });
  return json({ email, runs });
}

export async function adminRunsPost({ db, identity, serviceSub, url, request }: AdminRunsRouteOptions): Promise<Response> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = parseEmail(url);
  if (!email) return json({ error: 'Invalid or missing email' }, { status: 400 });
  const parsed = clientRunCreateSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message || 'Invalid run payload' }, { status: 400 });
  }
  try {
    const run = await createClientRun(db, email, parsed.data);
    return run ? json({ run }, { status: 201 }) : json({ error: 'Client is not in the client registry' }, { status: 404 });
  } catch (error) {
    if (error instanceof DuplicateRunError) return json({ error: error.message }, { status: 409 });
    throw error;
  }
}

export async function adminRunsPatch({ db, identity, serviceSub, url, request }: AdminRunsRouteOptions): Promise<Response> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = parseEmail(url);
  if (!email) return json({ error: 'Invalid or missing email' }, { status: 400 });
  const parsed = clientRunUpdateSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message || 'Invalid run payload' }, { status: 400 });
  }
  try {
    const run = await updateClientRun(db, email, parsed.data);
    return run ? json({ run }) : json({ error: 'Run not found' }, { status: 404 });
  } catch (error) {
    if (error instanceof DuplicateRunError) return json({ error: error.message }, { status: 409 });
    throw error;
  }
}

export async function adminRunsDelete({ db, identity, serviceSub, url, request }: AdminRunsRouteOptions): Promise<Response> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = parseEmail(url);
  if (!email) return json({ error: 'Invalid or missing email' }, { status: 400 });
  let id = url.searchParams.get('id')?.trim() ?? '';
  if (!id) {
    const parsed = clientRunDeleteSchema.safeParse(await request.json().catch(() => undefined));
    if (parsed.success) id = parsed.data.id;
  }
  if (!id) return json({ error: 'Missing run id' }, { status: 400 });
  const deleted = await deleteClientRun(db, email, id);
  return deleted ? json({ deleted: true, id }) : json({ error: 'Run not found' }, { status: 404 });
}
