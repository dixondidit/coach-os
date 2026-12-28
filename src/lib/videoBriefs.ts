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
  /** Whether it held a question and pain when it was written. A dismissal leaves these, so it does not move the video in the order. */
  asks: boolean;
  hurts: boolean;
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

/** Alternation of the words of `text`. */
const anyOf = (text: string) => `(?:${text.trim().split(/\s+/).join('|')})`;
const BODY = anyOf(`heads? necks? chin gaze eyes? shoulders? scapula scapulae shoulderblades? arms? elbows? forearms? wrists? hands? fingers? thumbs? palms? grip
  chest ribs? ribcage sternum abs core torso trunk spine back waist pelvis hips? glutes? legs? thighs? quads? hamstrings? knees? kneecaps? shins? calf calves ankles? achilles foot feet heels? arch(?:es)? midfoot toes? body`);
const PAIN_THING = '(?:pains?|soreness|aches?|numbness|tingling|twinges?|pinching)';
const PAIN = `(?:${PAIN_THING}|pain(?:ful|fully)|hurt(?:s|ing)?|ach(?:ed|ing|y)|sore|pinch(?:es|ed|y)?|tweaked|numb|tingl(?:es|ed|y)|stabbing)(?![- ]free)`;
const PAIN_WORD = new RegExp(`\\b${PAIN}\\b`, 'i');
// Only these may stand between "no" or "not" and the pain. Anything else might be pain after all, which is worse to miss.
const BETWEEN = `(?:(?:any|more|real|actual|feel(?:ing)?|felt|have|having|had|notic(?:e|ed|ing)|get(?:ting)?|got|left|right|upper|lower|joint|muscle|${BODY})\\s+)*`;
const NO_PAIN = new RegExp(`\\b(?:(?:no|without|zero)\\s+${BETWEEN}${PAIN_THING}|(?:not|never|\\w+n['’]t)\\s+${BETWEEN}${PAIN})(?:\\s+or\\s+${BETWEEN}${PAIN})*\\b(?![- ]free)`, 'gi');
const NOT_PAIN_FREE = /(?:\b(?:not|never|no longer)|n['’]t)\s+(?:\w+\s+)?pain[- ]free\b/i;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const sentences = (text: string) => text.split(/(?<=[.!?…])\s+|\n+/).map(oneLine).filter(Boolean);

/** The sentences in which a client says something hurts, as they wrote them. */
export const painIn = (text: string) => sentences(text).filter(sentence => NOT_PAIN_FREE.test(sentence) || PAIN_WORD.test(sentence.replace(NO_PAIN, ' ')));

/** Whether these words name pain only to say there is none. */
export const deniesPain = (text: string) => (PAIN_WORD.test(text) || /\bpain[- ]free\b/i.test(text)) && !painIn(text).length;

/** The whole sentences of `text` around each place that holds `quote`, so a few words never lose the "not" before them. None when the client did not write it. */
export function inTheirWords(text: string, quote: string): string[] {
  const wanted = oneLine(quote);
  if (!wanted) return [];
  const written = sentences(text);
  const whole = written.join(' ');
  const found = new Set<string>();
  for (let at = whole.indexOf(wanted); at >= 0; at = whole.indexOf(wanted, at + 1)) {
    let from = 0;
    found.add(written.filter(sentence => {
      const start = from;
      from += sentence.length + 1;
      return start < at + wanted.length && start + sentence.length > at;
    }).join(' '));
  }
  return [...found];
}

const PLACE = `(?:${BODY}|${anyOf(`bar barbell dumbbells? kettlebells? handles? plates? rings? band cable bench box rack floor mat platform
  path position angle height width depth stance rotation speed tempo
  setup start finish end bottom top middle midpoint descent ascent lowering lockout landing takeoff catch pause transition turnaround rep reps set sets side sides frame`)})`;
// "back" and "front" name a place only at its start: "back angle", never "knees back".
const NAMED = `(?:(?:the|a|an|each|every|both|this|first|second|third|last|next|left|right|front|rear|back|upper|lower|inner|outer|inside|outside|whole|full)\\s+(?:and\\s+)?)*(?:(?!back\\b)${PLACE}|back)(?:\\s+(?!back\\b)${PLACE})*(?:\\s+\\d+)?`;
const PLACE_TO_LOOK = new RegExp(`^${NAMED}(?:(?:\\s*,\\s*|\\s+(?:at|of|in|on|during|through|throughout|between|before|after|from|to|until|and|relative to)\\s+)(?:${NAMED}|\\d+))*$`, 'i');
/**
 * Whether a point to check only says where and when to look, like "left knee
 * at the bottom of rep 3". It is built from the parts of a body, the equipment
 * and the moments of a rep, so there is no word in it for what an agent thinks
 * it saw.
 */
export const isPlaceToLook = (place: string) => PLACE_TO_LOOK.test(place.trim());

/** Reported pain on a waiting video: from its brief, or from the note sent with it. */
export const reportedPain = ({ brief, note }: { brief: VideoBrief | null; note: string }) => brief ? brief.pain : painIn(note);
/** What puts a video first when no brief says so: its own note. */
export const noteSignals = (note: string) => ({ asks: note.includes('?'), hurts: painIn(note).length > 0 });

/** Waiting videos in the order to answer them: a direct question, then reported pain, then the longest wait. Those the coach has written after come last. */
export function inReviewOrder<T extends { messageId: string; sentAt: number; answered: boolean; asks: boolean; hurts: boolean }>(videos: readonly T[]): T[] {
  return [...videos].sort((a, b) => Number(a.answered) - Number(b.answered) || Number(b.asks) - Number(a.asks) || Number(b.hurts) - Number(a.hurts) || a.sentAt - b.sentAt || (a.messageId < b.messageId ? -1 : 1));
}
