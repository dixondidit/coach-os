import type { AnatomyDemoSpec } from './anatomyDemo';
import { occurrenceKeyOf } from './completionMarks';
import { normalizePrescriptionName } from './prescriptionResolution';
import type { PrescriptionMediaSnapshot } from './prescriptionMedia';
import { prescriptionLeaves, type Prescription, type ProgramDay } from './programGroups';

export type LibraryVideo = {
    messageId: string;
    createdAt: number;
    durationSeconds: number | null;
    aspect: number | null;
    workoutDate: string | null;
    setLabel: string | null;
};

/** Only the nested video is sent to the browser, attached to its matched card. */
export type LibrarySubmission = {
    exerciseName: string | null;
    exerciseStableId: string | null;
    occurrenceId: string | null;
    video: LibraryVideo;
};

/** One card on the client's Exercise Library page. */
export type ClientLibraryExercise = {
    id: number;
    stableId: string;
    name: string;
    tags: string | null;
    modality: string | null;
    default_demo_url: string | null;
    exerciseMedia?: PrescriptionMediaSnapshot[];
    anatomyDemo?: AnatomyDemoSpec | null;
    isHistoricalSnapshot?: boolean;
    videos?: LibraryVideo[];
    previousNames?: string[];
    videoOnly?: boolean;
};

/** A Library Exercise as the page reads it from D1, with its current media attached. */
export type ClientLibraryRow = Omit<ClientLibraryExercise, 'isHistoricalSnapshot' | 'videos' | 'previousNames' | 'videoOnly'> & {
    isActive: number;
    normalizedAliases: string[];
};

type DatedPrescription = { prescription: Prescription; date: string; occurrence: string };

/**
 * The cards a client sees in their Exercise Library: active Library Exercises
 * they were assigned or prescribed, plus one historical card per prescribed
 * exercise the Library no longer offers. A historical card is keyed by
 * exerciseStableId, else by normalized name, and shows the newest prescription
 * of it. A submission can also add a card when the workout is no longer in the plan.
 */
export function clientLibraryExercises(trainingPlan: ProgramDay[], assignedIds: number[], libraryRows: ClientLibraryRow[], submissions: LibrarySubmission[] = []): ClientLibraryExercise[] {
    const prescriptions: DatedPrescription[] = [];
    for (const day of trainingPlan) {
        for (const { prescription, path } of prescriptionLeaves(day)) {
            if (prescription.name) prescriptions.push({ prescription, date: day.date || '', occurrence: occurrenceKeyOf(prescription, path) });
        }
    }

    const rows = libraryRows.map((row) => ({ ...row, normalizedName: normalizePrescriptionName(row.name) }));
    const historicalStableIds = new Set(prescriptions.map(({ prescription }) => prescription.exerciseStableId).filter(Boolean));
    const historicalNames = new Set(prescriptions.filter(({ prescription }) => !prescription.exerciseStableId).map(({ prescription }) => normalizePrescriptionName(prescription.name)));
    const resolvedHistoricalNames = new Set<string>();
    const exercises: ClientLibraryExercise[] = rows.filter((row) => {
        const historical = historicalStableIds.has(row.stableId) || historicalNames.has(row.normalizedName) || row.normalizedAliases.some((alias) => historicalNames.has(alias));
        if (historical) { resolvedHistoricalNames.add(row.normalizedName); row.normalizedAliases.forEach((alias) => resolvedHistoricalNames.add(alias)); }
        return row.isActive === 1 && (assignedIds.includes(row.id) || historical);
    }).map(({ id, stableId, name, tags, modality, default_demo_url, exerciseMedia, anatomyDemo }) => {
        const prescriptionSnapshot = prescriptions.find(({ prescription }) => prescription.exerciseStableId === stableId && prescription.exerciseMedia?.length)?.prescription.exerciseMedia;
        const anatomySnapshot = prescriptions.find(({ prescription }) => prescription.exerciseStableId === stableId && prescription.anatomyDemo)?.prescription.anatomyDemo ?? null;
        const resolvedAnatomy = anatomyDemo ?? anatomySnapshot;
        return { id, stableId, name, tags, modality, default_demo_url, exerciseMedia: exerciseMedia?.length ? exerciseMedia : prescriptionSnapshot, ...(resolvedAnatomy ? { anatomyDemo: resolvedAnatomy } : {}) };
    });

    const newestHistorical = new Map<string, DatedPrescription & { index: number }>();
    for (const [index, entry] of prescriptions.entries()) {
        const { prescription, date } = entry;
        const normalizedPrescriptionName = normalizePrescriptionName(prescription.name);
        const resolved = prescription.exerciseStableId
            ? rows.find((row) => row.stableId === prescription.exerciseStableId)
            : rows.find((row) => row.normalizedName === normalizedPrescriptionName || row.normalizedAliases.includes(normalizedPrescriptionName));
        if (resolved?.isActive === 1 || (!prescription.exerciseStableId && resolvedHistoricalNames.has(normalizedPrescriptionName))) continue;
        const key = prescription.exerciseStableId ? `stable:${prescription.exerciseStableId}` : `name:${normalizedPrescriptionName}`;
        const kept = newestHistorical.get(key);
        // Plan order breaks date ties, so the later day in the plan wins.
        if (!kept || date >= kept.date) newestHistorical.set(key, { ...entry, index });
    }
    for (const { prescription, index } of newestHistorical.values()) {
        const demo = prescription.demo?.images?.[0] || prescription.demo?.gif || prescription.demo?.video || null;
        exercises.push({ id: -(index + 1), stableId: prescription.exerciseStableId || `historical:${index}`, name: prescription.name, tags: '[]', modality: null, default_demo_url: demo, exerciseMedia: prescription.exerciseMedia, ...(prescription.anatomyDemo ? { anatomyDemo: prescription.anatomyDemo } : {}), isHistoricalSnapshot: true });
    }
    if (submissions.length) attachLibraryVideos(exercises, prescriptions, rows, submissions);
    return exercises;
}

function attachLibraryVideos(exercises: ClientLibraryExercise[], prescriptions: DatedPrescription[], rows: ClientLibraryRow[], submissions: LibrarySubmission[]) {
    // The same old name can belong to several exercises. Keep that ambiguity
    // even if only one of them happens to be in the client's current plan.
    const byName = new Map<string, string | null>();
    function indexName(name: string, stableId: string) {
        const key = normalizePrescriptionName(name);
        const previous = byName.get(key);
        byName.set(key, previous === undefined || previous === stableId ? stableId : null);
    }
    const catalogue = new Map(rows.map(row => [row.stableId, row]));
    const cards = new Map(exercises.map(card => [card.stableId, card]));
    const snapshots = new Map<string, string>();
    const occurrences = new Map<string, Prescription>();
    for (const row of rows) {
        indexName(row.name, row.stableId);
        for (const alias of row.normalizedAliases) indexName(alias, row.stableId);
    }
    for (const card of exercises) {
        indexName(card.name, card.stableId);
        if (card.isHistoricalSnapshot && card.stableId.startsWith('historical:')) {
            snapshots.set(normalizePrescriptionName(card.name), card.stableId);
        }
    }
    for (const { prescription, date, occurrence } of prescriptions) {
        occurrences.set(`${date}:${occurrence}`, prescription);
        if (prescription.exerciseStableId) indexName(prescription.name, prescription.exerciseStableId);
    }
    // Index identified history first so a newer name-only video cannot hide an ambiguity.
    for (const { exerciseName, exerciseStableId } of submissions) {
        if (exerciseName && exerciseStableId) indexName(exerciseName, exerciseStableId);
    }

    function rememberName(card: ClientLibraryExercise, name: string) {
        if (card.name !== name && !card.previousNames?.includes(name)) (card.previousNames ??= []).push(name);
    }

    // One pass over the newest-first submissions, never over expanded sets.
    let nextId = -(prescriptions.length + 1);
    for (const { exerciseName, exerciseStableId, occurrenceId, video } of submissions) {
        const occurrence = video.workoutDate && occurrenceId
            ? occurrences.get(`${video.workoutDate}:${occurrenceId}`) : undefined;
        const name = exerciseStableId ? exerciseName : occurrence?.name || exerciseName;
        let stableId = exerciseStableId || occurrence?.exerciseStableId;
        if (!stableId && occurrence) stableId = snapshots.get(normalizePrescriptionName(occurrence.name));
        if (!stableId) {
            if (!name) continue;
            const match = byName.get(normalizePrescriptionName(name));
            if (match === null) continue;
            stableId = match ?? `submitted:${-nextId}`;
        }
        let card = cards.get(stableId);
        if (!card) {
            // A tag or removed workout can supply a name, never permission to view a demo.
            const title = catalogue.get(stableId)?.name || name;
            if (!title) continue;
            card = { id: nextId, stableId: `submitted:${-nextId}`, name: title, tags: null, modality: null, default_demo_url: null, videoOnly: true };
            nextId--;
            cards.set(stableId, card);
            indexName(title, stableId);
            exercises.push(card);
        }
        (card.videos ??= []).push(video);
        // Keep former workout names searchable even after the plan changes.
        // A coach's free-form label for a known ID is not a published workout name.
        if (exerciseName && (video.workoutDate || !exerciseStableId) && byName.get(normalizePrescriptionName(exerciseName)) === stableId) {
            rememberName(card, exerciseName);
        }
    }
    for (const { prescription } of prescriptions) {
        const card = prescription.exerciseStableId && cards.get(prescription.exerciseStableId);
        if (card && card.videos) rememberName(card, prescription.name);
    }
}
