export type HistoryExercise = {
    id: number;
    stableId: string | null;
    name: string;
    aliases: readonly string[];
};

export type PrescribedHistoryRecord = {
    id: number;
    date: string;
    exercise_id: number | null;
    sets: string | null;
    reps: string | null;
    load: string | null;
    notes: string | null;
    prescription_occurrence_id?: string | null;
    instruction_markers_json?: string | null;
};

export type PrescriptionHistoryTarget = {
    exerciseId: number;
    exerciseName: string;
};

const normalizedName = (value: string) => value.trim().toLowerCase();

/**
 * Resolve a canvas Prescription with the same stable-first identity contract
 * used when Coach OS ingests and publishes plans.
 */
export function resolvePrescriptionHistoryTarget(
    prescription: { exerciseStableId?: unknown; name?: unknown },
    exercises: readonly HistoryExercise[],
): PrescriptionHistoryTarget | null {
    if (typeof prescription.exerciseStableId === 'string' && prescription.exerciseStableId) {
        const exercise = exercises.find((candidate) => candidate.stableId === prescription.exerciseStableId);
        return exercise ? { exerciseId: exercise.id, exerciseName: exercise.name } : null;
    }

    if (typeof prescription.name !== 'string' || !prescription.name.trim()) return null;
    const name = normalizedName(prescription.name);
    const canonical = exercises.find((exercise) => normalizedName(exercise.name) === name);
    if (canonical) return { exerciseId: canonical.id, exerciseName: canonical.name };

    const alias = exercises.find((exercise) => exercise.aliases.some((candidate) => normalizedName(candidate) === name));
    return alias ? { exerciseId: alias.id, exerciseName: alias.name } : null;
}

export function prescribedHistoryForExercise(
    records: readonly PrescribedHistoryRecord[],
    exerciseId: number,
): PrescribedHistoryRecord[] {
    return records.filter((record) => record.exercise_id === exerciseId);
}
