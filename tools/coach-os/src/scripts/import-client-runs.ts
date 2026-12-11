/**
 * Bulk import outside runs for one client into production D1 through the
 * Worker's service-authenticated `/api/admin/runs` (#570, ADR 0054).
 *
 *   # Dry run first (validates every row and checks duplicates; writes nothing)
 *   npm run client:import-runs -- --email client@example.com --file /tmp/runs-import.json
 *
 *   # Execute (creates new runs, skips existing Garmin IDs idempotently, mirrors locally)
 *   npm run client:import-runs -- --email client@example.com --file /tmp/runs-import.json --execute
 *
 * Accepts canonical JSON rows (`runDate`, `distanceMeters`, `durationSeconds`),
 * human-friendly rows (`miles`, `duration`), or raw Garmin Connect activity JSON.
 * Keep private client JSON files outside the git repository and delete them after import.
 */
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { parseImportPayload, runClientRunsImport } from '../lib/clientRunsImport';
import { libraryServiceHeaders } from '../lib/libraryApi';

applyCoachDefaults();

type Args = { email?: string; file?: string; execute: boolean };

function readArgs(argv: string[]): Args {
  const out: Args = { execute: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--execute') out.execute = true;
    else if (arg === '--email') out.email = argv[++i];
    else if (arg.startsWith('--email=')) out.email = arg.slice('--email='.length);
    else if (arg === '--file') out.file = argv[++i];
    else if (arg.startsWith('--file=')) out.file = arg.slice('--file='.length);
    else throw new Error(`Unknown argument ${arg}`);
  }
  return out;
}

async function main() {
  const args = readArgs(process.argv.slice(2));
  if (!args.email || !args.file) {
    throw new Error('Usage: npm run client:import-runs -- --email client@example.com --file /tmp/runs-import.json [--execute]');
  }
  const email = args.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`Invalid email: ${args.email}`);
  if (!existsSync(args.file)) throw new Error(`File not found: ${args.file}`);

  const apiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  if (!apiUrl) throw new Error('COACH_OS_LIBRARY_API_URL is not set in tools/coach-os/.env.');

  const rawText = readFileSync(args.file, 'utf8');
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Could not parse JSON in ${args.file}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const batch = parseImportPayload(rawJson);
  const mirrorPath = process.env.COACH_OS_DB_PATH ?? join(process.cwd(), 'coach.db');
  const mirrorHelper = existsSync(mirrorPath) ? await import('../lib/clientRunsLoader') : null;

  const result = await runClientRunsImport({
    email,
    batch,
    apiUrl,
    headers: libraryServiceHeaders(),
    execute: args.execute,
    onCreated: (run) => mirrorHelper?.upsertLocalClientRun(run),
  });

  console.log(result.executed ? 'Import complete:' : 'Dry run (pass --execute to write to production):');
  console.log(`  Total rows in file: ${result.totalRows}`);
  console.log(`  Valid rows:         ${result.validRows}${result.dateRange ? ` (${result.dateRange.earliest} to ${result.dateRange.latest}, ${result.totalMiles})` : ''}`);
  console.log(`  Invalid rows:       ${result.invalid.length}`);
  if (result.inFileDuplicates > 0) console.log(`  In-file duplicates: ${result.inFileDuplicates} (skipped)`);
  console.log(`  Already logged:     ${result.alreadyInProduction}`);
  if (!result.executed) {
    console.log(`  Would create:       ${result.toCreate}`);
  } else {
    console.log(`  Created:            ${result.created}`);
    console.log(`  Failed:             ${result.failed.length}`);
  }

  for (const item of result.invalid.slice(0, 15)) {
    console.error(`  [invalid row ${item.index}] ${item.message}`);
  }
  if (result.invalid.length > 15) {
    console.error(`  … and ${result.invalid.length - 15} more invalid row(s).`);
  }
  for (const item of result.failed) {
    console.error(`  [failed row ${item.index}, ${item.runDate}] ${item.error}`);
  }

  if (result.failed.length > 0 || (!result.executed && result.invalid.length > 0 && result.validRows === 0)) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
