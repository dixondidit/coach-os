import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type SessionWorkerHealth = {
  status: 'healthy' | 'missing' | 'stale' | 'stopping' | 'stopped';
  lastSeenAt: number | null;
};

export const SESSION_WORKER_HEALTH_FILENAME = 'session-worker-health.json';
export const SESSION_WORKER_HEARTBEAT_INTERVAL_MS = 5_000;
export const SESSION_WORKER_STALE_AFTER_MS = 15_000;

type StoredHealth = {
  status: 'healthy' | 'stopping' | 'stopped';
  lastSeenAt: number;
  startedAt: number;
  pid: number;
};

export async function readSessionWorkerHealth(
  dataDir: string,
  options: { now?: number; staleAfterMs?: number } = {},
): Promise<SessionWorkerHealth> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(dataDir, SESSION_WORKER_HEALTH_FILENAME), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing', lastSeenAt: null };
    return { status: 'stale', lastSeenAt: null };
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) return { status: 'stale', lastSeenAt: null };
  const stored = value as Partial<StoredHealth>;
  const now = options.now ?? Date.now();
  if (!Number.isFinite(stored.lastSeenAt)
    || (stored.lastSeenAt as number) <= 0
    || (stored.lastSeenAt as number) > now
    || !['healthy', 'stopping', 'stopped'].includes(stored.status || '')) {
    return { status: 'stale', lastSeenAt: null };
  }
  const lastSeenAt = stored.lastSeenAt as number;
  if (stored.status === 'stopped') return { status: 'stopped', lastSeenAt };
  const staleAfterMs = options.staleAfterMs ?? SESSION_WORKER_STALE_AFTER_MS;
  if (now - lastSeenAt > staleAfterMs) return { status: 'stale', lastSeenAt };
  return { status: stored.status as 'healthy' | 'stopping', lastSeenAt };
}
