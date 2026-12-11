import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SESSION_WORKER_HEALTH_FILENAME,
  SESSION_WORKER_HEARTBEAT_INTERVAL_MS,
} from './sessionWorkerHealth';

const RUNTIME_DATABASE = 'session-worker-runtime.sqlite';

type WorkerState = 'healthy' | 'stopping' | 'stopped';
type Owner = { pid: number; startedAt: number; token: string };

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function hasActiveLegacyLease(dataDir: string, now = Date.now()): boolean {
  const path = join(dataDir, 'session-jobs.sqlite');
  let database: Database.Database | undefined;
  try {
    database = new Database(path, { readonly: true, fileMustExist: true });
    const table = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_jobs'").get();
    if (!table) return false;
    return Boolean(database.prepare(`SELECT 1 FROM session_jobs
      WHERE state IN ('preparing','transcribing','drafting') AND lease_until >= ? LIMIT 1`).get(now));
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_CANTOPEN') return false;
    throw error;
  } finally {
    database?.close();
  }
}

export class SessionWorkerRuntime {
  private readonly healthPath: string;
  private readonly owner: Owner;
  private heartbeat: NodeJS.Timeout | undefined;
  private healthWrite = Promise.resolve();
  private state: WorkerState = 'healthy';
  private acquired = false;

  constructor(
    private readonly dataDir: string,
    private readonly options: { heartbeatIntervalMs?: number } = {},
  ) {
    this.healthPath = join(dataDir, SESSION_WORKER_HEALTH_FILENAME);
    this.owner = { pid: process.pid, startedAt: Date.now(), token: randomUUID() };
  }

  async start(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    if (hasActiveLegacyLease(this.dataDir)) {
      throw new Error('A session job has an active lease; wait for the existing worker to finish or its lease to expire.');
    }

    const runtimeDatabase = new Database(join(this.dataDir, RUNTIME_DATABASE));
    try {
      runtimeDatabase.exec(`CREATE TABLE IF NOT EXISTS session_worker_owner (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        pid INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        token TEXT NOT NULL
      )`);
      const acquireOwnership = runtimeDatabase.transaction(() => {
        const existing = runtimeDatabase.prepare('SELECT pid, started_at, token FROM session_worker_owner WHERE singleton = 1')
          .get() as { pid: number; started_at: number; token: string } | undefined;
        if (existing && isProcessAlive(existing.pid)) throw new Error('Another session worker owns this data directory.');
        runtimeDatabase.prepare(`INSERT INTO session_worker_owner (singleton, pid, started_at, token)
          VALUES (1, ?, ?, ?)
          ON CONFLICT(singleton) DO UPDATE SET pid = excluded.pid, started_at = excluded.started_at, token = excluded.token`)
          .run(this.owner.pid, this.owner.startedAt, this.owner.token);
      });
      acquireOwnership.immediate();
      this.acquired = true;
      if (hasActiveLegacyLease(this.dataDir)) {
        this.releaseOwnership(runtimeDatabase);
        this.acquired = false;
        throw new Error('A session job has an active lease; wait for the existing worker to finish or its lease to expire.');
      }
      await this.queueHealth('healthy');
      this.heartbeat = setInterval(
        () => void this.queueHealth().catch(() => {}),
        this.options.heartbeatIntervalMs ?? SESSION_WORKER_HEARTBEAT_INTERVAL_MS,
      );
      this.heartbeat.unref();
    } catch (error) {
      if (this.acquired) {
        this.releaseOwnership(runtimeDatabase);
        this.acquired = false;
      }
      throw error;
    } finally {
      runtimeDatabase.close();
    }
  }

  async markStopping(): Promise<void> {
    if (this.acquired) await this.queueHealth('stopping');
  }

  async stop(): Promise<void> {
    if (!this.acquired) return;
    if (this.heartbeat) clearInterval(this.heartbeat);
    const runtimeDatabase = new Database(join(this.dataDir, RUNTIME_DATABASE));
    try {
      await this.queueHealth('stopped');
    } finally {
      try { this.releaseOwnership(runtimeDatabase); } finally { runtimeDatabase.close(); }
      this.acquired = false;
    }
  }

  private releaseOwnership(database: Database.Database): void {
    database.prepare('DELETE FROM session_worker_owner WHERE singleton = 1 AND token = ?').run(this.owner.token);
  }

  private queueHealth(state?: WorkerState): Promise<void> {
    if (state) this.state = state;
    this.healthWrite = this.healthWrite.catch(() => {}).then(() => this.writeHealth());
    return this.healthWrite;
  }

  private async writeHealth(): Promise<void> {
    const value = { status: this.state, lastSeenAt: Date.now(), startedAt: this.owner.startedAt, pid: this.owner.pid };
    const temporary = `${this.healthPath}.${this.owner.token}.tmp`;
    const handle = await open(temporary, 'w', 0o600);
    try { await handle.writeFile(JSON.stringify(value)); } finally { await handle.close(); }
    await rename(temporary, this.healthPath);
  }
}
