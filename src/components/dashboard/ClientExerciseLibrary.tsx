import { BookOpen, ChevronRight, Dumbbell, Folder } from 'lucide-react';
import { anchorableGuides, type ClientDashboardGuide } from '../../lib/dashboardGuides';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import { useState, useMemo } from 'react';
import ExerciseRow from './ExerciseRow';
import ExerciseVideos from './ExerciseVideos';
import type { ClientLibraryExercise } from '../../lib/clientExerciseLibrary';

type Props = {
    exercises: ClientLibraryExercise[];
    assignedIds: number[];
    extendedHistory?: boolean;
    view?: string;
    guides?: readonly ClientDashboardGuide[];
};

export default function ClientExerciseLibrary({ exercises: initialExercises, assignedIds, view, guides, extendedHistory }: Props) {
    const runtime = useDashboardRuntime();
    const guideCount = anchorableGuides(guides ?? runtime.guides).length;
    const browsing = view === 'exercises';
    const [searchTerm, setSearchTerm] = useState('');
    const [activeFilter, setActiveFilter] = useState<'all' | 'assigned' | 'history' | 'videos'>('all');
    const [expired, setExpired] = useState<string[]>([]);
    const exercises = useMemo(() => !expired.length ? initialExercises : initialExercises
        .map(ex => ({ ...ex, videos: ex.videos?.filter(video => !expired.includes(video.messageId)) }))
        .filter(ex => !ex.videoOnly || ex.videos?.length), [initialExercises, expired]);

    const assignedSet = useMemo(() => new Set(assignedIds), [assignedIds]);
    const hasAssigned = useMemo(() => exercises.some((ex) => assignedSet.has(ex.id)), [exercises, assignedSet]);
    const hasHistory = useMemo(() => exercises.some((ex) => !assignedSet.has(ex.id)), [exercises, assignedSet]);
    const showBuckets = (hasAssigned && hasHistory) || activeFilter === 'assigned' || activeFilter === 'history';
    const showVideos = exercises.some(ex => ex.videos?.length) || activeFilter === 'videos';
    const normalizedSearch = searchTerm.trim().toLowerCase();

    const filteredExercises = useMemo(() => {
        let filtered = exercises;

        if (activeFilter === 'assigned') {
            filtered = filtered.filter(ex => assignedSet.has(ex.id));
        } else if (activeFilter === 'history') {
            filtered = filtered.filter(ex => !assignedSet.has(ex.id));
        } else if (activeFilter === 'videos') {
            filtered = filtered.filter(ex => ex.videos?.length);
        }

        if (normalizedSearch) {
            filtered = filtered.filter(ex =>
                ex.name.toLowerCase().includes(normalizedSearch) ||
                ex.previousNames?.some(name => name.toLowerCase().includes(normalizedSearch)) ||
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

    const categories = [
        { name: 'Exercises', hint: countLabel, path: '/dashboard/library?view=exercises', Icon: Dumbbell },
        ...(guideCount ? [{ name: 'Movement guides', hint: String(guideCount) + (guideCount === 1 ? ' guide' : ' guides'), path: '/dashboard/resources?view=guides', Icon: BookOpen }] : []),
        { name: 'Shared files', hint: 'Videos, links and documents', path: '/dashboard/resources?view=files', Icon: Folder },
    ];
    const picks = exercises.filter(ex => assignedSet.has(ex.id));
    const shown = browsing ? filteredExercises : picks;

    return (
        <div className="mx-auto max-w-2xl px-4 py-5 sm:py-8">
            {browsing && <a href={runtime.dashboardUrl('/dashboard/library')} className="inline-flex min-h-11 items-center text-sm font-semibold text-dash-accent">‹ Library</a>}
            <header className="mb-4 flex items-baseline justify-between gap-3">
                <h1 className="text-2xl font-bold tracking-tight text-dash-ink">{browsing ? 'Exercises' : 'Library'}</h1>
                {browsing && <p aria-live="polite" aria-atomic="true" className="text-xs font-medium tabular-nums text-dash-muted">
                    {countLabel}
                </p>}
            </header>

            {/* Controls */}
            {!browsing ? <>
                <nav aria-label="Library categories" className="mb-6 divide-y divide-dash-line overflow-hidden rounded-xl border border-dash-line bg-white">
                    {categories.map(({ name, hint, path, Icon }) => (
                        <a key={path} href={runtime.dashboardUrl(path)} className="flex min-h-11 items-center gap-3.5 px-4 py-4 hover:bg-dash-ground">
                            <span className="rounded-lg bg-dash-accent-tint p-2.5 text-dash-accent"><Icon size={20} aria-hidden="true" /></span>
                            <span className="flex-1"><strong className="block text-[15px]">{name}</strong>
                                <span className="text-sm text-dash-muted">{hint}</span>
                            </span>
                            <ChevronRight size={18} className="text-dash-muted" aria-hidden="true" />
                        </a>
                    ))}
                </nav>
                {picks.length > 0 && <h2 className="mb-2.5 text-[11px] font-bold uppercase tracking-wider text-dash-muted">Coach picks</h2>}
            </> : (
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

                    {(showBuckets || showVideos) && (
                        <div role="group" aria-label="Filter exercises" className="flex rounded-[10px] bg-dash-line-soft p-[3px]">
                            <FilterButton active={activeFilter === 'all'} onClick={() => setActiveFilter('all')} label="All" />
                            {showBuckets && <>
                                <FilterButton active={activeFilter === 'assigned'} onClick={() => setActiveFilter('assigned')} label="Coach picks" />
                                <FilterButton active={activeFilter === 'history'} onClick={() => setActiveFilter('history')} label="History" />
                            </>}
                            {showVideos && <FilterButton active={activeFilter === 'videos'} onClick={() => setActiveFilter('videos')} label="My videos" />}
                        </div>
                    )}
                </div>
            )}

            {expired.length > 0 && <p role="status" className="mb-3 text-sm text-dash-muted">This video has expired.</p>}
            {/* Exercise List */}
            {!browsing && !shown.length ? null : shown.length === 0 ? (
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
                    {shown.map(ex => (
                        <ExerciseRow
                            key={ex.id}
                            rowToggle
                            myVideos={ex.videos?.length ? {
                                count: ex.videos.length,
                                panel: <ExerciseVideos extendedHistory={extendedHistory} exerciseName={ex.name} videos={ex.videos} onExpired={id => setExpired(ids => [...ids, id])} />,
                            } : undefined}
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
            className={`flex min-h-11 flex-1 items-center justify-center rounded-[7px] px-1 text-xs whitespace-nowrap ${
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
