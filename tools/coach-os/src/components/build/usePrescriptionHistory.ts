import { useMemo, useRef, useState } from 'react';
import type { Prescription } from '../../lib/programGroups';
import { prescribedHistoryForExercise, resolvePrescriptionHistoryTarget } from '../../lib/prescriptionHistory';
import { latestHint, recordedHistoryFor, type RecordedHistoryPayload, type RecordedIdentity } from '../../lib/recordedHistory';
import { todayKey, type Exercise, type HistoryRecord } from './types';

type HistorySelection = {
    exerciseName: string;
    exerciseId: number | null;
    unavailable: boolean;
    /** Who the recorded sets are matched against: the row's Prescription or the Rail's Exercise. */
    identity: RecordedIdentity;
};

/**
 * Which Exercise's history is open, from a Rail card, a canvas row's History
 * button or its "Last …" line. Closing returns focus to the row control that
 * opened it. Also answers each canvas row's "Last …" line (`hintFor`) from the
 * client's recorded sets (#532); `recordedHistory` null means none could be read.
 */
export function usePrescriptionHistory(clientHistory: HistoryRecord[], exercises: Exercise[], recordedHistory: RecordedHistoryPayload | null) {
    const [selection, setSelection] = useState<HistorySelection | null>(null);
    const returnFocus = useRef<HTMLButtonElement | null>(null);
    const recorded = recordedHistory?.recorded;

    // Preserve the server-provided descending order when narrowing to one Exercise.
    const records = useMemo(() => {
        if (selection?.exerciseId == null) return [];
        return prescribedHistoryForExercise(clientHistory, selection.exerciseId);
    }, [selection, clientHistory]);

    const recordedDays = useMemo(
        () => (selection && recorded ? recordedHistoryFor(recorded, selection.identity, exercises) : []),
        [selection, recorded, exercises],
    );

    // Rows re-render on every edit; each Exercise's line is worked out once.
    const hintFor = useMemo(() => {
        const cache = new Map<string, string | null>();
        const today = todayKey();
        return (prescription: Prescription): string | null => {
            if (!recorded?.length) return null;
            const key = `${prescription.exerciseStableId ?? ''}|${prescription.name}`;
            if (!cache.has(key)) cache.set(key, latestHint(recordedHistoryFor(recorded, prescription, exercises), today));
            return cache.get(key) ?? null;
        };
    }, [recorded, exercises]);

    const openForExercise = (exercise: Exercise) => {
        returnFocus.current = null;
        setSelection({ exerciseName: exercise.name, exerciseId: exercise.id, unavailable: false, identity: { exerciseStableId: exercise.stableId, name: exercise.name } });
    };

    const openForPrescription = (prescription: Prescription, trigger: HTMLButtonElement) => {
        const target = resolvePrescriptionHistoryTarget(prescription, exercises);
        returnFocus.current = trigger;
        setSelection(target
            ? { exerciseName: target.exerciseName, exerciseId: target.exerciseId, unavailable: false, identity: prescription }
            : { exerciseName: prescription.name, exerciseId: null, unavailable: true, identity: prescription });
    };

    const close = () => {
        const focusTarget = returnFocus.current;
        setSelection(null);
        returnFocus.current = null;
        window.requestAnimationFrame(() => focusTarget?.focus());
    };

    return { selection, records, recordedDays, asOf: recordedHistory?.asOf ?? null, recordedAvailable: recordedHistory !== null, hintFor, openForExercise, openForPrescription, close };
}
