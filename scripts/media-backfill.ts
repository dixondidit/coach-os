#!/usr/bin/env -S node --import tsx
/**
 * The batch step of the dictation workflow (issue #212): propose Media Asset
 * titles and the asset-level agent fields (media role, recorded-with, agent
 * notes) for every managed asset, review them as a diff, then publish them
 * through the audited edit route, one Media Action Record per asset.
 *
 *   node --import tsx scripts/media-backfill.ts --label 2026-10-05            # preview (GET only)
 *   node --import tsx scripts/media-backfill.ts --label 2026-10-05 --execute  # publish the reviewed proposals
 *
 *   --label <x>          names every file and command key of the run (default: today)
 *   --fields <list>      title,role,recordedWith,notes (default: all four)
 *   --assets <ids>       only these assets: full stableIds, or their first 8+ characters
 *   --since <ISO date>   only assets uploaded at or after this date (a fresh upload batch)
 *   --include-retired    also propose for retired assets (superseded ones are never touched)
 *   --decisions <file>   decisions file (default docs/media/asset-backfill-decisions-<label>.json)
 *   --proposals <file>   with --execute: the proposals file (default docs/media/asset-backfill-<label>.json)
 *   --execute            apply the proposals file; without it nothing is written to production
 *
 * The inference rules live in src/lib/mediaMetadataInference.ts. This script only
 * assembles the facts they read (catalogue + Library snapshot + caption
 * transcripts), applies the decisions file, and talks to the API. Credentials
 * come from tools/coach-os/.env (COACH_OS_LIBRARY_API_URL, COACH_OS_SERVICE_ID,
 * COACH_OS_SERVICE_SECRET) or the same names in the environment.
 *
 * Idempotent: command keys are `media-backfill:<label>:<stableId>:<payload hash>`,
 * so replaying a finished edit is a no-op, and a re-run skips assets whose
 * current values already equal the proposal.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_NOTES_MAX_LENGTH, AGENT_NOTES_ORIGINS, MEDIA_RECORDED_WITH, MEDIA_ROLES, type AgentNotesOrigin, type MediaRecordedWith, type MediaRole, type MediaType } from '../src/lib/mediaModel';
import {
  inferAssetMetadata,
  transcriptFromVtt,
  type AssetInference,
  type FieldInference,
  type InferenceAssetFacts,
  type InferenceConfidence,
  type InferenceExercise,
} from '../src/lib/mediaMetadataInference';
import type { MediaCatalogueItem } from '../src/lib/mediaCatalogue';
import { readCoachOsEnvironmentFile } from './media-rollout-smoke.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COACH_OS_ENV_PATH = path.join(REPO_ROOT, 'tools/coach-os/.env');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'docs/media');
const PAUSE_MS = 250;
const MAX_COMMAND_KEY_LENGTH = 200;
const MAX_CATALOGUE_PAGES = 100;
/** The edit route's title limit (src/pages/api/admin/media/assets/[stableId]/index.ts). */
const MAX_TITLE_LENGTH = 200;

// ---------------------------------------------------------------------------
// Types

export const BACKFILL_FIELDS = ['title', 'role', 'recordedWith', 'notes'] as const;
export type BackfillField = typeof BACKFILL_FIELDS[number];

/** The key a field takes inside a proposal's `changes` and a PATCH body. */
export type ChangeKey = 'title' | 'mediaRole' | 'recordedWith' | 'agentNotes';
const CHANGE_KEY: Record<BackfillField, ChangeKey> = { title: 'title', role: 'mediaRole', recordedWith: 'recordedWith', notes: 'agentNotes' };
const CHANGE_KEYS: ChangeKey[] = ['title', 'mediaRole', 'recordedWith', 'agentNotes'];

/** What the script reads from a catalogue item; the full MediaCatalogueItem satisfies it. */
export type BackfillItem = Pick<MediaCatalogueItem,
  | 'stableId' | 'provider' | 'mediaType' | 'filename' | 'title' | 'description' | 'sourceNote'
  | 'mediaRole' | 'recordedWith' | 'agentNotes' | 'agentNotesOrigin' | 'durationSeconds' | 'createdAt'
  | 'managementStatus' | 'accessPolicy' | 'lifecycleStatus' | 'supersededByStableId' | 'catalogueVersion'
  | 'containsSpokenInstruction' | 'captionTracks'>;

/** What the script reads from the Library snapshot; the full LibrarySnapshot satisfies it. */
export interface BackfillSnapshot {
  version?: string;
  exercises: Array<{
    stableId: string;
    canonicalName: string;
    isActive: boolean;
    media: Array<{ mediaAssetStableId: string | null; isPrimary: boolean }>;
    tags: Array<{ name: string }>;
    aliases: string[];
  }>;
}

export interface FieldChange<T> {
  from: T | null;
  to: T;
  confidence: InferenceConfidence;
  reason: string;
}

export interface NotesChange extends FieldChange<string> {
  origin: AgentNotesOrigin;
}

export interface ProposalChanges {
  title?: FieldChange<string>;
  mediaRole?: FieldChange<MediaRole>;
  recordedWith?: FieldChange<MediaRecordedWith>;
  agentNotes?: NotesChange;
}

export interface ProposalEcho {
  description: string | null;
  sourceNote: string | null;
  accessPolicy: 'private' | 'public' | null;
  lifecycleStatus: 'active' | 'retired';
}

export interface BackfillProposal {
  stableId: string;
  /** The asset's current title, for reading the file. */
  title: string | null;
  mediaType: MediaType;
  changes: ProposalChanges;
  flags: string[];
  needsReview: boolean;
  expectedCatalogueVersion: number;
  echo: ProposalEcho;
}

export interface BackfillOptions {
  label: string;
  fields: BackfillField[];
  assets: string[] | null;
  since: string | null;
  includeRetired: boolean;
  decisionsPath: string | null;
  proposalsPath: string | null;
  execute: boolean;
  /** Where the proposals, review and report files go; the Media Asset backups go under `<outDir>/plan-backups/<label>`. */
  outDir?: string;
}

export interface BackfillConfig {
  baseUrl: string;
  headers: Record<string, string>;
  clientSessionFilenamePattern?: string | null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RunDependencies {
  fetchImplementation?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  write?: (text: string) => void;
}

// ---------------------------------------------------------------------------
// Configuration and arguments

export function readConfiguration(environment: Record<string, string | undefined>): BackfillConfig {
  const required = (name: string) => {
    const value = environment[name]?.trim();
    if (!value) throw new Error(`${name} is required (tools/coach-os/.env or the environment)`);
    return value;
  };
  const baseUrl = new URL(required('COACH_OS_LIBRARY_API_URL'));
  if (baseUrl.protocol !== 'https:' || baseUrl.username || baseUrl.password) {
    throw new Error('COACH_OS_LIBRARY_API_URL must be an HTTPS origin without embedded credentials');
  }
  return {
    baseUrl: baseUrl.origin,
    headers: {
      'Content-Type': 'application/json',
      'CF-Access-Client-Id': required('COACH_OS_SERVICE_ID'),
      'CF-Access-Client-Secret': required('COACH_OS_SERVICE_SECRET'),
    },
    clientSessionFilenamePattern: environment.CLIENT_SESSION_FILENAME_PATTERN?.trim() || null,
  };
}

export function defaultOptions(overrides: Partial<BackfillOptions> = {}): BackfillOptions {
  return {
    label: new Date().toISOString().slice(0, 10),
    fields: [...BACKFILL_FIELDS],
    assets: null,
    since: null,
    includeRetired: false,
    decisionsPath: null,
    proposalsPath: null,
    execute: false,
    ...overrides,
  };
}

const USAGE = 'Usage: node --import tsx scripts/media-backfill.ts [--label <x>] [--fields title,role,recordedWith,notes] [--assets <id,...>] [--since <ISO date>] [--include-retired] [--decisions <file>] [--proposals <file>] [--execute]';

export function parseArguments(argv: string[]): BackfillOptions {
  const options = defaultOptions();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = () => {
      const next = argv[++index];
      if (!next || next.startsWith('--')) throw new Error(`${argument} needs a value`);
      return next;
    };
    if (argument === '--execute') options.execute = true;
    else if (argument === '--include-retired') options.includeRetired = true;
    else if (argument === '--label') options.label = value();
    else if (argument === '--fields') {
      const fields = value().split(',').map((field) => field.trim()).filter(Boolean);
      const unknown = fields.filter((field) => !(BACKFILL_FIELDS as readonly string[]).includes(field));
      if (unknown.length || !fields.length) throw new Error(`--fields takes ${BACKFILL_FIELDS.join(', ')} (got ${unknown.join(', ') || 'nothing'})`);
      options.fields = BACKFILL_FIELDS.filter((field) => fields.includes(field));
    }
    else if (argument === '--assets') {
      const assets = value().split(',').map((id) => id.trim()).filter(Boolean);
      if (!assets.length) throw new Error('--assets needs at least one stableId');
      options.assets = assets;
    }
    else if (argument === '--since') {
      const since = value();
      if (Number.isNaN(Date.parse(since))) throw new Error('--since must be an ISO date such as 2026-10-01');
      options.since = since;
    }
    else if (argument === '--decisions') options.decisionsPath = value();
    else if (argument === '--proposals') options.proposalsPath = value();
    else throw new Error(`Unknown option ${argument}\n${USAGE}`);
  }
  if (!/^[A-Za-z0-9._-]{1,60}$/.test(options.label)) throw new Error('--label must be 1-60 plain characters (letters, digits, . _ -)');
  return options;
}

// ---------------------------------------------------------------------------
// Facts

/** Attach the Exercises a Media Asset is on (snapshot media -> catalogue stableId) and its caption readiness. */
export function buildFacts(item: BackfillItem, snapshot: BackfillSnapshot): InferenceAssetFacts {
  const attached = new Map<string, InferenceExercise>();
  for (const exercise of snapshot.exercises) {
    for (const media of exercise.media ?? []) {
      if (media.mediaAssetStableId !== item.stableId) continue;
      const existing = attached.get(exercise.stableId);
      if (existing) {
        existing.isPrimary = existing.isPrimary || media.isPrimary;
        continue;
      }
      attached.set(exercise.stableId, {
        stableId: exercise.stableId,
        canonicalName: exercise.canonicalName,
        isActive: exercise.isActive,
        isPrimary: media.isPrimary,
        tags: (exercise.tags ?? []).map((tag) => tag.name),
        aliases: [...(exercise.aliases ?? [])],
      });
    }
  }
  return {
    stableId: item.stableId,
    mediaType: item.mediaType,
    title: item.title,
    filename: item.filename,
    description: item.description,
    sourceNote: item.sourceNote,
    durationSeconds: item.durationSeconds,
    containsSpokenInstruction: item.containsSpokenInstruction,
    captionReady: (item.captionTracks ?? []).some((track) => track.language === 'en' && track.status === 'ready'),
    mediaRole: item.mediaRole,
    recordedWith: item.recordedWith,
    agentNotes: item.agentNotes,
    agentNotesOrigin: item.agentNotesOrigin,
    attachedExercises: [...attached.values()],
  };
}

// ---------------------------------------------------------------------------
// Decisions

export interface Decisions {
  rules: {
    lowercaseWebpStill: 'stock' | 'coach' | 'ai-generated' | null;
    programmeSourceNote: 'coach' | 'client-session' | null;
    longSilentVideo: 'demonstration' | 'reference' | null;
  };
  assets: Record<string, { title?: string; mediaRole?: MediaRole; recordedWith?: MediaRecordedWith }>;
}

export const EMPTY_DECISIONS: Decisions = { rules: { lowercaseWebpStill: null, programmeSourceNote: null, longSilentVideo: null }, assets: {} };

const RULE_VALUES = {
  lowercaseWebpStill: ['stock', 'coach', 'ai-generated'],
  programmeSourceNote: ['coach', 'client-session'],
  longSilentVideo: ['demonstration', 'reference'],
} as const;

/** The flag text each rule resolves (from mediaMetadataInference's inferRecordedWith / inferRole). */
const RULE_FLAG: Record<keyof Decisions['rules'], RegExp> = {
  lowercaseWebpStill: /^Lower-case webp still/,
  programmeSourceNote: /^Source note names a client.s programme/,
  longSilentVideo: /^Long silent video/,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate a decisions file; a typo in a rule or value fails loudly rather than silently resolving nothing. */
export function parseDecisions(raw: unknown): Decisions {
  if (!isPlainObject(raw)) throw new Error('Decisions file must be a JSON object with "rules" and "assets"');
  const unknownTop = Object.keys(raw).filter((key) => key !== 'rules' && key !== 'assets' && !key.startsWith('_'));
  if (unknownTop.length) throw new Error(`Decisions file has unknown keys: ${unknownTop.join(', ')}`);
  const rawRules = raw.rules ?? {};
  if (!isPlainObject(rawRules)) throw new Error('Decisions "rules" must be an object');
  const rules: Decisions['rules'] = { lowercaseWebpStill: null, programmeSourceNote: null, longSilentVideo: null };
  for (const [name, value] of Object.entries(rawRules)) {
    if (!(name in RULE_VALUES)) throw new Error(`Unknown decisions rule "${name}" (known: ${Object.keys(RULE_VALUES).join(', ')})`);
    if (value === null || value === undefined) continue;
    const allowed = RULE_VALUES[name as keyof typeof RULE_VALUES] as readonly string[];
    if (typeof value !== 'string' || !allowed.includes(value)) throw new Error(`Decisions rule ${name} must be null or one of ${allowed.join(', ')}`);
    (rules as Record<string, unknown>)[name] = value;
  }
  const rawAssets = raw.assets ?? {};
  if (!isPlainObject(rawAssets)) throw new Error('Decisions "assets" must be an object keyed by stableId');
  const assets: Decisions['assets'] = {};
  for (const [stableId, entry] of Object.entries(rawAssets)) {
    if (!isPlainObject(entry)) throw new Error(`Decisions for ${stableId} must be an object`);
    const unknown = Object.keys(entry).filter((key) => key !== 'title' && key !== 'mediaRole' && key !== 'recordedWith');
    if (unknown.length) throw new Error(`Decisions for ${stableId} have unknown keys: ${unknown.join(', ')}`);
    const decided: Decisions['assets'][string] = {};
    if (entry.title !== undefined) {
      if (typeof entry.title !== 'string' || !entry.title.trim()) throw new Error(`Decisions for ${stableId}: title must be a non-empty string`);
      decided.title = entry.title.trim();
    }
    if (entry.mediaRole !== undefined) {
      if (!(MEDIA_ROLES as readonly unknown[]).includes(entry.mediaRole)) throw new Error(`Decisions for ${stableId}: mediaRole must be one of ${MEDIA_ROLES.join(', ')}`);
      decided.mediaRole = entry.mediaRole as MediaRole;
    }
    if (entry.recordedWith !== undefined) {
      if (!(MEDIA_RECORDED_WITH as readonly unknown[]).includes(entry.recordedWith)) throw new Error(`Decisions for ${stableId}: recordedWith must be one of ${MEDIA_RECORDED_WITH.join(', ')}`);
      decided.recordedWith = entry.recordedWith as MediaRecordedWith;
    }
    assets[stableId] = decided;
  }
  return { rules, assets };
}

/** Which field a flag from the inference module is about; null when it is about none of the four. */
export function flagField(flag: string): BackfillField | null {
  if (/^(?:Title kept|No Exercise attached|No active Exercise attached|Attached to \d+ Exercises|No title or filename)/.test(flag)) return 'title';
  if (/^(?:Video duration unknown|Long silent video)/.test(flag)) return 'role';
  if (/^(?:Source note names|Lower-case webp)/.test(flag)) return 'recordedWith';
  if (/^(?:Notes drafted|Spoken video without)/.test(flag)) return 'notes';
  return null;
}

const NOTES_DRAFT_FLAG = 'Notes drafted, origin generated';

/** Drafted notes open with the role and recorded-with the inference chose; keep that header in step with a decision. */
function rewriteNotesHeader(notes: string, role: MediaRole | null, recordedWith: MediaRecordedWith | null): string {
  const lines = notes.split('\n');
  if (!lines[0]?.startsWith('**Exercise:**')) return notes;
  const hasMeta = lines.length > 1 && lines[1] !== '';
  const parts = hasMeta ? lines[1].split(' · ') : [];
  const upsert = (prefix: '**Role:**' | '**Recorded:**', value: string | null) => {
    if (!value) return;
    const text = `${prefix} ${value}`;
    const at = parts.findIndex((part) => part.startsWith(prefix));
    if (at >= 0) parts[at] = text;
    else if (prefix === '**Role:**') parts.unshift(text);
    else parts.splice(parts.findIndex((part) => part.startsWith('**Role:**')) + 1, 0, text);
  };
  upsert('**Role:**', role);
  upsert('**Recorded:**', recordedWith);
  if (!parts.length) return notes;
  if (hasMeta) lines[1] = parts.join(' · ');
  else lines.splice(1, 0, parts.join(' · '));
  return lines.join('\n');
}

function decided<T>(value: T, current: T | null, reason: string): FieldInference<T> {
  return { value, confidence: 'high', reason, changed: value !== current };
}

/**
 * Apply a decisions file to one inference. A non-null rule resolves the flag it
 * is named for; a per-asset entry overrides its field outright. Either way the
 * value is set at high confidence with the decision as the reason, and the
 * field's flags go. `facts` supplies the current values `changed` compares
 * against (without it the current value is taken to be empty).
 */
export function applyDecisions(inference: AssetInference, decisions: Decisions, facts?: InferenceAssetFacts): AssetInference {
  const result: AssetInference = JSON.parse(JSON.stringify(inference));
  let flags = [...result.flags];
  let touched = false;
  let roleOrRecordedWithDecided = false;

  const dropFlags = (matches: (flag: string) => boolean) => { flags = flags.filter((flag) => !matches(flag)); };
  const setRole = (value: MediaRole, reason: string) => {
    result.mediaRole = decided(value, facts?.mediaRole ?? null, reason);
    touched = true;
    roleOrRecordedWithDecided = true;
  };
  const setRecordedWith = (value: MediaRecordedWith, reason: string) => {
    result.recordedWith = decided(value, facts?.recordedWith ?? null, reason);
    touched = true;
    roleOrRecordedWithDecided = true;
  };

  const { rules } = decisions;
  const ruleReason = (name: string) => `Decision file rule ${name}`;
  if (rules.lowercaseWebpStill && flags.some((flag) => RULE_FLAG.lowercaseWebpStill.test(flag))) {
    setRecordedWith(rules.lowercaseWebpStill, ruleReason('lowercaseWebpStill'));
    dropFlags((flag) => RULE_FLAG.lowercaseWebpStill.test(flag));
  }
  if (rules.programmeSourceNote && flags.some((flag) => RULE_FLAG.programmeSourceNote.test(flag))) {
    setRecordedWith(rules.programmeSourceNote, ruleReason('programmeSourceNote'));
    dropFlags((flag) => RULE_FLAG.programmeSourceNote.test(flag));
  }
  if (rules.longSilentVideo && flags.some((flag) => RULE_FLAG.longSilentVideo.test(flag))) {
    setRole(rules.longSilentVideo, ruleReason('longSilentVideo'));
    dropFlags((flag) => RULE_FLAG.longSilentVideo.test(flag));
  }

  const entry = decisions.assets[inference.stableId];
  if (entry) {
    const reason = `Decision file entry for ${inference.stableId}`;
    if (entry.title !== undefined) {
      result.title = decided(entry.title, facts?.title?.trim() || null, reason);
      dropFlags((flag) => flagField(flag) === 'title');
      touched = true;
    }
    if (entry.mediaRole !== undefined) {
      setRole(entry.mediaRole, reason);
      dropFlags((flag) => flagField(flag) === 'role');
    }
    if (entry.recordedWith !== undefined) {
      setRecordedWith(entry.recordedWith, reason);
      dropFlags((flag) => flagField(flag) === 'recordedWith');
    }
  }

  if (roleOrRecordedWithDecided && result.agentNotes.changed && result.agentNotes.value) {
    result.agentNotes.value = rewriteNotesHeader(result.agentNotes.value, result.mediaRole.value, result.recordedWith.value);
  }
  result.flags = flags;
  if (touched) {
    const notesGenerated = Boolean(result.agentNotes.value) && (facts ? facts.agentNotesOrigin !== 'reviewed' : true);
    result.needsReview = [result.title, result.mediaRole, result.recordedWith, result.agentNotes].some((field) => field.confidence !== 'high')
      || flags.length > 0
      || notesGenerated;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Planning

export interface PlanOptions {
  fields: BackfillField[];
  assets?: string[] | null;
  since?: string | null;
  includeRetired?: boolean;
  decisions?: Decisions;
  clientSessionFilenamePattern?: RegExp | string | null;
}

export interface ExclusionCounts {
  discovered: number;
  superseded: number;
  retired: number;
  /** Managed assets left out by --assets or --since. */
  filtered: number;
}

export interface UnchangedFlagged {
  stableId: string;
  title: string | null;
  mediaType: MediaType;
  flags: string[];
}

export interface PlanResult {
  proposals: BackfillProposal[];
  /** Managed, non-superseded assets that went through inference. */
  considered: number;
  excluded: ExclusionCounts;
  /** Considered assets with no proposed change that still carry a flag for a selected field. */
  unchangedFlagged: UnchangedFlagged[];
  /** stableIds in the decisions file that match no catalogue item. */
  unknownDecisionAssets: string[];
}

/** `media-asset:cloudflare-images:<uuid>` -> `<uuid>`; adopted assets keep the provider id as their identity. */
const idTail = (stableId: string) => stableId.replace(/^media-asset:/, '').replace(/^cloudflare-(?:images|stream):/, '');

function matchesAssetFilter(stableId: string, filter: string[]): boolean {
  const bare = stableId.replace(/^media-asset:/, '');
  return filter.some((id) => id === stableId
    || `media-asset:${id}` === stableId
    || (id.length >= 8 && (idTail(stableId).startsWith(id) || bare.startsWith(id))));
}

/** Managed, non-superseded (and active unless asked) assets that pass --assets and --since. */
export function selectAssets<T extends BackfillItem>(items: T[], options: Pick<PlanOptions, 'assets' | 'since' | 'includeRetired'>): { selected: T[]; excluded: ExclusionCounts } {
  const excluded: ExclusionCounts = { discovered: 0, superseded: 0, retired: 0, filtered: 0 };
  const sinceMs = options.since ? Date.parse(options.since) : null;
  const selected: T[] = [];
  for (const item of items) {
    if (item.managementStatus !== 'managed' || item.catalogueVersion === null) { excluded.discovered += 1; continue; }
    if (item.supersededByStableId) { excluded.superseded += 1; continue; }
    if (item.lifecycleStatus !== 'active' && !options.includeRetired) { excluded.retired += 1; continue; }
    if (options.assets && !matchesAssetFilter(item.stableId, options.assets)) { excluded.filtered += 1; continue; }
    if (sinceMs !== null) {
      const uploaded = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
      if (!(uploaded >= sinceMs)) { excluded.filtered += 1; continue; }
    }
    selected.push(item);
  }
  return { selected, excluded };
}

const INFERENCE_KEY: Record<BackfillField, 'title' | 'mediaRole' | 'recordedWith' | 'agentNotes'> = {
  title: 'title', role: 'mediaRole', recordedWith: 'recordedWith', notes: 'agentNotes',
};

/**
 * Run inference over the selected assets, apply the decisions, keep only the
 * selected fields and drop assets with nothing left to change. Flags and
 * `needsReview` are scoped to the same fields, so a title-only pass is not
 * cluttered with role flags.
 */
export function planBackfill(
  items: BackfillItem[],
  snapshot: BackfillSnapshot,
  transcripts: Record<string, string>,
  options: PlanOptions,
): PlanResult {
  const decisions = options.decisions ?? EMPTY_DECISIONS;
  const fields = options.fields;
  const { selected, excluded } = selectAssets(items, options);
  const proposals: BackfillProposal[] = [];
  const unchangedFlagged: UnchangedFlagged[] = [];

  for (const item of selected) {
    const facts = buildFacts(item, snapshot);
    const transcript = fields.includes('notes') ? transcripts[item.stableId] || null : null;
    const inference = applyDecisions(
      inferAssetMetadata({
        asset: facts,
        transcript,
        clientSessionFilenamePattern: options.clientSessionFilenamePattern,
      }),
      decisions,
      facts,
    );

    const changes: ProposalChanges = {};
    if (fields.includes('title') && inference.title.changed && inference.title.value) {
      changes.title = { from: item.title, to: inference.title.value, confidence: inference.title.confidence, reason: inference.title.reason };
    }
    if (fields.includes('role') && inference.mediaRole.changed && inference.mediaRole.value) {
      changes.mediaRole = { from: item.mediaRole, to: inference.mediaRole.value, confidence: inference.mediaRole.confidence, reason: inference.mediaRole.reason };
    }
    if (fields.includes('recordedWith') && inference.recordedWith.changed && inference.recordedWith.value) {
      changes.recordedWith = { from: item.recordedWith, to: inference.recordedWith.value, confidence: inference.recordedWith.confidence, reason: inference.recordedWith.reason };
    }
    if (fields.includes('notes') && inference.agentNotes.changed && inference.agentNotes.value) {
      changes.agentNotes = { from: item.agentNotes, to: inference.agentNotes.value, confidence: inference.agentNotes.confidence, reason: inference.agentNotes.reason, origin: 'generated' };
    }

    const flags = inference.flags.filter((flag) => {
      const field = flagField(flag);
      return field === null || fields.includes(field);
    });
    const notesGenerated = fields.includes('notes') && Boolean(inference.agentNotes.value) && item.agentNotesOrigin !== 'reviewed';
    const needsReview = fields.some((field) => inference[INFERENCE_KEY[field]].confidence !== 'high') || flags.length > 0 || notesGenerated;

    if (!Object.keys(changes).length) {
      if (flags.length) unchangedFlagged.push({ stableId: item.stableId, title: item.title, mediaType: item.mediaType, flags });
      continue;
    }
    proposals.push({
      stableId: item.stableId,
      title: item.title,
      mediaType: item.mediaType,
      changes,
      flags,
      needsReview,
      expectedCatalogueVersion: item.catalogueVersion as number,
      echo: {
        description: item.description,
        sourceNote: item.sourceNote,
        accessPolicy: item.accessPolicy,
        lifecycleStatus: item.lifecycleStatus,
      },
    });
  }

  const known = new Set(items.map((item) => item.stableId));
  const unknownDecisionAssets = Object.keys(decisions.assets).filter((stableId) => !known.has(stableId));
  return { proposals, considered: selected.length, excluded, unchangedFlagged, unknownDecisionAssets };
}

// ---------------------------------------------------------------------------
// The edit request

export interface PatchPayload {
  title: string;
  description: string | null;
  sourceNote: string | null;
  accessPolicy: 'private' | 'public';
  lifecycleStatus: 'active' | 'retired';
  expectedCatalogueVersion: number;
  mediaRole?: MediaRole;
  recordedWith?: MediaRecordedWith;
  agentNotes?: string;
  agentNotesOrigin?: AgentNotesOrigin;
}

/** The slice of an asset the request is built from; a catalogue item or a 409's `currentAsset` both fit. */
export type CurrentAsset = Pick<BackfillItem, 'title' | 'description' | 'sourceNote' | 'accessPolicy' | 'lifecycleStatus' | 'catalogueVersion' | 'mediaRole' | 'recordedWith' | 'agentNotes' | 'agentNotesOrigin'>;

/**
 * The PATCH body for one proposal. The edit route clears an omitted
 * description or source note, so those (and access policy and lifecycle, which
 * must equal the current values) are always echoed from the asset as it is now.
 * Only the changed fields are sent; omitted role, recorded-with and notes keep.
 * Notes always travel with their origin. `only` narrows to a subset of the
 * proposal's changes (the ones not already applied).
 */
export function patchPayload(proposal: BackfillProposal, current: CurrentAsset, only?: ChangeKey[]): PatchPayload {
  const wants = (key: ChangeKey) => Boolean(proposal.changes[key]) && (!only || only.includes(key));
  const title = (wants('title') ? proposal.changes.title?.to : null) || current.title;
  if (!title || !title.trim()) throw new Error('the asset has no title and none is proposed');
  const accessPolicy = current.accessPolicy ?? proposal.echo.accessPolicy;
  if (!accessPolicy) throw new Error('the asset has no access policy to echo');
  const payload: PatchPayload = {
    title: title.trim(),
    description: current.description ?? null,
    sourceNote: current.sourceNote ?? null,
    accessPolicy,
    lifecycleStatus: current.lifecycleStatus,
    expectedCatalogueVersion: current.catalogueVersion as number,
  };
  if (wants('mediaRole') && proposal.changes.mediaRole) payload.mediaRole = proposal.changes.mediaRole.to;
  if (wants('recordedWith') && proposal.changes.recordedWith) payload.recordedWith = proposal.changes.recordedWith.to;
  if (wants('agentNotes') && proposal.changes.agentNotes) {
    payload.agentNotes = proposal.changes.agentNotes.to;
    payload.agentNotesOrigin = proposal.changes.agentNotes.origin ?? 'generated';
  }
  return payload;
}

/** `media-backfill:<label>:<stableId>:<sha256(payload)[:8]>`; the same payload always yields the same key. */
export function commandKey(label: string, stableId: string, payload: PatchPayload): string {
  const hash = createHash('sha256').update(JSON.stringify(payload, Object.keys(payload).sort())).digest('hex').slice(0, 8);
  const key = `media-backfill:${label}:${stableId}:${hash}`;
  if (key.length > MAX_COMMAND_KEY_LENGTH) throw new Error(`command key for ${stableId} is ${key.length} characters; the limit is ${MAX_COMMAND_KEY_LENGTH}`);
  return key;
}

// ---------------------------------------------------------------------------
// Proposals file

export interface ProposalsFile {
  label: string;
  generatedAt: string;
  baseUrl: string;
  catalogueCount: number;
  proposals: BackfillProposal[];
}

/** Read back a proposals file a person may have edited; refuse anything the edit route would reject. */
export function parseProposals(raw: unknown): ProposalsFile {
  if (!isPlainObject(raw) || !Array.isArray(raw.proposals)) throw new Error('Proposals file must be an object with a "proposals" array');
  const proposals = raw.proposals.map((entry: unknown, index: number): BackfillProposal => {
    const where = `proposals[${index}]`;
    if (!isPlainObject(entry) || typeof entry.stableId !== 'string' || !entry.stableId) throw new Error(`${where} has no stableId`);
    const id = entry.stableId;
    if (!isPlainObject(entry.changes)) throw new Error(`${id}: changes must be an object`);
    const changes: ProposalChanges = {};
    for (const [key, change] of Object.entries(entry.changes)) {
      if (!(CHANGE_KEYS as string[]).includes(key)) throw new Error(`${id}: unknown change "${key}"`);
      if (!isPlainObject(change) || typeof change.to !== 'string' || !change.to.trim()) throw new Error(`${id}: ${key}.to must be a non-empty string`);
      if (key === 'title' && change.to.trim().length > MAX_TITLE_LENGTH) throw new Error(`${id}: title.to is longer than ${MAX_TITLE_LENGTH} characters`);
      if (key === 'agentNotes' && change.to.trim().length > AGENT_NOTES_MAX_LENGTH) throw new Error(`${id}: agentNotes.to is longer than ${AGENT_NOTES_MAX_LENGTH} characters`);
      const base = {
        from: typeof change.from === 'string' ? change.from : null,
        confidence: (['high', 'medium', 'low'] as const).find((level) => level === change.confidence) ?? 'low',
        reason: typeof change.reason === 'string' ? change.reason : '',
      };
      if (key === 'mediaRole') {
        if (!(MEDIA_ROLES as readonly string[]).includes(change.to)) throw new Error(`${id}: mediaRole.to must be one of ${MEDIA_ROLES.join(', ')}`);
        changes.mediaRole = { ...base, from: base.from as MediaRole | null, to: change.to as MediaRole };
      } else if (key === 'recordedWith') {
        if (!(MEDIA_RECORDED_WITH as readonly string[]).includes(change.to)) throw new Error(`${id}: recordedWith.to must be one of ${MEDIA_RECORDED_WITH.join(', ')}`);
        changes.recordedWith = { ...base, from: base.from as MediaRecordedWith | null, to: change.to as MediaRecordedWith };
      } else if (key === 'agentNotes') {
        const origin = change.origin === undefined ? 'generated' : change.origin;
        if (!(AGENT_NOTES_ORIGINS as readonly unknown[]).includes(origin)) throw new Error(`${id}: agentNotes.origin must be one of ${AGENT_NOTES_ORIGINS.join(', ')}`);
        changes.agentNotes = { ...base, to: change.to, origin: origin as AgentNotesOrigin };
      } else {
        changes.title = { ...base, to: change.to.trim() };
      }
    }
    if (!Object.keys(changes).length) throw new Error(`${id}: no changes; delete the proposal instead`);
    if (!Number.isInteger(entry.expectedCatalogueVersion) || (entry.expectedCatalogueVersion as number) < 1) throw new Error(`${id}: expectedCatalogueVersion must be a positive integer`);
    const echo = isPlainObject(entry.echo) ? entry.echo : {};
    return {
      stableId: id,
      title: typeof entry.title === 'string' ? entry.title : null,
      mediaType: entry.mediaType as MediaType,
      changes,
      flags: Array.isArray(entry.flags) ? entry.flags.filter((flag): flag is string => typeof flag === 'string') : [],
      needsReview: entry.needsReview === true,
      expectedCatalogueVersion: entry.expectedCatalogueVersion as number,
      echo: {
        description: typeof echo.description === 'string' ? echo.description : null,
        sourceNote: typeof echo.sourceNote === 'string' ? echo.sourceNote : null,
        accessPolicy: echo.accessPolicy === 'private' || echo.accessPolicy === 'public' ? echo.accessPolicy : null,
        lifecycleStatus: echo.lifecycleStatus === 'retired' ? 'retired' : 'active',
      },
    };
  });
  const ids = proposals.map((proposal) => proposal.stableId);
  if (new Set(ids).size !== ids.length) throw new Error('Proposals file lists the same asset more than once');
  return {
    label: typeof raw.label === 'string' ? raw.label : '',
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : '',
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
    catalogueCount: typeof raw.catalogueCount === 'number' ? raw.catalogueCount : 0,
    proposals,
  };
}

// ---------------------------------------------------------------------------
// HTTP

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return { error: `HTTP ${response.status} with a non-JSON response` };
  }
}

async function getJson(config: BackfillConfig, pathname: string, fetchImplementation: FetchLike, search?: Record<string, string>): Promise<Record<string, unknown>> {
  const url = new URL(pathname, config.baseUrl);
  for (const [name, value] of Object.entries(search ?? {})) url.searchParams.set(name, value);
  const response = await fetchImplementation(url.toString(), { method: 'GET', headers: config.headers });
  const payload = await readJson(response);
  if (!response.ok) throw new HttpError(response.status, `${pathname}: HTTP ${response.status} ${payload.error ?? ''}`.trim());
  return payload;
}

/** One catalogue read per run: every call runs live provider discovery. */
export async function fetchCatalogue(config: BackfillConfig, fetchImplementation: FetchLike): Promise<BackfillItem[]> {
  const items: BackfillItem[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_CATALOGUE_PAGES; page += 1) {
    const payload: Record<string, unknown> = await getJson(config, '/api/admin/media/catalogue', fetchImplementation, { pageSize: '10000', ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(payload.assets)) throw new Error('catalogue: the response has no assets array; its shape differs from what this script expects');
    items.push(...(payload.assets as BackfillItem[]));
    cursor = typeof payload.nextCursor === 'string' && payload.nextCursor ? payload.nextCursor : null;
    if (!cursor || payload.complete === true) break;
  }
  return items;
}

export async function fetchSnapshot(config: BackfillConfig, fetchImplementation: FetchLike): Promise<BackfillSnapshot> {
  const payload = await getJson(config, '/api/admin/library/snapshot', fetchImplementation);
  if (!Array.isArray(payload.exercises)) throw new Error('snapshot: the response has no exercises array; its shape differs from what this script expects');
  return payload as unknown as BackfillSnapshot;
}

// ---------------------------------------------------------------------------
// Transcripts

const safeFileName = (stableId: string) => stableId.replace(/[^A-Za-z0-9._-]/g, '_');

/** Stream videos with a ready English track: the only assets that have a transcript to read. */
export function transcriptTargets(items: BackfillItem[]): BackfillItem[] {
  return items.filter((item) => item.mediaType === 'video'
    && item.provider === 'cloudflare-stream'
    && (item.captionTracks ?? []).some((track) => track.language === 'en' && track.status === 'ready'));
}

interface TranscriptOutcome {
  transcripts: Record<string, string>;
  fetched: number;
  cached: number;
  warnings: string[];
}

/** Sequential and polite; a failed asset is a warning, not a stop. Raw VTT is cached per label and reused. */
async function loadTranscripts(
  config: BackfillConfig,
  targets: BackfillItem[],
  cacheDirectory: string,
  fetchImplementation: FetchLike,
  sleep: (ms: number) => Promise<void>,
): Promise<TranscriptOutcome> {
  const outcome: TranscriptOutcome = { transcripts: {}, fetched: 0, cached: 0, warnings: [] };
  if (!targets.length) return outcome;
  mkdirSync(cacheDirectory, { recursive: true });
  for (const item of targets) {
    const cachePath = path.join(cacheDirectory, `${safeFileName(item.stableId)}.vtt`);
    let vtt: string | null = null;
    if (existsSync(cachePath)) {
      vtt = readFileSync(cachePath, 'utf8');
      outcome.cached += 1;
    } else {
      try {
        const response = await fetchImplementation(new URL(`/api/admin/media/assets/${encodeURIComponent(item.stableId)}/captions/en/vtt`, config.baseUrl).toString(), { method: 'GET', headers: config.headers });
        if (!response.ok) throw new HttpError(response.status, `HTTP ${response.status}`);
        vtt = await response.text();
        writeFileSync(cachePath, vtt);
        outcome.fetched += 1;
      } catch (error) {
        outcome.warnings.push(`transcript for ${item.stableId} (${item.title ?? item.filename ?? 'untitled'}): ${error instanceof Error ? error.message : String(error)}`);
      }
      await sleep(PAUSE_MS);
    }
    const text = vtt ? transcriptFromVtt(vtt) : '';
    if (text) outcome.transcripts[item.stableId] = text;
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Review document

const shortId = (stableId: string) => idTail(stableId).slice(0, 8);
const CONFIDENCE_RANK: Record<InferenceConfidence, number> = { low: 0, medium: 1, high: 2 };

function cell(text: string | null | undefined, limit = 110): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  const cut = flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
  return cut.replace(/\|/g, '\\|') || '—';
}

function countBy<T>(values: T[], key: (value: T) => string): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(key(value), (counts.get(key(value)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const FIELD_HEADINGS: Record<ChangeKey, string> = {
  title: 'Title',
  mediaRole: 'Media role',
  recordedWith: 'Recorded with',
  agentNotes: 'Agent notes (origin: generated)',
};

/** The one-line advice under a flag heading: which decisions rule clears it, if one does. */
function flagAdvice(flag: string): string {
  for (const [name, pattern] of Object.entries(RULE_FLAG)) {
    if (pattern.test(flag)) return `Resolve all at once with the decisions rule \`${name}\`, or one at a time with a per-asset entry.`;
  }
  switch (flagField(flag)) {
    case 'title': return 'Set `title` per asset in the decisions file, or attach the asset to an Exercise and re-run.';
    case 'role': return 'Set `mediaRole` per asset in the decisions file.';
    case 'recordedWith': return 'Set `recordedWith` per asset in the decisions file.';
    case 'notes': return 'Generate a caption track first, or write the notes in Coach OS.';
    default: return '';
  }
}

function changeSummary(proposal: BackfillProposal): string {
  const parts: string[] = [];
  const { changes } = proposal;
  if (changes.title) parts.push(`title → "${changes.title.to}" (${changes.title.confidence})`);
  if (changes.mediaRole) parts.push(`mediaRole ${changes.mediaRole.to} (${changes.mediaRole.confidence})`);
  if (changes.recordedWith) parts.push(`recordedWith ${changes.recordedWith.to} (${changes.recordedWith.confidence})`);
  if (changes.agentNotes) parts.push(`notes (${changes.agentNotes.origin})`);
  return parts.join(', ');
}

const assetLine = (proposal: BackfillProposal) => `- \`${shortId(proposal.stableId)}\` ${proposal.title ? `"${proposal.title}"` : '(untitled)'} · ${proposal.mediaType} · ${changeSummary(proposal)}`;

export interface ReviewInput {
  label: string;
  generatedAt: string;
  baseUrl: string;
  options: Pick<BackfillOptions, 'fields' | 'assets' | 'since' | 'includeRetired'>;
  catalogueCount: number;
  plan: PlanResult;
  transcripts: { fetched: number; cached: number; warnings: string[] };
}

export function renderReview(input: ReviewInput): string {
  const { plan } = input;
  const { proposals } = plan;
  const lines: string[] = [];
  const out = (text = '') => lines.push(text);
  const filters = [
    input.options.assets ? `assets ${input.options.assets.join(', ')}` : null,
    input.options.since ? `uploaded since ${input.options.since}` : null,
    input.options.includeRetired ? 'retired included' : null,
  ].filter(Boolean).join('; ') || 'none (all managed, active, non-superseded assets)';

  out(`# Media Asset backfill review: ${input.label}`);
  out();
  out(`Generated ${input.generatedAt} against ${input.baseUrl}. Fields: ${input.options.fields.join(', ')}. Filters: ${filters}.`);
  out(`Edit \`to\` values or delete proposals in \`asset-backfill-${input.label}.json\` before running \`--execute\`; nothing here has been written to production.`);
  out();
  out('## Counts');
  out();
  out(`- Catalogue assets: ${input.catalogueCount}`);
  out(`- Considered (managed, non-superseded${input.options.includeRetired ? '' : ', active'}): ${plan.considered}`);
  out(`- Excluded: ${plan.excluded.discovered} discovered · ${plan.excluded.superseded} superseded · ${plan.excluded.retired} retired · ${plan.excluded.filtered} filtered out`);
  out(`- Proposals: ${proposals.length} (${plan.considered - proposals.length} considered assets need no change)`);
  out(`- Needing review: ${proposals.filter((proposal) => proposal.needsReview).length} of ${proposals.length} proposals`);
  out(`- Transcripts: ${input.transcripts.fetched} fetched, ${input.transcripts.cached} from cache, ${input.transcripts.warnings.length} failed`);
  out();
  out('| Field | Proposals | high | medium | low |');
  out('|---|---|---|---|---|');
  for (const key of CHANGE_KEYS) {
    if (!input.options.fields.some((field) => CHANGE_KEY[field] === key)) continue;
    const changed = proposals.map((proposal) => proposal.changes[key]).filter((change): change is NonNullable<typeof change> => Boolean(change));
    const at = (level: InferenceConfidence) => changed.filter((change) => change.confidence === level).length;
    out(`| ${FIELD_HEADINGS[key]} | ${changed.length} | ${at('high')} | ${at('medium')} | ${at('low')} |`);
  }
  for (const key of ['mediaRole', 'recordedWith'] as const) {
    const changed = proposals.map((proposal) => proposal.changes[key]).filter((change): change is NonNullable<typeof change> => Boolean(change));
    if (!changed.length) continue;
    out();
    out(`**${FIELD_HEADINGS[key]}, by value**`);
    out();
    for (const [value, count] of countBy(changed, (change) => change.to)) out(`- \`${value}\`: ${count}`);
  }

  for (const key of CHANGE_KEYS) {
    if (!input.options.fields.some((field) => CHANGE_KEY[field] === key)) continue;
    const rows = proposals
      .filter((proposal) => proposal.changes[key])
      .map((proposal) => ({ proposal, change: proposal.changes[key] as FieldChange<string> }))
      .sort((a, b) => CONFIDENCE_RANK[a.change.confidence] - CONFIDENCE_RANK[b.change.confidence] || (a.proposal.title ?? '').localeCompare(b.proposal.title ?? ''));
    out();
    out(`## ${FIELD_HEADINGS[key]} (${rows.length})`);
    out();
    if (!rows.length) { out('Nothing to change.'); continue; }
    out('| Asset | Type | From → to | Confidence | Reason |');
    out('|---|---|---|---|---|');
    for (const { proposal, change } of rows) {
      const from = key === 'agentNotes' ? (change.from ? `(${change.from.length} chars)` : '—') : cell(change.from, 60);
      const to = key === 'agentNotes' ? `(${change.to.length} chars) ${cell(change.to, 70)}` : cell(change.to, 60);
      out(`| \`${shortId(proposal.stableId)}\` | ${proposal.mediaType} | ${from} → ${to} | ${change.confidence} | ${cell(change.reason, 120)} |`);
    }
  }

  out();
  out('## End-of-batch review list');
  out();
  const reviewing = proposals.filter((proposal) => proposal.needsReview);
  out(`${reviewing.length} of ${proposals.length} proposals need a person's eyes before \`--execute\`.`);
  const byFlag = new Map<string, BackfillProposal[]>();
  for (const proposal of reviewing) {
    for (const flag of proposal.flags) {
      if (flag === NOTES_DRAFT_FLAG) continue;
      byFlag.set(flag, [...(byFlag.get(flag) ?? []), proposal]);
    }
  }
  // Notes drafted from a transcript are always low confidence; they have their own list below.
  const lowConfidenceOnly = reviewing.filter((proposal) => !proposal.flags.some((flag) => flag !== NOTES_DRAFT_FLAG)
    && (['title', 'mediaRole', 'recordedWith'] as const).some((key) => {
      const change = proposal.changes[key];
      return change !== undefined && change.confidence !== 'high';
    }));
  for (const [flag, members] of [...byFlag.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    out();
    out(`### ${flag} (${members.length})`);
    const advice = flagAdvice(flag);
    if (advice) { out(); out(advice); }
    out();
    for (const proposal of members) out(assetLine(proposal));
  }
  if (lowConfidenceOnly.length) {
    out();
    out(`### Below high confidence, no flag (${lowConfidenceOnly.length})`);
    out();
    for (const proposal of lowConfidenceOnly) out(assetLine(proposal));
  }
  const notesGenerated = proposals.filter((proposal) => proposal.changes.agentNotes?.origin === 'generated');
  out();
  out(`### Notes that will be stored as generated (${notesGenerated.length})`);
  out();
  if (notesGenerated.length) out('Generated notes stay on the review list until a person marks them reviewed in Coach OS.');
  if (notesGenerated.length) out();
  for (const proposal of notesGenerated) {
    const notes = proposal.changes.agentNotes as NotesChange;
    out(`- \`${shortId(proposal.stableId)}\` ${proposal.title ? `"${proposal.title}"` : '(untitled)'} · ${proposal.mediaType} · ${notes.to.length} chars · ${notes.reason}`);
  }
  if (!notesGenerated.length) out('None.');
  if (plan.unchangedFlagged.length) {
    out();
    out(`### Flagged, nothing to change (${plan.unchangedFlagged.length}; not in the proposals file)`);
    out();
    const grouped = new Map<string, UnchangedFlagged[]>();
    for (const asset of plan.unchangedFlagged) for (const flag of asset.flags) grouped.set(flag, [...(grouped.get(flag) ?? []), asset]);
    for (const [flag, members] of [...grouped.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
      out(`- ${flag}: ${members.length}${members.length <= 12 ? ` (${members.map((asset) => `\`${shortId(asset.stableId)}\``).join(', ')})` : ''}`);
    }
  }
  if (input.transcripts.warnings.length) {
    out();
    out('### Transcripts that could not be read');
    out();
    for (const warning of input.transcripts.warnings) out(`- ${warning}`);
  }
  if (plan.unknownDecisionAssets.length) {
    out();
    out('### Decisions for assets not in the catalogue');
    out();
    for (const stableId of plan.unknownDecisionAssets) out(`- ${stableId}`);
  }
  out();
  out(`Preview only. Re-run with --execute to publish these ${proposals.length} proposals through the audited edit route (node --import tsx scripts/media-backfill.ts --label ${input.label} --execute).`);
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Execute

export interface ExecuteReport {
  label: string;
  baseUrl: string;
  executed: true;
  startedAt: string;
  finishedAt: string;
  applied: Array<{ stableId: string; fields: ChangeKey[]; actionRecorded: true; catalogueVersion: number | null; replayed: boolean }>;
  skipped: Array<{ stableId: string; reason: string }>;
  failed: Array<{ stableId: string; status: number; error: string }>;
}

const sameText = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').trim() === (b ?? '').trim();
const quote = (value: string | null | undefined) => (value === null || value === undefined ? 'empty' : `"${value.length > 60 ? `${value.slice(0, 59)}…` : value}"`);

type Assessment =
  | { kind: 'applied' }
  | { kind: 'drifted'; reason: string }
  | { kind: 'send'; keys: ChangeKey[] };

/**
 * Decide what to do with a proposal against the asset as it is now: nothing
 * (every value already equals the proposal), skip (the version moved and a field
 * it was going to replace has changed since, or its notes are now reviewed), or
 * send the fields that still differ.
 */
export function assessProposal(proposal: BackfillProposal, current: CurrentAsset): Assessment {
  const pending = CHANGE_KEYS.filter((key) => {
    const change = proposal.changes[key];
    return change && !sameText(current[key], change.to);
  });
  if (!pending.length) return { kind: 'applied' };
  const notes = proposal.changes.agentNotes;
  if (pending.includes('agentNotes') && notes?.origin === 'generated' && current.agentNotesOrigin === 'reviewed') {
    return { kind: 'drifted', reason: 'its notes have been reviewed since the proposal; reviewed notes are never overwritten' };
  }
  if (current.catalogueVersion !== proposal.expectedCatalogueVersion) {
    const drifted = pending.filter((key) => !sameText(current[key], proposal.changes[key]?.from));
    if (drifted.length) {
      const detail = drifted.map((key) => `${key} is now ${quote(current[key])}, proposal assumed ${quote(proposal.changes[key]?.from)}`).join('; ');
      return { kind: 'drifted', reason: `catalogue version moved (${proposal.expectedCatalogueVersion} → ${current.catalogueVersion}) and ${detail}` };
    }
  }
  return { kind: 'send', keys: pending };
}

type EditAttempt =
  | { kind: 'ok'; catalogueVersion: number | null; replayed: boolean }
  | { kind: 'conflict'; currentAsset: CurrentAsset }
  | { kind: 'fail'; status: number; error: string };

async function sendEdit(config: BackfillConfig, stableId: string, label: string, payload: PatchPayload, fetchImplementation: FetchLike): Promise<{ attempt: EditAttempt; key: string }> {
  const key = commandKey(label, stableId, payload);
  try {
    const response = await fetchImplementation(new URL(`/api/admin/media/assets/${encodeURIComponent(stableId)}`, config.baseUrl).toString(), {
      method: 'PATCH',
      headers: config.headers,
      body: JSON.stringify({ commandKey: key, ...payload }),
    });
    const body = await readJson(response);
    if (response.ok) {
      const asset = isPlainObject(body.asset) ? body.asset : {};
      return { key, attempt: { kind: 'ok', catalogueVersion: typeof asset.catalogueVersion === 'number' ? asset.catalogueVersion : null, replayed: body.recordedOutcome === true } };
    }
    if (response.status === 409 && isPlainObject(body.currentAsset) && typeof body.currentAsset.catalogueVersion === 'number') {
      return { key, attempt: { kind: 'conflict', currentAsset: body.currentAsset as unknown as CurrentAsset } };
    }
    return { key, attempt: { kind: 'fail', status: response.status, error: String(body.error ?? `HTTP ${response.status}`) } };
  } catch (error) {
    return { key, attempt: { kind: 'fail', status: 0, error: error instanceof Error ? error.message : String(error) } };
  }
}

async function executeProposals(
  config: BackfillConfig,
  proposals: BackfillProposal[],
  catalogue: BackfillItem[],
  label: string,
  fetchImplementation: FetchLike,
  sleep: (ms: number) => Promise<void>,
  say: (text: string) => void,
): Promise<Pick<ExecuteReport, 'applied' | 'skipped' | 'failed'>> {
  const live = new Map(catalogue.map((item) => [item.stableId, item]));
  const applied: ExecuteReport['applied'] = [];
  const skipped: ExecuteReport['skipped'] = [];
  const failed: ExecuteReport['failed'] = [];
  const name = (proposal: BackfillProposal) => `${shortId(proposal.stableId)} ${proposal.title ?? '(untitled)'}`;
  const skip = (proposal: BackfillProposal, reason: string, mark: '✗' | '·') => {
    skipped.push({ stableId: proposal.stableId, reason });
    say(`${mark} ${name(proposal)}  ${mark === '·' ? reason : `skipped: ${reason}`}`);
  };

  let stopped = false;
  for (const proposal of proposals) {
    if (stopped) {
      skipped.push({ stableId: proposal.stableId, reason: 'not attempted: the API refused the service credentials earlier in this run' });
      continue;
    }
    const current = live.get(proposal.stableId);
    if (!current || current.managementStatus !== 'managed' || current.catalogueVersion === null) {
      skip(proposal, 'not a managed asset in the live catalogue', '✗');
      continue;
    }
    let assessment = assessProposal(proposal, current);
    if (assessment.kind === 'applied') { skip(proposal, 'already applied', '·'); continue; }
    if (assessment.kind === 'drifted') { skip(proposal, assessment.reason, '✗'); continue; }

    let keys = assessment.keys;
    let payload: PatchPayload;
    try {
      payload = patchPayload(proposal, current, keys);
    } catch (error) {
      failed.push({ stableId: proposal.stableId, status: 0, error: error instanceof Error ? error.message : String(error) });
      say(`✗ ${name(proposal)}  not sent: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    let { attempt, key } = await sendEdit(config, proposal.stableId, label, payload, fetchImplementation);
    await sleep(PAUSE_MS);

    if (attempt.kind === 'conflict') {
      const fresh = attempt.currentAsset;
      assessment = assessProposal(proposal, fresh);
      if (assessment.kind === 'applied') { skip(proposal, 'already applied', '·'); continue; }
      if (assessment.kind === 'drifted') { skip(proposal, assessment.reason, '✗'); continue; }
      keys = assessment.keys;
      try {
        payload = patchPayload(proposal, fresh, keys);
      } catch (error) {
        failed.push({ stableId: proposal.stableId, status: 409, error: error instanceof Error ? error.message : String(error) });
        say(`✗ ${name(proposal)}  not resent: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const retry = await sendEdit(config, proposal.stableId, label, payload, fetchImplementation);
      await sleep(PAUSE_MS);
      if (retry.key === key) {
        attempt = { kind: 'fail', status: 409, error: 'conflict reported without a newer catalogue version, so a new command key could not be derived' };
      } else {
        attempt = retry.attempt;
      }
      key = retry.key;
    }

    if (attempt.kind === 'ok') {
      applied.push({ stableId: proposal.stableId, fields: keys, actionRecorded: true, catalogueVersion: attempt.catalogueVersion, replayed: attempt.replayed });
      say(`✓ ${name(proposal)}  ${keys.join(', ')}${attempt.catalogueVersion !== null ? ` (version ${attempt.catalogueVersion})` : ''}${attempt.replayed ? '  [replayed recorded outcome]' : ''}`);
      continue;
    }
    const status = attempt.kind === 'conflict' ? 409 : attempt.status;
    const error = attempt.kind === 'conflict' ? 'the asset changed again while retrying' : attempt.error;
    failed.push({ stableId: proposal.stableId, status, error });
    say(`✗ ${name(proposal)}  HTTP ${status}: ${error}`);
    if (status === 401 || status === 403) stopped = true;
  }
  return { applied, skipped, failed };
}

// ---------------------------------------------------------------------------
// Run

export type RunResult =
  | { kind: 'preview'; plan: PlanResult; proposals: BackfillProposal[]; files: { proposals: string; review: string; catalogueBackup: string; snapshotBackup: string }; warnings: string[] }
  | { kind: 'execute'; report: ExecuteReport; reportPath: string };

function writeJson(filePath: string, value: unknown, pretty = true) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, pretty ? 2 : 0)}\n`);
}

/**
 * Default decisions files are named by label, and a pass label such as `2026-10-05-pass1`
 * shares its decisions with `2026-10-05`, so the lookup drops one `-segment` at a time
 * until a file exists.
 */
export function defaultDecisionsCandidates(label: string, outDir: string): string[] {
  const candidates: string[] = [];
  let current = label;
  while (current) {
    candidates.push(path.join(outDir, `asset-backfill-decisions-${current}.json`));
    const cut = current.lastIndexOf('-');
    if (cut <= 0) break;
    current = current.slice(0, cut);
  }
  return candidates;
}

function loadDecisions(options: BackfillOptions, outDir: string): { decisions: Decisions; source: string | null } {
  const explicit = options.decisionsPath;
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`Decisions file ${explicit} does not exist`);
    return { decisions: parseDecisions(JSON.parse(readFileSync(explicit, 'utf8'))), source: explicit };
  }
  const file = defaultDecisionsCandidates(options.label, outDir).find((candidate) => existsSync(candidate));
  if (!file) return { decisions: EMPTY_DECISIONS, source: null };
  return { decisions: parseDecisions(JSON.parse(readFileSync(file, 'utf8'))), source: file };
}

export async function run(config: BackfillConfig, options: BackfillOptions, dependencies: RunDependencies = {}): Promise<RunResult> {
  const fetchImplementation: FetchLike = dependencies.fetchImplementation ?? ((input, init) => fetch(input, init));
  const now = dependencies.now ?? (() => new Date());
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const write = dependencies.write ?? ((text: string) => { process.stdout.write(text); });
  const say = (text = '') => write(`${text}\n`);
  const outDir = options.outDir ?? DEFAULT_OUT_DIR;
  const label = options.label;

  if (options.execute) {
    const proposalsPath = options.proposalsPath ?? path.join(outDir, 'plan-backups', label, `asset-backfill-proposals-${label}.json`);
    if (!existsSync(proposalsPath)) throw new Error(`${proposalsPath} does not exist; run the preview first`);
    const file = parseProposals(JSON.parse(readFileSync(proposalsPath, 'utf8')));
    if (file.baseUrl && file.baseUrl !== config.baseUrl) {
      throw new Error(`${proposalsPath} was generated against ${file.baseUrl}, not ${config.baseUrl}; regenerate it`);
    }
    const proposals = options.assets ? file.proposals.filter((proposal) => matchesAssetFilter(proposal.stableId, options.assets as string[])) : file.proposals;
    const startedAt = now().toISOString();
    const flaggedCount = proposals.filter((proposal) => proposal.needsReview).length;
    if (flaggedCount) say(`Note: ${flaggedCount} of these proposals still carry review flags (see asset-backfill-review-${label}.md); resolve them in the decisions file and re-run the preview if that was not intended.`);
    say(`Publishing ${proposals.length} proposal${proposals.length === 1 ? '' : 's'} from ${proposalsPath} to ${config.baseUrl} (command keys media-backfill:${label}:<stableId>:<hash>)`);
    const catalogue = await fetchCatalogue(config, fetchImplementation);
    const outcome = await executeProposals(config, proposals, catalogue, label, fetchImplementation, sleep, say);
    const report: ExecuteReport = { label, baseUrl: config.baseUrl, executed: true, startedAt, finishedAt: now().toISOString(), ...outcome };
    const reportPath = path.join(outDir, `asset-backfill-report-${label}.json`);
    writeJson(reportPath, report);
    say();
    say(`${report.applied.length} applied, ${report.skipped.length} skipped, ${report.failed.length} failed. Report written to ${reportPath}`);
    say('Refresh the Media Catalogue in Coach OS to see the new titles, roles and notes.');
    return { kind: 'execute', report, reportPath };
  }

  say(`Reading the Media Catalogue and Library snapshot from ${config.baseUrl}`);
  const catalogue = await fetchCatalogue(config, fetchImplementation);
  const snapshot = await fetchSnapshot(config, fetchImplementation);
  const generatedAt = now().toISOString();

  const backupDirectory = path.join(outDir, 'plan-backups', label);
  const stamp = generatedAt.replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
  const catalogueBackup = path.join(backupDirectory, `media-catalogue-${stamp}.json`);
  const snapshotBackup = path.join(backupDirectory, `library-snapshot-${(snapshot.version ?? stamp).slice(0, 12)}.json`);
  writeJson(catalogueBackup, { fetchedAt: generatedAt, baseUrl: config.baseUrl, assets: catalogue }, false);
  writeJson(snapshotBackup, snapshot, false);

  const { decisions, source } = loadDecisions(options, outDir);
  say(`Decisions: ${source ?? 'none (every rule null)'}`);

  const { selected } = selectAssets(catalogue, options);
  const targets = options.fields.includes('notes') ? transcriptTargets(selected) : [];
  const transcripts = await loadTranscripts(config, targets, path.join(backupDirectory, 'captions'), fetchImplementation, sleep);
  for (const warning of transcripts.warnings) say(`✗ ${warning}`);
  if (targets.length) say(`Transcripts: ${transcripts.fetched} fetched, ${transcripts.cached} cached, ${transcripts.warnings.length} failed (of ${targets.length} videos with a ready English track)`);

  const plan = planBackfill(catalogue, snapshot, transcripts.transcripts, {
    ...options,
    decisions,
    clientSessionFilenamePattern: config.clientSessionFilenamePattern ?? process.env.CLIENT_SESSION_FILENAME_PATTERN ?? null,
  });
  const file: ProposalsFile = { label, generatedAt, baseUrl: config.baseUrl, catalogueCount: catalogue.length, proposals: plan.proposals };
  // The proposals carry full caption transcripts, so they live beside the other
  // gitignored backups; the review Markdown under docs/media/ is the committed record.
  const proposalsPath = path.join(backupDirectory, `asset-backfill-proposals-${label}.json`);
  const reviewPath = path.join(outDir, `asset-backfill-review-${label}.md`);
  writeJson(proposalsPath, file);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(reviewPath, renderReview({
    label, generatedAt, baseUrl: config.baseUrl, options, catalogueCount: catalogue.length, plan,
    transcripts: { fetched: transcripts.fetched, cached: transcripts.cached, warnings: transcripts.warnings },
  }));

  say();
  for (const proposal of plan.proposals) {
    say(`${proposal.needsReview ? '·' : '✓'} ${shortId(proposal.stableId)} ${(proposal.title ?? '(untitled)').slice(0, 48).padEnd(48)} ${proposal.mediaType.padEnd(5)} ${Object.keys(proposal.changes).join(', ')}${proposal.flags.length ? `  [${proposal.flags.length} flag${proposal.flags.length === 1 ? '' : 's'}]` : ''}`);
  }
  for (const stableId of plan.unknownDecisionAssets) say(`✗ decisions name ${stableId}, which is not in the catalogue`);
  say();
  say(`${catalogue.length} catalogue assets; ${plan.considered} considered (${plan.excluded.discovered} discovered, ${plan.excluded.superseded} superseded, ${plan.excluded.retired} retired, ${plan.excluded.filtered} filtered out); ${plan.proposals.length} proposals, ${plan.proposals.filter((proposal) => proposal.needsReview).length} needing review.`);
  say(`Backups: ${catalogueBackup}, ${snapshotBackup}`);
  say(`Proposals: ${proposalsPath}`);
  say(`Review:    ${reviewPath}`);
  say(`Preview only. Re-run with --execute to publish the proposals file through the audited edit route.`);
  return { kind: 'preview', plan, proposals: plan.proposals, files: { proposals: proposalsPath, review: reviewPath, catalogueBackup, snapshotBackup }, warnings: transcripts.warnings };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const config = readConfiguration({ ...readCoachOsEnvironmentFile(COACH_OS_ENV_PATH), ...process.env });
  const result = await run(config, options);
  if (result.kind === 'execute' && result.report.failed.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
