import 'dotenv/config';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { ingestFromProduction } from '../lib/productionIngest';
import { readProductionSyncStatus, writeProductionSyncStatus, type ProductionSyncStatus } from '../lib/productionSyncStatus';

applyCoachDefaults();

async function ingest() {
    const current = readProductionSyncStatus();
    if (current?.state === 'running' && current.pid !== process.pid) {
        console.error(`❌ Another sync (pid ${current.pid}) has been running since ${current.startedAt}. Not starting a second one.`);
        process.exitCode = 1;
        return;
    }

    const started: ProductionSyncStatus = {
        state: 'running',
        trigger: process.env.COACH_OS_SYNC_TRIGGER === 'button' ? 'button' : 'command',
        pid: process.pid,
        startedAt: new Date().toISOString(),
        // The mirror stays the last successful pull's until this one commits,
        // so its time rides along while this run is running or if it fails.
        lastSucceededAt: current?.lastSucceededAt ?? null,
    };
    writeProductionSyncStatus(started);
    console.log('🚀 Starting ingestion from Production D1...');

    try {
        // Fetch and validate all of production first, then replace the local mirror
        // in one transaction. A failure at any point keeps the last known good mirror.
        const counts = await ingestFromProduction();
        const finishedAt = new Date().toISOString();
        writeProductionSyncStatus({ ...started, state: 'succeeded', finishedAt, lastSucceededAt: finishedAt, counts });
        console.log('✅ Ingestion complete!');
    } catch (error) {
        console.error('❌ Ingestion failed:', error);
        writeProductionSyncStatus({ ...started, state: 'failed', finishedAt: new Date().toISOString(), error: failureMessage(error) });
        // Fail the process so the nightly cron's `&& pm2 restart` does not run
        // after a failed ingest.
        process.exitCode = 1;
    }
}

/** First line only: a Wrangler failure carries its whole command output. */
function failureMessage(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const firstLine = message.split('\n').find((line) => line.trim() !== '') ?? 'Unknown error';
    return firstLine.length > 300 ? `${firstLine.slice(0, 300)}…` : firstLine;
}

ingest();
