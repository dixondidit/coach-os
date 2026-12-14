import { z } from 'zod';
import { anatomyDemoSchema } from './anatomyDemo';
import { prescriptionMediaSnapshotSchema } from './prescriptionMedia';
import { instructionMarkerSnapshotsSchema } from './instructionMarkers';
import { listNames, prescriptionLeaves, rampRoundMismatches, sidedPasses, type ProgramDay, type ProgramNode } from './programGroups';
import type { D1Database } from '@cloudflare/workers-types';

/**
 * What the plan-save endpoint accepts as a published client record. Exported so
 * the Coach OS side that composes a plan can prove its output satisfies the
 * schema that will validate it, rather than discovering a mismatch at publish.
 *
 * A session *is* a `ProgramDay` (#131): a recursive tree of Groups and
 * Prescriptions. `sections[].exercises[]` is gone, and with it `sets` — a round
 * count and rest are properties of the group that holds the exercise, never of
 * the exercise. Hold duration is part of each round's detail (#139).
 */

const roundDetailSchema = z.object({
    reps: z.string(),
    load: z.string(),
    /** Unauthored RPE is an empty string, which is how the client knows to hide it. */
    rpe: z.string(),
    /** Optional so tree-shaped plans published before #139 remain valid. */
    duration: z.string().optional(),
});

const prescriptionSchema = z.object({
    kind: z.literal('prescription'),
    occurrenceId: z.string().min(1).refine(
        (value) => value === value.trim(),
        'Occurrence identity must not have surrounding whitespace',
    ).optional(),
    exerciseStableId: z.string().trim().min(1).optional(),
    name: z.string(),
    /** Uniform ships one row; a ramp ships one row per round. */
    perRound: z.array(roundDetailSchema),
    uniform: z.boolean(),
    notes: z.string().default(''),
    demo: z.object({
        gif: z.string().optional(),
        video: z.string().optional(),
        images: z.array(z.string()).optional(),
    }).optional(),
    exerciseMedia: z.array(prescriptionMediaSnapshotSchema).optional(),
    anatomyDemo: anatomyDemoSchema.optional(),
    markers: instructionMarkerSnapshotsSchema.optional(),
});

const groupSchema: z.ZodType<Extract<ProgramNode, { kind: 'group' }>> = z.lazy(() => z.object({
    kind: z.literal('group'),
    /** Always at least one pass — the round count is what draws the rail. */
    rounds: z.number().int().min(1),
    rest: z.string().optional(),
    sideOrder: z.enum(['left-right', 'right-left']).optional(),
    title: z.string().optional(),
    notes: z.string().optional(),
    markers: instructionMarkerSnapshotsSchema.optional(),
    children: z.array(programNodeSchema),
}));

const programNodeSchema: z.ZodType<ProgramNode> = z.lazy(() => z.union([groupSchema, prescriptionSchema]));

export const programDaySchema = z.object({
    date: z.string(), // YYYY-MM-DD
    title: z.string(),
    notes: z.string().optional(),
    nodes: z.array(programNodeSchema),
});

export const clientDataSchema = z.object({
    name: z.string(),
    email: z.string().optional(),
    joined: z.coerce.date().or(z.string()), // Allow string dates from JSON
    coachNotes: z.string().optional(),
    trainingPlan: z.array(programDaySchema),
});

export type PublishedClientData = z.infer<typeof clientDataSchema>;

export const PLAN_PUBLICATION_PRECONDITION = 'raw-json-v1';

export class PlanPublicationConflict extends Error {
    readonly status = 409;
    constructor() {
        super('The published plan changed while this publication was being prepared. Your work is preserved. Refresh the published plan before trying again.');
    }
}

/**
 * The comparison and mutation belong to one production-owned statement. Null
 * means first creation; a missing precondition is never an unconditional save.
 * The supplied SELECT must yield email, data and expected_data, and is composed
 * only from trusted SQL (bindings or the private staging table).
 */
export function conditionalPlanPublicationSql(proposalSelect = 'SELECT ? AS email, ? AS data, ? AS expected_data'): string {
    return `INSERT INTO client_plans (email, data, updated_at)
        SELECT proposed.email, proposed.data, unixepoch()
        FROM (${proposalSelect}) AS proposed
        WHERE (proposed.expected_data IS NULL AND NOT EXISTS (
            SELECT 1 FROM client_plans WHERE email = proposed.email
        )) OR EXISTS (
            SELECT 1 FROM client_plans WHERE email = proposed.email AND data = proposed.expected_data
        )
        ON CONFLICT(email) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
        RETURNING email`;
}

/** Production Worker publication; batch rollback also covers media guards. */
export async function publishClientPlan(db: D1Database, input: { email: string; data: string; expectedData: string | null }): Promise<void> {
    const stableIds = mediaAssetStableIdsInPlanData(input.data);
    const [result] = await db.batch([
        db.prepare(conditionalPlanPublicationSql()).bind(input.email, input.data, input.expectedData),
        ...stableIds.map((stableId) => db.prepare('UPDATE media_assets SET ever_published_at = COALESCE(ever_published_at, unixepoch()) WHERE stable_id = ?').bind(stableId)),
    ]);
    if (!result.success) throw new Error('D1 plan publication failed');
    // RETURNING is evidence from this exact statement, unlike a subsequent read
    // which could observe somebody else's successful publication.
    if (result.results.length !== 1) throw new PlanPublicationConflict();
}

/**
 * Every Media Asset identity a plan blob names, at any depth.
 *
 * A generic key scan rather than a walk of the plan's shape, which is what lets
 * it survive the tree becoming recursive — and it is deliberately the same rule
 * the client's authorization check applies in SQL, so the identity a plan
 * *publishes* and the identity a client is *authorized for* are found by the
 * same criterion (#141 §9.1).
 */
export function mediaAssetStableIdsInPlanData(data: string): string[] {
    const stableIds = new Set<string>();

    const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
            value.forEach(visit);
            return;
        }
        if (!value || typeof value !== 'object') return;

        for (const [key, item] of Object.entries(value)) {
            if (key === 'mediaAssetStableId' && typeof item === 'string' && item.trim()) {
                stableIds.add(item);
            } else {
                visit(item);
            }
        }
    };

    visit(JSON.parse(data));
    return [...stableIds];
}

/**
 * Publication-time shape rule the stored schema deliberately does not enforce
 * (P2-10): a ramp holds exactly one row per round of the group that governs it.
 * Plans already stored may break it and must keep loading, so a day identical
 * to the one it replaces (same date, same JSON) is grandfathered; only a day
 * being published new or changed is checked. Returns a coach-readable reason,
 * or null when the publication may proceed.
 */
export function rampRoundsPublicationError(nextDays: readonly ProgramDay[], previousDays: readonly ProgramDay[] | null | undefined): string | null {
    // Compare mismatches rather than whole days: Coach OS recomposes media on
    // every publication, so an untouched day can serialize differently, and a
    // mismatch already published must not block an unrelated change.
    const key = (mismatch: ReturnType<typeof rampRoundMismatches>[number]) =>
        JSON.stringify([mismatch.date, mismatch.sectionTitle, mismatch.name, mismatch.rows, mismatch.rounds]);
    const published = new Set((previousDays ?? [])
        .flatMap((day) => {
            // Stored days may predate the grouped shape; those cannot carry a governed ramp.
            try { return day && typeof day.date === 'string' ? rampRoundMismatches(day) : []; } catch { return []; }
        })
        .map(key));
    const mismatches = nextDays
        .flatMap((day) => rampRoundMismatches(day))
        .filter((mismatch) => !published.has(key(mismatch)));
    if (mismatches.length === 0) return null;
    const listed = mismatches.slice(0, 5).map((mismatch) =>
        `${mismatch.date}${mismatch.sectionTitle ? ` · ${mismatch.sectionTitle}` : ''} · ${mismatch.name || 'Unnamed exercise'}: ${mismatch.rows} rows of detail for ${mismatch.rounds} round${mismatch.rounds === 1 ? '' : 's'}`);
    const more = mismatches.length > listed.length ? ` (and ${mismatches.length - listed.length} more)` : '';
    return `Each round of a ramp needs exactly one row of detail before publishing. Fit these in Build: ${listed.join('; ')}${more}.`;
}

/**
 * A side-ordered group inside a repeating block is one pass of both sides per
 * round of that block (ADR 0044), so a count above one there says something
 * the client does not do (#314). Refuse new ones; ones already published are
 * grandfathered, because the client already reads them as one pass.
 */
export function sidedPassRoundsPublicationError(nextDays: readonly ProgramDay[], previousDays: readonly ProgramDay[] | null | undefined): string | null {
    const repeats = (day: ProgramDay) => sidedPasses(day)
        .filter(({ group }) => group.rounds > 1)
        .map(({ group, sectionTitle }) => ({
            date: day.date,
            sectionTitle,
            names: prescriptionLeaves({ ...day, nodes: [group] }).map(({ prescription }) => prescription.name || 'Unnamed exercise'),
            rounds: group.rounds,
        }));
    // Keyed by what the coach sees, not by path, so an unrelated edit that
    // shifts positions does not turn a published group into a new one.
    const key = (found: ReturnType<typeof repeats>[number]) => JSON.stringify([found.date, found.sectionTitle, found.names, found.rounds]);
    // Counted, so a pasted copy of a published group is still a new one.
    const published = new Map<string, number>();
    for (const day of previousDays ?? []) {
        let entries: ReturnType<typeof repeats> = [];
        try { entries = day && typeof day.date === 'string' ? repeats(day) : []; } catch { entries = []; }
        for (const entry of entries) published.set(key(entry), (published.get(key(entry)) ?? 0) + 1);
    }
    const found = nextDays.flatMap((day) => repeats(day)).filter((entry) => {
        const left = published.get(key(entry)) ?? 0;
        if (left > 0) published.set(key(entry), left - 1);
        return left === 0;
    });
    if (found.length === 0) return null;
    const listed = found.slice(0, 5).map((entry) =>
        `${entry.date}${entry.sectionTitle ? ` · ${entry.sectionTitle}` : ''} · ${listNames(entry.names)} (×${entry.rounds})`);
    const more = found.length > listed.length ? ` (and ${found.length - listed.length} more)` : '';
    return `A side-ordered group inside a repeating block is one pass of both sides per round of the block. Set these to 1 in Build: ${listed.join('; ')}${more}.`;
}

/**
 * Every rule a client plan must pass before any transport writes it: the
 * stored schema, then the publication-time ramp (P2-10) and sided-pass (#314)
 * rules for the days this publication adds or changes. `data` is the raw plan
 * JSON to write; `expectedData` is the raw plan it replaces, or null. Returns
 * why the plan is refused (with the schema's issues when that is the reason),
 * or null when it may be written. The Worker's save-plan and every Coach OS
 * publish transport call it, so no path can store what another would refuse.
 */
export function planPublicationRejection(data: string, expectedData: string | null): { error: string; details?: unknown } | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(data);
    } catch {
        return { error: "Invalid JSON in 'data' field" };
    }
    const validation = clientDataSchema.safeParse(parsed);
    if (!validation.success) {
        const [issue] = validation.error.issues;
        const where = issue?.path.length ? ` at ${issue.path.join('.')}` : '';
        return { error: `Schema Validation Failed${where}: ${issue?.message ?? 'invalid plan'}`, details: validation.error.format() };
    }
    // Raw days on both sides: schema defaults would make unchanged days differ.
    const nextDays = trainingPlanInPlanData(data);
    const previousDays = trainingPlanInPlanData(expectedData);
    const rule = rampRoundsPublicationError(nextDays, previousDays) ?? sidedPassRoundsPublicationError(nextDays, previousDays);
    return rule ? { error: rule } : null;
}

/** The previous published trainingPlan inside a raw stored plan blob, tolerating any legacy shape. */
export function trainingPlanInPlanData(data: string | null): ProgramDay[] {
    if (!data) return [];
    try {
        const parsed = JSON.parse(data) as { trainingPlan?: unknown };
        return Array.isArray(parsed?.trainingPlan) ? parsed.trainingPlan as ProgramDay[] : [];
    } catch {
        return [];
    }
}
