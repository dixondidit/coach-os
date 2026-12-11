import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { applyCoachDefaults } from '../lib/coachDefaults';
import {
  describeMediaReconciliationSweep,
  sweepMediaReconciliation,
} from '../../../../src/lib/mediaReconciliationSweep';
import { libraryServiceHeaders } from '../lib/libraryApi';

applyCoachDefaults();

const apiUrl = process.env.COACH_OS_LIBRARY_API_URL;
if (!apiUrl) throw new Error('COACH_OS_LIBRARY_API_URL is required');
const endpoint = new URL('/api/admin/media/reconciliations', apiUrl);

// The date keeps the run records readable; the per-run id lets a same-day
// retry after a failure run again instead of replaying the failed record.
const date = new Date().toISOString().slice(0, 10);
const sweep = await sweepMediaReconciliation({
  commandKeyPrefix: `command:daily-media-reconciliation:${date}:${randomUUID()}`,
  trigger: 'daily',
  post: (command) => fetch(endpoint, {
    method: 'POST',
    headers: {
      ...libraryServiceHeaders(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
    redirect: 'error',
  }),
  onPage: (run, progress) => console.log(
    `Page ${progress.pages}: ${run.inspectedAssets} assets, ${run.status}${run.failedItems ? ` (${run.failedItems} failed)` : ''}`,
  ),
});

const summary = describeMediaReconciliationSweep(sweep);
if (sweep.outcome === 'succeeded') {
  console.log(summary);
} else {
  // Non-zero so cron reports it: a partial or stopped sweep is not a success.
  console.error(summary);
  process.exitCode = 1;
}
