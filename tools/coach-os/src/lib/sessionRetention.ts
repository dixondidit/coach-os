import type { SessionProcessingStore } from './sessionProcessing';
import type { SessionStore } from './sessionStore';

/** Raw session audio is kept this many days after its recap is first published (issue #385). */
export const RAW_AUDIO_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AudioSweepResult = { sessions: number; files: number; skipped: Array<{ id: string; reason: string }> };

/**
 * The daily retention sweep (`npm run sessions:sweep-audio`, see INSTALL.md). Deletes every
 * copy of a session's raw audio (the attached session recording and private dictation, the
 * job's copy of the upload, and its prepared chunks) once 30 days have passed since the recap
 * was first published. Transcripts, notes, recaps and publication rows are kept. A session
 * with a job still running or an upload in progress is skipped until the next run. It also
 * removes the recording copies of any completed job, which jobs that finished before this
 * existed still hold.
 */
export function sweepSessionAudio(sessions: SessionStore, jobs: SessionProcessingStore, now = Date.now()): AudioSweepResult {
  jobs.deleteCompletedJobMedia();
  const result: AudioSweepResult = { sessions: 0, files: 0, skipped: [] };
  for (const session of sessions.sessionsWithAudioPublishedBefore(now - RAW_AUDIO_RETENTION_DAYS * DAY_MS)) {
    try {
      result.files += jobs.deleteSessionRecording(session.clientEmail, session.id, { transcripts: false },
        () => sessions.deleteAudio(session.clientEmail, session.id));
      result.sessions += 1;
    } catch (error) {
      result.skipped.push({ id: session.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/** A Session Agenda is kept this many days after it is closed or cancelled, or after its date and last change if it was never closed (issue #460). */
export const AGENDA_RETENTION_DAYS = 180;

/**
 * The agenda half of the daily retention job (`npm run data:retention`, see INSTALL.md).
 * Counts the agendas past retention, with their bullets and live note, and deletes them
 * with `execute`. Recording sessions they were linked to are untouched.
 */
export function pruneSessionAgendas(sessions: SessionStore, execute: boolean, now = Date.now()): number {
  return sessions.agendas.prune(now - AGENDA_RETENTION_DAYS * DAY_MS, execute);
}

/** Closeout promises (issue #465): an undecided one, or a decided one's evidence, is kept this many days. */
export const PROMISE_RETENTION_DAYS = 180;

/**
 * The closeout half of the daily retention job. A promise still proposed and
 * untouched for 180 days is deleted. A decided one keeps its record, so it is
 * never proposed again, but its evidence (the transcript or live-note passage
 * it came from) is cleared 180 days after the decision. Promises also go with
 * their agenda or session. Changes them only with `execute`.
 */
export function pruneSessionPromises(sessions: SessionStore, execute: boolean, now = Date.now()) {
  return sessions.promises.prune(now - PROMISE_RETENTION_DAYS * DAY_MS, execute);
}
