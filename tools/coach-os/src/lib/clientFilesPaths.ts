/**
 * Node-side path resolution, naming validation, and deterministic hashing
 * helpers for local client files and follow-up triage queues in Coach OS Core.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { sectionLines, type SourceLine } from './clientFilesSchema';

export const CLIENT_FILES_STATE_FILENAME = '.sync-state.json';

/** Which of a client's two private files: the client file, or the workshop notes beside it. */
export type ClientFileKind = 'file' | 'workshop';

const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]+$/;

export class ClientFilesSyncError extends Error {}

export function resolveClientFilesDir(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return env.COACH_OS_CLIENT_FILES_DIR ?? join(env.COACH_OS_SESSION_DATA_DIR ?? join(cwd, '.session-data'), 'client-files');
}

export function clientFileName(emailRaw: string, kind: ClientFileKind = 'file'): string {
  const email = emailRaw.trim().toLowerCase();
  if (!EMAIL.test(email)) throw new ClientFilesSyncError(`"${emailRaw}" is not an email address`);
  return kind === 'workshop' ? `${email}.workshop.md` : `${email}.md`;
}

export function resolveFollowUpsDir(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return env.COACH_OS_FOLLOW_UPS_DIR ?? join(env.COACH_OS_SESSION_DATA_DIR ?? join(cwd, '.session-data'), 'follow-ups');
}

/** A short, stable stand-in for an email or line of text so ledger/key identifiers never carry them. */
export function shortHash(value: string): string {
  return createHash('sha256').update(value.trim().toLowerCase()).digest('hex').slice(0, 10);
}

/** Each bullet of the client file's `Open threads` section, keyed by client and line hash. */
export function openThreads(email: string, clientFile: string): SourceLine[] {
  return sectionLines(clientFile, 'Open threads')
    .filter((line) => /^\s*[-*] /.test(line) && !/^\s*[-*]\s*(none|nothing)\b/i.test(line.replace(/^\s*[-*]\s*/, '- ')))
    .map((line) => ({ sourceKey: `thread:${shortHash(email)}:${shortHash(line)}`, text: line.trim() }));
}
