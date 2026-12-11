/**
 * Promise detection and matching for the post-session closeout (issue #465),
 * with no I/O. `SessionPromiseStore` keeps what these find; the closeout route
 * and the nightly follow-ups job both go through it.
 *
 * `detectPromises` reads a session's private notes and the agenda's live note
 * for lines where the coach committed to something. It is deliberately simple:
 * the coach declines a wrong one in Closeout, adds a missed one by hand, and
 * the nightly job proposes what it finds in the text. `matchPromise` decides
 * whether a candidate is a promise already on record, so regenerating a recap
 * never re-proposes a declined item.
 */
import { createHash } from 'node:crypto';

export const PROMISE_SOURCES = ['notes', 'recap', 'dictation', 'live_note', 'manual', 'agent'] as const;
export type PromiseSource = (typeof PROMISE_SOURCES)[number];

/** A promise found in text, before it has an id. */
export type PromiseCandidate = { text: string; evidence: string; source: PromiseSource };

export const MAX_PROMISE_TEXT = 300;
export const MAX_PROMISE_EVIDENCE = 1000;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function coachToken(coachName?: string): string | null {
  const raw = coachName ?? (typeof process !== 'undefined' ? process.env?.COACH_DISPLAY_NAME : undefined);
  const firstWord = raw?.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!firstWord || firstWord === 'coach') return null;
  return firstWord;
}

/** Coach said they would do it. */
function commitmentPattern(coachName?: string): RegExp {
  const extraCoach = coachToken(coachName);
  const coachSubject = extraCoach ? `${escapeRegex(extraCoach)} (?:will|to|said (?:he|she|they)(?:['’]d| would))|coach (?:will|to)` : `coach (?:will|to)`;
  return new RegExp(`\\b(i['’]ll|i will|i['’]m going to|i am going to|${coachSubject}|we['’]ll send|will (?:send|email|text|share|film|record|write|look into|find|follow up))\\b`, 'i');
}
/** A live note is typed in a hurry: "send hinge vid" is a promise there. */
const LIVE_NOTE_VERB = /^(send|email|text|share|film|record|write(?: up)?|look (?:into|up)|research|find|book|order|follow up|todo|to do|owe)\b/i;
/** The draft's private plan often lists them under a label: "Coach follow-ups: send X; check Y". */
const FOLLOW_UP_LABEL = /^(?:coach )?follow[- ]?ups?\s*:\s*/i;

function lines(text: string): string[] {
  return text.split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)]|#\d+\s*[✓→]?)\s*/, '').trim())
    .filter(Boolean);
}

/** Sentences of one line, so a plan paragraph yields one candidate per promise. */
function sentences(line: string): string[] {
  return line.split(/(?<=[.!?])\s+(?=[A-Z])/).map((part) => part.trim()).filter(Boolean);
}

function clip(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The lines in a session's text that read as the coach's promises, in the order
 * they appear, one per distinct promise. `plan` and `dictation` are private
 * notes, `nextSteps` is the client recap, `liveNote` is the agenda's note.
 */
export function detectPromises(input: { plan?: string; nextSteps?: string; dictation?: string; liveNote?: string; coachName?: string }): PromiseCandidate[] {
  const commitment = commitmentPattern(input.coachName);
  const found: PromiseCandidate[] = [];
  const add = (text: string, evidence: string, source: PromiseSource) => {
    const clean = text.replace(/\s+/g, ' ').trim().replace(/[.;]$/, '');
    if (clean.length < 4) return;
    if (found.some((existing) => matchKey(existing.text) === matchKey(clean))) return;
    found.push({ text: clip(clean, MAX_PROMISE_TEXT), evidence: clip(evidence.trim(), MAX_PROMISE_EVIDENCE), source });
  };
  const fromProse = (text: string | undefined, source: PromiseSource) => {
    for (const line of lines(text ?? '')) {
      const labelled = FOLLOW_UP_LABEL.test(line);
      if (labelled) {
        for (const part of line.replace(FOLLOW_UP_LABEL, '').split(/;\s*/)) if (!/^(none|nothing)\b/i.test(part.trim())) add(part, line, source);
        continue;
      }
      for (const sentence of sentences(line)) if (commitment.test(sentence)) add(sentence, line, source);
    }
  };
  fromProse(input.plan, 'notes');
  fromProse(input.dictation, 'dictation');
  fromProse(input.nextSteps, 'recap');
  for (const line of lines(input.liveNote ?? '')) {
    if (commitment.test(line) || LIVE_NOTE_VERB.test(line)) add(line, line, 'live_note');
  }
  return found;
}

/** Lowercase words only, so punctuation and spacing never make a promise new. */
function matchKey(text: string): string {
  return text.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The stored fingerprint of a promise's wording as first found. */
export function promiseFingerprint(text: string): string {
  return createHash('sha256').update(matchKey(text)).digest('hex').slice(0, 16);
}

/**
 * Words that say nothing about which promise it is: who makes it, who gets it,
 * and the verb of handing something over. The plan says "The coach will email
 * Anna the plan", the recap "I'll send you the plan": both are the plan.
 */
const BASE_FILLER = new Set([
  'a', 'an', 'the', 'to', 'and', 'of', 'for', 'by', 'on', 'with', 'about', 'some', 'this', 'that', 'it', 'over', 'up',
  'i', 'ill', 'im', 'id', 'me', 'my', 'we', 'well', 'our', 'you', 'your', 'her', 'him', 'them', 'their', 'his', 'she', 'he', 'they',
  'will', 'would', 'am', 'going', 'said', 'coach',
  'send', 'email', 'text', 'share', 'give', 'get',
]);
const SHORT_FORMS: Record<string, string> = { vid: 'video', vids: 'video', pic: 'photo', pics: 'photo', info: 'information', appt: 'appointment' };

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?';
const YEAR = '(?:,?\\s+\\d{4})?';
/** "December 3", "Dec. 3rd, 2026", "3 December", "the 3rd of Dec", "2026-12-03". Numeric dates like "12/3" read differently by country, so they don't count. */
const DATE = new RegExp(`\\b(?:${MONTH}\\.?\\s+${DAY}${YEAR}|${DAY}\\s+(?:of\\s+)?${MONTH}\\.?${YEAR}|\\d{4}-(\\d{1,2})-(\\d{1,2}))\\b`, 'gi');
const DATE_TOKEN = /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\d{1,2}$/;

/** A wording with each calendar date written one way ("dec3"), the year dropped, so "Dec 3rd" and "3 December" are one word. */
function canonicalDates(text: string) {
  return text.replace(DATE, (match, monthFirst?: string, dayAfter?: string, dayFirst?: string, monthAfter?: string, isoMonth?: string, isoDay?: string) => {
    const name = monthFirst ?? monthAfter;
    const month = name ? MONTHS.indexOf(name.slice(0, 3).toLowerCase()) : Number(isoMonth) - 1;
    const day = Number(dayAfter ?? dayFirst ?? isoDay);
    return month >= 0 && month < 12 && day >= 1 && day <= 31 ? ` ${MONTHS[month]}${day} ` : match;
  });
}

/**
 * A wording's meaningful words. With `foldDates`, each date is one word, so
 * "Dec 3rd" is "December 3"; only when both wordings name a date, so a date
 * added to an undated promise still counts as two new words.
 */
function words(text: string, ignore: ReadonlySet<string>, foldDates = false, coachName?: string): Set<string> {
  const configuredCoach = coachToken(coachName);
  // Filler and the client's name are dropped before plurals fold ("this", "James") and after ("sends", "Anna's").
  const skip = (word: string) => !word || BASE_FILLER.has(word) || word === configuredCoach || ignore.has(word);
  return new Set(matchKey(foldDates ? canonicalDates(text) : text).split(' ')
    .map((word) => SHORT_FORMS[word] ?? word)
    .filter((word) => !skip(word))
    .map((word) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word))
    .filter((word) => !skip(word)));
}

const WEEKDAYS = new Set(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']);

/** The weekdays a wording names, "Monday's" and "Mondays" included. Relative words (tonight, tomorrow) depend on who wrote the line and when, so they don't count. */
function daysIn(text: string) {
  return new Set(matchKey(text).split(' ').map((word) => word.replace(/s$/, '')).filter((word) => WEEKDAYS.has(word)));
}

/** The calendar dates a wording names, as month and day ("dec3"). */
function datesIn(text: string) {
  return new Set(matchKey(canonicalDates(text)).split(' ').filter((word) => DATE_TOKEN.test(word)));
}

/** Both name a day, and none in common. */
function disjoint(left: Set<string>, right: Set<string>) {
  return left.size > 0 && right.size > 0 && ![...left].some((day) => right.has(day));
}

/** Two wordings that name different weekdays, or different calendar dates, are different promises, however alike the rest. */
export function differentDays(a: string, b: string) {
  return disjoint(daysIn(a), daysIn(b)) || disjoint(datesIn(a), datesIn(b));
}

/** Both wordings name a calendar date. */
function bothDated(a: string, b: string) {
  return datesIn(a).size > 0 && datesIn(b).size > 0;
}

/** A list of things ("the squat and hinge videos", "bands, foam roller, ball") is never one of its items. A single comma ("Ivy, I'll send…") is not a list. */
function isList(text: string) {
  return /\band\b|\bplus\b|&/i.test(text) || (text.match(/,/g)?.length ?? 0) >= 2;
}

/**
 * Share of distinct words two promises have in common (Jaccard), ignoring
 * filler and the `ignore` words (the client's name).
 */
export function promiseSimilarity(a: string, b: string, ignore: ReadonlySet<string> = new Set()): number {
  const fold = bothDated(a, b);
  const left = words(a, ignore, fold);
  const right = words(b, ignore, fold);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/**
 * How alike a regenerated wording must be to count as the same promise. High,
 * so two different promises ("the hinge video", "the squat video") never
 * merge: a reworded promise below it comes back as a visible new proposal,
 * never a hidden one.
 */
export const SAME_PROMISE = 0.75;
/** Near-identical wording: the same promise said again, even when its record was already claimed in this pass. */
export const SAID_AGAIN = 0.9;
const EXACT = 2;
const CONTAINED = 0.7;

/** The client's name as words to leave out of matching. */
export function nameWords(name: string | null | undefined): Set<string> {
  return new Set(matchKey(name ?? '').split(' ').filter(Boolean));
}

/** Typed by the coach (the live note, a manual add) or the job, rather than drafted from the recording. */
function typed(source: PromiseSource) {
  return source === 'live_note' || source === 'manual' || source === 'agent';
}

/**
 * Whether a quick typed line is the drafted sentence's promise: every word of
 * the line is in the sentence, the line has at least two, and the sentence
 * adds at most two. "email Ben the band link" is "Coach will email the band
 * link to Ben tonight". One way only: a longer, more specific typed line is
 * not a shorter drafted one.
 */
function typedWithin(typedText: string, draftedText: string, ignore: ReadonlySet<string>) {
  if (isList(typedText) || isList(draftedText)) return false;
  const fold = bothDated(typedText, draftedText);
  const line = words(typedText, ignore, fold);
  const sentence = words(draftedText, ignore, fold);
  return line.size >= 2 && sentence.size - line.size <= 2 && [...line].every((word) => sentence.has(word));
}

export type Matchable = { promiseId: string; fingerprint: string; detectedText: string; text: string; source: PromiseSource };

/** The coach reworded it, so it is no longer the line it was found as. */
export function edited(promise: Pick<Matchable, 'text' | 'detectedText'>) {
  return promise.detectedText !== '' && promise.text !== promise.detectedText;
}

/**
 * How strongly a candidate wording is a stored promise, and whether it is the
 * same promise said again. `score` is 2 for the same fingerprint, the
 * similarity when at least `SAME_PROMISE`, `CONTAINED` for a typed line within
 * a drafted sentence, else 0. `saidAgain` (stricter: a yes adds nothing) holds
 * for the same fingerprint, near-identical wording (`SAID_AGAIN`), or a typed
 * line within a drafted sentence, whatever its similarity. Each wording of the
 * record is compared on its own; one naming another weekday, or a list against
 * a single item, is skipped after the exact check. With `currentOnly`, an
 * edited record is compared by its current text alone (the link merge);
 * otherwise its first wording still matches (a regenerated recap).
 */
export function promiseScore(candidate: string, candidateSource: PromiseSource | undefined, promise: Matchable, ignore: ReadonlySet<string> = new Set(), currentOnly = false): { score: number; saidAgain: boolean } {
  const fingerprint = promiseFingerprint(candidate);
  const all = currentOnly && edited(promise) ? [promise.text] : [promise.text, promise.detectedText].filter(Boolean);
  if (all.some((wording) => promiseFingerprint(wording) === fingerprint) || (!currentOnly && promise.fingerprint === fingerprint)) return { score: EXACT, saidAgain: true };
  const wordings = all.filter((wording) => !differentDays(candidate, wording) && isList(candidate) === isList(wording));
  if (!wordings.length) return { score: 0, saidAgain: false };
  const similarity = Math.max(...wordings.map((wording) => promiseSimilarity(candidate, wording, ignore)));
  const within = Boolean(candidateSource) && typed(candidateSource!) !== typed(promise.source) && (typed(candidateSource!)
    ? wordings.some((wording) => typedWithin(candidate, wording, ignore))
    : wordings.some((wording) => typedWithin(wording, candidate, ignore)));
  if (similarity >= SAME_PROMISE) return { score: similarity, saidAgain: similarity >= SAID_AGAIN || within };
  return within ? { score: CONTAINED, saidAgain: true } : { score: 0, saidAgain: false };
}

/**
 * Which stored promise a candidate is, if any: the highest `promiseScore`,
 * the older record on a tie. `taken` holds ids already matched, so two
 * candidates never claim one record.
 */
export function matchPromise<T extends Matchable>(
  candidate: string, stored: T[], taken: ReadonlySet<string> = new Set(), ignore: ReadonlySet<string> = new Set(), candidateSource?: PromiseSource,
): T | null {
  let best: T | null = null;
  let bestScore = 0;
  for (const promise of stored) {
    if (taken.has(promise.promiseId)) continue;
    const { score } = promiseScore(candidate, candidateSource, promise, ignore);
    if (score > bestScore) { best = promise; bestScore = score; }
  }
  return best;
}

/** A passage with only runs of whitespace and the curly forms of quotation marks folded; every other character counts. */
function passageKey(text: string): string {
  return text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
}

/**
 * Whether one of `texts` holds the whole of `passage` as written: only
 * spacing and curly quotation marks may differ, so a changed unit, sign,
 * number, letter or question mark means it does not.
 */
export function holdsPassage(texts: ReadonlyArray<string>, passage: string): boolean {
  const wanted = passageKey(passage);
  return Boolean(wanted) && texts.some((text) => passageKey(text).includes(wanted));
}

/**
 * The transcript segment a promise most likely came from: the one holding the
 * largest share of the promise's words, when that share is at least 60%.
 * Computed on each read, never stored, so it ages out with the transcript.
 */
export function supportingSegment<T extends { text: string }>(promise: string, segments: T[], ignore: ReadonlySet<string> = new Set()): T | null {
  const wanted = words(promise, ignore);
  if (!wanted.size) return null;
  let best: T | null = null;
  let bestShare = 0.6;
  for (const segment of segments) {
    // A question ("Will you send me the video?") asks for the promise; it doesn't make it. "…tonight. Sound good?" still does.
    const statements = segment.text.split(/(?<=[.!?])\s+/).filter((sentence) => !sentence.trim().endsWith('?')).join(' ');
    if (!statements.trim()) continue;
    const have = words(statements, ignore);
    let shared = 0;
    for (const word of wanted) if (have.has(word)) shared += 1;
    const share = shared / wanted.size;
    if (share > bestShare || (share === bestShare && !best)) { best = segment; bestShare = share; }
  }
  return best;
}
