// Build at the final absolute path: Astro embeds that path for static assets.
// Never replace the stable tree's source, dependencies or data.
// After a good activation, <root>/active points at the new release so cron
// jobs (scripts/coach-os-run-active.sh) run the same code as the web app, and
// the session worker, which starts through the same wrapper, is restarted
// onto it once no session job is running.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { chmod, copyFile, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function command(program, args, options = {}) {
  return new Promise((resolve, reject) => {
    // A terminal/SSH process-group signal reaches the supervisor, not an
    // in-flight CLI whose daemon-side operation must settle before rollback.
    // Keep pipes and references: detached here isolates signals, not lifetime.
    const child = spawn(program, args, { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (data) => { stdout += data; });
    child.stderr?.on('data', (data) => { stderr += data; });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve(stdout)
      : reject(new Error(`${program} ${args.join(' ')} failed (${code ?? signal})\n${stdout}\n${stderr}`)));
  });
}
async function exists(file) {
  try { await lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function files(directory, prefix = '') {
  if (!await exists(directory)) return [];
  const result = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const relative = path.join(prefix, item.name);
    if (item.isDirectory()) result.push(...await files(path.join(directory, item.name), relative));
    else if (item.isFile()) result.push(relative);
    else throw new Error(`Unexpected symlink/special file: ${relative}`);
  }
  return result;
}
async function retainAssets(previousEntry, appDir) {
  if (!previousEntry) return;
  const previous = path.resolve(path.dirname(previousEntry), '../client/_astro');
  const next = path.join(appDir, 'dist/client/_astro');
  for (const relative of await files(previous)) {
    const source = path.join(previous, relative);
    const target = path.join(next, relative);
    if (await exists(target)) {
      if (!(await readFile(source)).equals(await readFile(target))) throw new Error(`Asset collision: ${relative}`);
    } else {
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target);
    }
  }
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
async function health(port, asset, child, checkCancelled = () => {}) {
  for (let attempt = 0; attempt < 50; attempt++) {
    checkCancelled();
    if (child && (child.exitCode !== null || child.signalCode !== null)) throw new Error('Staged server exited');
    try {
      // Missing-email requests import lazy routes without querying data/upstream.
      for (const [route, expected] of [['/', 200], ['/api/client-resources', 400], [asset, 200]]) {
        const response = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(1500), redirect: 'manual' });
        await response.arrayBuffer();
        checkCancelled();
        if (response.status !== expected) throw new Error(`Health ${route}: expected ${expected}, received ${response.status}`);
      }
      return;
    } catch (error) {
      if (attempt === 49) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
function priorConfig(current) {
  if (!current) return null;
  const env = current.pm2_env;
  if (!env.pm_exec_path || !env.pm_cwd || !env.env) throw new Error('Cannot safely snapshot existing PM2 web configuration');
  return { apps: [{
    name: 'coach-os', script: env.pm_exec_path, cwd: env.pm_cwd,
    interpreter: env.exec_interpreter || process.execPath,
    interpreter_args: env.node_args || [], exec_mode: 'fork', watch: false,
    autorestart: env.autorestart !== false, max_memory_restart: env.max_memory_restart || '300M',
    env: env.env,
  }] };
}
async function verifyActive(pm2, entry) {
  const web = JSON.parse(await pm2(['jlist'])).find((item) => item.name === 'coach-os');
  if (web?.pm2_env?.pm_exec_path !== entry || web.pm2_env.status !== 'online') throw new Error('PM2 did not activate the intended web entry');
}
async function listenerCheck() {
  const listeners = await command('ss', ['-H', '-ltn', 'sport = :4322']);
  if (!listeners.includes('127.0.0.1:4322') || /(?:^|\s)(?:0\.0\.0\.0|\[::\]|\*):4322(?:\s|$)/m.test(listeners)) throw new Error('Coach OS listener is not loopback-only');
}
// Re-point the active-release link in one rename, so a cron job starting at
// any moment sees either the old release or the new one, never no link.
async function pointActive(link, releaseRoot) {
  const temporary = `${link}.${process.pid}.tmp`;
  await rm(temporary, { force: true });
  await symlink(releaseRoot, temporary);
  try { await rename(temporary, link); } catch (error) { await rm(temporary, { force: true }); throw error; }
}
const WORKER = 'coach-os-session-worker';
const DEFAULT_WORKER_WAIT_SECONDS = 15 * 60;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
// True while a session job holds a live lease, the same test the worker makes
// at start. Restarting then would stop the worker mid-job.
function sessionJobRunning(Database, dataDir) {
  let db;
  try { db = new Database(path.join(dataDir, 'session-jobs.sqlite'), { readonly: true, fileMustExist: true }); }
  catch (error) { if (error.code === 'SQLITE_CANTOPEN') return false; throw error; }
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_jobs'").get()) return false;
    return Boolean(db.prepare(`SELECT 1 FROM session_jobs
      WHERE state IN ('preparing','transcribing','drafting') AND lease_until >= ? LIMIT 1`).get(Date.now()));
  } finally { db.close(); }
}
async function readWorkerHealth(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return undefined; }
}
// After the old worker exits, wait for a new, live worker process whose health file
// names its pid with an advancing lastSeenAt, and whose command line runs this
// release's script. The old process writes the file as it stops, so the first
// readings after a restart still name the old pid.
async function verifyWorker({ pm2, previousPid, appDir, healthFile, checkCancelled, timeoutMs = 60_000 }) {
  const script = await realpath(path.join(appDir, 'src/scripts/process-session-jobs.ts'));
  const deadline = Date.now() + timeoutMs;
  let pid;
  let firstSeenAt;
  while (Date.now() < deadline) {
    checkCancelled();
    const worker = JSON.parse(await pm2(['jlist'])).find((item) => item.name === WORKER);
    const current = worker?.pm2_env?.status === 'online' && worker.pid && isAlive(worker.pid) ? worker.pid : undefined;
    if (pid && current !== pid) throw new Error('The session worker exited after its restart');
    if (!pid && current && current !== previousPid) pid = current;
    const health = pid ? await readWorkerHealth(healthFile) : undefined;
    if (pid && health?.pid === pid && health.status === 'healthy') {
      if (firstSeenAt === undefined) {
        const commandLine = await command('ps', ['-ww', '-o', 'args=', '-p', String(pid)]);
        if (!commandLine.includes(script)) throw new Error(`The session worker is not running ${script}: ${commandLine.trim()}`);
        firstSeenAt = health.lastSeenAt;
      } else if (health.lastSeenAt > firstSeenAt) return pid;
    }
    await sleep(500);
  }
  throw new Error('The session worker did not report an advancing heartbeat from its new process');
}
// Stop the worker without ever force-killing it: SIGINT reaches its pid only,
// so a job it claimed after the idle check finishes, however long it takes,
// and PM2's autorestart starts it again through the wrapper on the release
// `active` then names. `pm2 restart` would SIGKILL it after kill_timeout.
// A worker that is not running is started with `pm2 restart`.
async function cycleWorker(pm2, worker) {
  if (worker.pm2_env?.status === 'online' && worker.pid && isAlive(worker.pid)) await pm2(['sendSignal', 'SIGINT', WORKER]);
  else await pm2(['restart', WORKER]);
}
// True once the signalled process has exited; false if it is still finishing
// a job at the deadline.
async function workerExited(pid, deadline, checkCancelled) {
  while (pid && isAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(250);
    checkCancelled();
  }
  return true;
}
const WORKER_STOP_GRACE_MS = 10_000;
// Restart the session worker onto the release `active` now names. Leaves it
// alone when it does not start through the active wrapper (before the VM
// cutover), and when a job is still running after waitMs. Returns 'pending'
// then, or when the signalled worker is still finishing a job it claimed
// after the idle check; either way its next start picks up the active release.
async function updateWorker({ pm2, activeEntry, appDir, dataDir, Database, waitMs, checkCancelled, beforeRestart }) {
  const worker = JSON.parse(await pm2(['jlist'])).find((item) => item.name === WORKER);
  if (!worker) {
    console.log(`! No ${WORKER} in PM2; nothing to restart.`);
    return 'absent';
  }
  if (worker.pm2_env?.pm_exec_path !== activeEntry) {
    console.log(`! ${WORKER} does not start through ${activeEntry}, so it keeps its own code. Cut it over as docs/coach-os/immutable-web-releases.md describes.`);
    return 'not-active';
  }
  const deadline = Date.now() + waitMs;
  if (sessionJobRunning(Database, dataDir)) console.log(`→ A session job is running; waiting up to ${Math.round(waitMs / 1000)} s for it to finish`);
  while (sessionJobRunning(Database, dataDir)) {
    if (Date.now() >= deadline) {
      console.log(`! Worker restart pending: a session job is still running. The worker moves at its next start; \`pm2 sendSignal SIGINT ${WORKER}\` restarts it as soon as the job ends.`);
      return 'pending';
    }
    await sleep(Math.min(2000, Math.max(deadline - Date.now(), 0)));
    checkCancelled();
  }
  // PM2 may have replaced the process during the wait; act on the current one.
  const current = JSON.parse(await pm2(['jlist'])).find((item) => item.name === WORKER);
  if (!current) throw new Error(`${WORKER} disappeared from PM2 during the deploy`);
  beforeRestart();
  await cycleWorker(pm2, current);
  if (!await workerExited(current.pid, Math.max(deadline, Date.now() + WORKER_STOP_GRACE_MS), checkCancelled)) {
    console.log('! Worker restart pending: the worker is finishing a job it had just claimed. PM2 starts it on this release when it exits.');
    return 'pending';
  }
  const pid = await verifyWorker({ pm2, previousPid: current.pid, appDir, healthFile: path.join(dataDir, 'session-worker-health.json'), checkCancelled });
  console.log(`✓ Session worker restarted on this release (pid ${pid})`);
  return 'restarted';
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 3000);
    timeout.unref();
    child.once('exit', () => clearTimeout(timeout));
  });
}

const RELEASE_NAME = /^\d{17}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_KEEP_RELEASES = 3;
// Delete old release directories after a successful deploy. Never touched: the
// new release, the one the rollback config points at, anything newer than the
// new release (a concurrent staging), and anything that is not a plain
// directory with a release-shaped name. Names sort by creation time.
export async function pruneReleases({ releaseRoot, previousEntry, keep = process.env.COACH_OS_KEEP_RELEASES }) {
  const releasesDir = path.dirname(releaseRoot);
  const current = path.basename(releaseRoot);
  const keepCount = /^\d+$/.test(String(keep)) ? Math.max(Number(keep), 2) : DEFAULT_KEEP_RELEASES;
  const previousName = previousEntry ? path.relative(releasesDir, previousEntry).split(path.sep)[0] : undefined;
  const older = [];
  for (const item of await readdir(releasesDir, { withFileTypes: true })) {
    // Dirent reflects lstat: a symlink never reports isDirectory().
    if (item.isDirectory() && RELEASE_NAME.test(item.name) && item.name < current) older.push(item.name);
  }
  older.sort();
  // keepCount counts the current release. The previous release is never removed
  // (keepCount >= 2 guarantees it fits), so skip it when choosing the oldest.
  const surplus = Math.max(0, older.length - (keepCount - 1));
  const doomed = older.filter((name) => name !== previousName).slice(0, surplus);
  for (const name of doomed) await rm(path.join(releasesDir, name), { recursive: true, force: true });
  console.log(`→ Pruned ${doomed.length} old release(s); kept: ${[...older.filter((name) => !doomed.includes(name)), current].join(', ')}`);
  return doomed;
}

// workerWaitSeconds (COACH_OS_WORKER_WAIT_SECONDS, default 15 minutes) bounds
// how long a running session job may delay the worker restart.
export async function deployRelease({ releaseRoot, runtimeDir, expectedNode, expectedNpm, sha, workerWaitSeconds = process.env.COACH_OS_WORKER_WAIT_SECONDS }) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('A full commit SHA is required');
  releaseRoot = path.resolve(releaseRoot);
  runtimeDir = path.resolve(runtimeDir);
  const appDir = path.join(releaseRoot, 'tools/coach-os');
  if (runtimeDir === appDir || runtimeDir.startsWith(releaseRoot + path.sep)) throw new Error('Mutable runtime directory must be outside the release');
  const lock = path.join(path.dirname(path.dirname(runtimeDir)), '.coach-os-deploy-lock');
  const activeLink = path.join(path.dirname(path.dirname(runtimeDir)), 'active');
  let lockHeld = false;
  let cancelledSignal;
  let recovering = false;
  // Let in-flight PM2 commands settle before recovery. Killing the CLI can race
  // the daemon's delete/start, and repeated signals must not interrupt rollback.
  const signalHandlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => {
    const handler = () => { cancelledSignal ||= signal; };
    process.on(signal, handler);
    return [signal, handler];
  });
  const checkCancelled = () => {
    if (cancelledSignal && !recovering) throw new Error(`Deployment cancelled by ${cancelledSignal}`);
  };
  const run = async (program, args, options) => {
    checkCancelled();
    const result = await command(program, args, options);
    checkCancelled();
    return result;
  };
  let stagedServer;
  let activationStarted = false;
  let previous;
  let rollbackFile;
  let previousActive;
  let activeMoved = false;
  let workerRestarted = false;
  let runtimeEnv;
  const pm2 = (args) => run('pm2', args, { cwd: runtimeDir });
  try {
    await mkdir(lock, { mode: 0o700 });
    lockHeld = true;
    checkCancelled();
    if (process.versions.node !== expectedNode || (await run('npm', ['--version'])).trim() !== expectedNpm) throw new Error('Runtime changed after deployment preflight');
    if (await exists(path.join(releaseRoot, 'release.json'))) throw new Error('Refusing to rebuild an existing release');
    previous = priorConfig(JSON.parse(await pm2(['jlist'])).find((item) => item.name === 'coach-os'));
    rollbackFile = path.join(releaseRoot, 'rollback.config.json');
    await writeFile(rollbackFile, JSON.stringify(previous), { mode: 0o600 });
    await chmod(rollbackFile, 0o600);
    await symlink(path.join(runtimeDir, '.env'), path.join(appDir, '.env'));
    console.log('→ Installing and building isolated release');
    await run('npm', ['ci', '--include=dev'], { cwd: appDir });
    await run(process.execPath, ['-e', "const D = require('better-sqlite3'); const db = new D(':memory:'); db.exec('CREATE TABLE probe (value INTEGER); INSERT INTO probe VALUES (24)'); if (db.prepare('SELECT value FROM probe').get().value !== 24) throw new Error('Native SQLite probe failed'); db.close()"], { cwd: appDir });
    await symlink(path.join(appDir, 'node_modules'), path.join(releaseRoot, 'node_modules'));
    // Shared src/lib modules live outside tools/coach-os; mark the release root
    // as ESM so tsx resolves ESM-only package exports identically to the repo root.
    await writeFile(path.join(releaseRoot, 'package.json'), '{"private":true,"type":"module"}\n', { mode: 0o600 });
    const require = createRequire(path.join(appDir, 'package.json'));
    const defaultsFile = path.join(appDir, 'tenant.defaults.env');
    const defaultsEnv = (await exists(defaultsFile)) ? require('dotenv').parse(await readFile(defaultsFile)) : {};
    const fileEnv = require('dotenv').parse(await readFile(path.join(runtimeDir, '.env')));
    runtimeEnv = {
      ...process.env, ...defaultsEnv, ...fileEnv,
      COACH_OS_DB_PATH: path.resolve(runtimeDir, fileEnv.COACH_OS_DB_PATH || defaultsEnv.COACH_OS_DB_PATH || 'coach.db'),
      COACH_OS_SESSION_DATA_DIR: path.resolve(runtimeDir, fileEnv.COACH_OS_SESSION_DATA_DIR || defaultsEnv.COACH_OS_SESSION_DATA_DIR || '.session-data'),
    };
    const validationDir = path.join(releaseRoot, '.validation');
    await mkdir(validationDir, { mode: 0o700 });
    const port = await freePort();
    const validationEnv = { ...runtimeEnv, HOST: '127.0.0.1', PORT: String(port),
      COACH_OS_DB_PATH: path.join(validationDir, 'coach.db'), COACH_OS_SESSION_DATA_DIR: path.join(validationDir, 'session-data') };
    await run('npm', ['run', 'db:upgrade'], { cwd: appDir, env: validationEnv });
    await run('npm', ['run', 'build'], { cwd: appDir, env: validationEnv });
    const entry = path.join(appDir, 'dist/server/entry.mjs');
    if (!await exists(entry)) throw new Error('Build did not produce a server entry');
    await retainAssets(previous?.apps[0].script, appDir);
    const builtAssets = await files(path.join(appDir, 'dist/client/_astro'));
    const asset = builtAssets.find((item) => item.endsWith('.js'));
    if (!asset) throw new Error('Build did not produce browser JavaScript');
    const assetUrl = '/_astro/' + asset.split(path.sep).map(encodeURIComponent).join('/');
    stagedServer = spawn(process.execPath, [entry], { cwd: runtimeDir, env: validationEnv, stdio: 'ignore' });
    stagedServer.once('error', () => {});
    await health(port, assetUrl, stagedServer, checkCancelled);
    await stop(stagedServer);
    stagedServer = undefined;
    await rm(validationDir, { recursive: true, force: true });
    const requireConfig = createRequire(import.meta.url);
    process.env.COACH_OS_RUNTIME_DIR = runtimeDir;
    process.env.COACH_OS_ENTRY_PATH = entry;
    const config = requireConfig(path.join(appDir, 'ecosystem.config.cjs'));
    const web = config.apps.find((app) => app.name === 'coach-os');
    web.env = { ...web.env, COACH_OS_DB_PATH: runtimeEnv.COACH_OS_DB_PATH, COACH_OS_SESSION_DATA_DIR: runtimeEnv.COACH_OS_SESSION_DATA_DIR };
    const nextFile = path.join(releaseRoot, 'web.config.json');
    await writeFile(nextFile, JSON.stringify({ apps: [web] }), { mode: 0o600 });
    await writeFile(path.join(releaseRoot, 'release.json'), JSON.stringify({ sha, entry, runtimeDir, builtAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    // Only now touch live schema. Checked-in upgrades are transactional/additive.
    await run('npm', ['run', 'db:upgrade'], { cwd: appDir, env: runtimeEnv });
    activationStarted = true;
    if (previous) await pm2(['delete', 'coach-os']);
    await pm2(['start', nextFile, '--only', 'coach-os']);
    await verifyActive(pm2, entry);
    await health(4322, assetUrl, undefined, checkCancelled);
    await listenerCheck();
    checkCancelled();
    await pm2(['save']);
    // From here a failure rolls back the web, the link and the worker together,
    // so the link never names a release the web app is not serving.
    previousActive = await readlink(activeLink).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    await pointActive(activeLink, releaseRoot);
    activeMoved = true;
    const waitSeconds = /^\d+$/.test(String(workerWaitSeconds)) ? Number(workerWaitSeconds) : DEFAULT_WORKER_WAIT_SECONDS;
    const worker = await updateWorker({ pm2, activeEntry: path.join(activeLink, 'scripts/coach-os-run-active.sh'), appDir,
      dataDir: runtimeEnv.COACH_OS_SESSION_DATA_DIR, Database: require('better-sqlite3'), waitMs: waitSeconds * 1000,
      checkCancelled, beforeRestart: () => { workerRestarted = true; } });
    console.log(`✓ Deploy complete: ${releaseRoot}`);
    // Housekeeping only: a failure here must never fail or roll back a live deploy.
    // A pending worker still runs an older release, so keep every release until it moves.
    if (worker === 'pending') console.log('→ Pruning skipped while the worker restart is pending');
    else {
      try { await pruneReleases({ releaseRoot, previousEntry: previous?.apps[0].script }); }
      catch (error) { console.error(`! Release pruning failed (deploy is unaffected): ${error.message}`); }
    }
  } catch (error) {
    recovering = true;
    if (activationStarted) {
      console.error('Activation failed; restoring previous web configuration. Live databases are not restored.');
      try {
        if (activeMoved) {
          if (previousActive) await pointActive(activeLink, previousActive);
          else await rm(activeLink, { force: true });
        }
        const running = JSON.parse(await pm2(['jlist'])).some((item) => item.name === 'coach-os');
        if (running) await pm2(['delete', 'coach-os']);
        if (previous) {
          await pm2(['start', rollbackFile, '--only', 'coach-os']);
          await verifyActive(pm2, previous.apps[0].script);
          const oldAssets = await files(path.resolve(path.dirname(previous.apps[0].script), '../client/_astro'));
          if (!oldAssets.length) throw new Error('Prior release assets are missing');
          await health(Number(previous.apps[0].env.PORT || 4322), '/_astro/' + oldAssets[0].split(path.sep).map(encodeURIComponent).join('/'));
        }
        await pm2(['save']);
        if (workerRestarted) {
          console.error('Restarting the session worker on the previous release.');
          const candidate = JSON.parse(await pm2(['jlist'])).find((item) => item.name === WORKER);
          if (candidate) {
            await cycleWorker(pm2, candidate);
            if (!await workerExited(candidate.pid, Date.now() + WORKER_STOP_GRACE_MS, checkCancelled)) {
              console.error('! The session worker is finishing a job; PM2 starts it on the previous release when it exits.');
            } else if (previousActive) {
              await verifyWorker({ pm2, previousPid: candidate.pid, appDir: path.join(previousActive, 'tools/coach-os'),
                healthFile: path.join(runtimeEnv.COACH_OS_SESSION_DATA_DIR, 'session-worker-health.json'), checkCancelled });
            }
          }
        }
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `Activation and automatic recovery failed. Private rollback config: ${rollbackFile}`);
      }
    }
    throw error;
  } finally {
    try {
      if (stagedServer) await stop(stagedServer);
      if (lockHeld) await rm(lock, { recursive: true, force: true });
    } finally {
      for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [releaseRoot, runtimeDir, expectedNode, expectedNpm, sha] = process.argv.slice(2);
  if (!releaseRoot || !runtimeDir || !expectedNode || !expectedNpm || !sha) throw new Error('Usage: coach-os-release.mjs RELEASE_ROOT RUNTIME_DIR NODE_VERSION NPM_VERSION COMMIT_SHA');
  deployRelease({ releaseRoot, runtimeDir, expectedNode, expectedNpm, sha }).catch((error) => { console.error(error); process.exitCode = 1; });
}
