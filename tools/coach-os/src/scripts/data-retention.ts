import 'dotenv/config';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { libraryServiceHeaders } from '../lib/libraryApi';
import { AGENDA_RETENTION_DAYS, PROMISE_RETENTION_DAYS, pruneSessionAgendas, pruneSessionPromises } from '../lib/sessionRetention';
import { SessionStore } from '../lib/sessionStore';

applyCoachDefaults();

/**
 * data:retention. The daily VM cron runs it with --execute (INSTALL.md,
 * step 9); without it, it only counts. Two parts, each logging one line:
 *
 * - Session Agendas (issue #460), in this machine's sessions.sqlite: deletes
 *   those closed or cancelled more than 180 days ago, and those never closed
 *   whose date and last change are both that far back. Then closeout promises
 *   (issue #465): deletes those still undecided after 180 days, and clears the
 *   transcript or live-note evidence of those decided more than 180 days ago.
 * - Production contact-form, intake and client_activity rows created more
 *   than 24 months ago (issue #384), through the Worker's
 *   `/api/admin/retention`. The 03:00 sync then mirrors the result into
 *   coach.db.
 *
 * A failure in one part does not stop the other; either makes the exit code 1.
 *
 *   npm run data:retention                # count what is due
 *   npm run data:retention -- --execute   # delete it
 */
const execute = process.argv.includes('--execute');

try {
  const dataDir = process.env.COACH_OS_SESSION_DATA_DIR || join(process.cwd(), '.session-data');
  // A machine with no session store has no agendas; opening the store would create one.
  let agendas = 0;
  let promises = { deleted: 0, cleared: 0 };
  if (existsSync(join(dataDir, 'sessions.sqlite'))) {
    const sessions = new SessionStore(dataDir);
    try {
      agendas = pruneSessionAgendas(sessions, execute);
      promises = pruneSessionPromises(sessions, execute);
    } finally { sessions.close(); }
  }
  console.log(`${new Date().toISOString()} ${execute ? 'deleted' : 'due'} session agendas closed or abandoned more than ${AGENDA_RETENTION_DAYS} days ago: ${agendas}`);
  console.log(`${new Date().toISOString()} closeout promises older than ${PROMISE_RETENTION_DAYS} days: ${execute ? 'deleted' : 'due to delete'} ${promises.deleted} undecided, ${execute ? 'cleared' : 'due to clear'} evidence on ${promises.cleared} decided`);
} catch (error) {
  console.error(`${new Date().toISOString()} session agenda and promise retention failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

const apiUrl = process.env.COACH_OS_LIBRARY_API_URL;
if (!apiUrl) throw new Error('COACH_OS_LIBRARY_API_URL is required');

const response = await fetch(new URL('/api/admin/retention', apiUrl), {
  method: 'POST',
  headers: { ...libraryServiceHeaders(), 'Content-Type': 'application/json' },
  body: JSON.stringify({ execute }),
  redirect: 'error',
});
const body = await response.json().catch(() => ({ error: `HTTP ${response.status} with a non-JSON response` })) as { cutoff?: string; tables?: Record<string, number>; error?: string };
if (!response.ok || !body.tables) {
  console.error(`${new Date().toISOString()} retention failed: ${body.error ?? `HTTP ${response.status}`}`);
  process.exit(1);
}
const counts = Object.entries(body.tables).map(([table, count]) => `${table}=${count}`).join(' ');
console.log(`${new Date().toISOString()} ${execute ? 'deleted' : 'due'} rows created before ${body.cutoff}: ${counts}`);
