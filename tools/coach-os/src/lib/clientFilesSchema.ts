/**
 * Pure schemas, constants, window/epoch helpers, and Markdown section helpers
 * shared between Coach OS Core (client cockpit, brief loader, closeout panel,
 * CLI utilities) and optional Private Ops modules (`clientBrief.ts`,
 * `clientFollowUps.ts`). Zero Node or I/O imports so browser islands can import
 * from here directly.
 */
import type { ClientRun } from '../../../../src/lib/clientRuns';
import type { CompletionLine } from './clientCompletion';
import { addDaysToKey, isDateKey } from './dateKeys';

export { isDateKey };

export const MAX_RECENT_THREADS = 20;
export const DEFAULT_WINDOW_DAYS = 28;

/** The `## ` headings a client file is expected to carry. Extra headings are allowed. */
export const CLIENT_FILE_SECTIONS = [
  'Background',
  'Goals',
  'Body',
  'Training structure',
  'Current block',
  'Preferences and setup',
  'Open threads',
  'Decisions and why',
  'Closed',
  'Timeline',
] as const;

export type BriefWindowReason = 'argument' | 'last-published-recap' | 'last-local-session' | 'default';
export type BriefWindow = { since: string; reason: BriefWindowReason };

export type BriefClient = { email: string; name: string; status: string; joinedOn: string | null; summary: string | null };
export type BriefHistoryRow = { date: string; exerciseName: string | null; sets: string | null; reps: string | null; load: string | null; notes: string | null };
export type BriefDraft = { weekStart: string; savedAt: number | null; sessionCount: number };
export type BriefFeedback = { createdAt: number | null; workoutDate: string | null; exerciseName: string | null; message: string };
export type BriefVisit = { path: string; createdAt: number | null };
export type BriefIntake = { createdAt: number | null; status: string | null; goal: string | null };
/** Recent Completion lines (`clientCompletion.ts`), newest first. */
export type BriefCompletion = CompletionLine[];

export type BriefLocalSession = {
  id: string; date: string; title: string; revision: number; recapApproved: boolean; dictationStatus: string | null;
  jobState: string | null; jobError: string | null;
  publication: { state: string; lastPublishedRevision: number | null; publishedAt: number | null; error: string | null } | null;
};
export type Unchecked = { checked: false; reason: string };
export type BriefSessions = { checked: true; consentEnabled: boolean; sessions: BriefLocalSession[] } | Unchecked;

export type BriefRecap = {
  sessionId: string; date: string; overview: string; topics: string[];
  recap: { takeaways: string; feedback: string; nextSteps: string }; publishedAt: number;
};
export type BriefRecaps = { checked: true; recaps: BriefRecap[] } | Unchecked;

export type BriefConversation = {
  id: string; title: string; workoutDate: string | null; exerciseName: string | null;
  unread: number; addressedAt: number | null; updatedAt: number; excerpt: string | null;
};
export type BriefThreadMessage = { sender: 'client' | 'coach'; body: string; createdAt: number };
export type BriefThread = { id: string; title: string; workoutDate: string | null; exerciseName: string | null; messages: BriefThreadMessage[] };
export type BriefMessages = {
  checked: true; awaitingReply: BriefConversation[]; unread: BriefConversation[];
  latestClientMessage: { body: string; createdAt: number; workoutDate: string | null } | null;
  coachSummary: string | null; privateNote: string | null;
  /** Every conversation updated since the window opened, newest first (not capped). */
  recentConversations: BriefConversation[];
  /** Full in-window messages for the newest recent conversations, capped at `MAX_RECENT_THREADS`. */
  recentThreads: BriefThread[];
  /** Why some recent threads could not be read, or null when every fetch worked. */
  threadError: string | null;
} | Unchecked;

/**
 * A coach reply saved for the client file in Coach OS (issue #295, ADR 0047),
 * still waiting for a brief to propose it. Read whatever the window.
 */
export type BriefFileNote = {
  messageId: string; note: string; markedAt: number; messageCreatedAt: number;
  title: string; workoutDate: string | null; exerciseName: string | null;
  images: number; video: boolean;
};
export type BriefFileNotes = { checked: true; notes: BriefFileNote[] } | Unchecked;

export type BriefClientFile =
  | { checked: true; path: string; text: string; lastWrittenAt: number; sections: string[]; missingSections: string[] }
  | { checked: false; path: string; reason: string };

export type ClientBriefInputs = {
  today: string;
  now: number;
  window: BriefWindow;
  client: BriefClient;
  mirror: { path: string; lastWrittenAt: number | null };
  sessionDataDir: string;
  /** The private per-client Markdown file read alongside these facts. */
  clientFile: BriefClientFile;
  productionOrigin: string | null;
  /** Every published prescription for the client, any date. */
  history: BriefHistoryRow[];
  /** What the client ticked on each published workout in the window, from the mirror (#312). */
  completion: BriefCompletion;
  /** Outside runs logged in the window, newest first, from the mirror (#570). */
  runs?: ClientRun[];
  draft: BriefDraft | null;
  /** Feedback-form rows and dashboard visits since the window opened. */
  feedback: BriefFeedback[];
  visits: BriefVisit[];
  lastVisitAt: number | null;
  resourceCount: number;
  intake: BriefIntake | null;
  sessions: BriefSessions;
  recaps: BriefRecaps;
  messages: BriefMessages;
  /** Every queued Client File Note, whatever its date. */
  fileNotes: BriefFileNotes;
};

export type SourceLine = { sourceKey: string; text: string };

/** Mirrored rows store seconds; the session and communication stores store milliseconds. */
export function normalizeEpochMs(value: number): number {
  return value < 1e12 ? value * 1000 : value;
}

/**
 * The brief window opens at the last published recap (everything after it is what
 * the client has not heard back about), else the last local session, else four weeks.
 */
export function resolveWindow(options: {
  argument?: string | null;
  lastPublishedRecapDate?: string | null;
  lastLocalSessionDate?: string | null;
  today: string;
}): BriefWindow {
  if (options.argument) {
    if (!isDateKey(options.argument)) throw new Error(`--since must be a calendar date (YYYY-MM-DD), got ${options.argument}`);
    return { since: options.argument, reason: 'argument' };
  }
  if (options.lastPublishedRecapDate && isDateKey(options.lastPublishedRecapDate)) {
    return { since: options.lastPublishedRecapDate, reason: 'last-published-recap' };
  }
  if (options.lastLocalSessionDate && isDateKey(options.lastLocalSessionDate)) {
    return { since: options.lastLocalSessionDate, reason: 'last-local-session' };
  }
  return { since: addDaysToKey(options.today, -DEFAULT_WINDOW_DAYS), reason: 'default' };
}

/** The lines under one `## ` heading, skipping fenced code; empty when the heading is absent. */
export function sectionLines(markdown: string, heading: string): string[] {
  const lines: string[] = [];
  let inSection = false;
  let fenced = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^## /.test(line)) {
      inSection = line.slice(3).trim().toLowerCase() === heading.toLowerCase();
      continue;
    }
    if (inSection && line.trim()) lines.push(line);
  }
  return lines;
}
