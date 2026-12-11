import 'dotenv/config';
import { resolve } from 'node:path';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { productionD1 } from '../lib/productionD1';

applyCoachDefaults();
import { latestPublishedRecapsQuery, restorePublishedRecaps, type PublishedRecapRow, type RestoreOutcome } from '../lib/sessionPublicationRestore';
import { SessionStore } from '../lib/sessionStore';

// Rebuild private session records from recaps that production D1 already holds, for
// example after the private session database was lost in a rebuild. Only the published
// client-facing content is recoverable: private notes, dictation, transcripts, and audio
// are never stored in D1. Existing local sessions are never overwritten, and nothing is
// published or changed in production.
const args = process.argv.slice(2);
function option(name: string) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

if (args.includes('--help')) {
  console.log('Usage: npm run sessions:restore-published -- [--email client@example.com] [--dry-run]');
  console.log('Reads the latest published recap of every session from production D1 and recreates missing local sessions.');
  process.exit(0);
}

const email = option('--email');
const dryRun = args.includes('--dry-run');
const dataDir = resolve(process.env.COACH_OS_SESSION_DATA_DIR || '.session-data');
const query = latestPublishedRecapsQuery(email);
const rows = await productionD1.query<PublishedRecapRow>(query.sql, query.params);
console.log(`Found ${rows.length} published recap${rows.length === 1 ? '' : 's'} in production D1${email ? ` for ${email}` : ''}.`);

const labels: Record<RestoreOutcome['status'], string> = { restored: 'restored     ', exists: 'already here ', 'would-restore': 'would restore', error: 'error        ' };
const store = new SessionStore(dataDir);
try {
  const outcomes = restorePublishedRecaps(store, rows, { dryRun });
  for (const outcome of outcomes) {
    console.log(`${labels[outcome.status]}  ${outcome.clientEmail}  ${outcome.date || '?'}  ${outcome.sessionId}  v${outcome.revision}${outcome.detail ? `  ${outcome.detail}` : ''}`);
  }
  const count = (status: RestoreOutcome['status']) => outcomes.filter((outcome) => outcome.status === status).length;
  if (dryRun) console.log(`Dry run: ${count('would-restore')} would be restored, ${count('exists')} already exist, ${count('error')} could not be read.`);
  else console.log(`Restored ${count('restored')} session${count('restored') === 1 ? '' : 's'}; ${count('exists')} already existed; ${count('error')} could not be read.`);
  if (count('restored') > 0) console.log(`Restored sessions carry the published recap and an Approved/Published status. Private notes were not recoverable. Data directory: ${dataDir}`);
  if (count('error') > 0) process.exitCode = 1;
} finally {
  store.close();
}
