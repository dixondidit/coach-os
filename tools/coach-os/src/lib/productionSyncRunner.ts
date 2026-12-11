import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, openSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { productionSyncPaths, readProductionSyncStatus, type ProductionSyncStatus } from './productionSyncStatus';

/**
 * Starts `sync:pull` from Coach OS (the Today page button).
 *
 * The sync runs as its own process, never inside the web server: each
 * Wrangler read blocks for seconds, and its write transaction must not share
 * the server's database connection with live requests. It runs the same
 * release's script as the server, from the server's working directory, so it
 * finds the same coach.db and .env the nightly cron uses.
 */

/** The sync this server last started. */
let launch: { pid: number; startedAt: string; exited: boolean } | null = null;

export type StartResult =
    | { started: true; status: ProductionSyncStatus | null }
    | { started: false; status: ProductionSyncStatus | null; reason: string };

/**
 * The recorded status, corrected for this server's own launch: running before
 * the script writes its first record, and failed if it exited without one.
 */
export function currentProductionSyncStatus(): ProductionSyncStatus | null {
    const recorded = readProductionSyncStatus();
    if (!launch || recorded?.pid === launch.pid) return recorded;
    // A later run (the cron, a terminal) supersedes a launch that never recorded.
    if (launch.exited && recorded && recorded.startedAt > launch.startedAt) return recorded;
    // The record on disk is an earlier run's; its last success still stands.
    const base = { trigger: 'button' as const, pid: launch.pid, startedAt: launch.startedAt, lastSucceededAt: recorded?.lastSucceededAt ?? null };
    return launch.exited
        ? { ...base, state: 'failed', error: 'The sync exited before it started. See .production-sync.log beside coach.db.' }
        : { ...base, state: 'running' };
}

export function startProductionSync(appDir = coachOsAppDir()): StartResult {
    const status = currentProductionSyncStatus();
    if (status?.state === 'running') {
        return { started: false, status, reason: 'A sync is already running.' };
    }

    // tsx as a loader, not its CLI: the CLI forks a second process, and the
    // status record must carry the pid this server launched.
    const loader = join(appDir, 'node_modules', 'tsx', 'dist', 'loader.mjs');
    const script = join(appDir, 'src', 'scripts', 'ingest.ts');
    if (!existsSync(loader) || !existsSync(script)) {
        return { started: false, status, reason: `Cannot find the sync script under ${appDir}.` };
    }

    // The log is overwritten each run: the status file keeps the outcome, the
    // log keeps the detail of the latest run for when it fails.
    const log = openSync(productionSyncPaths().log, 'w');
    let child: ChildProcess;
    try {
        child = spawn(process.execPath, ['--import', pathToFileURL(loader).href, script], {
            cwd: process.cwd(),
            env: { ...process.env, COACH_OS_SYNC_TRIGGER: 'button' },
            stdio: ['ignore', log, log],
        });
    } finally {
        closeSync(log);
    }
    // An unhandled 'error' event would take the whole server down.
    child.once('error', () => { if (launch && launch.pid === child.pid) launch.exited = true; });
    if (child.pid === undefined) {
        return { started: false, status, reason: 'Could not start the sync process.' };
    }
    const started = { pid: child.pid, startedAt: new Date().toISOString(), exited: false };
    launch = started;
    child.once('exit', () => { started.exited = true; });
    return { started: true, status: currentProductionSyncStatus() };
}

/**
 * The Coach OS source directory this server was built from. In production the
 * server runs `<release>/tools/coach-os/dist/server/entry.mjs` with the VM's
 * stable tree as its working directory; in development both are the same.
 * Under PM2, `argv[1]` is PM2's own container script, which loads the entry
 * named in `pm_exec_path`.
 */
export function coachOsAppDir(argv = process.argv, env = process.env, cwd = process.cwd()) {
    const entry = env.pm_exec_path || argv[1] || '';
    const normalized = entry.replace(/\\/g, '/');
    return normalized.endsWith('/dist/server/entry.mjs') ? resolve(entry, '..', '..', '..') : cwd;
}
