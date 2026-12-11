import { useEffect, useState } from 'react';
import type { InstructionMarkerDefinition } from '../../../../../src/lib/instructionMarkers';

/**
 * The published instruction-marker vocabulary and the count of unpublished
 * changes to it. Assignment always reads the last published baseline. If the
 * refresh is unavailable, the program stays readable and publishable; only
 * adding a new marker is unavailable.
 */
export function useInstructionVocabulary() {
    const [definitions, setDefinitions] = useState<InstructionMarkerDefinition[]>([]);
    const [changeCount, setChangeCount] = useState(0);

    useEffect(() => {
        let cancelled = false;
        void fetch('/api/instruction-vocabulary-changes')
            .then(async (response) => {
                if (!response.ok) throw new Error(`Instruction vocabulary refresh failed (${response.status})`);
                return response.json() as Promise<{
                    baselineDefinitions?: InstructionMarkerDefinition[];
                    count?: number;
                }>;
            })
            .then((payload) => {
                if (cancelled) return;
                setDefinitions(payload.baselineDefinitions || []);
                setChangeCount(payload.count || 0);
            })
            .catch((cause) => {
                // A vocabulary outage must not block edits or publishing snapshots.
                console.warn(cause);
            });
        return () => { cancelled = true; };
    }, []);

    return { definitions, changeCount };
}
