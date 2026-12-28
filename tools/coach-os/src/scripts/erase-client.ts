import 'dotenv/config';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { appendErasureAudit, eraseLocalClient, erasureAuditRecord, erasureEmail, type ErasureItem, type ProductionErasure } from '../lib/clientErasure';
import { resolveClientFilesDir, resolveFollowUpsDir } from '../lib/clientFilesPaths';
import { resolveSessionDataDir } from '../lib/clientVideoArchive';
import { libraryServiceHeaders } from '../lib/libraryApi';
import { coachDisplayName } from '../lib/coachConfig';

applyCoachDefaults();

/**
 * client:erase (issue #384). Removes one client everywhere Coach OS can reach:
 * production D1 rows, their Stream videos and Images (coach replies included)
 * through the Worker, then this machine's coach.db, session recordings and
 * transcripts, session job files, video archive, client file, workshop notes
 * and follow-ups entries. Run it on the Coach OS VM, from the stable tree.
 *
 *   npm run client:erase -- <email>                       # dry run: list only
 *   npm run client:erase -- <email> --execute [--by name] # erase, then audit
 *
 * A real run appends one line to <session data dir>/erasure-audit.jsonl: who,
 * when, a SHA-256 of the email, and what was removed as counts, never content.
 * Running it again finds nothing and removes nothing.
 */
let execute = false;
let by = userInfo().username;
let rawEmail = '';
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--execute') execute = true;
  else if (args[index] === '--by') by = args[++index] ?? '';
  else if (args[index].startsWith('--')) throw new Error(`Unknown option ${args[index]}`);
  else rawEmail = args[index];
}
const email = erasureEmail(rawEmail);
const apiUrl = process.env.COACH_OS_LIBRARY_API_URL;
if (!apiUrl) throw new Error('COACH_OS_LIBRARY_API_URL is required');
if (!by) throw new Error('--by needs a name');

const locations = {
  coachDbPath: resolve(process.env.COACH_OS_DB_PATH || 'coach.db'),
  sessionDataDir: resolveSessionDataDir(),
  clientFilesDir: resolveClientFilesDir(),
  followUpsDir: resolveFollowUpsDir(),
};

async function production(run: boolean): Promise<ProductionErasure> {
  const response = await fetch(new URL('/api/admin/clients/erasure', apiUrl), {
    method: 'POST',
    headers: { ...libraryServiceHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, execute: run }),
    redirect: 'error',
  });
  const body = await response.json().catch(() => ({ error: `HTTP ${response.status} with a non-JSON response` })) as ProductionErasure & { error?: string };
  if (!response.ok) throw new Error(`Production erase: ${body.error ?? `HTTP ${response.status}`}`);
  return body;
}

function print(heading: string, items: ErasureItem[]) {
  console.log(heading);
  if (!items.length) console.log('  nothing');
  for (const item of items) console.log(`  ${item.place}: ${item.count}`);
}

console.log(`${execute ? 'Erasing' : 'Dry run for'} ${email}`);
let remote: ProductionErasure | null = null;
let local: ErasureItem[] = [];
let step: 'production' | 'this machine' = 'production';
try {
  remote = await production(execute);
  print('Production (D1 rows, Cloudflare Stream videos, Cloudflare Images):', [
    ...Object.entries(remote.tables).filter(([, count]) => count > 0).map(([table, count]) => ({ place: `D1 ${table}`, count })),
    ...(remote.streamVideos.length ? [{ place: 'Stream videos', count: remote.streamVideos.length }] : []),
    ...(remote.images.length ? [{ place: 'Images', count: remote.images.length }] : []),
  ]);
  step = 'this machine';
  local = eraseLocalClient({ ...locations, email, execute });
  print(`This machine (${locations.sessionDataDir}, ${locations.coachDbPath}):`, local);
} catch (error) {
  if (execute) console.log(`Audit: ${appendErasureAudit(locations.sessionDataDir, erasureAuditRecord({ email, by, production: remote, local, failedAt: step }))}`);
  throw error;
}

console.log([
  'Not reached by this command:',
  `  - copies of the client file pulled to a Mac (client:files pull): delete ${email}.md and ${email}.workshop.md there`,
  '  - client videos copied elsewhere (client:videos --save-to), and contact sheets and frames (client:videos --out): delete them there',
  '  - Todoist tasks, sent emails and ' + `${coachDisplayName()}'s calendar`,
  '  - offsite backup snapshots (restic to R2), which age out under their own retention',
].join('\n'));
if (execute) console.log(`Audit: ${appendErasureAudit(locations.sessionDataDir, erasureAuditRecord({ email, by, production: remote, local }))}`);
else console.log('Dry run: nothing was removed. Re-run with --execute to erase.');
