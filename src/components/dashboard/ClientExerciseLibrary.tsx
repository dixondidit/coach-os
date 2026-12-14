import { useState, useMemo } from 'react';
import ExerciseRow from './ExerciseRow';
import type { AnatomyDemoSpec } from '../../lib/anatomyDemo';
import type { PrescriptionMediaSnapshot } from '../../lib/prescriptionMedia';

type Exercise = {
    id: number;
    stableId: string;
    name: string;
    tags: string | null;
    modality: string | null;
    default_demo_url: string | null;
    isHistoricalSnapshot?: boolean;
    exerciseMedia?: PrescriptionMediaSnapshot[];
    anatomyDemo?: AnatomyDemoSpec | null;
};

type Props = {
    exercises: Exercise[];
    assignedIds: number[];
};

export default function ClientExerciseLibrary({ exercises, assignedIds }: Props) {
    const [searchTerm, setSearchTerm] = useState('');
    const [activeFilter, setActiveFilter] = useState<'all' | 'assigned' | 'history'>('all');

    const assignedSet = useMemo(() => new Set(assignedIds), [assignedIds]);
    const hasAssigned = useMemo(() => exercises.some((ex) => assignedSet.has(ex.id)), [exercises, assignedSet]);
    const hasHistory = useMemo(() => exercises.some((ex) => !assignedSet.has(ex.id)), [exercises, assignedSet]);
    const showFilterSwitch = (hasAssigned && hasHistory) || activeFilter !== 'all';
    const normalizedSearch = searchTerm.trim().toLowerCase();

    const filteredExercises = useMemo(() => {
        let filtered = exercises;

        if (activeFilter === 'assigned') {
            filtered = filtered.filter(ex => assignedSet.has(ex.id));
        } else if (activeFilter === 'history') {
            filtered = filtered.filter(ex => !assignedSet.has(ex.id));
        }

        if (normalizedSearch) {
            filtered = filtered.filter(ex =>
                ex.name.toLowerCase().includes(normalizedSearch) ||
                (ex.tags && ex.tags.toLowerCase().includes(normalizedSearch)) ||
                (ex.modality && ex.modality.toLowerCase().includes(normalizedSearch))
            );
        }

        return [...filtered].sort((a, b) => a.name.localeCompare(b.name));
    }, [exercises, assignedSet, activeFilter, normalizedSearch]);

    const hasFilters = Boolean(normalizedSearch) || activeFilter !== 'all';
    const countLabel = hasFilters
        ? `${filteredExercises.length} of ${exercises.length} ${exercises.length === 1 ? 'exercise' : 'exercises'}`
        : `${exercises.length} ${exercises.length === 1 ? 'exercise' : 'exercises'}`;

    return (
        <div className="mx-auto max-w-2xl px-4 py-5 sm:py-8">
            <header className="mb-4 flex items-baseline justify-between gap-3">
                <h1 className="text-2xl font-bold tracking-tight text-dash-ink">Library</h1>
                <p aria-live="polite" aria-atomic="true" className="text-xs font-medium tabular-nums text-dash-muted">
                    {countLabel}
                </p>
            </header>

            {/* Controls */}
            <div className="sticky top-0 z-20 -mx-4 mb-4 space-y-2.5 border-b border-dash-line bg-dash-ground/95 px-4 pb-3 pt-1.5 backdrop-blur">
                <div className="relative">
                    <input
                        type="search"
                        aria-label="Search exercises"
                        placeholder="Search exercises..."
                        className="min-h-11 w-full rounded-xl border border-dash-line bg-white py-2.5 pl-4 pr-10 text-base text-dash-ink placeholder:text-dash-faint outline-none transition-colors focus:border-dash-accent focus:ring-2 focus:ring-dash-accent/20"
                        value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                    />
                    <div aria-hidden="true" className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-dash-faint">
                        <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                        </svg>
                    </div>
                </div>

                {showFilterSwitch && (
                    <div role="group" aria-label="Filter exercises" className="grid grid-cols-3 rounded-[10px] bg-dash-line-soft p-[3px]">
                        <FilterButton
                            active={activeFilter === 'all'}
                            onClick={() => setActiveFilter('all')}
                            label="All"
                        />
                        <FilterButton
                            active={activeFilter === 'assigned'}
                            onClick={() => setActiveFilter('assigned')}
                            label="Coach picks"
                        />
                        <FilterButton
                            active={activeFilter === 'history'}
                            onClick={() => setActiveFilter('history')}
                            label="History"
                        />
                    </div>
                )}
            </div>

            {/* Exercise List */}
            {filteredExercises.length === 0 ? (
                <div className="rounded-xl border border-dashed border-dash-control bg-white px-6 py-12 text-center">
                    <p className="text-sm font-medium text-dash-muted">No exercises found.</p>
                    {hasFilters && (
                        <button
                            type="button"
                            onClick={() => { setSearchTerm(''); setActiveFilter('all'); }}
                            className="mt-3 inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-semibold text-dash-accent hover:text-dash-accent-deep hover:underline"
                        >
                            Clear filters
                        </button>
                    )}
                </div>
            ) : (
                <div className="divide-y divide-dash-line-soft overflow-hidden rounded-xl border border-dash-line bg-white">
                    {filteredExercises.map(ex => (
                        <ExerciseRow
                            key={ex.id}
                            rowToggle
                            // A library entry is an Exercise, not a prescribed one:
                            // it carries no reps, load or rounds, so the row shows
                            // its name and its media and says nothing else.
                            prescription={{
                                kind: 'prescription',
                                exerciseStableId: ex.stableId,
                                name: ex.name,
                                perRound: [{ reps: '', load: '', rpe: '' }],
                                uniform: true,
                                notes: '',
                                exerciseMedia: ex.exerciseMedia,
                                ...(ex.anatomyDemo ? { anatomyDemo: ex.anatomyDemo } : {}),
                                demo: ex.default_demo_url ? {
                                    video: !isImage(ex.default_demo_url) ? ex.default_demo_url : undefined,
                                    images: isImage(ex.default_demo_url) ? [ex.default_demo_url] : []
                                } : undefined
                            }}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

function FilterButton({ active, onClick, label }: { active: boolean, onClick: () => void, label: string }) {
    return (
        <button
            type="button"
            aria-pressed={active}
            onClick={onClick}
            className={`flex min-h-11 items-center justify-center rounded-[7px] px-2 text-xs whitespace-nowrap ${
                active
                    ? 'bg-white font-bold text-dash-ink shadow-xs'
                    : 'font-semibold text-dash-muted hover:text-dash-ink'
            }`}
        >
            {label}
        </button>
    );
}

const isImage = (url: string) => {
    return /\.(jpg|jpeg|png|gif|webp|avif|svg)$/i.test(url) || url.includes('imagedelivery.net');
};
