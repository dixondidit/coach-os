import type { MarkSide } from './completionMarks';
import type { CoachAttachableSet, CoachAttachableWorkout } from './clientCommunication';
import type { CoachVideoView } from './clientVideoViews';
import type { VideoMarks } from './videoMarks';

/**
 * A private review brief for a client's video (issue #85): what an agent
 * gathered before the coach opens it. Coach OS keeps it in its own private
 * store and only its own pages receive it. What was prescribed and logged, and
 * the previous video, are not in it: those are looked up each time it is
 * shown, so they are never out of date. A leaf module the browser imports.
 */
export type VideoBrief = {
  /** In one line, or null when the client did not ask one. Missing once dismissed. */
  question?: string | null;
  /** Reported pain, always the client's own words. */
  pain: string[];
  /** For a video with no exercise attached. Nothing changes until the coach confirms it. */
  exercise: SuggestedExercise | null;
  repsMs: number[];
  /** Places to look, never findings. */
  checks: { timeMs: number; place: string }[];
  /** The lines the coach is done with, as `briefLine` names them. */
  dismissed: string[];
  preparedAt: number;
};
export type SuggestedExercise =
  | { mode: 'exercise'; name: string }
  | { mode: 'set'; name: string; workoutTitle: string; workoutDate: string; occurrenceId: string; round: number | null; side: MarkSide | null };

export const MAX_BRIEF_CHECKS = 3;
export const MAX_BRIEF_REPS = 30;
export const MAX_BRIEF_QUESTION = 200;
export const MAX_BRIEF_PLACE = 120;

/** Names a line, so what was dismissed stays dismissed when an agent runs again. New words about pain are a new line. */
export const briefLine = {
  all: 'all', question: 'question', suggestion: 'suggestion', exercise: 'exercise', reps: 'reps', previous: 'previous',
  pain: (words: string) => `pain:${words}`,
  check: (timeMs: number) => `check:${timeMs}`,
};

/** The brief without the lines the coach dismissed. Null once the whole of it is. */
export function withoutDismissed(brief: VideoBrief, also: Iterable<string> = []): VideoBrief | null {
  const dismissed = new Set([...brief.dismissed, ...also]);
  if (dismissed.has(briefLine.all)) return null;
  const { question, ...rest } = brief;
  return {
    ...rest,
    ...(question === undefined || dismissed.has(briefLine.question) ? {} : { question }),
    pain: brief.pain.filter(words => !dismissed.has(briefLine.pain(words))),
    exercise: dismissed.has(briefLine.suggestion) ? null : brief.exercise,
    repsMs: dismissed.has(briefLine.reps) ? [] : brief.repsMs,
    checks: brief.checks.filter(({ timeMs }) => !dismissed.has(briefLine.check(timeMs))),
    dismissed: [...dismissed],
  };
}

/** The exercise and set a video is about, with what was prescribed and logged for it. No sets without a workout. */
export type BriefExercise = { name: string; workoutDate: string | null; round: number | null; side: MarkSide | null; sets: CoachAttachableSet[] };
/** The last video of the same exercise that can still play, and the coach's first reply after it. */
export type PreviousVideo = { messageId: string; sentAt: number; video: CoachVideoView; marks?: VideoMarks | null; reply: { body: string; sentAt: number } | null };
/** What the coach's page looks up beside the brief. */
export type BriefFacts = { exercise: BriefExercise | null; previous: PreviousVideo | null };
/** What an agent writes a brief from. */
export type BriefSource = BriefFacts & {
  messageId: string;
  streamUid: string;
  durationSeconds: number | null;
  /** The conversation. `sameTurn` is what the client wrote around this video, with no coach reply between. */
  thread: { messageId: string; sender: 'coach' | 'client'; body: string; sentAt: number; hasVideo: boolean; sameTurn: boolean }[];
  /** What the video could be of, when no exercise is attached. */
  workouts: CoachAttachableWorkout[];
};

const PAIN = "(?:pain(?:s|ful|fully)?|hurt(?:s|ing)?|ach(?:e|es|ed|ing|y)|sore(?:ness)?|pinch(?:es|ed|ing|y)?|twinges?|tweaked|numb(?:ness)?|tingl(?:es|ed|ing|y)|stabbing)";
const PAIN_WORD = new RegExp(`\\b${PAIN}\\b`, 'i');
const NO_PAIN = new RegExp(`(?:\\b(?:no|without|zero)\\s+(?:\\w+\\s+)?|\\bnot\\s+|n['’]t\\s+(?:(?:feel|have|notice|any)\\s+)*)${PAIN}\\b|\\bpain[- ]free\\b`, 'gi');
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const sentences = (text: string) => text.split(/(?<=[.!?…])\s+|\n+/).map(oneLine).filter(Boolean);

/** The sentences in which a client says something hurts, as they wrote them. */
export const painIn = (text: string) => sentences(text).filter(sentence => PAIN_WORD.test(sentence.replace(NO_PAIN, ' ')));

/** The whole sentences of `text` that hold `quote`, so a few words never lose the "not" before them. Null when the client did not write it. */
export function inTheirWords(text: string, quote: string): string | null {
  const wanted = oneLine(quote);
  const written = sentences(text);
  const at = written.join(' ').indexOf(wanted);
  if (!wanted || at < 0) return null;
  let from = 0;
  return written.filter(sentence => {
    const start = from;
    from += sentence.length + 1;
    return start < at + wanted.length && start + sentence.length > at;
  }).join(' ');
}

/** Words that say what is happening instead of where to look. */
const FINDING = /\b(?:is|are|was|were|be|been|has|have|not|too|should|needs?|because|lack\w*|los(?:es|ing|t)|cav(?:es?|ing|ed)|collaps\w*|round(?:s|ing|ed)|shift(?:s|ing|ed)|tilt(?:s|ing|ed)|drift(?:s|ing|ed)|ris(?:es|ing)|wobbl\w*|uneven|weak\w*|poor\w*|bad\w*|good|great|wrong\w*|incorrect\w*|fault\w*|excess\w*|insufficient\w*|asymmetr\w*)\b|n['’]t\b|\?/i;
/** Whether a point to check says where to look, like "left knee at the bottom of rep 3", and nothing about what is there. */
export const isPlaceToLook = (place: string) => !FINDING.test(place);

type Waiting = { messageId: string; note: string; sentAt: number; brief: VideoBrief | null };
/** Reported pain on a waiting video: from its brief, or from the note sent with it. */
export const reportedPain = ({ brief, note }: Pick<Waiting, 'brief' | 'note'>) => brief ? brief.pain : painIn(note);
const asks = ({ brief, note }: Waiting) => brief && brief.question !== undefined ? brief.question !== null : note.includes('?');

/** Waiting videos in the order to answer them: a direct question, then reported pain, then the longest wait. */
export function inReviewOrder<T extends Waiting>(videos: readonly T[]): T[] {
  return videos.map(video => ({ video, asks: asks(video), pain: reportedPain(video).length > 0 }))
    .sort((a, b) => Number(b.asks) - Number(a.asks) || Number(b.pain) - Number(a.pain) || a.video.sentAt - b.video.sentAt || (a.video.messageId < b.video.messageId ? -1 : 1))
    .map(({ video }) => video);
}
