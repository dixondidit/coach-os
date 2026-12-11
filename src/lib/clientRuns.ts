import { z } from 'zod';

/**
 * Logged Runs (issue #570, ADR 0054): outside runs recorded beside a client's
 * written strength plan. Canonical storage uses meters, seconds, bpm and spm so
 * a future automated integration maps 1:1 without migrating rows; the UI and
 * client brief display miles and min/mi pace. Pure module shared by the Worker,
 * client dashboard and Coach OS.
 */

export const METERS_PER_MILE = 1609.344;

export const RUN_SOURCES = ['manual', 'garmin'] as const;
export type RunSource = (typeof RUN_SOURCES)[number];

export const RUN_LIMITS = {
  maxDistanceMeters: 500_000,
  maxDurationSeconds: 172_800,
  minHr: 20,
  maxHr: 260,
  minCadence: 40,
  maxCadence: 300,
  maxTitleLength: 160,
  maxNoteLength: 2000,
  maxUrlLength: 500,
  maxExternalIdLength: 120,
} as const;

export type ClientRun = {
  id: string;
  clientEmail: string;
  /** Calendar date YYYY-MM-DD. */
  runDate: string;
  /** Canonical distance in meters (> 0). */
  distanceMeters: number;
  /** Canonical elapsed/moving duration in whole seconds (> 0). */
  durationSeconds: number;
  avgHr: number | null;
  maxHr: number | null;
  /** Average running cadence in steps per minute (both legs). */
  avgCadence: number | null;
  title: string | null;
  clientNote: string | null;
  source: RunSource;
  sourceUrl: string | null;
  externalId: string | null;
  createdAt: number;
  updatedAt: number;
};

/** Converts miles to canonical meters, rounded to 0.01 m so display round-trips cleanly. */
export function milesToMeters(miles: number): number {
  return Math.round(miles * METERS_PER_MILE * 100) / 100;
}

export function metersToMiles(meters: number): number {
  return meters / METERS_PER_MILE;
}

/** "4.2 mi", "3 mi", "10.25 mi" — up to two decimals, trailing zeros dropped. */
export function formatMiles(distanceMeters: number): string {
  const miles = metersToMiles(distanceMeters);
  if (!Number.isFinite(miles) || miles <= 0) return '0 mi';
  return `${Number(miles.toFixed(2))} mi`;
}

/** Decimal miles string for editing inputs ("4.25", "3"). */
export function formatMilesInput(distanceMeters: number): string {
  const miles = metersToMiles(distanceMeters);
  if (!Number.isFinite(miles) || miles <= 0) return '';
  return String(Number(miles.toFixed(2)));
}

/** Formats whole seconds as "38:15" or "1:05:12". */
export function formatDuration(durationSeconds: number): string {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return '0:00';
  const total = Math.round(durationSeconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${ss}`;
  return `${minutes}:${ss}`;
}

/**
 * Parses a duration entry into whole seconds:
 * - "h:mm:ss" (e.g. "1:12:04")
 * - "mm:ss" (e.g. "38:15" or "95:30")
 * - plain minutes (e.g. "42" or "38.5")
 * Returns null when blank, malformed, or out of range.
 */
export function parseDurationInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hms = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/.exec(trimmed);
  if (hms) {
    const seconds = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
    return seconds > 0 && seconds <= RUN_LIMITS.maxDurationSeconds ? seconds : null;
  }
  const ms = /^(\d{1,4}):([0-5]\d)$/.exec(trimmed);
  if (ms) {
    const seconds = Number(ms[1]) * 60 + Number(ms[2]);
    return seconds > 0 && seconds <= RUN_LIMITS.maxDurationSeconds ? seconds : null;
  }
  if (/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    const minutes = Number(trimmed);
    const seconds = Math.round(minutes * 60);
    return seconds > 0 && seconds <= RUN_LIMITS.maxDurationSeconds ? seconds : null;
  }
  return null;
}

/** Seconds per mile, or null when distance or duration is non-positive. */
export function paceSecondsPerMile(distanceMeters: number, durationSeconds: number): number | null {
  if (!Number.isFinite(distanceMeters) || !Number.isFinite(durationSeconds) || distanceMeters <= 0 || durationSeconds <= 0) return null;
  return durationSeconds / metersToMiles(distanceMeters);
}

/** "9:06/mi" from canonical meters and seconds. */
export function formatPacePerMile(distanceMeters: number, durationSeconds: number): string | null {
  const pace = paceSecondsPerMile(distanceMeters, durationSeconds);
  if (pace === null || !Number.isFinite(pace)) return null;
  const rounded = Math.round(pace);
  const minutes = Math.floor(rounded / 60);
  const seconds = rounded % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}/mi`;
}

/** Validates an https:// URL for a run reference link; returns null when empty or invalid. */
export function normalizeRunSourceUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.length > RUN_LIMITS.maxUrlLength) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Extracts the numeric activity ID from a Garmin Connect share URL, when present. */
export function extractGarminActivityId(rawUrl: string | null | undefined): string | null {
  const normalized = normalizeRunSourceUrl(rawUrl);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'connect.garmin.com' && !host.endsWith('.garmin.com')) return null;
    const match = /\/activity\/(\d{5,20})(?:[/?#]|$)/.exec(parsed.pathname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Heart rate wording when avg and/or max are recorded. */
export function formatRunHeartRate(avgHr: number | null, maxHr: number | null): string | null {
  if (avgHr !== null && maxHr !== null) return `HR ${avgHr} avg / ${maxHr} max`;
  if (avgHr !== null) return `HR ${avgHr} bpm`;
  if (maxHr !== null) return `max HR ${maxHr} bpm`;
  return null;
}

/** Compact metric parts for one run: distance, duration, pace, and HR/cadence when present. */
export function formatRunMetricParts(
  run: Pick<ClientRun, 'distanceMeters' | 'durationSeconds' | 'avgHr' | 'maxHr' | 'avgCadence'>,
): string[] {
  const parts = [formatMiles(run.distanceMeters), formatDuration(run.durationSeconds)];
  const pace = formatPacePerMile(run.distanceMeters, run.durationSeconds);
  if (pace) parts.push(pace);
  const hr = formatRunHeartRate(run.avgHr, run.maxHr);
  if (hr) parts.push(hr);
  if (run.avgCadence !== null) parts.push(`${run.avgCadence} spm`);
  return parts;
}

/** "4.2 mi · 38:15 · 9:06/mi · HR 152 avg / 168 max · 174 spm". */
export function formatRunCompact(
  run: Pick<ClientRun, 'distanceMeters' | 'durationSeconds' | 'avgHr' | 'maxHr' | 'avgCadence'>,
): string {
  return formatRunMetricParts(run).join(' · ');
}

/** Total distance across runs, in miles (rounded to 1 decimal place for display). */
export function formatTotalMiles(runs: ReadonlyArray<Pick<ClientRun, 'distanceMeters'>>): string {
  const totalMeters = runs.reduce((sum, run) => sum + (Number.isFinite(run.distanceMeters) ? run.distanceMeters : 0), 0);
  const miles = metersToMiles(totalMeters);
  return `${Number(miles.toFixed(1))} mi`;
}

const optionalTrimmedText = (max: number) =>
  z.string().trim().max(max).nullable().optional().transform((value) => (value && value.length > 0 ? value : null));

const optionalInt = (min: number, max: number) =>
  z.number().int().min(min).max(max).nullable().optional().transform((value) => value ?? null);

const sourceUrlSchema = z.string().trim().max(RUN_LIMITS.maxUrlLength).nullable().optional().transform((value, ctx) => {
  if (!value) return null;
  const normalized = normalizeRunSourceUrl(value);
  if (!normalized) {
    ctx.addIssue({ code: 'custom', message: 'Share link must be a valid https:// URL' });
    return z.NEVER;
  }
  return normalized;
});

const runFieldsSchema = z.object({
  runDate: z.iso.date(),
  distanceMeters: z.number().finite().positive().max(RUN_LIMITS.maxDistanceMeters),
  durationSeconds: z.number().int().positive().max(RUN_LIMITS.maxDurationSeconds),
  avgHr: optionalInt(RUN_LIMITS.minHr, RUN_LIMITS.maxHr),
  maxHr: optionalInt(RUN_LIMITS.minHr, RUN_LIMITS.maxHr),
  avgCadence: optionalInt(RUN_LIMITS.minCadence, RUN_LIMITS.maxCadence),
  title: optionalTrimmedText(RUN_LIMITS.maxTitleLength),
  clientNote: optionalTrimmedText(RUN_LIMITS.maxNoteLength),
  source: z.enum(RUN_SOURCES).optional().default('manual'),
  sourceUrl: sourceUrlSchema,
  externalId: optionalTrimmedText(RUN_LIMITS.maxExternalIdLength),
}).strict();

function refineHeartRate<T extends { avgHr: number | null; maxHr: number | null }>(schema: z.ZodType<T>) {
  return schema.superRefine((value, ctx) => {
    if (value.avgHr !== null && value.maxHr !== null && value.maxHr < value.avgHr) {
      ctx.addIssue({ code: 'custom', path: ['maxHr'], message: 'Max heart rate must be at least average heart rate' });
    }
  });
}

export const clientRunCreateSchema = refineHeartRate(runFieldsSchema);

export const clientRunUpdateSchema = refineHeartRate(runFieldsSchema.extend({
  id: z.string().trim().min(1).max(120),
}).strict());

export const clientRunDeleteSchema = z.object({
  id: z.string().trim().min(1).max(120),
}).strict();

export type ClientRunCreateInput = z.infer<typeof clientRunCreateSchema>;
export type ClientRunUpdateInput = z.infer<typeof clientRunUpdateSchema>;
