import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * The last production sync (`sync:pull`), recorded by the sync script itself
 * so every run shows up in Coach OS: the nightly cron, a terminal run, or the
 * Today page button. Lives beside coach.db, outside every mirrored table.
 */
export interface ProductionSyncStatus {
    state: 'running' | 'succeeded' | 'failed';
    /** `button` when Coach OS started it; `command` for the cron or a terminal. */
    trigger: 'button' | 'command';
    pid: number;
    startedAt: string;
    finishedAt?: string;
    error?: string;
    counts?: ProductionSyncCounts;
    /**
     * When the mirror Coach OS serves was last replaced: the finish time of the
     * latest successful sync, carried through later running and failed ones.
     * Null when no success is on record, so say "unknown" rather than guess.
     */
    lastSucceededAt?: string | null;
}

export interface ProductionSyncCounts {
    clients: number;
    exercises: number;
    plans: number;
    feedback: number;
    /** Completion Marks (#312); absent from runs before it existed. */
    workoutChecks?: number;
    /** Logged Sets (#330); absent from runs before it existed. */
    loggedSets?: number;
    /** Logged Runs (#570); absent from runs before it existed. */
    clientRuns?: number;
}

export function productionSyncPaths(dbPath = process.env.COACH_OS_DB_PATH || 'coach.db') {
    const dir = dirname(resolve(dbPath));
    return { status: join(dir, '.production-sync.json'), log: join(dir, '.production-sync.log') };
}

/**
 * The recorded status, or null before the first recorded sync. A `running`
 * record whose process is gone means the sync was killed partway; its
 * transaction never committed, so the previous mirror is still in place.
 *
 * `lastSucceededAt` is always set on the result: null for a record written
 * before the field existed, until the next successful sync records one.
 */
export function readProductionSyncStatus(path = productionSyncPaths().status): ProductionSyncStatus | null {
    let status: ProductionSyncStatus;
    try {
        const recorded: ProductionSyncStatus = JSON.parse(readFileSync(path, 'utf8'));
        status = { ...recorded, lastSucceededAt: recorded.lastSucceededAt ?? null };
    } catch {
        return null;
    }
    if (status.state === 'running' && !processAlive(status.pid)) {
        return { ...status, state: 'failed', error: 'The sync stopped before finishing. Nothing was changed.' };
    }
    return status;
}

export function writeProductionSyncStatus(status: ProductionSyncStatus, path = productionSyncPaths().status) {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(status, null, 2)}\n`);
    renameSync(temporary, path);
}

function processAlive(pid: number) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // EPERM: the process exists but belongs to another user.
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}
