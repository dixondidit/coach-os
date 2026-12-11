import 'dotenv/config';
import { join } from 'node:path';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { SessionProcessingStore } from '../lib/sessionProcessing';

applyCoachDefaults();
import { RAW_AUDIO_RETENTION_DAYS, sweepSessionAudio } from '../lib/sessionRetention';
import { SessionStore } from '../lib/sessionStore';

/**
 * Daily VM job (issue #385): delete raw session audio 30 days after its recap was first
 * published, keeping transcripts and recaps. Cron runs it from the active release through
 * scripts/coach-os-run-active.sh, with the stable tree as cwd; see INSTALL.md, step 10.
 * Exits 1 if any session was skipped; the next run tries it again.
 */
const dataDir = process.env.COACH_OS_SESSION_DATA_DIR || join(process.cwd(), '.session-data');
const sessions = new SessionStore(dataDir);
const jobs = new SessionProcessingStore(dataDir);
try {
  const result = sweepSessionAudio(sessions, jobs);
  for (const skipped of result.skipped) console.log(`Skipped session ${skipped.id}: ${skipped.reason}`);
  console.log(`${new Date().toISOString()} Session audio sweep (${RAW_AUDIO_RETENTION_DAYS} days after publication): ${result.files} audio files deleted from ${result.sessions} sessions, ${result.skipped.length} skipped.`);
  if (result.skipped.length) process.exitCode = 1;
} finally {
  sessions.close();
  jobs.close();
}
