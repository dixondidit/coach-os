import assert from 'node:assert/strict';
import { test } from 'node:test';

// The release health check expects Today to answer within 1.5 s on an empty
// install (no tables at all). Its own file: the db module is a singleton per process.

test('an empty install loads Today quickly with an empty roster and a bare week', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'today-empty-'));
  const saved = { dbPath: process.env.COACH_OS_DB_PATH, sessions: process.env.COACH_OS_SESSION_DATA_DIR, error: console.error };
  const restoreEnv = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  process.env.COACH_OS_DB_PATH = join(directory, 'coach.db');
  process.env.COACH_OS_SESSION_DATA_DIR = join(directory, 'sessions');
  console.error = () => {};
  const { db } = await import('../tools/coach-os/src/db');
  const { loadTodayDashboard } = await import('../tools/coach-os/src/lib/todayDashboardLoader');
  try {
    const started = performance.now();
    const dashboard = await loadTodayDashboard(new Date());
    const elapsed = performance.now() - started;
    assert.deepEqual(dashboard.clients, []);
    assert.equal(dashboard.recordedWorkKnown, false);
    assert.equal(dashboard.week.length, 7);
    assert.ok(elapsed < 1500, `took ${Math.round(elapsed)} ms`);
  } finally {
    console.error = saved.error;
    restoreEnv('COACH_OS_DB_PATH', saved.dbPath);
    restoreEnv('COACH_OS_SESSION_DATA_DIR', saved.sessions);
    db.$client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
