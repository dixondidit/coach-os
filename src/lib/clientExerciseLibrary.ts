import type { AnatomyDemoSpec } from './anatomyDemo';
import { normalizePrescriptionName } from './prescriptionResolution';
import type { PrescriptionMediaSnapshot } from './prescriptionMedia';
import { prescriptionLeaves, type Prescription, type ProgramDay } from './programGroups';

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
};

/** A Library Exercise as the page reads it from D1, with its current media attached. */
export type ClientLibraryRow = Omit<ClientLibraryExercise, 'isHistoricalSnapshot'> & {
    isActive: number;
    normalizedAliases: string[];
};

type DatedPrescription = { prescription: Prescription; date: string };

/**
 * The cards a client sees in their Exercise Library: active Library Exercises
 * they were assigned or prescribed, plus one historical card per prescribed
 * exercise the Library no longer offers. A historical card is keyed by
 * exerciseStableId, else by normalized name, and shows the newest prescription
 * of it, so a long plan history adds one card per exercise, not one per day.
 */
export function clientLibraryExercises(trainingPlan: ProgramDay[], assignedIds: number[], libraryRows: ClientLibraryRow[]): ClientLibraryExercise[] {
    const prescriptions: DatedPrescription[] = [];
    for (const day of trainingPlan) {
        for (const { prescription } of prescriptionLeaves(day)) {
            if (prescription.name) prescriptions.push({ prescription, date: day.date || '' });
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
    for (const [index, { prescription, date }] of prescriptions.entries()) {
        const normalizedPrescriptionName = normalizePrescriptionName(prescription.name);
        const resolved = prescription.exerciseStableId
            ? rows.find((row) => row.stableId === prescription.exerciseStableId)
            : rows.find((row) => row.normalizedName === normalizedPrescriptionName || row.normalizedAliases.includes(normalizedPrescriptionName));
        if (resolved?.isActive === 1 || (!prescription.exerciseStableId && resolvedHistoricalNames.has(normalizedPrescriptionName))) continue;
        const key = prescription.exerciseStableId ? `stable:${prescription.exerciseStableId}` : `name:${normalizedPrescriptionName}`;
        const kept = newestHistorical.get(key);
        // Plan order breaks date ties, so the later day in the plan wins.
        if (!kept || date >= kept.date) newestHistorical.set(key, { prescription, date, index });
    }
    for (const { prescription, index } of newestHistorical.values()) {
        const demo = prescription.demo?.images?.[0] || prescription.demo?.gif || prescription.demo?.video || null;
        exercises.push({ id: -(index + 1), stableId: prescription.exerciseStableId || `historical:${index}`, name: prescription.name, tags: '[]', modality: null, default_demo_url: demo, exerciseMedia: prescription.exerciseMedia, ...(prescription.anatomyDemo ? { anatomyDemo: prescription.anatomyDemo } : {}), isHistoricalSnapshot: true });
    }
    return exercises;
}
