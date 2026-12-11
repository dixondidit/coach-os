import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { conditionalPlanPublicationSql, PLAN_PUBLICATION_PRECONDITION, PlanPublicationConflict, planPublicationRejection } from '../../../../src/lib/planPublication';
import { applyCoachDefaults } from './coachDefaults';
import { libraryServiceHeaders } from './libraryApi';
import { mediaPublicationHistorySql, publishPlanWithConservativeMediaHistory } from './planMediaPublication';
import { publishPlanWithWrangler } from './wranglerPlanPublication';

/**
 * Coach OS's one way into production D1 (#505).
 *
 * Every production read and write in Coach OS goes through `productionD1`,
 * which owns the database identity and picks the transport:
 *
 * - Plans (`loadPlan`, `publishPlan`) go to the Worker's `client-plan` and
 *   `save-plan` endpoints when `COACH_OS_LIBRARY_API_URL` is set, as it is on
 *   the VM. Only that path sends the client's 'plan' push notification, which
 *   needs the Worker's VAPID key; the two below publish silently.
 * - Otherwise, and for all other SQL (`query`, `execute`), the D1 REST API when
 *   `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` are set,
 * - else `npx wrangler d1 execute --remote` under Wrangler's own login.
 *
 * Whichever transport carries a plan, `publishPlan` first applies the same
 * `planPublicationRejection` rules the Worker's save-plan does. The production
 * ingest (`sync:pull`) is the one deliberate exception to the order: it reads
 * through Wrangler only (`wranglerCommand`), synchronously, as it always has.
 */

export interface ProductionD1Config {
  databaseName: string;
  databaseId: string;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function findWranglerTomlPath(): string {
  let dir = MODULE_DIR;
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(dir, 'wrangler.toml');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const cwdCandidate = path.resolve(process.cwd(), 'wrangler.toml');
  return existsSync(cwdCandidate) ? cwdCandidate : path.resolve(MODULE_DIR, '../../../../wrangler.toml');
}

function readWranglerD1(tomlPath: string): { databaseName?: string; databaseId?: string } {
  if (!existsSync(tomlPath)) return {};
  const text = readFileSync(tomlPath, 'utf8');
  const section = /\[\[d1_databases\]\]([\s\S]*?)(?=\n\[|\s*$)/.exec(text)?.[1] ?? text;
  const databaseName = /^\s*database_name\s*=\s*["']([^"']+)["']/m.exec(section)?.[1]?.trim();
  const databaseId = /^\s*database_id\s*=\s*["']([^"']+)["']/m.exec(section)?.[1]?.trim();
  return { databaseName, databaseId };
}

/**
 * Resolve production D1 coordinates from `PRODUCTION_D1_DATABASE_NAME` /
 * `PRODUCTION_D1_DATABASE_ID` or the workspace's root `wrangler.toml`.
 */
export function resolveProductionD1Config(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
  tomlPath?: string,
): ProductionD1Config {
  const envName = env.PRODUCTION_D1_DATABASE_NAME?.trim() || '';
  const envId = env.PRODUCTION_D1_DATABASE_ID?.trim() || '';
  if (envName && envId) return { databaseName: envName, databaseId: envId };
  const parsed = readWranglerD1(tomlPath ?? findWranglerTomlPath());
  return {
    databaseName: envName || parsed.databaseName || '',
    databaseId: envId || parsed.databaseId || '',
  };
}

applyCoachDefaults();

/** Production D1, resolved from env or the host `wrangler.toml` when present. */
export const PRODUCTION_D1: ProductionD1Config = resolveProductionD1Config();

export type D1Param = string | number | null;
export type SqlTransport = 'rest' | 'wrangler';
export type PlanTransport = 'worker' | SqlTransport;

/** What the client reaches the outside world through; tests pass stubs. */
export type ProductionD1Io = {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  /** Runs `npx wrangler <args>` and returns stdout; throws with stdout and stderr in the message. */
  wrangler: (args: string[]) => string;
  tomlPath?: string;
};

type D1QueryResponse<T> = {
  success: boolean;
  errors?: { message?: string; text?: string }[];
  result?: { results?: T[]; success?: boolean; error?: string }[];
};

/** A rejected publication or failed request, carrying the HTTP status the route should answer with. */
export class ProductionD1Error extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const UPGRADE_WORKER = 'The production plan API must be upgraded before publishing. Your work is preserved.';

function literal(value: D1Param): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Remote SQL numbers must be finite');
    return String(value);
  }
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Substitutes `?` placeholders in a trusted template with escaped literals, for
 * Wrangler, which cannot bind. Values are never re-scanned. Only the template
 * may contain `?`.
 */
export function renderStatement(sql: string, params: readonly D1Param[]): string {
  const parts = sql.split('?');
  if (parts.length - 1 !== params.length) throw new Error('SQL parameter count mismatch');
  return parts.reduce((rendered, part, index) => rendered + part + (index < params.length ? literal(params[index]) : ''), '');
}

/** Wrangler's `--json` result set, tolerating any banner it prints first. Throws on anything but a successful one. */
function wranglerResults<T>(output: string): T[] {
  const start = output.indexOf('[');
  if (start === -1) throw new Error('Wrangler did not return JSON output');
  const [first] = JSON.parse(output.slice(start)) as Array<{ results?: T[]; success?: boolean; error?: unknown }>;
  if (!first || first.success === false || !Array.isArray(first.results)) {
    throw new Error(`Wrangler returned no result set${first?.error ? `: ${typeof first.error === 'string' ? first.error : JSON.stringify(first.error)}` : ''}`);
  }
  return first.results;
}

async function errorFrom(response: Response, fallback: string) {
  const payload = await response.json().catch(() => ({})) as { error?: string };
  return payload.error || response.statusText || fallback;
}

const defaultIo: ProductionD1Io = {
  env: process.env,
  fetch: (...args) => fetch(...args),
  wrangler(args) {
    try {
      // D1 JSON for all client plans exceeds execFileSync's 1 MiB default buffer.
      return execFileSync('npx', ['wrangler', ...args], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      // Wrangler prints a D1 error (e.g. "no such table") to stdout as JSON;
      // keep it in the message so callers can tell a missing table from an outage.
      const failure = error as Error & { stdout?: string; stderr?: string };
      throw new Error([failure.message, failure.stdout, failure.stderr].filter(Boolean).join('\n'));
    }
  },
};

export function createProductionD1(io: ProductionD1Io = defaultIo) {
  const sqlTransport = (): SqlTransport =>
    io.env.CLOUDFLARE_ACCOUNT_ID && io.env.CLOUDFLARE_API_TOKEN ? 'rest' : 'wrangler';
  const planTransport = (): PlanTransport => io.env.COACH_OS_LIBRARY_API_URL ? 'worker' : sqlTransport();
  const workerUrl = (pathname: string) => new URL(pathname, io.env.COACH_OS_LIBRARY_API_URL);
  const d1Config = () => {
    if (io.env === process.env && !io.tomlPath) applyCoachDefaults();
    return resolveProductionD1Config(io.env, io.tomlPath);
  };

  async function rest<T>(sql: string, params: readonly D1Param[]): Promise<T[]> {
    const { databaseId } = d1Config();
    if (!databaseId) throw new Error('PRODUCTION_D1_DATABASE_ID (or host wrangler.toml d1_databases.database_id) is required for D1 REST requests');
    const response = await io.fetch(
      `https://api.cloudflare.com/client/v4/accounts/${io.env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${databaseId}/query`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${io.env.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, params }),
        redirect: 'error',
      },
    );
    const payload = await response.json().catch(() => ({ success: false })) as D1QueryResponse<T>;
    const apiError = payload.errors?.map((error) => error.message || error.text).filter(Boolean).join('; ');
    const queryError = payload.result?.map((result) => result.error).filter(Boolean).join('; ');
    const failedResult = payload.result?.some((result) => result.success === false);
    if (!response.ok || !payload.success || apiError || queryError || failedResult) {
      throw new Error(apiError || queryError || `D1 request failed with status ${response.status}`);
    }
    return payload.result?.[0]?.results ?? [];
  }

  const wranglerConfigArgs = (): string[] => {
    const candidate = io.tomlPath ?? findWranglerTomlPath();
    return existsSync(candidate) ? ['--config', candidate] : [];
  };

  /** Raw `--json` stdout of one remote statement, passed as an argument (no shell). Statements beyond ~100 KB belong in `wranglerFile`. */
  const wranglerCommand = (statement: string): string => {
    const { databaseName } = d1Config();
    if (!databaseName) throw new Error('PRODUCTION_D1_DATABASE_NAME (or host wrangler.toml d1_databases.database_name) is required for Wrangler D1 commands');
    return io.wrangler(['d1', 'execute', databaseName, '--remote', ...wranglerConfigArgs(), `--command=${statement}`, '--json', '--yes']);
  };

  /**
   * Runs statements as one remote file: no argument-length limit, and no
   * request text on the command line (P2-01). Wrangler imports a file, and D1
   * serves no queries during an import, so reads and the client registry's
   * small writes use commands instead.
   */
  function wranglerFile(statements: readonly string[]): void {
    const { databaseName } = d1Config();
    if (!databaseName) throw new Error('PRODUCTION_D1_DATABASE_NAME (or host wrangler.toml d1_databases.database_name) is required for Wrangler D1 commands');
    const file = path.join(tmpdir(), `coach-os-d1-${randomUUID()}.sql`);
    try {
      writeFileSync(file, statements.join('\n'), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
      io.wrangler(['d1', 'execute', databaseName, '--remote', ...wranglerConfigArgs(), `--file=${file}`, '--json', '--yes']);
    } finally {
      if (existsSync(file)) {
        try { unlinkSync(file); } catch (cleanupError) { console.error('Production D1 temp-file cleanup failed:', cleanupError); }
      }
    }
  }

  /** Rows of one statement, bound by REST or rendered for Wrangler. */
  async function query<T>(sql: string, params: readonly D1Param[] = []): Promise<T[]> {
    if (sqlTransport() === 'rest') return rest<T>(sql, params);
    return wranglerResults<T>(wranglerCommand(renderStatement(sql, params)));
  }

  /**
   * Runs writes in order and rejects on the first failure: bound one by one
   * over REST, or rendered into one private file for Wrangler, so request text
   * never reaches a command line. Over REST a failure leaves the earlier
   * statements applied; a failed Wrangler import rolls the file back.
   */
  async function execute(statements: ReadonlyArray<{ sql: string; params?: readonly D1Param[] }>): Promise<void> {
    if (statements.length === 0) return;
    if (sqlTransport() === 'rest') {
      for (const { sql, params = [] } of statements) await rest(sql, params);
      return;
    }
    wranglerFile(statements.map(({ sql, params = [] }) => `${renderStatement(sql, params)};`));
  }

  /**
   * The client's raw published plan, or null when there is none. A caller that
   * will publish over it passes `forPublication`, which refuses a Worker that
   * cannot compare-and-swap.
   */
  async function loadPlan(email: string, options: { forPublication?: boolean } = {}): Promise<string | null> {
    if (planTransport() === 'worker') {
      const url = workerUrl('/api/admin/client-plan');
      url.searchParams.set('email', email);
      const response = await io.fetch(url, { headers: libraryServiceHeaders(), redirect: 'error' });
      if (!response.ok) throw new ProductionD1Error(await errorFrom(response, 'Client plan request failed'), response.status);
      const payload = await response.json() as { data: string | null; publicationPrecondition?: string };
      if (options.forPublication && payload.publicationPrecondition !== PLAN_PUBLICATION_PRECONDITION) throw new ProductionD1Error(UPGRADE_WORKER, 503);
      return payload.data ?? null;
    }
    const [row] = await query<{ data: string }>('SELECT data FROM client_plans WHERE email = ?', [email]);
    return row?.data ?? null;
  }

  /**
   * Writes `data` over `expectedData` (null for a first plan) only if the
   * stored plan still equals it, after the shared publication rules pass.
   * Throws ProductionD1Error 400 for a refused plan, PlanPublicationConflict
   * when the plan moved, and the Worker's status for a Worker refusal.
   * Returns the transport that carried it.
   */
  async function publishPlan(input: { email: string; data: string; expectedData: string | null }): Promise<PlanTransport> {
    const rejection = planPublicationRejection(input.data, input.expectedData);
    if (rejection) throw new ProductionD1Error(rejection.error, 400);

    const transport = planTransport();
    if (transport === 'worker') {
      const response = await io.fetch(workerUrl('/api/admin/save-plan'), {
        method: 'PUT',
        headers: { ...libraryServiceHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        redirect: 'error',
      });
      if (response.status === 405) throw new ProductionD1Error(UPGRADE_WORKER, 503);
      if (!response.ok) throw new ProductionD1Error(await errorFrom(response, 'Client plan publication failed'), response.status);
    } else if (transport === 'rest') {
      await publishPlanWithConservativeMediaHistory({
        data: input.data,
        recordHistory: async (stableIds) => {
          const sql = mediaPublicationHistorySql(stableIds, () => '?');
          if (sql) await rest(sql, stableIds);
        },
        publishPlan: async () => {
          const rows = await rest(conditionalPlanPublicationSql(), [input.email, input.data, input.expectedData]);
          if (rows.length !== 1) throw new PlanPublicationConflict();
        },
      });
    } else {
      await publishPlanWithWrangler({
        ...input,
        io: {
          executeFile: wranglerFile,
          query: <T>(statement: string) => wranglerResults<T>(wranglerCommand(statement)),
          reportCleanupError: (error) => console.error('Published plan staging cleanup failed:', error),
        },
      });
    }
    return transport;
  }

  return { sqlTransport, planTransport, query, execute, loadPlan, publishPlan, wranglerCommand };
}

export const productionD1 = createProductionD1();
