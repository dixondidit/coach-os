import 'dotenv/config';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { SessionStore } from '../lib/sessionStore';

applyCoachDefaults();
import { validateClientEmail, validateSessionDraft } from '../lib/sessionReview';

// Import prepared review material locally. This command never calls an AI
// provider or publishes content, and never overwrites an existing review.
const args = process.argv.slice(2);
function option(name: string) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const bundlePath = option('--bundle');
const emailInput = option('--email');
if (!bundlePath || !emailInput || args.includes('--help')) {
  console.log('Usage: npm run sessions:import -- --email client@example.com --bundle /private/path/review.json [--audio /private/path/session.m4a]');
  console.log('The JSON bundle is a SessionDraft (see src/lib/sessionReview.ts). Client identity is supplied explicitly.');
  process.exit(args.includes('--help') ? 0 : 1);
}

const email = validateClientEmail(emailInput);
if (statSync(bundlePath).size > 12 * 1024 * 1024) throw new Error('Review bundle exceeds 12 MB.');
const rawBundle = readFileSync(bundlePath, 'utf8');
const draft = validateSessionDraft(JSON.parse(rawBundle));
const audioPath = option('--audio');
if (audioPath && statSync(audioPath).size > 100 * 1024 * 1024) throw new Error('Prepared audio exceeds 100 MB.');
const audio = audioPath ? readFileSync(audioPath) : null;
const dataDir = resolve(process.env.COACH_OS_SESSION_DATA_DIR || '.session-data');
const store = new SessionStore(dataDir);
try {
  const existing = store.list(email).find(session => session.date === draft.date && session.title === draft.title);
  if (existing) {
    console.log(`A review with this client, date, and title already exists (${existing.id}). No edits were overwritten.`);
    console.log(`/builder/${encodeURIComponent(email)}?view=sessions`);
  } else {
    let session = store.create(email, draft);
    const originals = join(dataDir, 'imports');
    mkdirSync(originals, { recursive: true, mode: 0o700 });
    writeFileSync(join(originals, `${session.id}.json`), rawBundle, { flag: 'wx', mode: 0o600 });
    if (audio && audioPath) session = store.attachAudio(email, session.id, 'session', basename(audioPath), audio, session.revision);
    console.log(`Imported private review ${session.id}: ${session.segments.length} transcript segments. No publication occurred.`);
    console.log(`/builder/${encodeURIComponent(email)}?view=sessions`);
  }
} finally {
  store.close();
}
