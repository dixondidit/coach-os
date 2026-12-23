import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useDndMonitor } from '@dnd-kit/core';
import { defaultRangeExtractor, observeElementOffset, useVirtualizer, type Range } from '@tanstack/react-virtual';
import { AlertTriangle, ArrowLeftRight, Bookmark, Film, Filter, History, Plus, Search, Tag, Video, X } from 'lucide-react';
import CoachMediaPreview, { hasCoachMediaPreview } from '../CoachMediaPreview';
import AttentionSignal from '../AttentionSignal';
import { RailDraggable } from '../BuildDrag';
import { activeRailTermNames, filterRailExercises, railFacetChoices } from '../../lib/railExerciseFilters';
import { railPrescription } from '../../lib/planBuilderDraft';
import type { Exercise, HistoryRecord } from './types';

/**
 * The Rail's search and facets, projected over the Library (#64, #157).
 * `filtered` is what the Rail lists; the facet choices come from active exercises.
 */
export function useRailFilters(exercises: Exercise[], clientHistory: HistoryRecord[], assignedExercises: Set<number>) {
    const [searchTerm, setSearchTerm] = useState('');
    const [showHistoryOnly, setShowHistoryOnly] = useState(false);
    const [showMissingMediaOnly, setShowMissingMediaOnly] = useState(false);
    const [showAssignedOnly, setShowAssignedOnly] = useState(false);
    const [selectedModalities, setSelectedModalities] = useState<string[]>([]);
    const [showModalityFilter, setShowModalityFilter] = useState(false);
    const [selectedTags, setSelectedTags] = useState<string[]>([]);
    const [showTagFilter, setShowTagFilter] = useState(false);

    const activeModalities = useMemo(() => railFacetChoices(exercises, 'modalityTerms'), [exercises]);
    const activeTags = useMemo(() => railFacetChoices(exercises, 'tagTerms'), [exercises]);

    const filtered = useMemo(() => {
        return filterRailExercises(exercises, {
            searchTerm,
            selectedTags,
            selectedModalities,
            showHistoryOnly,
            showAssignedOnly,
            showMissingMediaOnly,
        }, {
            historyExerciseIds: new Set(clientHistory.map((record) => record.exercise_id).filter((id): id is number => id !== null)),
            assignedExerciseIds: assignedExercises,
            hasMedia: (exercise) => hasCoachMediaPreview(exercise.exerciseMedia, exercise.default_demo_url, exercise.anatomyDemo),
        });
    }, [searchTerm, showHistoryOnly, showMissingMediaOnly, showAssignedOnly, selectedTags, selectedModalities, assignedExercises, exercises, clientHistory]);

    return {
        filtered,
        searchTerm, setSearchTerm,
        showHistoryOnly, setShowHistoryOnly,
        showMissingMediaOnly, setShowMissingMediaOnly,
        showAssignedOnly, setShowAssignedOnly,
        activeModalities, selectedModalities, setSelectedModalities, showModalityFilter, setShowModalityFilter,
        activeTags, selectedTags, setSelectedTags, showTagFilter, setShowTagFilter,
    };
}

/** The exercises assigned to the client's own library, toggled through `/api/client-library`. */
export function useClientLibrary(clientEmail: string, initialAssigned: number[], onError: (text: string) => void) {
    const [assigned, setAssigned] = useState<Set<number>>(new Set(initialAssigned));

    const toggle = async (exerciseId: number) => {
        const isAssigned = assigned.has(exerciseId);
        try {
            const res = await fetch('/api/client-library', {
                method: isAssigned ? 'DELETE' : 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: clientEmail, exerciseId })
            });
            if (res.ok) {
                const next = new Set(assigned);
                if (isAssigned) next.delete(exerciseId);
                else next.add(exerciseId);
                setAssigned(next);
            } else {
                const result = await res.json().catch(() => ({}));
                onError(`Error: ${result.error || 'The client library was not updated.'}`);
            }
        } catch (e) {
            onError(`Network Error: ${e instanceof Error ? e.message : 'the client library was not updated.'}`);
        }
    };

    return { assigned, toggle };
}

function ExerciseList({ active, exercises, previewId, children }: {
    active: boolean;
    exercises: Exercise[];
    previewId: number | null;
    children: (exercise: Exercise) => ReactNode;
}) {
    const list = useRef<HTMLDivElement>(null);
    const [focused, setFocused] = useState(-1);
    const [dragging, setDragging] = useState(-1);
    useDndMonitor({
        onDragStart: ({ active }) => setDragging(exercises.findIndex(ex => active.id === `rail:${ex.id}`)),
        onDragCancel: () => setDragging(-1),
        onDragEnd: () => setDragging(-1),
    });
    const preview = previewId === null ? -1 : exercises.findIndex(ex => ex.id === previewId);
    const rows = useVirtualizer({
        count: exercises.length,
        getScrollElement: () => list.current,
        getItemKey: useCallback((index: number) => exercises[index]!.id, [exercises]),
        estimateSize: () => 72,
        gap: 8,
        overscan: 6,
        // Do not replace measured heights with zero when the workspace hides Build.
        useCachedMeasurements: !active,
        // A pending scroll-end callback can also read zero from a hidden list.
        observeElementOffset: (instance, update) => observeElementOffset(instance, (offset, scrolling) => {
            update(instance.options.useCachedMeasurements ? instance.scrollOffset ?? 0 : offset, scrolling);
        }),
        rangeExtractor: useCallback((range: Range) => {
            // Keep the player, drag source and native Tab order intact even after scrolling away.
            const indices = new Set(defaultRangeExtractor(range));
            const pinned = [preview, dragging];
            if (focused >= 0) pinned.push(focused - 1, focused, focused + 1);
            for (const index of pinned) {
                if (index >= 0 && index < range.count) indices.add(index);
            }
            return [...indices].sort((a, b) => a - b);
        }, [preview, dragging, focused]),
    });
    useLayoutEffect(() => {
        if (list.current) list.current.scrollTop = 0;
    }, [exercises.length, exercises[0]?.id]);

    return (
        <div ref={list} role="list" aria-label="Exercises" className="flex-1 overflow-y-auto p-4">
            <div className="relative" style={{ height: rows.getTotalSize() }}>
                {rows.getVirtualItems().map(row => (
                    <div key={row.key} data-index={row.index} ref={rows.measureElement}
                        role="listitem" aria-posinset={row.index + 1} aria-setsize={exercises.length}
                        onFocus={() => setFocused(row.index)} onBlur={() => setFocused(-1)}
                        className="absolute w-full" style={{ top: row.start }}>
                        {children(exercises[row.index]!)}
                    </div>
                ))}
            </div>
        </div>
    );
}

type Props = {
    active: boolean;
    clientEmail: string;
    exercises: Exercise[];
    clientHistory: HistoryRecord[];
    initialAssignedExercises: number[];
    /** Size of the library change set — the rail's quiet pointer (#67 §7). */
    libraryChangeCount: number;
    instructionVocabularyChangeCount: number;
    /** The row a Swap aims at (#279); a pick replaces it instead of appending. */
    swapName: string | null;
    onCancelSwap: () => void;
    /** + on a card: swap it in when a swap is pending, else add it to the day. */
    onPick: (exercise: Exercise) => void;
    onOpenHistory: (exercise: Exercise) => void;
    onFixMedia: (exercise: Exercise) => void;
    onError: (text: string) => void;
    /** The desktop prescription history panel, drawn under the list. */
    children?: ReactNode;
};

/**
 * Build's right-hand Rail: search and facets over the Library, each exercise a
 * card that drags onto the day, adds or swaps on +, previews its demo, and
 * toggles the client's own library. The Rail stays mounted (hidden below lg),
 * so its search and facets survive switching days and tabs.
 */
export default function LibraryRail({ active, clientEmail, exercises, clientHistory, initialAssignedExercises, libraryChangeCount, instructionVocabularyChangeCount, swapName, onCancelSwap, onPick, onOpenHistory, onFixMedia, onError, children }: Props) {
    const library = useClientLibrary(clientEmail, initialAssignedExercises, onError);
    const rail = useRailFilters(exercises, clientHistory, library.assigned);
    const [activePreviewId, setActivePreviewId] = useState<number | null>(null);
    const isSwapping = swapName !== null;

    return (
        <div className="hidden lg:flex w-[400px] flex-col bg-coach-card border-l border-coach-border shadow-lg z-10">
            {/* Search Bar & Filters */}
            <div className="p-6 border-b border-coach-border bg-coach-surface/60 space-y-3">
                <div className="flex items-center justify-between gap-2">
                    <div className="text-[10px] font-black uppercase tracking-widest text-coach-muted">Asset Studio</div>
                    {/*
                      * The library change set (#67 §7) — the *other* pending-change
                      * stream. It lives rail-side and quiet, and is only a pointer:
                      * library changes are reviewed and published in the workshop,
                      * never from the canvas (#64). Placement teaches which stream
                      * is which — the program's own Publish button sits day-side.
                      */}
                    {libraryChangeCount > 0 && (
                        <a
                            href="/library"
                            className="text-[10px] font-bold text-coach-muted hover:text-coach-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                            title="Library changes are reviewed and published in the workshop"
                        >
                            {libraryChangeCount} library {libraryChangeCount === 1 ? 'change' : 'changes'} · review in workshop
                        </a>
                    )}
                    {instructionVocabularyChangeCount > 0 && (
                        <a
                            href="/instruction-vocabulary"
                            className="text-[10px] font-bold text-coach-muted hover:text-coach-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                            title="Instruction vocabulary changes are reviewed and published in their own workshop stream"
                        >
                            {instructionVocabularyChangeCount} instruction {instructionVocabularyChangeCount === 1 ? 'change' : 'changes'} · review in workshop
                        </a>
                    )}
                </div>
                {isSwapping && (
                    <div className="flex items-center gap-2 rounded-lg border border-coach-accent/30 bg-coach-accent-soft px-3 py-2 shadow-sm">
                        <ArrowLeftRight size={13} className="shrink-0 text-coach-accent" />
                        <span aria-label="Rail swap target" role="status" className="min-w-0 flex-1 text-xs font-semibold text-coach-accent">
                            Swap “{swapName}” → pick a replacement
                        </span>
                        <button type="button" onClick={onCancelSwap} className="inline-flex shrink-0 items-center gap-1 text-xs text-coach-muted hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">
                            <X size={12} /> Cancel
                        </button>
                    </div>
                )}
                <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-coach-faint" size={18} />
                    <input
                        type="text"
                        placeholder="Search Exercises..."
                        className="coach-search w-full pl-10 pr-4 py-2.5 border border-coach-border rounded-xl text-sm outline-none focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20 shadow-sm transition-all"
                        value={rail.searchTerm}
                        onChange={(e) => rail.setSearchTerm(e.target.value)}
                    />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <div className="flex flex-wrap gap-2">
                        {/* History Toggle */}
                        <button
                            onClick={() => rail.setShowHistoryOnly(!rail.showHistoryOnly)}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider border transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                rail.showHistoryOnly
                                    ? 'bg-green-50 border-green-200 text-green-700'
                                    : 'bg-coach-card border-coach-border text-coach-muted hover:border-coach-accent/40 hover:text-coach-ink'
                            }`}
                            title="Show only exercises this client has done before"
                        >
                            <History size={12} />
                            <span>{rail.showHistoryOnly ? 'History' : 'All'}</span>
                        </button>

                        {/* Assigned Toggle */}
                        <button
                            onClick={() => rail.setShowAssignedOnly(!rail.showAssignedOnly)}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider border transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                rail.showAssignedOnly
                                    ? 'bg-coach-accent-soft border-coach-accent/30 text-coach-accent'
                                    : 'bg-coach-card border-coach-border text-coach-muted hover:border-coach-accent/40 hover:text-coach-ink'
                            }`}
                            title="Show only exercises manually assigned to client library"
                        >
                            <Bookmark size={12} />
                            <span>{rail.showAssignedOnly ? 'Library' : 'All'}</span>
                        </button>

                        {/* Needs-media Facet (#64): verify-and-fix while building */}
                        <button
                            onClick={() => rail.setShowMissingMediaOnly(!rail.showMissingMediaOnly)}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider border transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                rail.showMissingMediaOnly
                                    ? 'bg-amber-50 border-amber-200 text-amber-700'
                                    : 'bg-coach-card border-coach-border text-coach-muted hover:border-coach-accent/40 hover:text-coach-ink'
                            }`}
                            title="Show only exercises with no demo"
                        >
                            <AlertTriangle size={12} />
                            <span>{rail.showMissingMediaOnly ? 'Needs Media' : 'Media'}</span>
                        </button>

                        {/* Modality include-facet (#157) */}
                        <button
                            onClick={() => rail.setShowModalityFilter(!rail.showModalityFilter)}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider border transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                rail.selectedModalities.length > 0
                                    ? 'bg-coach-accent-soft border-coach-accent/30 text-coach-accent'
                                    : 'bg-coach-card border-coach-border text-coach-muted hover:border-coach-accent/40 hover:text-coach-ink'
                            }`}
                            title="Filter by modality"
                        >
                            <Filter size={12} />
                            <span>{rail.selectedModalities.length > 0 ? `Modalities (${rail.selectedModalities.length})` : 'Modality'}</span>
                        </button>

                        {/* Tag include-facet (#64) */}
                        <button
                            onClick={() => rail.setShowTagFilter(!rail.showTagFilter)}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider border transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                rail.selectedTags.length > 0
                                    ? 'bg-coach-accent-soft border-coach-accent/30 text-coach-accent'
                                    : 'bg-coach-card border-coach-border text-coach-muted hover:border-coach-accent/40 hover:text-coach-ink'
                            }`}
                            title="Filter by tag"
                        >
                            <Tag size={12} />
                            <span>{rail.selectedTags.length > 0 ? `Tags (${rail.selectedTags.length})` : 'Tag'}</span>
                        </button>
                    </div>
                </div>

                {/* Modality Include Dropdown */}
                {rail.showModalityFilter && (
                    <div className="bg-coach-card border border-coach-border rounded-xl p-4 space-y-3 animate-in fade-in slide-in-from-top-2 duration-200">
                        <div className="flex justify-between items-center">
                            <span className="text-[10px] font-black uppercase text-coach-muted tracking-widest">Filter by Modality</span>
                            {rail.selectedModalities.length > 0 && (
                                <button onClick={() => rail.setSelectedModalities([])} className="text-[9px] font-bold text-coach-accent hover:text-coach-accent-hover hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Clear All</button>
                            )}
                        </div>
                        {rail.activeModalities.length === 0 ? (
                            <p className="text-[10px] text-coach-faint">No modalities on active exercises.</p>
                        ) : (
                            <div className="flex flex-wrap gap-2">
                                {rail.activeModalities.map((modality) => {
                                    const isSelected = rail.selectedModalities.includes(modality);
                                    return (
                                        <button
                                            key={`modality-facet-${modality}`}
                                            onClick={() => {
                                                if (isSelected) rail.setSelectedModalities((previous) => previous.filter((name) => name !== modality));
                                                else rail.setSelectedModalities((previous) => [...previous, modality]);
                                            }}
                                            className={`px-3 py-1.5 rounded-lg text-[10px] font-bold transition-all border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                                isSelected
                                                    ? 'bg-coach-accent text-white border-coach-accent shadow-sm'
                                                    : 'bg-coach-surface text-coach-muted border-coach-border hover:border-coach-accent/40 hover:text-coach-ink'
                                            }`}
                                        >
                                            {modality}
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                )}

                {/* Tag Include Dropdown */}
                {rail.showTagFilter && (
                    <div className="bg-coach-card border border-coach-border rounded-xl p-4 space-y-3 animate-in fade-in slide-in-from-top-2 duration-200">
                        <div className="flex justify-between items-center">
                            <span className="text-[10px] font-black uppercase text-coach-muted tracking-widest">Filter by Tag</span>
                            {rail.selectedTags.length > 0 && (
                                <button onClick={() => rail.setSelectedTags([])} className="text-[9px] font-bold text-coach-accent hover:text-coach-accent-hover hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Clear All</button>
                            )}
                        </div>
                        {rail.activeTags.length === 0 ? (
                            <p className="text-[10px] text-coach-faint">No tags on active exercises.</p>
                        ) : (
                            <div className="flex flex-wrap gap-2">
                                {rail.activeTags.map((t, idx) => {
                                    const isSelected = rail.selectedTags.includes(t);
                                    return (
                                        <button
                                            key={`tag-facet-${t}-${idx}`}
                                            onClick={() => {
                                                if (isSelected) rail.setSelectedTags(prev => prev.filter(x => x !== t));
                                                else rail.setSelectedTags(prev => [...prev, t]);
                                            }}
                                            className={`px-3 py-1.5 rounded-lg text-[10px] font-bold transition-all border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                                isSelected
                                                    ? 'bg-coach-accent text-white border-coach-accent shadow-sm'
                                                    : 'bg-coach-surface text-coach-muted border-coach-border hover:border-coach-accent/40 hover:text-coach-ink'
                                            }`}
                                        >
                                            #{t}
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* Library List */}
            <ExerciseList active={active} exercises={rail.filtered} previewId={activePreviewId}>
                {ex => {
                    const isPreviewing = activePreviewId === ex.id;
                    const hasMedia = hasCoachMediaPreview(ex.exerciseMedia, ex.default_demo_url, ex.anatomyDemo);
                    const hasAnatomy = Boolean(ex.anatomyDemo?.motionId);
                    const isAssigned = library.assigned.has(ex.id);
                    return (
                        <RailDraggable
                            id={String(ex.id)}
                            prescription={railPrescription(ex)}
                            className={`group flex flex-col p-3 rounded-xl border transition-all ${
                                isPreviewing ? 'bg-coach-accent-soft/60 border-coach-accent/30' : 'border-transparent hover:border-coach-accent/25 hover:bg-coach-accent-soft/40 cursor-pointer'
                            }`}
                            onClick={() => onOpenHistory(ex)}
                        >
                            <div className="flex justify-between items-center">
                                <div className="flex items-center gap-2 min-w-0">
                                    <span className="font-bold text-coach-ink text-sm group-hover:text-coach-accent truncate">{ex.name}</span>
                                    {/* Staged in the workshop — pulls onto the canvas flagged (#67 §7) */}
                                    {ex.isDraft && (
                                        <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-amber-700" title="Draft exercise — not yet published">draft</span>
                                    )}
                                    {hasAnatomy && (
                                        <span className="shrink-0 rounded bg-coach-accent-soft px-1.5 py-0.5 text-[9px] font-extrabold uppercase tracking-wide text-coach-accent" title={`3D Anatomy: ${ex.anatomyDemo?.motionId}`}>3D</span>
                                    )}
                                    {/* Media-state on the card: verify readiness at a glance (#64) */}
                                    {!hasMedia && (
                                        <button onClick={(e) => { e.stopPropagation(); onFixMedia(ex); }} title="Fix media" className="rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">
                                            <AttentionSignal kind="media-gap" label="no demo" />
                                        </button>
                                    )}
                                </div>
                                <div className="flex gap-1 shrink-0">
                                    {hasMedia && (
                                        <button
                                            onClick={(e) => { e.stopPropagation(); setActivePreviewId(isPreviewing ? null : ex.id); }}
                                            className={`p-1.5 rounded-lg transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                                isPreviewing
                                                    ? 'bg-coach-accent text-white'
                                                    : 'bg-coach-card border border-coach-border text-coach-muted hover:bg-coach-accent-soft hover:text-coach-accent'
                                            }`}
                                            title="View Demo"
                                        >
                                            <Video size={14} />
                                        </button>
                                    )}
                                    {hasMedia && (
                                        <button
                                            onClick={(e) => { e.stopPropagation(); onFixMedia(ex); }}
                                            className="p-1.5 rounded-lg bg-coach-card border border-coach-border text-coach-muted transition-all hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                            title="Media details"
                                        >
                                            <Film size={14} />
                                        </button>
                                    )}
                                    <button
                                        onClick={(e) => { e.stopPropagation(); library.toggle(ex.id); }}
                                        className={`p-1.5 rounded-lg transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                            isAssigned
                                                ? 'bg-coach-accent-soft border border-coach-accent/30 text-coach-accent'
                                                : 'bg-coach-card border border-coach-border text-coach-muted hover:bg-coach-accent-soft hover:text-coach-accent'
                                        }`}
                                        title={isAssigned ? "Remove from Client Library" : "Add to Client Library"}
                                    >
                                        <Bookmark size={14} fill={isAssigned ? "currentColor" : "none"} />
                                    </button>
                                    <button
                                        onClick={(e) => { e.stopPropagation(); onPick(ex); }}
                                        title={isSwapping ? `Swap in for ${swapName}` : 'Add to workout'}
                                        aria-label={isSwapping ? `Swap in ${ex.name} for ${swapName}` : undefined}
                                        className="p-1.5 bg-coach-accent-soft text-coach-accent rounded-lg hover:bg-coach-accent hover:text-white transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                    >
                                        {isSwapping ? <ArrowLeftRight size={14} /> : <Plus size={14} />}
                                    </button>
                                </div>
                            </div>
                            <div className="flex gap-1 mt-1">
                                {activeRailTermNames(ex, 'tagTerms').slice(0, 2).map((tag) => (
                                    <span key={`tag-${ex.id}-${tag}`} className="text-[9px] font-bold text-coach-faint uppercase tracking-tighter">#{tag}</span>
                                ))}
                            </div>

                            {isPreviewing && hasMedia && (
                                <div className="mt-3 rounded-lg overflow-hidden bg-black border border-coach-accent/30 shadow-md animate-in fade-in zoom-in-95 duration-200">
                                    <div className="flex aspect-video w-full items-center justify-center">
                                        <CoachMediaPreview exerciseName={ex.name} media={ex.exerciseMedia} anatomyDemo={ex.anatomyDemo} fallbackUrl={ex.default_demo_url} />
                                    </div>
                                </div>
                            )}
                        </RailDraggable>
                    );
                }}
            </ExerciseList>

            {children}
        </div>
    );
}
