export type SessionJobState = 'queued' | 'preparing' | 'transcribing' | 'drafting' | 'completed' | 'failed' | 'conflict';
export type SessionWorkerStatus = 'healthy' | 'missing' | 'stale' | 'stopping' | 'stopped';

export type SessionProgressJob = {
  state: SessionJobState;
  progress: { completedChunks: number; totalChunks: number | null };
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  processingMs: number;
  attempts: number;
};

export type SessionWorker = { status: SessionWorkerStatus; lastSeenAt: number | null };

export const sessionPhaseLabels: Record<SessionJobState, string> = {
  queued: 'Queued',
  preparing: 'Preparing audio',
  transcribing: 'Transcribing',
  drafting: 'Preparing recap',
  completed: 'Ready for review',
  failed: 'Processing failed',
  conflict: 'Coach edits need review',
};

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function sessionJobDetails(job: SessionProgressJob, now = Date.now()): string[] {
  const details: string[] = [];
  if (job.state === 'queued') details.push(`Queued for ${formatDuration(now - job.queuedAt)}`);
  if (job.state === 'transcribing' && job.progress.totalChunks !== null) {
    const total = Math.max(0, job.progress.totalChunks);
    const complete = Math.min(total, Math.max(0, job.progress.completedChunks));
    details.push(`${complete} of ${total} transcription chunks complete`);
  }
  if (job.processingMs > 0) details.push(`Processing time ${formatDuration(job.processingMs)}`);
  if (job.attempts > 1) details.push(`Attempt ${job.attempts}`);
  return details;
}

export function workerMessage(worker: SessionWorker): string | null {
  const recovery = 'For local use, run npm --prefix tools/coach-os run sessions:dev. In production, check the processor service.';
  switch (worker.status) {
    case 'healthy': return null;
    case 'missing': return `The session processor has not checked in. ${recovery}`;
    case 'stale': return `The session processor stopped checking in. Progress may be paused; check the service before restarting. ${recovery}`;
    case 'stopping': return `The session processor is stopping. Current work may pause until the service starts again. ${recovery}`;
    case 'stopped': return `The session processor is stopped. ${recovery}`;
  }
}

export function queuedJobMessage(worker: SessionWorker | null, statusUnavailable = false): string | null {
  if (statusUnavailable || !worker) return null;
  return worker.status === 'healthy'
    ? 'Processor is online. This recording is queued for its turn.'
    : 'Waiting for a running processor. See processor status above.';
}

export function nextSessionPollDelay(jobs: Array<{ state: string }>, worker: SessionWorker): number {
  const active = jobs.some((job) => ['queued', 'preparing', 'transcribing', 'drafting'].includes(job.state));
  if (active || worker.status === 'stopping') return 3_000;
  if (worker.status !== 'healthy') return 10_000;
  return 30_000;
}
