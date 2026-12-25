import {
  CAMERA_PRESET_IDS,
  isMotionSlug,
  type CameraPreset,
  type MotionEntry,
} from 'anatomy-rig-viewer/registry';
import { z } from 'zod';

/**
 * Shared Three-free domain contract for Exercise 3D anatomy demonstrations.
 * Safe for Worker SSR, Node Coach OS, and browser islands.
 */

export const DEFAULT_PUBLIC_ANATOMY_RIG_ASSET_BASE_URL = 'https://pub-bc583ff61e9b4013a2a34c789d2b3813.r2.dev/v0.3.0';

export type AnatomyCameraPreset = CameraPreset;
export const ANATOMY_CAMERA_PRESETS = CAMERA_PRESET_IDS as readonly [CameraPreset, ...CameraPreset[]];

export const ANATOMY_CAMERA_LABELS: Record<CameraPreset, string> = {
  three_quarter: '3/4',
  front: 'Front',
  side_right: 'Side R',
  side_left: 'Side L',
  back: 'Back',
  top: 'Top',
};

export const anatomyPlaybackConfigSchema = z.object({
  speed: z.number().finite().min(0.25).max(2).optional(),
  autoPlay: z.boolean().optional(),
  showGrid: z.boolean().optional(),
  showFloor: z.boolean().optional(),
  showProps: z.boolean().optional(),
  autoMuscleHighlight: z.boolean().optional(),
  anatomyFirst: z.boolean().optional(),
}).strict();

export type AnatomyPlaybackConfig = z.infer<typeof anatomyPlaybackConfigSchema>;

/**
 * Nested under `poster.mediaAssetStableId` so existing `mediaAssetStableId` JSON walkers
 * (`mediaAssetStableIdsInPlanData`, `clientPlanMediaVisibilitySql`, `fence_client_plan_*`
 * triggers, and `mediaAssetReferencesInJson`) detect poster references automatically.
 */
export const anatomyPosterSchema = z.object({
  mediaAssetStableId: z.string().trim().min(1),
}).strict();

export type AnatomyPosterRef = z.infer<typeof anatomyPosterSchema>;

export const anatomyDemoSchema = z.object({
  motionId: z.string().trim().min(1).refine(isMotionSlug, 'Invalid anatomy motion slug'),
  cameraPreset: z.enum(ANATOMY_CAMERA_PRESETS).nullable().default(null),
  defaultPhase: z.string().trim().min(1).max(120).nullable().default(null),
  playbackConfig: anatomyPlaybackConfigSchema.default({}),
  poster: anatomyPosterSchema.nullable().default(null),
}).strict();

export type AnatomyDemoSpec = z.infer<typeof anatomyDemoSchema>;
export type AnatomyDemoInput = z.input<typeof anatomyDemoSchema>;

export function normalizeAnatomyPlaybackConfig(config?: Partial<AnatomyPlaybackConfig> | null): AnatomyPlaybackConfig {
  if (!config || typeof config !== 'object') return {};
  const normalized: AnatomyPlaybackConfig = {};
  if (config.anatomyFirst === true) normalized.anatomyFirst = true;
  if (typeof config.autoMuscleHighlight === 'boolean') normalized.autoMuscleHighlight = config.autoMuscleHighlight;
  if (typeof config.autoPlay === 'boolean') normalized.autoPlay = config.autoPlay;
  if (typeof config.showFloor === 'boolean') normalized.showFloor = config.showFloor;
  if (typeof config.showGrid === 'boolean') normalized.showGrid = config.showGrid;
  if (typeof config.showProps === 'boolean') normalized.showProps = config.showProps;
  if (typeof config.speed === 'number' && Number.isFinite(config.speed)) {
    normalized.speed = Math.min(2, Math.max(0.25, Math.round(config.speed * 100) / 100));
  }
  return normalized;
}

export function normalizeAnatomyDemo(input: AnatomyDemoInput): AnatomyDemoSpec;
export function normalizeAnatomyDemo(input: AnatomyDemoInput | null | undefined): AnatomyDemoSpec | null;
export function normalizeAnatomyDemo(input: AnatomyDemoInput | null | undefined): AnatomyDemoSpec | null {
  if (!input || (typeof input.motionId === 'string' && !input.motionId.trim())) return null;
  const parsed = anatomyDemoSchema.parse(input);
  return {
    motionId: parsed.motionId,
    cameraPreset: parsed.cameraPreset ?? null,
    defaultPhase: parsed.defaultPhase ? parsed.defaultPhase.trim() : null,
    playbackConfig: normalizeAnatomyPlaybackConfig(parsed.playbackConfig),
    poster: parsed.poster ? { mediaAssetStableId: parsed.poster.mediaAssetStableId.trim() } : null,
  };
}

export function serializeAnatomyPlaybackConfig(config?: Partial<AnatomyPlaybackConfig> | null): string {
  return JSON.stringify(normalizeAnatomyPlaybackConfig(config));
}

export function parseAnatomyPlaybackConfigJson(raw: string | null | undefined): AnatomyPlaybackConfig {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    const validated = anatomyPlaybackConfigSchema.safeParse(parsed);
    return validated.success ? normalizeAnatomyPlaybackConfig(validated.data) : {};
  } catch {
    return {};
  }
}

export function serializeAnatomyDemo(value: AnatomyDemoSpec | null | undefined): string | null {
  if (!value) return null;
  return JSON.stringify(normalizeAnatomyDemo(value));
}

export function parseAnatomyDemoJson(raw: string | null | undefined): AnatomyDemoSpec | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null) return null;
    const validated = anatomyDemoSchema.safeParse(parsed);
    return validated.success ? normalizeAnatomyDemo(validated.data) : null;
  } catch {
    return null;
  }
}

export function normalizeAnatomyRigAssetBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp = parsed.protocol === 'http:'
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]');
    if (!isHttps && !isLoopbackHttp) return '';
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function anatomyRigManifestUrl(assetBaseUrl: string): string | null {
  const normalized = normalizeAnatomyRigAssetBaseUrl(assetBaseUrl);
  return normalized ? `${normalized}/motions/manifest.json` : null;
}

export function anatomyRigAssetBaseUrlFromDocument(): string {
  if (typeof document === 'undefined') return '';
  return normalizeAnatomyRigAssetBaseUrl(document.documentElement?.dataset?.anatomyRigAssetBaseUrl ?? '');
}

/** Resolve an authored phase label (or 0-based index fallback) to a clip timestamp in seconds. */
export function resolveAnatomyPhaseTime(
  motion: Pick<MotionEntry, 'duration_s' | 'phases'>,
  defaultPhase: string | null | undefined,
): number | null {
  const needle = typeof defaultPhase === 'string' ? defaultPhase.trim().toLowerCase() : '';
  if (!needle) return null;
  const byLabel = motion.phases.find((phase) => phase.label.trim().toLowerCase() === needle);
  if (byLabel) return byLabel.t;
  if (/^\d+$/.test(needle)) {
    const byIndex = motion.phases[Number(needle)];
    if (byIndex) return byIndex.t;
  }
  return null;
}

// The GLB viewer activates a phase within 0.1 ms of its timestamp. Match that
// tolerance even when labels repeat or the frame falls between two positions.
const PHASE_TOLERANCE = 0.0001;

export function anatomyPhaseIndex(phases: MotionEntry['phases'], time: number): number {
  if (!phases.length) return -1;
  return Math.max(0, phases.findLastIndex((phase) => phase.t <= time + PHASE_TOLERANCE));
}

/** The viewer reports an exact GLB end seek as time zero. Stay inside the final phase. */
export function anatomySeekTime(time: number, duration: number): number {
  return time >= duration ? Math.max(0, duration - PHASE_TOLERANCE / 2) : time;
}

export interface CoexistenceMediaItem {
  mediaAssetStableId?: string | null;
  isPrimary?: boolean;
  displayOrder?: number;
  containsSpokenInstruction?: boolean;
}

export type ExerciseVisualTab<TMedia extends CoexistenceMediaItem = CoexistenceMediaItem> =
  | {
      kind: 'anatomy';
      key: 'anatomy';
      label: string;
      anatomyDemo: AnatomyDemoSpec;
    }
  | {
      kind: 'media';
      key: string;
      label: string;
      media: TMedia;
      mediaIndex: number;
    };

export interface ExerciseVisualPrecedence<TMedia extends CoexistenceMediaItem = CoexistenceMediaItem> {
  tabs: ExerciseVisualTab<TMedia>[];
  anatomyLeads: boolean;
  spokenPrimaryLeads: boolean;
}

function orderedCoexistenceMedia<TMedia extends CoexistenceMediaItem>(media: readonly TMedia[]): TMedia[] {
  return media
    .map((item, index) => ({ item, index }))
    .sort((left, right) =>
      Number(Boolean(right.item.isPrimary)) - Number(Boolean(left.item.isPrimary))
      || (left.item.displayOrder ?? left.index) - (right.item.displayOrder ?? right.index)
      || left.index - right.index,
    )
    .map((entry) => entry.item);
}

/**
 * True when the primary `exerciseMedia` item is flagged as containing spoken instruction.
 * Supports both pre-resolved `containsSpokenInstruction` on snapshot items and lookup maps.
 */
export function primaryMediaHasSpokenInstruction(
  media: readonly CoexistenceMediaItem[],
  mediaAssetSpokenInstruction?: Readonly<Record<string, boolean>>,
): boolean {
  if (!media.length) return false;
  const ordered = orderedCoexistenceMedia(media);
  const primary = ordered[Math.max(0, ordered.findIndex((item) => item.isPrimary))];
  if (!primary) return false;
  if (primary.containsSpokenInstruction === true) return true;
  if (primary.mediaAssetStableId && mediaAssetSpokenInstruction?.[primary.mediaAssetStableId] === true) {
    return true;
  }
  return false;
}

/**
 * Smart coexistence precedence when an exercise has `anatomyDemo` and/or `exerciseMedia`:
 * - Default with both: 3D anatomy leads (`3D Anatomy`), uploaded media sits as secondary tabs.
 * - Spoken instruction leads unless the exercise explicitly prefers anatomy first.
 */
export function resolveExerciseVisualTabs<TMedia extends CoexistenceMediaItem>(input: {
  anatomyDemo?: AnatomyDemoSpec | null;
  media?: readonly TMedia[];
  mediaAssetSpokenInstruction?: Readonly<Record<string, boolean>>;
}): ExerciseVisualPrecedence<TMedia> {
  const anatomyDemo = input.anatomyDemo ?? null;
  const ordered = orderedCoexistenceMedia(input.media ?? []);

  if (!anatomyDemo) {
    return {
      tabs: ordered.map((item, index) => ({
        kind: 'media',
        key: `media:${index}`,
        label: index === 0 ? 'Primary' : `View ${index + 1}`,
        media: item,
        mediaIndex: index,
      })),
      anatomyLeads: false,
      spokenPrimaryLeads: false,
    };
  }

  const anatomyTab: ExerciseVisualTab<TMedia> = {
    kind: 'anatomy',
    key: 'anatomy',
    label: '3D Anatomy',
    anatomyDemo,
  };

  if (ordered.length === 0) {
    return {
      tabs: [anatomyTab],
      anatomyLeads: true,
      spokenPrimaryLeads: false,
    };
  }

  const spokenPrimaryLeads = !anatomyDemo.playbackConfig?.anatomyFirst
    && primaryMediaHasSpokenInstruction(ordered, input.mediaAssetSpokenInstruction);
  if (spokenPrimaryLeads) {
    const [primaryMedia, ...secondaryMedia] = ordered;
    return {
      tabs: [
        {
          kind: 'media',
          key: 'media:0',
          label: 'Primary',
          media: primaryMedia,
          mediaIndex: 0,
        },
        anatomyTab,
        ...secondaryMedia.map((item, offset) => {
          const mediaIndex = offset + 1;
          return {
            kind: 'media' as const,
            key: `media:${mediaIndex}`,
            label: `View ${mediaIndex + 1}`,
            media: item,
            mediaIndex,
          };
        }),
      ],
      anatomyLeads: false,
      spokenPrimaryLeads: true,
    };
  }

  return {
    tabs: [
      anatomyTab,
      ...ordered.map((item, index) => ({
        kind: 'media' as const,
        key: `media:${index}`,
        label: index === 0 ? 'Coach Demo' : `View ${index + 1}`,
        media: item,
        mediaIndex: index,
      })),
    ],
    anatomyLeads: true,
    spokenPrimaryLeads: false,
  };
}
