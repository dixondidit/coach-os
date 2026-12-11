#!/usr/bin/env node
import 'dotenv/config';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { SessionInbox } from '../lib/sessionInbox';

applyCoachDefaults();

function usage(): string { return `Usage: tsx scripts/watch-session-inbox.ts (--once | --watch | --requeue FOLDER) [options]\n\nModes:\n  --once                    Scan the inbox once\n  --watch                   Scan continuously\n  --requeue FOLDER          Clear the refused receipt of one inbox folder (a recording sent\n                            while recording was Off), so the next scan uploads it\n\nOptions:\n  --inbox PATH              Watched Session Inbox directory\n  --endpoint URL            Coach OS /api/session-jobs URL\n  --state PATH               Receipt file outside the inbox\n  --token TOKEN              Bearer ingest token\n  --stability-ms MS          Copy stability interval (default 5000)\n  --poll-ms MS               Watch scan interval (default 15000)\n  --job-poll-ms MS           Processing status poll interval (default 2000)\n  --max-attempts N           Request retry limit (default 4)\n  --max-bytes N              Per-file limit (default 134217728)\n  --allow-insecure-private-host  Permit HTTP for an explicit private/overlay host endpoint\n  --help\n\nEnvironment: SESSION_INBOX_PATH, COACH_OS_SESSION_JOBS_URL, SESSION_INBOX_STATE_PATH,\nCOACH_OS_SESSION_INGEST_TOKEN, COACH_OS_PRIVATE_HOST_SUFFIXES, SESSION_INBOX_STABILITY_MS,\nSESSION_INBOX_POLL_MS, SESSION_JOB_POLL_MS, SESSION_INBOX_MAX_ATTEMPTS, SESSION_INBOX_MAX_BYTES.`; }

const args = process.argv.slice(2); const values = new Map<string, string>();
let mode: 'once' | 'watch' | undefined; let allowInsecureRemote = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--help') { console.log(usage()); process.exit(0); }
  if (arg === '--once' || arg === '--watch') { if (mode) throw new Error('Choose exactly one of --once or --watch'); mode = arg === '--once' ? 'once' : 'watch'; continue; }
  if (arg === '--allow-insecure-private-host') { allowInsecureRemote = true; continue; }
  if (!arg.startsWith('--') || !args[i + 1]) throw new Error(`Unknown or incomplete option: ${arg}`);
  values.set(arg, args[++i]);
}
const requeue = values.get('--requeue');
if (requeue && mode) throw new Error('Choose exactly one of --once, --watch or --requeue');
if (!mode && !requeue) throw new Error(`Choose --once, --watch or --requeue\n\n${usage()}`);
const number = (flag: string, env: string, fallback: number) => {
  const value = Number(values.get(flag) ?? process.env[env] ?? fallback);
  if (!Number.isFinite(value)) throw new Error(`${flag} must be a finite number`);
  return value;
};
const inboxPath = values.get('--inbox') ?? process.env.SESSION_INBOX_PATH;
const endpoint = values.get('--endpoint') ?? process.env.COACH_OS_SESSION_JOBS_URL;
if (!inboxPath || !endpoint) throw new Error('--inbox and --endpoint are required (or set their environment variables)');
const stabilityMs = number('--stability-ms', 'SESSION_INBOX_STABILITY_MS', 5_000);
if (stabilityMs < 5_000) throw new Error('--stability-ms must be at least 5000');
const runner = new SessionInbox({
  inboxPath, endpoint, statePath: values.get('--state') ?? process.env.SESSION_INBOX_STATE_PATH,
  token: values.get('--token') ?? process.env.COACH_OS_SESSION_INGEST_TOKEN,
  stabilityMs, pollMs: number('--poll-ms', 'SESSION_INBOX_POLL_MS', 15_000),
  jobPollMs: number('--job-poll-ms', 'SESSION_JOB_POLL_MS', 2_000), maxAttempts: number('--max-attempts', 'SESSION_INBOX_MAX_ATTEMPTS', 4), allowInsecureRemote,
  maxFileBytes: number('--max-bytes', 'SESSION_INBOX_MAX_BYTES', 128 * 1024 * 1024),
});
if (requeue) {
  const cleared = await runner.requeue(requeue);
  console.log(cleared ? `Re-queued ${requeue}: the next scan uploads it.` : `No refused recording found for ${requeue}.`);
  if (!cleared) process.exitCode = 1;
} else if (mode === 'once') { const result = await runner.scanOnce(); console.log(`Session inbox scan: ${result.processed} processed, ${result.skipped} unchanged, ${result.failed} failed.`); if (result.failed) process.exitCode = 1; }
else { console.log(`Watching ${inboxPath}. Receipts: ${runner.statePath}`); await runner.watch(); }
