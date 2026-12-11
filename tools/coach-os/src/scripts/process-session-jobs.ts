import 'dotenv/config';
import { join } from 'node:path';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { LiveSessionTranscriptPoller } from '../lib/liveSessionTranscript';
import { SessionProcessingStore } from '../lib/sessionProcessing';
import { OpenAiSessionProcessingProvider, SessionJobProcessor } from '../lib/sessionProcessingWorker';
import { SessionStore } from '../lib/sessionStore';
import { SessionWorkerRuntime } from '../lib/sessionWorkerRuntime';

applyCoachDefaults();

const once = process.argv.includes('--once');
const dataDir = process.env.COACH_OS_SESSION_DATA_DIR || join(process.cwd(), '.session-data');
const provider = new OpenAiSessionProcessingProvider();
const runtime = new SessionWorkerRuntime(dataDir);
const libraryApiUrl = process.env.COACH_OS_LIBRARY_API_URL?.trim();
const pollIntervalMs = 15_000;
let jobs: SessionProcessingStore | undefined;
let sessions: SessionStore | undefined;

let stopping = false;
const requestStop = () => {
  stopping = true;
  void runtime.markStopping().catch(() => {});
};
// Persistent, so a second signal while a job finishes (a deploy rollback, a
// repeated `pm2 sendSignal`) cannot fall through to Node's default and kill it.
process.on('SIGINT', requestStop);
process.on('SIGTERM', requestStop);

try {
  await runtime.start();
  jobs = new SessionProcessingStore(dataDir);
  sessions = new SessionStore(dataDir);
  const processor = new SessionJobProcessor(jobs, sessions, provider);
  const poller = libraryApiUrl ? new LiveSessionTranscriptPoller({ libraryApiUrl, jobs, sessions }) : null;
  let lastPollAt = 0;
  while (!stopping) {
    if (poller && (once || Date.now() - lastPollAt >= pollIntervalMs)) {
      lastPollAt = Date.now();
      try {
        await poller.pollOnce();
      } catch (error) {
        console.error('[live-transcripts] poll failed:', error instanceof Error ? error.message : error);
      }
    }
    const result = await processor.processOne();
    if (once) {
      if (result && (result.state === 'failed' || result.state === 'conflict')) process.exitCode = 1;
      break;
    }
    if (!result) await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  try { await runtime.stop(); } finally {
    jobs?.close();
    sessions?.close();
  }
}
