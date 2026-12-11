/**
 * Media Asset metadata inference (issue #210).
 *
 * Pure and dependency-free (bar the enums in `mediaModel`): given the facts the
 * catalogue already holds about a Media Asset, plus an optional sentence of
 * coach dictation and an optional caption transcript, propose a title, media
 * role, recorded-with, an agent-notes draft and an Exercise link. Every proposal
 * carries a confidence and a one-sentence reason a reviewer can read, and the
 * result says whether the asset belongs on the review list.
 *
 * Shared by the batch backfill script and the Coach OS walkthrough UI, so this
 * file must stay free of Node, DOM and Astro imports. Nothing here writes
 * anything; callers decide what to stage.
 */
import { MEDIA_RECORDED_WITH, MEDIA_ROLES, type MediaRecordedWith, type MediaRole, type MediaType } from './mediaModel';

export type InferenceConfidence = 'high' | 'medium' | 'low';

export interface InferenceExercise {
  stableId: string;
  canonicalName: string;
  isActive: boolean;
  /** This asset is the Exercise's Primary Demo. */
  isPrimary: boolean;
  /** Tag names, e.g. 'Instructional'. */
  tags: string[];
  aliases: string[];
}

export interface InferenceAssetFacts {
  stableId: string;
  mediaType: MediaType;
  title: string | null;
  filename: string | null;
  description: string | null;
  sourceNote: string | null;
  durationSeconds: number | null;
  containsSpokenInstruction: boolean;
  /** An English caption track with status 'ready' exists. */
  captionReady: boolean;
  mediaRole: MediaRole | null;
  recordedWith: MediaRecordedWith | null;
  agentNotes: string | null;
  agentNotesOrigin: 'generated' | 'reviewed' | null;
  attachedExercises: InferenceExercise[];
}

export interface InferenceInput {
  asset: InferenceAssetFacts;
  /** What the coach said about this clip. */
  dictation?: string | null;
  /** Plain text of the English caption track (VTT already stripped), if any. */
  transcript?: string | null;
  /** The whole active library, for matching dictation to an Exercise. */
  libraryExercises?: InferenceExercise[];
  /** Optional regex source or RegExp matching client-session filenames. */
  clientSessionFilenamePattern?: RegExp | string | null;
}

export interface FieldInference<T> {
  value: T | null;
  confidence: InferenceConfidence;
  /** One short sentence a reviewer can read. */
  reason: string;
  /** Value differs from what the asset holds now. */
  changed: boolean;
}

export interface ExerciseLinkInference {
  /**
   * linked: asset already attached to exactly one active Exercise (no change needed).
   * matched: dictation names exactly one Exercise confidently; the caller may stage an association.
   * ambiguous: two or more plausible Exercises, or one weak match; never auto-link.
   * unmatched: dictation given but nothing plausible; caller may propose a new Exercise.
   * not-attempted: nothing to match against.
   */
  status: 'linked' | 'matched' | 'ambiguous' | 'unmatched' | 'not-attempted';
  /** Best first, max 5. Scores are the raw formula (an exact-name hit can exceed 1). */
  candidates: { stableId: string; canonicalName: string; score: number }[];
  reason: string;
}

export interface AssetInference {
  stableId: string;
  title: FieldInference<string>;
  mediaRole: FieldInference<MediaRole>;
  recordedWith: FieldInference<MediaRecordedWith>;
  /** value null means "leave empty". */
  agentNotes: FieldInference<string>;
  exercise: ExerciseLinkInference;
  /** Human-readable reasons this asset belongs on the review list. */
  flags: string[];
  /** Any field below 'high', any flag, or notes still generated. */
  needsReview: boolean;
}

// ---------------------------------------------------------------------------
// Titles

const ACRONYMS = new Map<string, string>(Object.entries({
  trx: 'TRX',
  db: 'DB',
  kb: 'KB',
  gh: 'GH',
  cars: 'CARs',
  pails: 'PAILs',
  rails: 'RAILs',
  'pails-rails': 'PAILs-RAILs',
  rdl: 'RDL',
  iso: 'ISO',
  ir: 'IR',
  er: 'ER',
  'ir/er': 'IR/ER',
  yb: 'YB',
  sl: 'SL',
  't-spine': 'T-Spine',
  tspine: 'T-Spine',
  ai: 'AI',
}));

const SMALL_WORDS = new Set(['to', 'of', 'on', 'in', 'with', 'and', 'the', 'from', 'at', 'for', 'vs']);

const JUNK_TOKENS = new Set([
  'captioned', 'captioneds', 'gif', 'vert', 'vo', 'instruct', 'audio', 'final', 'copy',
  '000', '001', '01', '02', '03', '04', '05', '06', '07', '08', '09',
]);

/** Core of a token with surrounding brackets removed, lower-cased: `(Instruct)` -> `instruct`. */
function tokenCore(token: string): string {
  return token.toLowerCase().replace(/^[(\[]+/, '').replace(/[)\]]+$/, '');
}

function trimStray(value: string): string {
  let text = value;
  for (;;) {
    const before = text;
    text = text.replace(/^[\s_-]+|[\s_-]+$/g, '');
    text = text.replace(/^\)+|\(+$/g, '');
    // A bracket is only stray when it has no partner left in the string.
    if (text.startsWith('(') && !text.includes(')')) text = text.slice(1);
    if (text.endsWith(')') && !text.includes('(')) text = text.slice(0, -1);
    if (text === before) return text;
  }
}

function caseToken(token: string, isFirst: boolean): string {
  const match = token.match(/^([(\[]*)(.*?)([)\]\],.:;!?]*)$/);
  const prefix = match?.[1] ?? '';
  const core = match?.[2] ?? token;
  const suffix = match?.[3] ?? '';
  if (!core) return token;
  const lower = core.toLowerCase();
  const acronym = ACRONYMS.get(lower);
  if (acronym) return `${prefix}${acronym}${suffix}`;
  if (core === '&') return token;
  if (!isFirst && SMALL_WORDS.has(lower)) return `${prefix}${lower}${suffix}`;
  return `${prefix}${core.charAt(0).toUpperCase()}${core.slice(1).toLowerCase()}${suffix}`;
}

/**
 * Turn a filename or messy title into a readable one: strip extension
 * artefacts and upload junk, then title-case with the coach's acronyms intact.
 */
export function cleanTitle(raw: string): string {
  const input = raw ?? '';
  let text = input.trim();

  // 1. Trailing extension, or a bare `mp4` glued to the last word.
  for (;;) {
    const next = text
      .replace(/\.(?:gif|png|webp|mp4|mov)$/i, '')
      .replace(/([a-z])mp4$/i, '$1')
      .replace(/[-_\s]mp4$/i, '')
      .trim();
    if (next === text) break;
    text = next;
  }

  // 2. Junk tokens, as whole tokens after splitting on - _ and whitespace.
  const tokens = text.split(/[-_\s]+/).filter(Boolean);
  const kept = tokens.filter((token, index) => {
    const core = tokenCore(token);
    if (JUNK_TOKENS.has(core)) return false;
    if (core === 'fixed') {
      const before = index > 0 ? tokenCore(tokens[index - 1]) : '';
      const after = index < tokens.length - 1 ? tokenCore(tokens[index + 1]) : '';
      return !(before === 'audio' || after === 'audio');
    }
    return true;
  });

  // 3. Collapse, trim and drop stray end punctuation.
  const collapsed = trimStray(kept.join(' ').replace(/\s+/g, ' '));
  if (!collapsed) return input.trim();

  // 4. Title-case, merging two-token acronyms (`PAILs RAILs`, `T Spine`) first.
  const words = collapsed.split(' ');
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const next = words[i + 1];
    if (next !== undefined) {
      const pair = ACRONYMS.get(`${words[i].toLowerCase()}-${next.toLowerCase()}`);
      if (pair) {
        out.push(pair);
        i += 1;
        continue;
      }
    }
    out.push(caseToken(words[i], out.length === 0));
  }
  return out.join(' ') || input.trim();
}

function filenameStem(filename: string | null): string {
  if (!filename) return '';
  const base = filename.split(/[\\/]/).pop() ?? '';
  return base.replace(/\.[a-z0-9]{2,5}$/i, '').trim();
}

// ---------------------------------------------------------------------------
// Exercise matching
//
// No existing normaliser fits: the codebase only has trim + lower-case helpers
// (`normalizeName` in librarySnapshot / libraryQuality / libraryPublication,
// `normalizePrescriptionName`). This keeps their first step and adds the
// punctuation, whitespace and plural folding the matcher needs.

/** Lower-case, strip punctuation, collapse whitespace, drop a trailing `s` from tokens longer than 3. */
export function normalizeExerciseName(raw: string): string {
  return (raw ?? '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => (token.length > 3 && token.endsWith('s') ? token.slice(0, -1) : token))
    .join(' ');
}

/** Connective words carry no signal when matching a sentence of dictation to a name. */
const MATCH_STOP_WORDS = new Set(['a', 'an', 'the', 'of', 'to', 'with', 'and', 'or', 'on', 'in', 'for', 'at', 'from', 'vs', 'by']);

const MATCH_THRESHOLD = 0.4;
const CONFIDENT_THRESHOLD = 0.6;
const MATCHED_THRESHOLD = 0.75;
const MATCHED_MARGIN = 0.2;
const EPSILON = 1e-9;

interface ScoredExercise {
  exercise: InferenceExercise;
  score: number;
  coverage: number;
  tokens: Set<string>;
  via: string | null; // alias text when an alias scored best
  subsumed: boolean;
}

function scoreName(name: string, dictationTokens: Set<string>, paddedDictation: string) {
  const normalized = normalizeExerciseName(name);
  if (!normalized) return null;
  const all = [...new Set(normalized.split(' '))];
  const meaningful = all.filter((token) => !MATCH_STOP_WORDS.has(token));
  const tokens = meaningful.length ? meaningful : all;
  const shared = tokens.filter((token) => dictationTokens.has(token)).length;
  const coverage = shared / tokens.length;
  const bonus = paddedDictation.includes(` ${normalized} `) ? 0.15 : 0;
  return { score: coverage + bonus, coverage, tokens: new Set(tokens) };
}

function roundScore(score: number): number {
  return Math.round(score * 100) / 100;
}

function isStrictSubset(small: Set<string>, large: Set<string>): boolean {
  if (small.size >= large.size) return false;
  for (const token of small) if (!large.has(token)) return false;
  return true;
}

/**
 * Match a sentence of dictation to the Exercise library. Never returns
 * `linked`; that status belongs to assets already attached to one Exercise.
 */
export function matchExercise(text: string, library: InferenceExercise[]): ExerciseLinkInference {
  const dictation = normalizeExerciseName(text ?? '');
  if (!dictation) return { status: 'not-attempted', candidates: [], reason: 'No dictation to match an Exercise against.' };
  const active = (library ?? []).filter((exercise) => exercise.isActive !== false);
  if (!active.length) return { status: 'unmatched', candidates: [], reason: 'The Exercise library is empty, so there is nothing to match against.' };

  const dictationTokens = new Set(dictation.split(' '));
  const padded = ` ${dictation} `;

  const scored: ScoredExercise[] = [];
  for (const exercise of active) {
    let best: (NonNullable<ReturnType<typeof scoreName>> & { via: string | null }) | null = null;
    const nameScore = scoreName(exercise.canonicalName, dictationTokens, padded);
    if (nameScore) best = { ...nameScore, via: null };
    for (const alias of exercise.aliases ?? []) {
      const aliasScore = scoreName(alias, dictationTokens, padded);
      if (aliasScore && (!best || aliasScore.score > best.score + EPSILON)) best = { ...aliasScore, via: alias };
    }
    if (best && best.score > MATCH_THRESHOLD) scored.push({ exercise, ...best, subsumed: false });
  }

  // When the dictation fully covers a specific name ("kneeling hamstring curls") it also fully
  // covers every more generic name inside it ("hamstring curls"). The specific one wins; the
  // generic one is kept as a candidate but does not count as competition.
  for (const specific of scored) {
    if (specific.coverage < 1 - EPSILON) continue;
    for (const generic of scored) {
      if (specific === generic || !isStrictSubset(generic.tokens, specific.tokens)) continue;
      specific.score = Math.max(specific.score, generic.score);
      generic.subsumed = true;
    }
  }

  scored.sort((a, b) => b.score - a.score || b.tokens.size - a.tokens.size || a.exercise.canonicalName.localeCompare(b.exercise.canonicalName));
  const top5 = scored.slice(0, 5);
  const candidates = top5.map((entry) => ({ stableId: entry.exercise.stableId, canonicalName: entry.exercise.canonicalName, score: roundScore(entry.score) }));

  const top = scored[0];
  if (!top || top.score < CONFIDENT_THRESHOLD - EPSILON) {
    return { status: 'unmatched', candidates, reason: 'No Exercise name or alias in the library matches the dictation closely enough.' };
  }

  const rivals = scored.slice(1).filter((entry) => !entry.subsumed);
  const runnerUp = rivals[0];
  if (top.score >= MATCHED_THRESHOLD - EPSILON && (!runnerUp || top.score - runnerUp.score >= MATCHED_MARGIN - EPSILON)) {
    const how = top.via ? `Dictation matches alias "${top.via}" of "${top.exercise.canonicalName}"` : `Dictation names "${top.exercise.canonicalName}"`;
    return { status: 'matched', candidates, reason: `${how} (score ${roundScore(top.score)}).` };
  }

  const contenders = [top, ...rivals.filter((entry) => entry.score >= CONFIDENT_THRESHOLD - EPSILON)];
  if (contenders.length >= 2) {
    const names = contenders.slice(0, 3).map((entry) => `"${entry.exercise.canonicalName}"`);
    return { status: 'ambiguous', candidates, reason: `Dictation could mean ${names.join(' or ')}; pick one.` };
  }
  if (runnerUp && top.score >= MATCHED_THRESHOLD - EPSILON) {
    return { status: 'ambiguous', candidates, reason: `"${top.exercise.canonicalName}" leads "${runnerUp.exercise.canonicalName}" by too little to link without a check.` };
  }
  return { status: 'ambiguous', candidates, reason: `Only a partial match: "${top.exercise.canonicalName}" (score ${roundScore(top.score)}); confirm before linking.` };
}

// ---------------------------------------------------------------------------
// Dictation patterns

/**
 * Capitalised words that follow "with"/"for" but are not a person: equipment, AI tools and
 * training goals. Without this, "with Dumbbells" or "with Midjourney" reads as a client name.
 */
const NOT_A_NAME = new Set([
  'barbell', 'dumbbell', 'dumbbells', 'kettlebell', 'kettlebells', 'band', 'bands', 'dowel', 'bench', 'cable', 'cables',
  'rope', 'bar', 'weights', 'sliders', 'straps', 'rings', 'ball', 'box', 'bodyweight', 'resistance', 'foam', 'roller',
  'midjourney', 'sora', 'veo', 'runway', 'kling', 'gemini', 'firefly',
  'beginners', 'strength', 'mobility', 'stability', 'flexibility', 'recovery', 'rehab', 'warmup',
]);

/** Case-sensitive on purpose: a capital after "with"/"for" is what separates a name from a noun. */
const WITH_OR_FOR_NAME = /\bwith ([A-Z][a-z]+)\b|\bfor ([A-Z][a-z]+)\b/g;
const THIS_IS_NAME = /\b(?:[Tt]his is|[Tt]hat is|[Tt]hat's|[Hh]ere is|[Hh]ere's|[Ii]t's) ([A-Z][a-z]+)(?:'s\b| [a-z]+ing\b)/g;
const FOR_NAME_ONLY = /\bfor ([A-Z][a-z]+)\b/g;

/** First capture of `pattern` that could be a person (not equipment, an AI tool or a training goal). */
function firstGroup(text: string, pattern: RegExp): string | null {
  for (const match of text.matchAll(pattern)) {
    const name = match[1] ?? match[2];
    if (name && !NOT_A_NAME.has(name.toLowerCase())) return name;
  }
  return null;
}

const DICTATION_ROLES: Array<[MediaRole, RegExp]> = [
  ['instruction', /\b(?:instruction|instructional|talk[- ]through|explain|explaining|walkthrough|tutorial)/i],
  ['session-recap', /\b(?:recap|wrap[- ]up|intro to)\b/i],
  ['demonstration', /\b(?:demo|demonstration|loop)/i],
  ['reference', /\b(?:reference|diagram|anatomy|chart)/i],
];

function roleFromDictation(dictation: string): { role: MediaRole; word: string } | null {
  for (const [role, pattern] of DICTATION_ROLES) {
    const match = dictation.match(pattern);
    if (match) return { role, word: match[0].toLowerCase() };
  }
  return null;
}

function recordedWithFromDictation(dictation: string): { value: MediaRecordedWith; reason: string } | null {
  const clientWord = dictation.match(/\bclients?\b|\bsession with\b/i);
  if (clientWord) return { value: 'client-session', reason: `Dictation mentions "${clientWord[0].toLowerCase()}".` };
  const person = firstGroup(dictation, WITH_OR_FOR_NAME) ?? firstGroup(dictation, THIS_IS_NAME);
  if (person) return { value: 'client-session', reason: `Dictation names ${person}, which reads as a client.` };
  const stock = dictation.match(/\b(?:stock|licensed|downloaded)\b/i);
  if (stock) return { value: 'stock', reason: `Dictation mentions "${stock[0].toLowerCase()}".` };
  const ai = dictation.match(/\bai\b|\bgenerated\b|\b(?:midjourney|sora|veo)\b/i);
  if (ai) return { value: 'ai-generated', reason: `Dictation mentions "${ai[0].toLowerCase()}".` };
  const coach = dictation.match(/\b(?:me|myself|coach)\b|\bI (?:filmed|recorded)\b/i);
  if (coach) return { value: 'coach', reason: `Dictation says the coach recorded it ("${coach[0]}").` };
  return null;
}

// ---------------------------------------------------------------------------
// Field inference

interface FieldResult<T> {
  field: FieldInference<T>;
  flags: string[];
}

function inferTitle(asset: InferenceAssetFacts, attached: InferenceExercise[], active: InferenceExercise[]): FieldResult<string> {
  const current = (asset.title ?? '').trim();

  if (active.length === 1) {
    const name = active[0].canonicalName.trim();
    return {
      field: { value: name, confidence: 'high', reason: `Attached to one Exercise, so the title is its Canonical Name "${name}".`, changed: name !== current },
      flags: [],
    };
  }

  const source = current || filenameStem(asset.filename);
  const value = cleanTitle(source) || null;
  const flags = ['Title kept from filename'];
  let confidence: InferenceConfidence;
  let reason: string;

  if (active.length > 1) {
    confidence = 'low';
    reason = `Attached to ${active.length} Exercises, so the current title is only tidied.`;
    flags.unshift(`Attached to ${active.length} Exercises; title kept from current value`);
  } else {
    confidence = 'medium';
    const hasInactive = attached.length > 0;
    reason = hasInactive ? 'Only archived Exercises are attached, so the title is tidied from the current value.' : 'No Exercise is attached, so the title is tidied from the current value.';
    flags.unshift(hasInactive ? 'No active Exercise attached' : 'No Exercise attached');
  }
  if (!value) {
    confidence = 'low';
    reason = 'No title or filename to derive a title from.';
    flags.push('No title or filename to derive a title from');
  }
  return { field: { value, confidence, reason, changed: value !== null && value !== current }, flags };
}

function isKnownRole(value: unknown): value is MediaRole {
  return typeof value === 'string' && (MEDIA_ROLES as readonly string[]).includes(value);
}

function isKnownRecordedWith(value: unknown): value is MediaRecordedWith {
  return typeof value === 'string' && (MEDIA_RECORDED_WITH as readonly string[]).includes(value);
}

function inferRole(asset: InferenceAssetFacts, attached: InferenceExercise[], dictation: string | null): FieldResult<MediaRole> {
  const current = isKnownRole(asset.mediaRole) ? asset.mediaRole : null;
  const done = (value: MediaRole | null, confidence: InferenceConfidence, reason: string, flags: string[] = []): FieldResult<MediaRole> => ({
    field: { value, confidence, reason, changed: value !== null && value !== current },
    flags,
  });

  // Dictation overrides everything, including a value that is already set.
  const spoken = dictation ? roleFromDictation(dictation) : null;
  if (spoken) return done(spoken.role, 'high', `Dictation mentions "${spoken.word}".`);

  if (current) return done(current, 'high', 'Role already set; kept.');

  const names = [asset.filename, asset.title].filter((part): part is string => Boolean(part)).join(' ').toLowerCase();
  const tagged = attached.some((exercise) => exercise.tags.some((tag) => tag.trim().toLowerCase() === 'instructional'));
  if (names.includes('captioned') || names.includes('instruct')) return done('instruction', 'high', 'Filename or title carries an instruction marker.');
  if (tagged) return done('instruction', 'high', 'An attached Exercise is tagged Instructional.');
  if (names.includes('recap') || names.includes('intro')) return done('session-recap', 'high', 'Filename or title names a recap or intro.');

  if (asset.mediaType !== 'video') return done('demonstration', 'high', `A silent ${asset.mediaType} with no instruction marker is a demonstration.`);

  const duration = asset.durationSeconds;
  if (duration === null || duration === undefined || !Number.isFinite(duration)) {
    return done(null, 'low', 'Video duration is unknown, so its role cannot be inferred.', ['Video duration unknown; role not inferred']);
  }
  const talks = asset.captionReady || asset.containsSpokenInstruction;
  if (duration > 60) {
    if (talks) return done('instruction', 'high', 'A long video with speech or captions is instruction.');
    return done('demonstration', 'low', 'A long video with no speech or captions is probably a demonstration.', ['Long silent video; confirm role']);
  }
  if (duration >= 20) {
    return talks
      ? done('instruction', 'medium', 'A 20 to 60 second video with speech or captions is probably instruction.')
      : done('demonstration', 'medium', 'A silent 20 to 60 second video is probably a demonstration.');
  }
  return talks
    ? done('instruction', 'medium', 'A short video with speech or captions is probably instruction.')
    : done('demonstration', 'high', 'A short silent video is a demonstration.');
}

function compileFilenamePattern(pattern?: RegExp | string | null): RegExp | null {
  if (!pattern) return null;
  if (pattern instanceof RegExp) {
    // Strip Stateful flags like /g or /y when reusing across assets.
    const flags = pattern.flags.replace(/[gy]/g, '');
    return new RegExp(pattern.source, flags);
  }
  const trimmed = pattern.trim();
  if (!trimmed) return null;
  try {
    return new RegExp(trimmed, 'i');
  } catch {
    return null;
  }
}

function inferRecordedWith(
  asset: InferenceAssetFacts,
  dictation: string | null,
  clientSessionFilenamePattern?: RegExp | string | null,
): FieldResult<MediaRecordedWith> {
  const current = isKnownRecordedWith(asset.recordedWith) ? asset.recordedWith : null;
  const done = (value: MediaRecordedWith, confidence: InferenceConfidence, reason: string, flags: string[] = []): FieldResult<MediaRecordedWith> => ({
    field: { value, confidence, reason, changed: value !== current },
    flags,
  });

  const spoken = dictation ? recordedWithFromDictation(dictation) : null;
  if (spoken) return done(spoken.value, 'high', spoken.reason);

  if (current) return { field: { value: current, confidence: 'high', reason: 'Recorded-with already set; kept.', changed: false }, flags: [] };

  const base = (asset.filename ?? '').split(/[\\/]/).pop() ?? '';
  const sessionPattern = compileFilenamePattern(clientSessionFilenamePattern);
  if (sessionPattern?.test(base)) return done('client-session', 'high', 'Filename matches the configured client-session convention.');
  const notes = [asset.sourceNote, asset.description].filter((part): part is string => Boolean(part));
  if (notes.some((note) => /\bsession\b/i.test(note))) return done('client-session', 'high', 'Source note or description mentions a session.');
  if (notes.some((note) => firstGroup(note, FOR_NAME_ONLY))) return done('client-session', 'high', 'Source note or description says it was made for a named person.');

  if (asset.sourceNote && /^from .+ exercises/i.test(asset.sourceNote)) {
    return done('coach', 'medium', 'Source note names a client\'s programme, so it was probably coach-recorded.', ['Source note names a client\'s programme; confirm coach-recorded vs client-session']);
  }
  if (asset.mediaType === 'image' && /^[a-z0-9_]+\.webp$/.test(base)) {
    return done('stock', 'low', 'A lower-case underscore webp still looks like a stock download.', ['Lower-case webp still; confirm stock vs coach vs ai-generated']);
  }
  return done('coach', 'high', 'Default: coach-recorded (no client, stock or AI signal).');
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

const TRANSCRIPT_LIMIT = 4000;

function inferNotes(
  asset: InferenceAssetFacts,
  dictation: string | null,
  transcript: string | null,
  role: MediaRole | null,
  recordedWith: MediaRecordedWith | null,
  exerciseName: string | null,
): FieldResult<string> {
  const current = asset.agentNotes && asset.agentNotes.trim() ? asset.agentNotes : null;

  if (asset.agentNotesOrigin === 'reviewed') {
    return { field: { value: asset.agentNotes, confidence: 'high', reason: 'Notes are reviewed, so they are never overwritten.', changed: false }, flags: [] };
  }

  if (!dictation && !transcript) {
    const spokenNoTranscript = asset.mediaType === 'video' && asset.containsSpokenInstruction && !current;
    if (spokenNoTranscript) {
      return {
        field: { value: null, confidence: 'low', reason: 'Spoken video with no dictation or transcript to draft from.', changed: false },
        flags: ['Spoken video without a transcript'],
      };
    }
    // Never clear notes an earlier run drafted; there is just nothing new to add.
    return {
      field: { value: current, confidence: 'high', reason: current ? 'Nothing new to draft; existing notes kept.' : 'Nothing to draft; silent clip.', changed: false },
      flags: [],
    };
  }

  const head: string[] = [`**Exercise:** ${exerciseName ?? 'unlinked'}`];
  const meta: string[] = [];
  if (role) meta.push(`**Role:** ${role}`);
  if (recordedWith) meta.push(`**Recorded:** ${recordedWith}`);
  if (asset.mediaType === 'video' && asset.durationSeconds !== null && Number.isFinite(asset.durationSeconds)) meta.push(formatDuration(asset.durationSeconds));
  if (meta.length) head.push(meta.join(' · '));

  const sections = [head.join('\n')];
  if (dictation) sections.push(`**Coach says:** ${dictation}`);
  if (transcript) {
    const shown = transcript.length > TRANSCRIPT_LIMIT ? `${transcript.slice(0, TRANSCRIPT_LIMIT).trimEnd()} …` : transcript;
    sections.push(`**Transcript (auto, en):** ${shown}`);
  }
  sections.push('_Drafted by inference; review before relying on angles or timestamps._');
  const draft = sections.join('\n\n');

  return {
    field: {
      value: draft,
      confidence: dictation ? 'medium' : 'low',
      reason: dictation ? 'Drafted from the coach\'s dictation' + (transcript ? ' and the caption transcript.' : '.') : 'Drafted from the caption transcript alone.',
      changed: draft !== (asset.agentNotes ?? null),
    },
    flags: ['Notes drafted, origin generated'],
  };
}

function inferExercise(attached: InferenceExercise[], active: InferenceExercise[], dictation: string | null, library: InferenceExercise[] | undefined): ExerciseLinkInference {
  if (active.length === 1) {
    return {
      status: 'linked',
      candidates: [{ stableId: active[0].stableId, canonicalName: active[0].canonicalName, score: 1 }],
      reason: `Already attached to "${active[0].canonicalName}".`,
    };
  }
  if (!dictation) {
    const reason = active.length > 1
      ? `Attached to ${active.length} Exercises and no dictation to narrow it down.`
      : attached.length
        ? 'Only archived Exercises are attached and there is no dictation to match.'
        : 'No dictation to match an Exercise against.';
    return { status: 'not-attempted', candidates: [], reason };
  }
  if (!library) return { status: 'not-attempted', candidates: [], reason: 'No Exercise library was supplied to match the dictation against.' };
  return matchExercise(dictation, library);
}

export function inferAssetMetadata(input: InferenceInput): AssetInference {
  const { asset } = input;
  const attached = asset.attachedExercises ?? [];
  const active = attached.filter((exercise) => exercise.isActive);
  const dictation = input.dictation?.trim() || null;
  const transcript = input.transcript?.replace(/\s+/g, ' ').trim() || null;

  const exercise = inferExercise(attached, active, dictation, input.libraryExercises);
  const title = inferTitle(asset, attached, active);
  const role = inferRole(asset, attached, dictation);
  const recordedWith = inferRecordedWith(asset, dictation, input.clientSessionFilenamePattern);

  const exerciseName = exercise.status === 'linked' || exercise.status === 'matched' ? exercise.candidates[0]?.canonicalName ?? null : null;
  const notes = inferNotes(asset, dictation, transcript, role.field.value, recordedWith.field.value, exerciseName);

  const exerciseFlags: string[] = [];
  if (exercise.status === 'ambiguous') {
    exerciseFlags.push(`Exercise match is ambiguous: ${exercise.candidates.slice(0, 3).map((candidate) => candidate.canonicalName).join(', ')}`);
  } else if (exercise.status === 'unmatched') {
    exerciseFlags.push('No Exercise match; propose a new draft Exercise');
  }

  const flags = [...new Set([...title.flags, ...role.flags, ...recordedWith.flags, ...notes.flags, ...exerciseFlags])];
  const confidences = [title.field.confidence, role.field.confidence, recordedWith.field.confidence, notes.field.confidence];
  const needsReview =
    confidences.some((confidence) => confidence !== 'high') ||
    flags.length > 0 ||
    Boolean(notes.field.value && asset.agentNotesOrigin !== 'reviewed');

  return {
    stableId: asset.stableId,
    title: title.field,
    mediaRole: role.field,
    recordedWith: recordedWith.field,
    agentNotes: notes.field,
    exercise,
    flags,
    needsReview,
  };
}

// ---------------------------------------------------------------------------
// Captions

/**
 * Plain text from a WebVTT track: drops the header block, cue identifiers,
 * timings, NOTE/STYLE/REGION blocks and inline tags, collapses consecutive
 * repeated lines (common in rolled-up auto captions) and joins with spaces.
 */
export function transcriptFromVtt(vtt: string): string {
  const lines = (vtt ?? '').replace(/^﻿/, '').split(/\r\n|\r|\n/);
  const out: string[] = [];
  let i = 0;

  while (i < lines.length && lines[i].trim() === '') i += 1;
  if (i < lines.length && lines[i].trim().startsWith('WEBVTT')) {
    i += 1;
    // Header metadata runs to the first blank line (or straight into a cue if the blank is missing).
    while (i < lines.length && lines[i].trim() !== '' && !lines[i].includes('-->')) i += 1;
  }

  let inCue = false;
  let inSkippedBlock = false;
  let last = '';
  for (; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) {
      inCue = false;
      inSkippedBlock = false;
      continue;
    }
    if (inSkippedBlock) continue;
    if (inCue) {
      const text = line
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .trim();
      if (text && text !== last) {
        out.push(text);
        last = text;
      }
      continue;
    }
    if (line.includes('-->')) {
      inCue = true;
      continue;
    }
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(line)) inSkippedBlock = true;
    // Anything else before a timing line is a cue identifier.
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
