import { useMemo } from 'react';
import type { ProgramDay } from '../../lib/programGroups';
import { composePlanMedia, type ComposableExercise } from '../../lib/planMediaPublication';
import { publishSessions } from '../../lib/planBuilderDraft';
import type { Exercise } from './types';

/**
 * What media identity a publication of `sessions` will achieve (#90),
 * informational only. It runs the same pure composition the publish route runs,
 * over the Library snapshot Build already loaded, so the report cannot disagree
 * with what publishing does.
 */
export default function MediaCoverageNotice({ sessions, exercises }: { sessions: ProgramDay[]; exercises: Exercise[] }) {
    const library = useMemo<ComposableExercise[]>(
        () => exercises
            .filter((exercise): exercise is Exercise & { stableId: string } => Boolean(exercise.stableId))
            .map((exercise) => ({
                stableId: exercise.stableId,
                canonicalName: exercise.name,
                aliases: exercise.aliases,
                media: exercise.exerciseMedia || [],
                anatomyDemo: exercise.anatomyDemo ?? null,
            })),
        [exercises],
    );
    const coverage = useMemo(
        () => composePlanMedia({ sessions: publishSessions(sessions), exercises: library }).coverage,
        [library, sessions],
    );

    if (coverage.total === 0) return null;
    return (
        <div
            aria-label="Media identity coverage"
            className={`mt-3 rounded-lg border px-4 py-3 text-xs ${coverage.withoutIdentity === 0 ? 'border-green-200 bg-green-50 text-green-800' : 'border-amber-200 bg-amber-50 text-amber-900'}`}
        >
            <p className="font-bold">
                {coverage.withoutIdentity === 0
                    ? `All ${coverage.total} ${coverage.total === 1 ? 'prescription carries' : 'prescriptions carry'} media identity.`
                    : `${coverage.withIdentity} of ${coverage.total} prescriptions will carry media identity; ${coverage.withoutIdentity} will not.`}
            </p>
            {coverage.unresolvedExercises.length > 0 && (
                <p className="mt-1">
                    <span className="font-semibold">Not in the library</span> (fix the name or add an alias):{' '}
                    {coverage.unresolvedExercises.map((entry) => `${entry.name}${entry.count > 1 ? ` ×${entry.count}` : ''}`).join(', ')}
                </p>
            )}
            {coverage.exercisesWithoutMedia.length > 0 && (
                <p className="mt-1">
                    <span className="font-semibold">No Exercise Media in the library</span> (attach a demo):{' '}
                    {coverage.exercisesWithoutMedia.map((entry) => `${entry.name}${entry.count > 1 ? ` ×${entry.count}` : ''}`).join(', ')}
                </p>
            )}
        </div>
    );
}
