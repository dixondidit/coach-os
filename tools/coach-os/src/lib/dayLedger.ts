/**
 * Day Ledger (issue #461): one published day as the coach reads it, with what
 * the client recorded beside what was prescribed. Shared by Today's Program
 * Peek and the Client Cockpit, and by Today's week strip for the state of each
 * day's dot. Pure; `dayLedgerLoader.ts` reads the mirror and the Worker.
 *
 * Recorded work is a tick (Completion Mark, ADR 0045) or a Logged Set with
 * numbers (ADR 0046). The ledger only ever says what was recorded. A set with
 * nothing against it is left blank, never called missed or not done.
 *
 * Each lookup behind a day can fail on its own, so every label that says
 * "none" is gated on that lookup's availability: "ticks unavailable" and
 * "no sets recorded" can sit on the same day.
 */
import { dayCompletion, daySlots, markKey, type DayCompletion, type MarkSide, type SavedMark, type Slot } from '../../../../src/lib/completionMarks';
import { compareToPlan, EMPTY_VALUES, formatLoggedSet, formatPlannedSet, isEmptyValues, isTimeText, slotDetail, type Direction, type LoggedSetRecord } from '../../../../src/lib/loggedSets';
import { resolveExerciseVisualTabs, type AnatomyCameraPreset, type AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import type { ClientRun } from '../../../../src/lib/clientRuns';
import { formatVideoSetLabel, normalizeVideoSide, type AttachedWorkoutVideo } from '../../../../src/lib/clientVideoViews';
import { orderedPrescriptionMedia } from '../../../../src/lib/prescriptionMedia';
import { groupShape, hoistedBlock, isGroup, isGroupOfOne, sidedPassWords, type Group, type Prescription, type ProgramDay, type ProgramNode, type RoundDetail } from '../../../../src/lib/programGroups';
import { formatSessionDate, marksByDate, tickedAllAtOnce, type LoggedSetRow, type WorkoutCheckRow } from './clientCompletion';
import type { DayFacts, DayState } from './todayDashboard';

export type { DayFacts, DayState };

/** `unknown` is a Worker that did not say (one from before #458): an empty value proves nothing. */
export type Availability = 'ok' | 'unavailable' | 'unknown';

export type LedgerAvailability = { checks: Availability; loggedSets: Availability; roundsWrittenOut: Availability; runs?: Availability; videos?: Availability };

/** A client video linked to a workout exercise or specific set, shown in the Day Ledger. */
export type LedgerVideo = {
    messageId: string;
    conversationId: string;
    round: number | null;
    side: MarkSide | null;
    durationSeconds: number | null;
    /** Compact label like "Set 2", "Set 1 · Left", or null when attached to the exercise as a whole. */
    setLabel: string | null;
};

export type LedgerSet = {
    /** 1-based round, or null when the exercise is done once. */
    round: number | null;
    side: MarkSide;
    planned: string;
    /** The logged values, or null when no numbers were entered. */
    done: string | null;
    ticked: boolean;
    /** Client videos attached specifically to this set, when any. */
    videos?: LedgerVideo[];
};

export type LedgerExercise = {
    kind: 'exercise';
    key: string;
    name: string;
    /** "3 sets · 25 × 10", "3 sets · BW × 8 per side", or the sets joined by ", " when they differ. */
    prescribed: string;
    /** The coach's notes on the prescription. */
    cue: string;
    markers: string[];
    /** Recovery between sets, when the exercise is a straight set with one. */
    rest: string;
    sets: LedgerSet[];
    /** "30 × 10, 30 × 8", "30 × 10, ✓, —" (a set ticked without numbers, then one with nothing), "ticked", "2 of 3 ticked", or empty when nothing was recorded. */
    did: string;
    recorded: 'all' | 'some' | 'none';
    direction: Direction;
    /** The demo "Show on call" puts on the client's screen (#582, #601): the primary managed media, or null. */
    demo: DemoMedia | null;
    /** Optional 3D anatomy demo carried on the prescription (#632). */
    anatomyDemo?: AnatomyDemoSpec | null;
    /** Client videos attached to this exercise (or any of its sets) on this workout day. */
    videos?: LedgerVideo[];
};

/** The names of a day's Exercises with a library demo, once each, for comparing a grabbed frame with (#582). */
export function demoNames(nodes: readonly LedgerNode[]): string[] {
    const names = new Set<string>();
    const walk = (node: LedgerNode) => {
        if (node.kind === 'exercise') { if (node.demo || node.anatomyDemo) names.add(node.name); }
        else node.children.forEach(walk);
    };
    nodes.forEach(walk);
    return [...names];
}

/** Map Exercise names on a day to their 3D anatomy specs (first match wins) for compare/capture (#632). */
export function dayAnatomyDemos(nodes: readonly LedgerNode[]): Record<string, AnatomyDemoSpec> {
    const map: Record<string, AnatomyDemoSpec> = {};
    const walk = (node: LedgerNode) => {
        if (node.kind === 'exercise') {
            if (node.anatomyDemo?.motionId && !map[node.name]) map[node.name] = node.anatomyDemo;
        } else {
            node.children.forEach(walk);
        }
    };
    nodes.forEach(walk);
    return map;
}

/**
 * A day's Exercise names in plan order, groups walked in place, for the live
 * call's agenda line to start from (#611). A name straight after itself (the
 * same Exercise twice in a row) is listed once.
 */
export function exerciseNames(nodes: readonly LedgerNode[]): string[] {
    const names: string[] = [];
    const walk = (node: LedgerNode) => {
        if (node.kind === 'group') node.children.forEach(walk);
        else if (names.at(-1) !== node.name) names.push(node.name);
    };
    nodes.forEach(walk);
    return names;
}

/** A Media Asset or 3D anatomy rig an Exercise demonstrates with, which Coach OS can show on a live call (#601, #632). */
export type DemoMedia =
    | { id: string; kind: 'video' | 'image' }
    | { kind: 'anatomy'; motionId: string; cameraPreset?: AnatomyCameraPreset | null; defaultPhase?: string | null };

/**
 * A Prescription's leading showable demo using smart coexistence precedence:
 * 3D anatomy leads unless primary media has spoken instruction (#632).
 * External links have no signed copy and fall back to 3D anatomy when present.
 */
export function demoMedia(prescription: Pick<Prescription, 'exerciseMedia' | 'anatomyDemo'>): DemoMedia | null {
    const media = orderedPrescriptionMedia(prescription);
    const { tabs } = resolveExerciseVisualTabs({
        anatomyDemo: prescription.anatomyDemo ?? null,
        media,
    });
    for (const tab of tabs) {
        if (tab.kind === 'anatomy') {
            return {
                kind: 'anatomy',
                motionId: tab.anatomyDemo.motionId,
                ...(tab.anatomyDemo.cameraPreset ? { cameraPreset: tab.anatomyDemo.cameraPreset } : {}),
                ...(tab.anatomyDemo.defaultPhase ? { defaultPhase: tab.anatomyDemo.defaultPhase } : {}),
            };
        }
        if (tab.media.mediaAssetStableId && tab.media.mediaType !== 'external') {
            return { id: tab.media.mediaAssetStableId, kind: tab.media.mediaType === 'video' ? 'video' : 'image' };
        }
    }
    return null;
}

export type LedgerGroup = {
    kind: 'group';
    key: string;
    title: string;
    /** "3 rounds", "Superset · 3 rounds", "Left, then right". */
    label: string;
    rest: string;
    notes: string;
    markers: string[];
    children: LedgerNode[];
};

export type LedgerNode = LedgerGroup | LedgerExercise;

export type LedgerDay = {
    date: string;
    /** "Wed 25 Nov · Lower A" */
    heading: string;
    state: DayState;
    /** The day is after today and nothing is recorded on it yet. */
    upcoming: boolean;
    nodes: LedgerNode[];
    /** Logged Sets on exercises the published day no longer has, by the name stored with them. */
    removed: Array<{ name: string; done: string }>;
    /** "9 of 11 exercises ticked · 5 of 6 rounds", "no ticks recorded", "ticks unavailable". */
    ticks: string;
    /** "sets logged on 4 exercises", "no sets recorded", "logged sets unavailable". */
    logged: string;
    planChanged: boolean;
    /** "2 ticks on exercises no longer in this plan (Bird Dog)", or null. */
    orphans: string | null;
};

const sideOf = (side: string): MarkSide => (side === 'left' || side === 'right' ? side : '');
const SIDE_PREFIX: Record<MarkSide, string> = { left: 'L ', right: 'R ', '': '' };
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const rowKey = (row: Pick<WorkoutCheckRow, 'occurrenceKey' | 'round' | 'side'>) => markKey({ occurrence: row.occurrenceKey, round: Number(row.round), side: sideOf(row.side) });

/** A date's recorded work, indexed by mark. */
function recordedWork(checks: WorkoutCheckRow[], logged: LoggedSetRow[]) {
    return {
        saved: checks.length ? [...marksByDate(checks).values()].flat() : [],
        entered: new Map(logged.filter((row) => !isEmptyValues(row)).map((row) => [rowKey(row), row])),
    };
}

function stateOf(slots: Slot[], saved: SavedMark[], entered: ReadonlyMap<string, LoggedSetRow>): DayState {
    const ticked = new Set(saved.filter((mark) => mark.checked).map(markKey));
    const anything = ticked.size > 0 || entered.size > 0;
    if (slots.length === 0) return anything ? 'some' : 'rest';
    if (slots.every((slot) => ticked.has(markKey(slot)) || entered.has(markKey(slot)))) return 'recorded';
    return anything ? 'some' : 'prescribed';
}

/**
 * The state of one date for a week strip. `day` is the published day, absent
 * on a rest day; `checks` and `logged` are that date's rows only.
 */
export function dayFacts(day: ProgramDay | undefined, checks: WorkoutCheckRow[], logged: LoggedSetRow[]): DayFacts {
    const slots = day ? daySlots(day) : [];
    const { saved, entered } = recordedWork(checks, logged);
    const slotKeys = new Set(slots.map(markKey));
    return {
        state: stateOf(slots, saved, entered),
        title: day?.title?.trim() ?? '',
        planChanged: saved.some((mark) => mark.checked && !slotKeys.has(markKey(mark))) || [...entered.keys()].some((key) => !slotKeys.has(key)),
    };
}

/**
 * One set as prescribed, with everything the coach authored on it: the compact
 * load and reps, a pause held on every rep ("hold :05" beside a count, as the
 * dashboard words it), and RPE.
 */
function plannedText(detail: RoundDetail | undefined): string {
    const reps = detail?.reps.trim() ?? '';
    const pause = detail?.duration?.trim() && reps && !isTimeText(reps) ? `hold ${detail.duration.trim()}` : '';
    return [formatPlannedSet(detail), pause, detail?.rpe.trim() ? `RPE ${detail.rpe.trim()}` : ''].filter(Boolean).join(' · ');
}

function groupLabel(group: Group): string {
    const repeats = group.rounds > 1;
    const count = repeats ? plural(group.rounds, 'round', group.children.length === 1 ? 'sets' : 'rounds') : '';
    const shape = repeats && group.children.length > 1 ? groupShape(group) : '';
    return [shape, count, group.sideOrder ? sidedPassWords(group).title : ''].filter(Boolean).join(' · ');
}

function ticksText(completion: DayCompletion, saved: SavedMark[]): string {
    if (!completion.started) return 'no ticks recorded';
    const { exercises, rounds } = completion;
    if (exercises.total === 0) return 'ticks on a workout that is no longer published';
    // A live read carries no tick times, so it cannot tell a one-tap day apart.
    const timed = saved.every((mark) => mark.changedAt) ? saved : [];
    if (exercises.done === exercises.total) return `all ${plural(exercises.total, 'exercise', 'exercises')} ticked${tickedAllAtOnce(completion, timed) ? ' at once' : ''}`;
    return `${exercises.done} of ${plural(exercises.total, 'exercise', 'exercises')} ticked · ${rounds.done} of ${plural(rounds.total, 'round', 'rounds')}`;
}

function orphansText(completion: DayCompletion): string | null {
    const { orphans } = completion;
    if (orphans.length === 0) return null;
    const names = [...new Set(orphans.map((mark) => mark.exerciseName?.trim()).filter((name): name is string => Boolean(name)))];
    const where = `${plural(orphans.length, 'tick', 'ticks')} on ${orphans.length === 1 ? 'an exercise' : 'exercises'} no longer in this plan`;
    return names.length ? `${where} (${names.join(', ')})` : where;
}

const unavailableText = (what: string, availability: Availability) => `${what} ${availability === 'unknown' ? 'unknown' : 'unavailable'}`;

/**
 * The ledger for one date. `day` is the published day; pass an empty one
 * (`nodes: []`) for a date whose workout was removed after work was recorded.
 * `checks` and `logged` are that date's rows only. `today` decides `upcoming`.
 */
export function buildLedgerDay(day: ProgramDay, checks: WorkoutCheckRow[], logged: LoggedSetRow[], availability: Pick<LedgerAvailability, 'checks' | 'loggedSets'>, today: string, attachedVideos: AttachedWorkoutVideo[] = []): LedgerDay {
    const slots = daySlots(day);
    const { saved, entered } = recordedWork(checks, logged);
    const ticked = new Set(saved.filter((mark) => mark.checked).map(markKey));
    const slotsByPath = new Map<string, Slot[]>();
    for (const slot of slots) slotsByPath.set(slot.path.join('.'), [...(slotsByPath.get(slot.path.join('.')) ?? []), slot]);
    const videosByOccurrence = new Map<string, LedgerVideo[]>();
    for (const video of attachedVideos) {
        const entry: LedgerVideo = {
            messageId: video.messageId,
            conversationId: video.conversationId,
            round: video.round,
            side: video.side,
            durationSeconds: video.durationSeconds,
            setLabel: formatVideoSetLabel(video.round, video.side),
        };
        const list = videosByOccurrence.get(video.occurrenceId);
        if (list) list.push(entry);
        else videosByOccurrence.set(video.occurrenceId, [entry]);
    }

    const exercise = (prescription: Prescription, path: number[], rest = ''): LedgerExercise => {
        const own = slotsByPath.get(path.join('.')) ?? [];
        const details = own.map((slot) => slotDetail(prescription, slot));
        const planned = details.map(plannedText);
        const occurrenceKey = own[0]?.occurrence ?? (prescription.occurrenceId || `path:${path.join('.')}`);
        const exerciseVideos = videosByOccurrence.get(occurrenceKey) ?? [];
        const sets: LedgerSet[] = own.map((slot, index) => {
            const values = entered.get(markKey(slot));
            const setVideos = exerciseVideos.filter((video) => video.round === slot.round && (video.side ?? '') === slot.side);
            return {
                round: slot.rounds > 1 ? slot.round : null,
                side: slot.side,
                planned: planned[index]!,
                done: values ? formatLoggedSet(values) : null,
                ticked: ticked.has(markKey(slot)),
                ...(setVideos.length ? { videos: setVideos } : {}),
            };
        });
        const sided = own.some((slot) => slot.side);
        const perSide = sided ? own.length / 2 : own.length;
        const same = planned.every((text) => text === planned[0]);
        const prescribed = own.length === 0 ? plannedText(prescription.perRound[0])
            : same ? `${perSide > 1 ? `${perSide} sets · ` : ''}${planned[0]}${sided ? ' per side' : ''}`
            : planned.join(', ');
        const tickedCount = sets.filter((set) => set.ticked).length;
        const recordedCount = sets.filter((set) => set.ticked || set.done).length;
        const did = sets.some((set) => set.done) ? sets.map((set) => `${SIDE_PREFIX[set.side]}${set.done ?? (set.ticked ? '✓' : '—')}`).join(', ')
            : sets.length > 0 && tickedCount === sets.length ? 'ticked'
            : tickedCount > 0 ? `${tickedCount} of ${sets.length} ticked`
            : '';
        return {
            kind: 'exercise',
            key: path.join('.'),
            name: prescription.name,
            prescribed,
            cue: prescription.notes?.trim() ?? '',
            markers: (prescription.markers ?? []).map((marker) => marker.label),
            rest,
            sets,
            did,
            recorded: sets.length > 0 && recordedCount === sets.length ? 'all' : recordedCount > 0 ? 'some' : 'none',
            direction: compareToPlan(own.map((slot, index) => ({ planned: details[index], done: entered.get(markKey(slot)) ?? EMPTY_VALUES }))),
            demo: demoMedia(prescription),
            ...(prescription.anatomyDemo ? { anatomyDemo: prescription.anatomyDemo } : {}),
            ...(exerciseVideos.length ? { videos: exerciseVideos } : {}),
        };
    };

    const walk = (node: ProgramNode, path: number[], top: boolean): LedgerNode => {
        if (!isGroup(node)) return exercise(node, path);
        // A plain straight set reads as one row. One that carries notes, markers or a side order keeps its header, where those live.
        if (isGroupOfOne(node) && !node.notes?.trim() && !node.markers?.length && !node.sideOrder) return exercise(node.children[0], [...path, 0], node.rest?.trim() ?? '');
        // A section that wraps one repeating block reads as that block: its rounds are the section's.
        const block = top ? hoistedBlock(node) : null;
        const inner = block ?? node;
        const innerPath = block ? [...path, 0] : path;
        return {
            kind: 'group',
            key: path.join('.'),
            title: node.title?.trim() || (top ? `Block ${path[0]! + 1}` : ''),
            label: groupLabel(inner),
            rest: (inner.rest ?? node.rest ?? '').trim(),
            notes: [node.notes, block?.notes].map((text) => text?.trim()).filter(Boolean).join('\n'),
            markers: [...(node.markers ?? []), ...(block?.markers ?? [])].map((marker) => marker.label),
            children: inner.children.map((child, index) => walk(child, [...innerPath, index], false)),
        };
    };

    const slotKeys = new Set(slots.map(markKey));
    const gone = new Map<string, LoggedSetRow[]>();
    for (const [key, row] of entered) if (!slotKeys.has(key)) gone.set(row.occurrenceKey, [...(gone.get(row.occurrenceKey) ?? []), row]);
    const removed = [...gone.values()].map((rows) => ({
        name: rows[0]!.exerciseName?.trim() || rows[0]!.occurrenceKey,
        done: rows.map((row) => `${SIDE_PREFIX[sideOf(row.side)]}${formatLoggedSet(row)}`).join(', '),
    }));

    const completion = dayCompletion(day, saved);
    const loggedExercises = new Set([...entered.keys()].filter((key) => slotKeys.has(key)).map((key) => slots.find((slot) => markKey(slot) === key)!.path.join('.'))).size + removed.length;
    const state = stateOf(slots, saved, entered);
    return {
        date: day.date,
        heading: day.title?.trim() ? `${formatSessionDate(day.date)} · ${day.title.trim()}` : formatSessionDate(day.date),
        state,
        upcoming: day.date > today && state === 'prescribed',
        nodes: (day.nodes ?? []).map((node, index) => walk(node, [index], true)),
        removed,
        ticks: availability.checks !== 'ok' ? unavailableText('ticks', availability.checks)
            : !completion.started && loggedExercises > 0 && completion.exercises.total > 0 ? `0 of ${completion.exercises.total} checked`
            : ticksText(completion, saved),
        logged: availability.loggedSets !== 'ok' ? unavailableText('logged sets', availability.loggedSets)
            : loggedExercises === 0 ? 'no sets recorded'
            : `sets logged on ${plural(loggedExercises, 'exercise', 'exercises')}`,
        planChanged: completion.orphans.length > 0 || removed.length > 0,
        orphans: orphansText(completion),
    };
}

/** The Worker's `resource=workout` answer, as far as the ledger reads it. Everything is optional: it crossed a network. */
export type LiveWorkout = {
    available?: unknown;
    plan?: unknown;
    checks?: unknown;
    loggedSets?: unknown;
    runs?: unknown;
    videos?: unknown;
    roundsWrittenOut?: unknown;
    availability?: Partial<Record<keyof LedgerAvailability, unknown>> | null;
};

/**
 * What the Worker said about each lookup (#458). A Worker from before #458
 * sends no `availability`, which reads as `unknown` for rollback safety. An
 * unknown lookup that came back with data clearly answered, so it counts as
 * ok; an empty unknown one stays unknown, because an outage looks the same.
 */
export function liveAvailability(payload: LiveWorkout): LedgerAvailability {
    const said = (key: keyof LedgerAvailability, hasData: boolean): Availability => {
        const value = payload.availability?.[key];
        if (value === 'ok' || value === 'unavailable') return value;
        return hasData ? 'ok' : 'unknown';
    };
    return {
        checks: said('checks', Boolean(payload.checks) && Object.keys(payload.checks as object).length > 0),
        loggedSets: said('loggedSets', Array.isArray(payload.loggedSets) && payload.loggedSets.length > 0),
        roundsWrittenOut: said('roundsWrittenOut', payload.roundsWrittenOut === true),
        runs: said('runs', Array.isArray(payload.runs) && payload.runs.length > 0),
        videos: said('videos', Array.isArray(payload.videos) && payload.videos.length > 0),
    };
}

/** The Worker's ticks (`date -> "occurrence|round|side"`) as mirror rows. It sends ticked marks only, without a time or a name. */
export function liveCheckRows(checks: unknown): WorkoutCheckRow[] {
    if (!checks || typeof checks !== 'object') return [];
    const rows: WorkoutCheckRow[] = [];
    for (const [workoutDate, keys] of Object.entries(checks)) {
        if (!Array.isArray(keys)) continue;
        for (const key of keys) {
            if (typeof key !== 'string') continue;
            // The occurrence may itself hold a "|", so read round and side from the end.
            const sideAt = key.lastIndexOf('|');
            const roundAt = key.lastIndexOf('|', sideAt - 1);
            const round = Number(key.slice(roundAt + 1, sideAt));
            if (roundAt < 1 || !Number.isInteger(round)) continue;
            rows.push({ workoutDate, occurrenceKey: key.slice(0, roundAt), round, side: key.slice(sideAt + 1), checked: true, exerciseName: '', changedAt: '' });
        }
    }
    return rows;
}

/** The Worker's Logged Sets as mirror rows. */
export function liveLoggedRows(records: unknown): LoggedSetRow[] {
    if (!Array.isArray(records)) return [];
    return (records as Array<Partial<LoggedSetRecord> | null>).flatMap((record) => {
        if (!record || typeof record.date !== 'string' || typeof record.occurrence !== 'string') return [];
        return [{
            workoutDate: record.date,
            occurrenceKey: record.occurrence,
            round: Number(record.round),
            side: sideOf(String(record.side ?? '')),
            weightLb: record.weightLb ?? null,
            reps: record.reps ?? null,
            holdSeconds: record.holdSeconds ?? null,
            level: record.level ?? null,
            rpm: record.rpm ?? null,
            exerciseStableId: record.exerciseStableId ?? null,
            exerciseName: record.exerciseName ?? '',
            changedAt: '',
        }];
    });
}

/** The Worker's Logged Runs, defensively normalized across the network. */
export function liveRunRows(records: unknown): ClientRun[] {
    if (!Array.isArray(records)) return [];
    return (records as Array<Partial<ClientRun> | null>).flatMap((record) => {
        if (!record || typeof record.id !== 'string' || typeof record.runDate !== 'string') return [];
        const distanceMeters = Number(record.distanceMeters);
        const durationSeconds = Number(record.durationSeconds);
        if (!Number.isFinite(distanceMeters) || distanceMeters <= 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return [];
        return [{
            id: record.id,
            clientEmail: typeof record.clientEmail === 'string' ? record.clientEmail.toLowerCase() : '',
            runDate: record.runDate,
            distanceMeters,
            durationSeconds,
            avgHr: record.avgHr == null ? null : Number(record.avgHr),
            maxHr: record.maxHr == null ? null : Number(record.maxHr),
            avgCadence: record.avgCadence == null ? null : Number(record.avgCadence),
            title: typeof record.title === 'string' ? record.title : null,
            clientNote: typeof record.clientNote === 'string' ? record.clientNote : null,
            source: record.source === 'garmin' ? 'garmin' : 'manual',
            sourceUrl: typeof record.sourceUrl === 'string' ? record.sourceUrl : null,
            externalId: typeof record.externalId === 'string' ? record.externalId : null,
            createdAt: Number(record.createdAt ?? 0) || 0,
            updatedAt: Number(record.updatedAt ?? 0) || 0,
        }];
    });
}

/** The Worker's attached client videos, defensively normalized across the network. */
export function liveVideoRows(records: unknown): AttachedWorkoutVideo[] {
    if (!Array.isArray(records)) return [];
    return (records as Array<Partial<AttachedWorkoutVideo> | null>).flatMap((record) => {
        if (!record || typeof record.messageId !== 'string' || typeof record.conversationId !== 'string'
            || typeof record.workoutDate !== 'string' || typeof record.occurrenceId !== 'string') return [];
        const round = record.round != null && Number.isInteger(Number(record.round)) && Number(record.round) > 0 ? Number(record.round) : null;
        const side = normalizeVideoSide(typeof record.side === 'string' ? record.side : null);
        return [{
            messageId: record.messageId,
            conversationId: record.conversationId,
            workoutDate: record.workoutDate,
            occurrenceId: record.occurrenceId,
            round,
            side: round !== null ? (side ?? '') : side,
            exerciseName: typeof record.exerciseName === 'string' ? record.exerciseName : '',
            exerciseStableId: typeof record.exerciseStableId === 'string' ? record.exerciseStableId : null,
            durationSeconds: record.durationSeconds == null || !Number.isFinite(Number(record.durationSeconds)) ? null : Number(record.durationSeconds),
            createdAt: Number(record.createdAt ?? 0) || 0,
        }];
    });
}
