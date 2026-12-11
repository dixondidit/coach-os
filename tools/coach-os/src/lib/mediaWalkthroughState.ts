import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import { inferAssetMetadata, type AssetInference, type InferenceAssetFacts, type InferenceExercise } from '../../../../src/lib/mediaMetadataInference';
import type { AgentNotesOrigin, MediaRecordedWith, MediaRole } from '../../../../src/lib/mediaModel';
import { informationWithAgentFacts, type ManagedInformation } from './mediaInformationEdit';
import type { DemoMedia } from './dayLedger';

/**
 * State for the dictated-metadata walkthrough (issue #213): the coach selects
 * Managed Media Assets in the catalogue, steps through them dictating a
 * sentence each, applies the agent's inferences through the audited edit
 * command, and finishes on a review list.
 *
 * The catalogue reloads (and resets its own selections) on every page, view
 * or refresh, so the walkthrough keeps its own snapshot of each selected asset
 * keyed by stable identity and only takes newer snapshots from a reload.
 */

/** One row of `GET /api/library-exercise-index`. */
export interface LibraryExerciseIndexEntry {
  stableId: string;
  canonicalName: string;
  isActive: boolean;
  tags: string[];
  aliases: string[];
  media: Array<{ mediaAssetStableId: string; isPrimary: boolean }>;
  /** The primary managed demo, video or image, or null with none (#601). Absent in fixtures that predate it. */
  demo?: DemoMedia | null;
}

export interface LibraryExerciseIndex {
  /** Library Baseline version; null when no baseline has been pulled. */
  version: string | null;
  exercises: LibraryExerciseIndexEntry[];
}

export type WalkthroughLibraryExercise = InferenceExercise & { media: LibraryExerciseIndexEntry['media'] };

export type WalkthroughPhase = 'idle' | 'selecting' | 'stepping' | 'review';
export type WalkthroughField = 'title' | 'mediaRole' | 'recordedWith' | 'agentNotes';

export interface WalkthroughEdits {
  title?: string;
  mediaRole?: MediaRole | null;
  recordedWith?: MediaRecordedWith | null;
  agentNotes?: string;
}

export interface WalkthroughItem {
  /** The catalogue item as last seen or last saved. */
  asset: MediaCatalogueItem;
  dictation: string;
  transcript: string | null;
  transcriptState: 'none' | 'loading' | 'ready' | 'error';
  inference: AssetInference | null;
  /** What the coach changed by hand; always wins over the inference. */
  edits: WalkthroughEdits;
  status: 'pending' | 'applied' | 'skipped' | 'failed';
  error?: string;
  /** Candidate picked with "Use this"; null falls back to a confident match. */
  chosenExerciseStableId: string | null;
  linkStatus: 'none' | 'staged' | 'failed';
  linkMessage?: string;
  /** Notes marked reviewed from the review list. */
  reviewed: boolean;
}

export interface WalkthroughState {
  phase: WalkthroughPhase;
  /** Selection order, which is also stepping order. */
  order: string[];
  index: number;
  items: Record<string, WalkthroughItem>;
  library: WalkthroughLibraryExercise[];
  libraryVersion: string | null;
  libraryState: 'idle' | 'loading' | 'ready' | 'error';
  libraryError?: string;
}

export type WalkthroughAction =
  | { type: 'toggle-select'; asset: MediaCatalogueItem; selected: boolean }
  | { type: 'select-many'; assets: MediaCatalogueItem[]; selected: boolean }
  | { type: 'sync-assets'; assets: MediaCatalogueItem[] }
  | { type: 'start' }
  | { type: 'library-loading' }
  | { type: 'library-loaded'; index: LibraryExerciseIndex }
  | { type: 'library-failed'; error: string }
  | { type: 'set-dictation'; stableId: string; dictation: string }
  | { type: 'append-dictation'; stableId: string; text: string }
  | { type: 'set-transcript'; stableId: string; state: WalkthroughItem['transcriptState']; transcript?: string | null }
  | { type: 'set-inference'; stableId: string; inference: AssetInference }
  | { type: 'edit-field'; stableId: string; field: 'title'; value: string }
  | { type: 'edit-field'; stableId: string; field: 'mediaRole'; value: MediaRole | null }
  | { type: 'edit-field'; stableId: string; field: 'recordedWith'; value: MediaRecordedWith | null }
  | { type: 'edit-field'; stableId: string; field: 'agentNotes'; value: string }
  | { type: 'reset-field'; stableId: string; field: WalkthroughField }
  | { type: 'choose-exercise'; stableId: string; exerciseStableId: string | null }
  | { type: 'link-staged'; stableId: string; message: string }
  | { type: 'link-failed'; stableId: string; error: string }
  | { type: 'applied'; asset: MediaCatalogueItem }
  | { type: 'skipped'; stableId: string }
  | { type: 'failed'; stableId: string; error: string }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'finish' }
  | { type: 'mark-reviewed'; asset: MediaCatalogueItem }
  | { type: 'reset' };

export function createWalkthroughState(): WalkthroughState {
  return { phase: 'idle', order: [], index: 0, items: {}, library: [], libraryVersion: null, libraryState: 'idle' };
}

/** Only Managed Media Assets carry the catalogue version the edit command needs. */
export function isWalkthroughEligible(asset: MediaCatalogueItem) {
  return asset.managementStatus === 'managed' && asset.catalogueVersion !== null;
}

/**
 * What "Select page" does with a catalogue page: the assets the checkbox would
 * accept, and which of those are not yet ticked. Both ends read the same
 * eligibility rule, so a page button never offers an asset the card cannot.
 */
export function pageSelection(order: string[], assets: MediaCatalogueItem[]) {
  const eligible = assets.filter(isWalkthroughEligible);
  const ticked = new Set(order);
  return { eligible, unselected: eligible.filter((asset) => !ticked.has(asset.stableId)) };
}

function newItem(asset: MediaCatalogueItem): WalkthroughItem {
  return {
    asset,
    dictation: '',
    transcript: null,
    transcriptState: 'none',
    inference: null,
    edits: {},
    status: 'pending',
    chosenExerciseStableId: null,
    linkStatus: 'none',
    reviewed: false,
  };
}

function updateItem(state: WalkthroughState, stableId: string, update: (item: WalkthroughItem) => WalkthroughItem): WalkthroughState {
  const item = state.items[stableId];
  if (!item) return state;
  return { ...state, items: { ...state.items, [stableId]: update(item) } };
}

/** A reload may carry an older cached snapshot; never step backwards. */
function isFresher(incoming: MediaCatalogueItem, current: MediaCatalogueItem) {
  const incomingVersion = incoming.catalogueVersion ?? 0;
  const currentVersion = current.catalogueVersion ?? 0;
  if (incomingVersion !== currentVersion) return incomingVersion > currentVersion;
  return JSON.stringify(incoming) !== JSON.stringify(current);
}

export function reduceWalkthrough(state: WalkthroughState, action: WalkthroughAction): WalkthroughState {
  switch (action.type) {
    case 'toggle-select': {
      if (state.phase !== 'idle' && state.phase !== 'selecting') return state;
      const { stableId } = action.asset;
      const selected = state.order.includes(stableId);
      if (action.selected === selected) return state;
      if (action.selected && !isWalkthroughEligible(action.asset)) return state;
      const order = action.selected ? [...state.order, stableId] : state.order.filter((id) => id !== stableId);
      const items = { ...state.items };
      if (action.selected) items[stableId] = newItem(action.asset);
      else delete items[stableId];
      return { ...state, order, items, phase: order.length ? 'selecting' : 'idle' };
    }
    case 'select-many': {
      if (state.phase !== 'idle' && state.phase !== 'selecting') return state;
      const items = { ...state.items };
      const ticked = new Set(state.order);
      const appended: string[] = [];
      for (const asset of action.assets) {
        const { stableId } = asset;
        if (action.selected) {
          if (ticked.has(stableId) || !isWalkthroughEligible(asset)) continue;
          ticked.add(stableId);
          appended.push(stableId);
          items[stableId] = newItem(asset);
        } else if (ticked.delete(stableId)) {
          delete items[stableId];
        }
      }
      // Ticked assets keep their place; newly ticked ones append in the order given.
      const order = [...state.order.filter((stableId) => ticked.has(stableId)), ...appended];
      if (!appended.length && order.length === state.order.length) return state;
      return { ...state, order, items, phase: order.length ? 'selecting' : 'idle' };
    }
    case 'sync-assets': {
      let items: Record<string, WalkthroughItem> = state.items;
      for (const asset of action.assets) {
        const item: WalkthroughItem | undefined = items[asset.stableId];
        if (!item || !isFresher(asset, item.asset)) continue;
        items = { ...items, [asset.stableId]: { ...item, asset } };
      }
      return items === state.items ? state : { ...state, items };
    }
    case 'start':
      if (state.phase !== 'selecting' || !state.order.length) return state;
      return { ...state, phase: 'stepping', index: 0 };
    case 'library-loading':
      return { ...state, libraryState: 'loading', libraryError: undefined };
    case 'library-loaded':
      return {
        ...state,
        libraryState: 'ready',
        libraryError: undefined,
        libraryVersion: action.index.version,
        library: action.index.exercises.map((exercise) => ({ ...exercise, isPrimary: false })),
      };
    case 'library-failed':
      return { ...state, libraryState: 'error', libraryError: action.error };
    case 'set-dictation':
      return updateItem(state, action.stableId, (item) => ({ ...item, dictation: action.dictation }));
    case 'append-dictation': {
      const text = action.text.trim();
      if (!text) return state;
      return updateItem(state, action.stableId, (item) => ({ ...item, dictation: item.dictation.trim() ? `${item.dictation.trimEnd()} ${text}` : text }));
    }
    case 'set-transcript':
      return updateItem(state, action.stableId, (item) => ({
        ...item,
        transcriptState: action.state,
        transcript: action.state === 'ready' ? action.transcript ?? null : item.transcript,
      }));
    case 'set-inference':
      return updateItem(state, action.stableId, (item) => ({ ...item, inference: action.inference }));
    case 'edit-field':
      return updateItem(state, action.stableId, (item) => ({ ...item, edits: { ...item.edits, [action.field]: action.value } }));
    case 'reset-field':
      return updateItem(state, action.stableId, (item) => {
        const edits = { ...item.edits };
        delete edits[action.field];
        return { ...item, edits };
      });
    case 'choose-exercise':
      return updateItem(state, action.stableId, (item) => ({ ...item, chosenExerciseStableId: action.exerciseStableId }));
    case 'link-staged':
      return updateItem(state, action.stableId, (item) => ({ ...item, linkStatus: 'staged', linkMessage: action.message }));
    case 'link-failed':
      return updateItem(state, action.stableId, (item) => ({ ...item, linkStatus: 'failed', linkMessage: action.error }));
    case 'applied':
      return updateItem(state, action.asset.stableId, (item) => ({ ...item, asset: action.asset, status: 'applied', error: undefined }));
    case 'skipped':
      // A save that already happened stays applied; skipping only moves on.
      return updateItem(state, action.stableId, (item) => ({ ...item, status: item.status === 'applied' ? 'applied' : 'skipped', error: undefined }));
    case 'failed':
      return updateItem(state, action.stableId, (item) => ({ ...item, status: 'failed', error: action.error }));
    case 'next':
      if (state.phase !== 'stepping') return state;
      return state.index < state.order.length - 1 ? { ...state, index: state.index + 1 } : { ...state, phase: 'review' };
    case 'previous':
      if (state.phase === 'review' && state.order.length) return { ...state, phase: 'stepping', index: state.order.length - 1 };
      if (state.phase !== 'stepping' || state.index === 0) return state;
      return { ...state, index: state.index - 1 };
    case 'finish':
      return state.phase === 'stepping' ? { ...state, phase: 'review' } : state;
    case 'mark-reviewed':
      return updateItem(state, action.asset.stableId, (item) => ({ ...item, asset: action.asset, reviewed: true }));
    case 'reset':
      return createWalkthroughState();
  }
}

// ---------------------------------------------------------------------------
// Selectors

export function currentItem(state: WalkthroughState): WalkthroughItem | null {
  if (state.phase !== 'stepping') return null;
  const stableId = state.order[state.index];
  return stableId ? state.items[stableId] ?? null : null;
}

export function hasReadyEnglishCaptions(asset: MediaCatalogueItem) {
  return asset.captionTracks.some((track) => track.language === 'en' && track.status === 'ready');
}

function toInferenceExercise(exercise: WalkthroughLibraryExercise, isPrimary: boolean): InferenceExercise {
  return { stableId: exercise.stableId, canonicalName: exercise.canonicalName, isActive: exercise.isActive, isPrimary, tags: exercise.tags, aliases: exercise.aliases };
}

/**
 * Exercises showing this asset: the working Library (baseline plus staged
 * changes) by media identity, plus the production catalogue's attachment names.
 * A name the local Library cannot resolve still counts, as an active Exercise
 * with no tags, so a stale baseline never hides an attachment.
 */
export function attachedExercisesFor(asset: MediaCatalogueItem, library: WalkthroughLibraryExercise[]): InferenceExercise[] {
  const attached = new Map<string, InferenceExercise>();
  for (const exercise of library) {
    const media = exercise.media.find((item) => item.mediaAssetStableId === asset.stableId);
    if (media) attached.set(exercise.stableId, toInferenceExercise(exercise, media.isPrimary));
  }
  const key = (name: string) => name.trim().toLowerCase();
  for (const name of asset.attachedExerciseNames) {
    if ([...attached.values()].some((exercise) => key(exercise.canonicalName) === key(name))) continue;
    const exercise = library.find((candidate) => key(candidate.canonicalName) === key(name));
    attached.set(exercise?.stableId ?? `exercise-name:${name}`, exercise
      ? toInferenceExercise(exercise, false)
      : { stableId: `exercise-name:${name}`, canonicalName: name, isActive: true, isPrimary: false, tags: [], aliases: [] });
  }
  return [...attached.values()];
}

export function inferenceFacts(asset: MediaCatalogueItem, library: WalkthroughLibraryExercise[]): InferenceAssetFacts {
  return {
    stableId: asset.stableId,
    mediaType: asset.mediaType,
    title: asset.title,
    filename: asset.filename,
    description: asset.description,
    sourceNote: asset.sourceNote,
    durationSeconds: asset.durationSeconds,
    containsSpokenInstruction: asset.containsSpokenInstruction,
    captionReady: hasReadyEnglishCaptions(asset),
    mediaRole: asset.mediaRole,
    recordedWith: asset.recordedWith,
    agentNotes: asset.agentNotes,
    agentNotesOrigin: asset.agentNotesOrigin,
    attachedExercises: attachedExercisesFor(asset, library),
  };
}

function resolveClientSessionFilenamePattern(): string | null {
  if (typeof document !== 'undefined') {
    const raw = document.documentElement?.dataset?.coachSessionPattern;
    if (raw && raw.trim()) return raw.trim();
  }
  if (typeof process !== 'undefined') {
    const raw = process.env.CLIENT_SESSION_FILENAME_PATTERN;
    if (raw && raw.trim()) return raw.trim();
  }
  return null;
}

/** Run the shared inference for one item against the loaded Library. */
export function inferItem(
  state: WalkthroughState,
  stableId: string,
  clientSessionFilenamePattern: RegExp | string | null = resolveClientSessionFilenamePattern(),
): AssetInference | null {
  const item = state.items[stableId];
  if (!item) return null;
  const libraryReady = state.libraryState === 'ready' && state.libraryVersion !== null;
  return inferAssetMetadata({
    asset: inferenceFacts(item.asset, state.library),
    dictation: item.dictation,
    transcript: item.transcript,
    libraryExercises: libraryReady ? state.library : undefined,
    clientSessionFilenamePattern,
  });
}

function hasEdit(edits: WalkthroughEdits, field: WalkthroughField) {
  return Object.prototype.hasOwnProperty.call(edits, field);
}

export interface EffectiveFields {
  title: string;
  mediaRole: MediaRole | null;
  recordedWith: MediaRecordedWith | null;
  agentNotes: string | null;
  agentNotesOrigin: AgentNotesOrigin | null;
}

/** What Apply would write: the coach's edits, else the inference, else what the asset holds. */
export function effectiveFields(item: WalkthroughItem): EffectiveFields {
  const { asset, edits, inference } = item;
  const title = hasEdit(edits, 'title')
    ? edits.title ?? ''
    : inference?.title.value ?? asset.title ?? asset.filename ?? asset.providerAssetId;
  const mediaRole = hasEdit(edits, 'mediaRole') ? edits.mediaRole ?? null : inference ? inference.mediaRole.value : asset.mediaRole;
  const recordedWith = hasEdit(edits, 'recordedWith') ? edits.recordedWith ?? null : inference ? inference.recordedWith.value : asset.recordedWith;
  const draft = inference ? inference.agentNotes.value : asset.agentNotes;
  const rawNotes = hasEdit(edits, 'agentNotes') ? edits.agentNotes ?? '' : draft ?? '';
  const agentNotes = rawNotes.trim() ? rawNotes : null;
  return { title, mediaRole, recordedWith, agentNotes, agentNotesOrigin: notesOrigin(item, agentNotes, draft) };
}

/**
 * Notes the agent drafted are `generated`; they become `reviewed` only when the
 * coach rewrites the text. Notes carried over unchanged keep their origin.
 */
function notesOrigin(item: WalkthroughItem, notes: string | null, draft: string | null): AgentNotesOrigin | null {
  if (!notes) return null;
  if (hasEdit(item.edits, 'agentNotes') && notes.trim() !== (draft ?? '').trim()) return 'reviewed';
  if (notes.trim() === (item.asset.agentNotes ?? '').trim() && item.asset.agentNotesOrigin) return item.asset.agentNotesOrigin;
  return 'generated';
}

/**
 * The edit command Apply sends. Everything outside the agent facts echoes
 * `asset` (the route clears an omitted description or source note), and notes
 * someone reviewed are never replaced by a generated draft, which matters when
 * a conflict hands back an asset reviewed since this step began.
 */
export function walkthroughInformation(item: WalkthroughItem, asset: MediaCatalogueItem = item.asset): ManagedInformation {
  const fields = effectiveFields(item);
  const keepReviewed = asset.agentNotesOrigin === 'reviewed' && Boolean(asset.agentNotes?.trim()) && fields.agentNotesOrigin !== 'reviewed';
  return informationWithAgentFacts(asset, {
    title: fields.title,
    mediaRole: fields.mediaRole,
    recordedWith: fields.recordedWith,
    agentNotes: keepReviewed ? asset.agentNotes : fields.agentNotes,
    agentNotesOrigin: keepReviewed ? 'reviewed' : fields.agentNotesOrigin,
  });
}

/** The edit command "Mark reviewed" sends: the asset unchanged except the notes origin. */
export function markReviewedInformation(asset: MediaCatalogueItem): ManagedInformation {
  return informationWithAgentFacts(asset, {
    title: asset.title || asset.filename || asset.providerAssetId,
    mediaRole: asset.mediaRole,
    recordedWith: asset.recordedWith,
    agentNotes: asset.agentNotes,
    agentNotesOrigin: 'reviewed',
  });
}

/** The Exercise "Stage association" would use: the coach's pick, else a confident match. */
export function chosenExercise(item: WalkthroughItem): { stableId: string; canonicalName: string; explicit: boolean } | null {
  const link = item.inference?.exercise;
  if (!link || link.status === 'linked') return null;
  if (item.chosenExerciseStableId) {
    const candidate = link.candidates.find((entry) => entry.stableId === item.chosenExerciseStableId);
    if (candidate) return { stableId: candidate.stableId, canonicalName: candidate.canonicalName, explicit: true };
  }
  const top = link.candidates[0];
  if (link.status === 'matched' && top) return { stableId: top.stableId, canonicalName: top.canonicalName, explicit: false };
  return null;
}

export const NOTES_GENERATED_FLAG = 'Notes drafted, origin generated';
const STATUS_FLAGS = ['Apply failed', 'Association staging failed', 'Skipped', 'Not applied'] as const;
const FIELD_LABELS = { title: 'title', mediaRole: 'media role', recordedWith: 'recorded with' } as const;
/** Flags a staged Exercise association answers (it publishes with the Library). */
const STAGED_LINK_ANSWERS = [/^Exercise match is ambiguous/, /^No Exercise match/, /^No (?:active )?Exercise attached$/];
/**
 * Which inference flags a field edit answers. Coupled to the wording in
 * `mediaMetadataInference`; an unmatched flag simply stays on the list.
 */
const FIELD_FLAG_PATTERNS: Record<keyof typeof FIELD_LABELS, RegExp> = {
  title: /\btitle\b/i,
  mediaRole: /\brole\b/i,
  recordedWith: /coach-recorded|client-session|\bstock\b/i,
};

/** Why an item belongs on the review list, most pressing first. Empty means it does not. */
export function itemFlags(item: WalkthroughItem): string[] {
  const flags: string[] = [];
  if (item.status === 'failed') flags.push('Apply failed');
  if (item.linkStatus === 'failed') flags.push('Association staging failed');
  if (item.status === 'skipped') flags.push('Skipped');
  if (item.status === 'pending') flags.push('Not applied');
  const { inference } = item;
  if (inference) {
    for (const flag of inference.flags) {
      // The notes flag is recomputed from the effective origin below, a staged
      // association answers an ambiguous or missing match, and a field the
      // coach set by hand answers that field's flag.
      if (flag === NOTES_GENERATED_FLAG) continue;
      if (item.linkStatus === 'staged' && STAGED_LINK_ANSWERS.some((pattern) => pattern.test(flag))) continue;
      const answered = (Object.keys(FIELD_FLAG_PATTERNS) as Array<keyof typeof FIELD_FLAG_PATTERNS>)
        .some((field) => hasEdit(item.edits, field) && FIELD_FLAG_PATTERNS[field].test(flag));
      if (answered) continue;
      flags.push(flag);
    }
  }
  const fields = effectiveFields(item);
  if (fields.agentNotes && fields.agentNotesOrigin === 'generated') flags.push(NOTES_GENERATED_FLAG);
  if (inference) {
    const unsure = (Object.keys(FIELD_LABELS) as Array<keyof typeof FIELD_LABELS>)
      .filter((field) => !hasEdit(item.edits, field) && inference[field].confidence !== 'high');
    if (unsure.length) flags.push(`Low confidence: ${unsure.map((field) => FIELD_LABELS[field]).join(', ')}`);
  }
  return [...new Set(flags)];
}

export interface ReviewGroup {
  flag: string;
  stableIds: string[];
}

/**
 * The end-of-batch review list: each unreviewed item that still has a flag,
 * once, under its most pressing flag. Status groups lead; the rest follow in
 * the order they first appear.
 */
export function reviewList(state: WalkthroughState): ReviewGroup[] {
  const groups = new Map<string, string[]>();
  for (const stableId of state.order) {
    const item = state.items[stableId];
    if (!item || item.reviewed) continue;
    const [primary] = itemFlags(item);
    if (!primary) continue;
    const group = groups.get(primary);
    if (group) group.push(stableId);
    else groups.set(primary, [stableId]);
  }
  const rank = (flag: string) => {
    const index = (STATUS_FLAGS as readonly string[]).indexOf(flag);
    return index === -1 ? STATUS_FLAGS.length : index;
  };
  return [...groups]
    .map(([flag, stableIds], position) => ({ flag, stableIds, position }))
    .sort((left, right) => rank(left.flag) - rank(right.flag) || left.position - right.position)
    .map(({ flag, stableIds }) => ({ flag, stableIds }));
}
