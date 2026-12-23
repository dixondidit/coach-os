import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { SessionProcessingStore } from '../tools/coach-os/src/lib/sessionProcessing';
import { readSessionWorkerHealth } from '../tools/coach-os/src/lib/sessionWorkerHealth';
import { SessionWorkerRuntime } from '../tools/coach-os/src/lib/sessionWorkerRuntime';
import { superviseSessionProcesses } from '../tools/coach-os/src/scripts/start-session-runtime';

const require = createRequire(import.meta.url);
const Database = require('../tools/coach-os/node_modules/better-sqlite3');

const directories: string[] = [];
async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'legacybrand-session-worker-'));
  directories.push(directory);
  return directory;
}
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function waitForChild(child: ReturnType<typeof spawn>, timeoutMs = 5_000) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Child ${child.pid || 'unknown'} did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      resolveExit({ code, signal });
    });
  });
}
test.after(async () => Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true }))));

test('heartbeat remains fresh independently and records graceful shutdown states', async () => {
  const directory = await temporaryDirectory();
  const runtime = new SessionWorkerRuntime(directory, { heartbeatIntervalMs: 20 });
  await runtime.start();
  const first = JSON.parse(await readFile(join(directory, 'session-worker-health.json'), 'utf8')) as { lastSeenAt: number };
  // Under CI load a timer can fire before the next heartbeat write has finished.
  const deadline = Date.now() + 2_000;
  let second;
  do {
    await new Promise((resolve) => setTimeout(resolve, 20));
    second = await readSessionWorkerHealth(directory, { staleAfterMs: 100 });
  } while (Date.now() < deadline && (second.status !== 'healthy' || (second.lastSeenAt || 0) <= first.lastSeenAt));
  assert.equal(second.status, 'healthy');
  assert.ok((second.lastSeenAt || 0) > first.lastSeenAt);

  await runtime.markStopping();
  assert.equal((await readSessionWorkerHealth(directory)).status, 'stopping');
  await runtime.stop();
  assert.equal((await readSessionWorkerHealth(directory)).status, 'stopped');
});

test('the tsx session processor starts, advances its heartbeat, and releases ownership on SIGTERM', async () => {
  const directory = await temporaryDirectory();
  const coachDir = resolve('tools/coach-os');
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/scripts/process-session-jobs.ts'], {
    cwd: coachDir,
    env: { ...process.env, COACH_OS_SESSION_DATA_DIR: directory, OPENAI_API_KEY: 'synthetic-test-key' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  const until = Date.now() + 20_000;
  const heartbeat = async () => {
    while (Date.now() < until) {
      const health = await readSessionWorkerHealth(directory);
      if (health.status === 'healthy') return health.lastSeenAt!;
      if (child.exitCode !== null) throw new Error(`Session processor exited early: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Session processor did not become healthy: ${stderr}`);
  };
  try {
    const first = await heartbeat();
    let advanced = false;
    while (Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const health = await readSessionWorkerHealth(directory);
      if ((health.lastSeenAt || 0) > first) { advanced = true; break; }
    }
    assert.ok(advanced, 'processor heartbeat advances');
    child.kill('SIGTERM');
    assert.deepEqual(await waitForChild(child), { code: 0, signal: null });
    assert.equal((await readSessionWorkerHealth(directory)).status, 'stopped');
    const database = new Database(join(directory, 'session-worker-runtime.sqlite'), { readonly: true });
    try { assert.equal(database.prepare('SELECT count(*) AS n FROM session_worker_owner').get().n, 0); }
    finally { database.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await waitForChild(child).catch(() => {});
    }
  }
});

test('health reader handles absent, corrupt, and expired heartbeat files', async () => {
  const directory = await temporaryDirectory();
  assert.deepEqual(await readSessionWorkerHealth(directory), { status: 'missing', lastSeenAt: null });
  await writeFile(join(directory, 'session-worker-health.json'), '{');
  assert.deepEqual(await readSessionWorkerHealth(directory), { status: 'stale', lastSeenAt: null });
  await writeFile(join(directory, 'session-worker-health.json'), JSON.stringify({ status: 'healthy', lastSeenAt: 10, startedAt: 1, pid: 1 }));
  assert.deepEqual(await readSessionWorkerHealth(directory, { now: 100, staleAfterMs: 20 }), { status: 'stale', lastSeenAt: 10 });
  await writeFile(join(directory, 'session-worker-health.json'), JSON.stringify({ status: 'healthy', lastSeenAt: null }));
  assert.deepEqual(await readSessionWorkerHealth(directory, { now: 100 }), { status: 'stale', lastSeenAt: null });
  await writeFile(join(directory, 'session-worker-health.json'), JSON.stringify({ status: 'healthy', lastSeenAt: 101 }));
  assert.deepEqual(await readSessionWorkerHealth(directory, { now: 100 }), { status: 'stale', lastSeenAt: null });
});

test('simultaneous processes elect exactly one worker owner', async () => {
  const directory = await temporaryDirectory();
  const runtimeUrl = pathToFileURL(resolve('tools/coach-os/src/lib/sessionWorkerRuntime.ts')).href;
  const contender = `
    const { SessionWorkerRuntime } = await import(${JSON.stringify(runtimeUrl)});
    const runtime = new SessionWorkerRuntime(process.env.TEST_DATA_DIR);
    try {
      await runtime.start();
      await new Promise(resolve => setTimeout(resolve, 300));
      await runtime.stop();
      process.exit(0);
    } catch { process.exit(2); }
  `;
  const children = [0, 1].map(() => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', contender], {
    env: { ...process.env, TEST_DATA_DIR: directory },
    stdio: 'ignore',
  }));
  const exits = await Promise.all(children.map((child) => waitForChild(child)));
  assert.deepEqual(exits.map(({ code }) => code).sort(), [0, 2]);
  assert.ok(children.every((child) => !child.pid || !processAlive(child.pid)));
});

test('exclusive ownership rejects a duplicate and cautiously recovers a dead owner', async () => {
  const directory = await temporaryDirectory();
  const first = new SessionWorkerRuntime(directory);
  await first.start();
  await assert.rejects(() => new SessionWorkerRuntime(directory).start(), /another session worker/i);
  await first.stop();

  const database = new Database(join(directory, 'session-worker-runtime.sqlite'));
  database.prepare('INSERT INTO session_worker_owner (singleton, pid, started_at, token) VALUES (1, ?, 1, ?)')
    .run(2_000_000_000, 'dead-owner');
  database.close();
  const recovered = new SessionWorkerRuntime(directory);
  await recovered.start();
  assert.equal((await readSessionWorkerHealth(directory)).status, 'healthy');
  await recovered.stop();
});

test('startup refuses an active legacy job lease without changing the job', async () => {
  const directory = await temporaryDirectory();
  const jobs = new SessionProcessingStore(directory);
  try {
    jobs.enqueue({ clientEmail: 'client@example.com', sessionId: crypto.randomUUID(), kind: 'session', filename: 'synthetic.m4a', mimeType: 'audio/mp4', bytes: Buffer.from('synthetic audio'), idempotencyKey: 'legacy-lease', expectedRevision: 1 });
    const leased = jobs.claim()!;
    await assert.rejects(() => new SessionWorkerRuntime(directory).start(), /active lease/i);
    assert.equal(jobs.getById('client@example.com', leased.id)?.attempts, leased.attempts);
    assert.equal((await readSessionWorkerHealth(directory)).status, 'missing');
  } finally {
    jobs.close();
  }
});

test('combined supervisor stops its sibling when either child exits', async () => {
  const directory = await temporaryDirectory();
  const webPid = join(directory, 'web.pid');
  const workerPid = join(directory, 'worker.pid');
  const web = `require('node:fs').writeFileSync(${JSON.stringify(webPid)},String(process.pid));setTimeout(()=>process.exit(0),50)`;
  const drainingWorker = `
    require('node:fs').writeFileSync(${JSON.stringify(workerPid)},String(process.pid));
    process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),150));
    setInterval(()=>{},1000);
  `;
  const startedAt = Date.now();
  const code = await superviseSessionProcesses([
    { name: 'web', command: process.execPath, args: ['-e', web] },
    { name: 'worker', command: process.execPath, args: ['-e', drainingWorker] },
  ]);
  assert.equal(code, 1);
  assert.ok(Date.now() - startedAt >= 140, 'supervisor waits for the worker to drain before returning');
  const pids = await Promise.all([webPid, workerPid].map(async (path) => Number(await readFile(path, 'utf8'))));
  assert.ok(pids.every((pid) => !processAlive(pid)), 'both supervised child processes exited');
});
