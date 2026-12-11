import { useEffect, useState } from 'react';
import { prescriptionExerciseFrom, sessionToDay, swapExerciseAt, type Prescription, type ProgramDay } from '../../lib/programGroups';
import type { Exercise } from './types';

/**
 * Swap (#279): a row's Swap carries it to the Rail, and the next Rail pick
 * replaces that row's Exercise in place instead of appending. The target is
 * tied to this exact session object, so any other edit to the day ends the
 * swap rather than leaving it aimed at a row that has since moved. Changing
 * day or zoom ends it too, and so does Escape unless `escapeBlocked` (the
 * Media drawer covers the Rail, so Escape there must not end a swap the coach
 * cannot see).
 */
export function useRowSwap({ activeSession, density, escapeBlocked, onCommit }: {
    activeSession: ProgramDay | undefined;
    density: 'week' | 'day';
    escapeBlocked: boolean;
    onCommit: (day: ProgramDay) => void;
}) {
    const [target, setTarget] = useState<{ session: ProgramDay; rowPath: number[]; name: string } | null>(null);
    const activeSwap = target && target.session === activeSession ? target : null;

    const request = (rowPath: number[], prescription: Prescription) => {
        if (!activeSession) return;
        const same = activeSwap && activeSwap.rowPath.join('.') === rowPath.join('.');
        setTarget(same ? null : { session: activeSession, rowPath, name: prescription.name });
    };

    const swapIn = (exercise: Exercise) => {
        if (!activeSwap || !activeSession) return;
        const day = sessionToDay(activeSession);
        const nextDay = swapExerciseAt(day, activeSwap.rowPath, prescriptionExerciseFrom(exercise));
        setTarget(null);
        if (nextDay !== day) onCommit(nextDay);
    };

    const cancel = () => setTarget(null);

    useEffect(() => {
        setTarget(null);
    }, [activeSession?.date, density]);

    const isSwapping = activeSwap !== null && !escapeBlocked;
    useEffect(() => {
        if (!isSwapping) return;
        const cancelOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.defaultPrevented) setTarget(null);
        };
        window.addEventListener('keydown', cancelOnEscape);
        return () => window.removeEventListener('keydown', cancelOnEscape);
    }, [isSwapping]);

    return { activeSwap, request, swapIn, cancel };
}
