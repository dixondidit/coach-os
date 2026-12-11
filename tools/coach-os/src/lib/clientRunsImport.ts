import {
  clientRunCreateSchema,
  extractGarminActivityId,
  formatTotalMiles,
  milesToMeters,
  parseDurationInput,
  type ClientRun,
  type ClientRunCreateInput,
} from '../../../../src/lib/clientRuns';

/**
 * Bulk import for Logged Runs (#570, ADR 0054): normalizes canonical,
 * human-friendly (`miles`/`duration`), or raw Garmin Connect activity JSON
 * rows, validates each against `clientRunCreateSchema`, runs dry-run by
 * default, and posts new rows idempotently to the Worker's `/api/admin/runs`.
 */

export type NormalizedImportRow = {
  index: number;
  input: ClientRunCreateInput;
};

export type ImportValidationError = {
  index: number;
  message: string;
};

export type ParsedImportBatch = {
  valid: NormalizedImportRow[];
  invalid: ImportValidationError[];
  inFileDuplicates: Array<{ index: number; externalId: string }>;
};

const optionalPositiveInt = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num);
};

const optionalText = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Converts one raw JSON record (canonical, miles/duration, or Garmin Connect
 * activity JSON) into a candidate object for `clientRunCreateSchema`.
 */
export function normalizeImportRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const summary = (record.summaryDTO && typeof record.summaryDTO === 'object' && !Array.isArray(record.summaryDTO))
    ? (record.summaryDTO as Record<string, unknown>)
    : record;

  // Date: explicit runDate, or date prefix of Garmin's startTimeLocal / startTimeGMT.
  const rawDate = optionalText(record.runDate)
    ?? optionalText(summary.startTimeLocal)
    ?? optionalText(record.startTimeLocal)
    ?? optionalText(summary.startTimeGMT);
  const runDate = rawDate ? rawDate.slice(0, 10) : undefined;

  // Distance: canonical distanceMeters, Garmin's `distance` (meters), or human `miles`.
  let distanceMeters: number | undefined;
  if (record.distanceMeters !== undefined && record.distanceMeters !== null && record.distanceMeters !== '') {
    distanceMeters = Number(record.distanceMeters);
  } else if (summary.distance !== undefined && summary.distance !== null && summary.distance !== '') {
    distanceMeters = Number(summary.distance);
  } else if (record.miles !== undefined && record.miles !== null && record.miles !== '') {
    const miles = Number(record.miles);
    if (Number.isFinite(miles) && miles > 0) distanceMeters = milesToMeters(miles);
  }

  // Duration: canonical durationSeconds, human `duration` string ("38:15"), or Garmin seconds.
  let durationSeconds: number | undefined;
  if (record.durationSeconds !== undefined && record.durationSeconds !== null && record.durationSeconds !== '') {
    durationSeconds = Math.round(Number(record.durationSeconds));
  } else if (typeof record.duration === 'string') {
    const parsed = parseDurationInput(record.duration);
    if (parsed !== null) durationSeconds = parsed;
  } else if (typeof summary.movingDuration === 'number' && summary.movingDuration > 0) {
    durationSeconds = Math.round(summary.movingDuration);
  } else if (typeof summary.duration === 'number' && summary.duration > 0) {
    durationSeconds = Math.round(summary.duration);
  }

  const avgHr = optionalPositiveInt(record.avgHr ?? summary.averageHR ?? summary.averageHeartRateInBeatsPerMinute);
  const maxHr = optionalPositiveInt(record.maxHr ?? summary.maxHR ?? summary.maxHeartRateInBeatsPerMinute);
  const avgCadence = optionalPositiveInt(
    record.avgCadence
      ?? summary.averageRunCadence
      ?? summary.averageRunningCadenceInStepsPerMinute
      ?? summary.averageRunCadenceInStepsPerMinute,
  );

  const title = optionalText(record.title) ?? optionalText(record.activityName);
  const clientNote = optionalText(record.clientNote) ?? optionalText(record.note) ?? optionalText(record.description);

  const rawActivityId = record.externalId ?? record.activityId;
  const externalIdFromField = rawActivityId !== undefined && rawActivityId !== null && String(rawActivityId).trim()
    ? String(rawActivityId).trim()
    : null;
  const sourceUrl = optionalText(record.sourceUrl)
    ?? (externalIdFromField && /^\d{5,20}$/.test(externalIdFromField)
      ? `https://connect.garmin.com/modern/activity/${externalIdFromField}`
      : null);
  const externalId = externalIdFromField ?? extractGarminActivityId(sourceUrl);
  const source = record.source === 'garmin' ? 'garmin' : 'manual';

  return {
    runDate,
    distanceMeters,
    durationSeconds,
    avgHr,
    maxHr,
    avgCadence,
    title,
    clientNote,
    source,
    sourceUrl,
    externalId,
  };
}

/** Parses an array (or `{ runs: [...] }` wrapper) of raw run records and deduplicates by externalId. */
export function parseImportPayload(payload: unknown): ParsedImportBatch {
  const list = Array.isArray(payload)
    ? payload
    : (payload && typeof payload === 'object' && Array.isArray((payload as { runs?: unknown }).runs))
      ? (payload as { runs: unknown[] }).runs
      : null;
  if (!list) {
    throw new Error('Import JSON must be an array of run objects (or an object with a `runs` array).');
  }

  const valid: NormalizedImportRow[] = [];
  const invalid: ImportValidationError[] = [];
  const inFileDuplicates: Array<{ index: number; externalId: string }> = [];
  const seenExternalIds = new Set<string>();

  for (let index = 0; index < list.length; index += 1) {
    const candidate = normalizeImportRecord(list[index]);
    if (!candidate) {
      invalid.push({ index, message: 'Entry is not a JSON object.' });
      continue;
    }
    const parsed = clientRunCreateSchema.safeParse(candidate);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const field = first?.path?.length ? `${first.path.join('.')}: ` : '';
      invalid.push({ index, message: `${field}${first?.message || 'Invalid run fields'}` });
      continue;
    }
    const extKey = parsed.data.externalId ? `${parsed.data.source}:${parsed.data.externalId}` : null;
    if (extKey) {
      if (seenExternalIds.has(extKey)) {
        inFileDuplicates.push({ index, externalId: parsed.data.externalId! });
        continue;
      }
      seenExternalIds.add(extKey);
    }
    valid.push({ index, input: parsed.data });
  }

  return { valid, invalid, inFileDuplicates };
}

export type ImportRunsResult = {
  executed: boolean;
  totalRows: number;
  validRows: number;
  invalid: ImportValidationError[];
  inFileDuplicates: number;
  alreadyInProduction: number;
  toCreate: number;
  created: number;
  failed: Array<{ index: number; runDate: string; error: string }>;
  dateRange: { earliest: string; latest: string } | null;
  totalMiles: string;
};

export async function runClientRunsImport(options: {
  email: string;
  batch: ParsedImportBatch;
  apiUrl: string;
  headers: Record<string, string>;
  execute: boolean;
  fetchImpl?: typeof fetch;
  onCreated?: (run: ClientRun) => void;
}): Promise<ImportRunsResult> {
  const email = options.email.trim().toLowerCase();
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = new URL('/api/admin/runs', options.apiUrl);
  baseUrl.searchParams.set('email', email);

  // Check existing runs first so dry runs accurately report new vs already logged.
  const existingResponse = await fetchImpl(baseUrl, {
    headers: options.headers,
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  if (!existingResponse.ok) {
    const body = (await existingResponse.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Could not read existing runs (HTTP ${existingResponse.status})`);
  }
  const existingPayload = (await existingResponse.json()) as { runs?: ClientRun[] };
  const existingExternalKeys = new Set(
    (existingPayload.runs ?? [])
      .filter((run) => Boolean(run.externalId))
      .map((run) => `${run.source}:${run.externalId}`),
  );

  const pending: NormalizedImportRow[] = [];
  let alreadyInProduction = 0;
  for (const row of options.batch.valid) {
    const extKey = row.input.externalId ? `${row.input.source}:${row.input.externalId}` : null;
    if (extKey && existingExternalKeys.has(extKey)) {
      alreadyInProduction += 1;
    } else {
      pending.push(row);
    }
  }

  const dates = options.batch.valid.map((row) => row.input.runDate).sort();
  const dateRange = dates.length ? { earliest: dates[0], latest: dates[dates.length - 1] } : null;
  const totalMiles = formatTotalMiles(options.batch.valid.map((row) => row.input));

  if (!options.execute) {
    return {
      executed: false,
      totalRows: options.batch.valid.length + options.batch.invalid.length + options.batch.inFileDuplicates.length,
      validRows: options.batch.valid.length,
      invalid: options.batch.invalid,
      inFileDuplicates: options.batch.inFileDuplicates.length,
      alreadyInProduction,
      toCreate: pending.length,
      created: 0,
      failed: [],
      dateRange,
      totalMiles,
    };
  }

  let created = 0;
  const failed: Array<{ index: number; runDate: string; error: string }> = [];
  // Write oldest-first so created_at order roughly matches chronological order.
  const ordered = [...pending].sort((a, b) => a.input.runDate.localeCompare(b.input.runDate) || a.index - b.index);
  for (const row of ordered) {
    try {
      const response = await fetchImpl(baseUrl, {
        method: 'POST',
        headers: { ...options.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(row.input),
        signal: AbortSignal.timeout(30_000),
        redirect: 'error',
      });
      if (response.status === 409) {
        alreadyInProduction += 1;
        continue;
      }
      const body = (await response.json().catch(() => null)) as { run?: ClientRun; error?: string } | null;
      if (!response.ok || !body?.run) {
        failed.push({ index: row.index, runDate: row.input.runDate, error: body?.error || `HTTP ${response.status}` });
        continue;
      }
      created += 1;
      options.onCreated?.(body.run);
    } catch (error) {
      failed.push({
        index: row.index,
        runDate: row.input.runDate,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    executed: true,
    totalRows: options.batch.valid.length + options.batch.invalid.length + options.batch.inFileDuplicates.length,
    validRows: options.batch.valid.length,
    invalid: options.batch.invalid,
    inFileDuplicates: options.batch.inFileDuplicates.length,
    alreadyInProduction,
    toCreate: pending.length,
    created,
    failed,
    dateRange,
    totalMiles,
  };
}
