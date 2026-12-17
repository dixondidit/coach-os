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

    if (!coverage.withoutIdentity) return null;
    return (
        <details aria-label="Media identity coverage" className="my-1 text-xs text-amber-700">
            <summary className="cursor-pointer font-semibold">
                {coverage.withoutIdentity} media {coverage.withoutIdentity === 1 ? 'warning' : 'warnings'}
            </summary>
            <p>{coverage.withIdentity} of {coverage.total} prescriptions have linked media. You can publish without a match.</p>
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
        </details>
    );
}
