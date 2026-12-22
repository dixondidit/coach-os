import React, { useState, useMemo, type ComponentType } from 'react';
import { Plus, X, Tag } from 'lucide-react';
import type { EditableExerciseField, LibraryCardExercise } from './ExerciseLibraryCard';
import { applyVocabularyDecisionToAssignments, applyVocabularyDecisionToTerms, type GovernedTerm, type VocabularyDecision } from '../../../../src/lib/libraryVocabularyModel';
import { createLibraryQualityAnalyzer, evaluateExerciseQuality, isLibraryReady, libraryIssueDefinitions, rankDuplicateCandidates, type LibraryBrowseIssue, type QualityExercise } from '../../../../src/lib/libraryQuality';
import type { LibraryResolution, UnresolvedPrescription } from '../../../../src/lib/librarySnapshot';
import { legacyExerciseMediaSnapshot, type ExerciseMediaSnapshot } from '../../../../src/lib/mediaModel';
import { normalizeAnatomyDemo, serializeAnatomyDemo, type AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import type { PrescriptionResolutionChange } from './UnresolvedPrescriptionManager';
import { publicationDependencyClosure, publicationOperationKey } from '../lib/publicationBatch';
import ExerciseLibraryTile from './ExerciseLibraryTile';
import { toLibraryBrowseExercise, type LibraryBrowseExercise } from '../lib/libraryBrowse';
import { describeGuideLinks, guideLinkOptions, guideTitle, matchesGuideFilter, mergedGuideSlugs, withGuideLink, type GuideFilter } from '../lib/libraryGuideLinks';

type Exercise = LibraryCardExercise;
type BrowseExercise = LibraryBrowseExercise;
type ExerciseLibraryCardComponent = ComponentType<React.ComponentProps<typeof import('./ExerciseLibraryCard').default>>;
type VocabularyManagerComponent = ComponentType<React.ComponentProps<typeof import('./VocabularyManager').default>>;
type UnresolvedPrescriptionManagerComponent = ComponentType<React.ComponentProps<typeof import('./UnresolvedPrescriptionManager').default>>;
type CoachMediaPreviewComponent = ComponentType<React.ComponentProps<typeof import('./CoachMediaPreview').default>>;

type StagedChange = {
    stableId: string;
    field: 'canonicalName' | 'primaryDemo' | 'exerciseMedia' | 'anatomyDemo' | 'tags' | 'modalities' | 'guides' | 'vocabulary' | 'lifecycle' | 'newExercise' | 'resolution' | 'exerciseMerge' | 'prescriptionResolution';
    baselineValue: string | null;
    proposedValue: string | null;
    baselineVersion: string;
    baselineMediaAssetStableId?: string | null;
    proposedMediaAssetStableId?: string | null;
    baselineThumbnailTimeSeconds?: number | null;
    proposedThumbnailTimeSeconds?: number | null;
};

type CardSaveActivity = {
    pending: number;
    failed: boolean;
    outcome: 'idle' | 'saved' | 'discarded';
};

type EditableField = EditableExerciseField;
type EditableFieldDefinition = {
    committedValue: (exercise: Exercise) => string | null;
    baselineValue: (exercise: Exercise) => string | null;
    normalize: (exercise: Exercise) => string | null;
    workingPatch: (value: string | null) => Partial<Exercise>;
    committedPatch: (value: string | null) => Partial<Exercise>;
};

const EDITABLE_FIELDS: Record<EditableField, EditableFieldDefinition> = {
    canonicalName: {
        committedValue: (exercise) => exercise.committedName,
        baselineValue: (exercise) => exercise.baselineName,
        normalize: (exercise) => normalizeCanonicalName(exercise.name),
        workingPatch: (value) => ({ name: value || '' }),
        committedPatch: (value) => ({ name: value || '', committedName: value || '' }),
    },
    primaryDemo: {
        committedValue: (exercise) => exercise.committedDemoUrl,
        baselineValue: (exercise) => exercise.baselineDemoUrl,
        normalize: (exercise) => exercise.default_demo_url?.trim() || null,
        workingPatch: (value) => ({ default_demo_url: value }),
        committedPatch: (value) => ({ default_demo_url: value, committedDemoUrl: value }),
    },
};

type Props = {
    initialExercises: BrowseExercise[];
    vocabulary: GovernedTerm[];
    initialStagedChanges: StagedChange[];
    baselineVersion?: string;
    stagedChangeCount: number;
    initialModality?: string;
    initialGuide?: GuideFilter;
    initialTag?: string;
    initialSearch?: string;
    initialSort?: 'name-asc' | 'name-desc';
    initialPage?: number;
    initialUnused?: boolean;
    initialUsage?: 'all' | 'used' | 'unused';
    publicationMessage?: string;
    initialView?: 'attention' | 'all';
    initialIssue?: LibraryBrowseIssue | 'all';
    initialLifecycle?: 'all' | 'active' | 'archived';
    initialRefilming?: boolean;
    unresolvedPrescriptions?: UnresolvedPrescription[];
    resolutions?: LibraryResolution[];
    mediaAssetSpokenInstruction?: Record<string, boolean>;
};

const PAGE_SIZE = 48;

export default function LibraryManager({ initialExercises, vocabulary: initialVocabulary, initialStagedChanges, baselineVersion, stagedChangeCount, initialModality, initialGuide = 'all', initialTag, initialSearch = '', initialSort = 'name-asc', initialPage = 1, initialUnused = false, initialUsage, initialView = 'all', initialIssue = 'all', initialLifecycle = 'active', initialRefilming = false, unresolvedPrescriptions = [], resolutions = [], mediaAssetSpokenInstruction = {}, publicationMessage }: Props) {
    const [allExercises, setAllExercises] = useState<BrowseExercise[]>(initialExercises);
    const [detailsById, setDetailsById] = useState<Record<string, Exercise>>({});
    const [detailStates, setDetailStates] = useState<Record<string, 'loading' | 'failed'>>({});
    const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
    const [searchTerm, setSearchTerm] = useState(initialSearch);
    const [selectedModality, setSelectedModality] = useState(initialModality || 'All');
    const [selectedGuide, setSelectedGuide] = useState<GuideFilter>(initialGuide);
    const [selectedTag, setSelectedTag] = useState(initialTag || '');
    const [usageFilter, setUsageFilter] = useState<'all' | 'used' | 'unused'>(initialUsage || (initialUnused ? 'unused' : 'all'));
    const [view, setView] = useState<'attention' | 'all'>(initialView);
    const [issueFilter, setIssueFilter] = useState<LibraryBrowseIssue | 'all'>(initialIssue);
    const [lifecycleFilter, setLifecycleFilter] = useState<'all' | 'active' | 'archived'>(initialLifecycle);
    const [refilmingOnly, setRefilmingOnly] = useState(initialRefilming);
    const [workStates, setWorkStates] = useState<Record<string, 'clear' | 'needs-refilming'>>({});
    const [workStateLoad, setWorkStateLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
    const [workStatePending, setWorkStatePending] = useState<Set<string>>(() => new Set());
    const [workStateErrors, setWorkStateErrors] = useState<Record<string, boolean>>({});
    const workStatePendingRef = React.useRef(new Set<string>());
    const [sortOrder, setSortOrder] = useState<'name-asc' | 'name-desc'>(initialSort);
    const [currentPage, setCurrentPage] = useState(Math.max(1, initialPage));
    const [previewExercise, setPreviewExercise] = useState<Exercise | null>(null);
    const previewTriggerRef = React.useRef<HTMLButtonElement | null>(null);
    const previewRequestRef = React.useRef(0);
    const previewDialogRef = React.useRef<HTMLDivElement | null>(null);
    const [changeCount, setChangeCount] = useState(stagedChangeCount);
    const [stagedChanges, setStagedChanges] = useState(initialStagedChanges);
    const [selectedPublicationKeys, setSelectedPublicationKeys] = useState<Set<string>>(() => new Set());
    const [cardSaveActivity, setCardSaveActivity] = useState<Record<string, CardSaveActivity>>({});
    const [pendingDraftFocus, setPendingDraftFocus] = useState<string | null>(null);
    const [vocabulary, setVocabulary] = useState(initialVocabulary);
    const [showVocabulary, setShowVocabulary] = useState(false);
    const [selectedExerciseIds, setSelectedExerciseIds] = useState<Set<string>>(() => new Set());
    const [lifecycleStagePending, setLifecycleStagePending] = useState<Set<string>>(() => new Set());
    const [lifecycleStageErrors, setLifecycleStageErrors] = useState<Record<string, string>>({});
    const [editorExerciseId, setEditorExerciseId] = useState<string | null>(() => initialExercises.find((exercise) => exercise.isDraft)?.stableId || null);
    const [layout, setLayout] = useState<'gallery' | 'list'>('list');
    const [reviewOpen, setReviewOpen] = useState(() => initialStagedChanges.some((change) => change.baselineVersion !== baselineVersion));
    const editorRef = React.useRef<HTMLElement | null>(null);
    const [bulkTagId, setBulkTagId] = useState('');
    const [bulkModalityId, setBulkModalityId] = useState('');
    const [bulkGuideSlug, setBulkGuideSlug] = useState('');
    const [duplicateReviewExercise, setDuplicateReviewExercise] = useState<Exercise | null>(null);
    const [duplicateCandidateId, setDuplicateCandidateId] = useState('');
    const [mergeSurvivorId, setMergeSurvivorId] = useState('');
    const [mergeDemoSourceId, setMergeDemoSourceId] = useState('');
    const [ExerciseLibraryCardComponent, setExerciseLibraryCardComponent] = useState<ExerciseLibraryCardComponent | null>(null);
    const [editorModuleError, setEditorModuleError] = useState<string | null>(null);
    const [VocabularyManagerComponent, setVocabularyManagerComponent] = useState<VocabularyManagerComponent | null>(null);
    const [vocabularyModuleError, setVocabularyModuleError] = useState<string | null>(null);
    const [UnresolvedPrescriptionManagerComponent, setUnresolvedPrescriptionManagerComponent] = useState<UnresolvedPrescriptionManagerComponent | null>(null);
    const [unresolvedPrescriptionModuleError, setUnresolvedPrescriptionModuleError] = useState<string | null>(null);
    const [CoachMediaPreviewComponent, setCoachMediaPreviewComponent] = useState<CoachMediaPreviewComponent | null>(null);
    const [previewModuleError, setPreviewModuleError] = useState<string | null>(null);
    const cancelledFieldsRef = React.useRef(new Set<string>());
    const fieldSaveQueuesRef = React.useRef(new Map<string, Promise<void>>());
    const fieldSaveGenerationsRef = React.useRef(new Map<string, number>());
    const fieldSaveSuccessesRef = React.useRef(new Map<string, { generation: number; value: string | null }>());
    const allExercisesRef = React.useRef<BrowseExercise[]>(allExercises);
    const detailsByIdRef = React.useRef<Record<string, Exercise>>(detailsById);
    const detailRequestsRef = React.useRef(new Map<string, Promise<Exercise>>());
    const detailRevisionsRef = React.useRef(new Map<string, number>());
    const stagedChangesRef = React.useRef(stagedChanges);
    const cardSaveActivityRef = React.useRef(cardSaveActivity);
    const directPublishLockRef = React.useRef(false);
    const lifecycleStagePendingRef = React.useRef(new Set<string>());
    const editorModuleRequestRef = React.useRef<Promise<void> | null>(null);
    const vocabularyModuleRequestRef = React.useRef<Promise<void> | null>(null);
    const unresolvedPrescriptionModuleRequestRef = React.useRef<Promise<void> | null>(null);
    const previewModuleRequestRef = React.useRef<Promise<void> | null>(null);
    const vocabularyFallbackCloseRef = React.useRef<HTMLButtonElement | null>(null);
    const vocabularyTriggerRef = React.useRef<HTMLButtonElement | null>(null);
    const mountedRef = React.useRef(true);
    const qualityAnalyzer = React.useMemo(() => createLibraryQualityAnalyzer(), []);
    allExercisesRef.current = allExercises;
    detailsByIdRef.current = detailsById;
    stagedChangesRef.current = stagedChanges;
    cardSaveActivityRef.current = cardSaveActivity;
    const shouldShowUnresolvedPrescriptions = unresolvedPrescriptions.length > 0
        && ((view === 'attention' && issueFilter === 'all') || issueFilter === 'unresolved-prescription');

    React.useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    const loadEditorModule = React.useCallback(() => {
        if (ExerciseLibraryCardComponent || editorModuleRequestRef.current) return editorModuleRequestRef.current;
        setEditorModuleError(null);
        const request = import('./ExerciseLibraryCard')
            .then((module) => { if (mountedRef.current) setExerciseLibraryCardComponent(() => module.default); })
            .catch(() => { if (mountedRef.current) setEditorModuleError('Could not load the exercise editor. Try again.'); })
            .finally(() => { editorModuleRequestRef.current = null; });
        editorModuleRequestRef.current = request;
        return request;
    }, [ExerciseLibraryCardComponent]);

    const loadVocabularyModule = React.useCallback(() => {
        if (VocabularyManagerComponent || vocabularyModuleRequestRef.current) return vocabularyModuleRequestRef.current;
        setVocabularyModuleError(null);
        const request = import('./VocabularyManager')
            .then((module) => { if (mountedRef.current) setVocabularyManagerComponent(() => module.default); })
            .catch(() => { if (mountedRef.current) setVocabularyModuleError('Could not load vocabulary management. Try again.'); })
            .finally(() => { vocabularyModuleRequestRef.current = null; });
        vocabularyModuleRequestRef.current = request;
        return request;
    }, [VocabularyManagerComponent]);

    const loadUnresolvedPrescriptionModule = React.useCallback(() => {
        if (UnresolvedPrescriptionManagerComponent || unresolvedPrescriptionModuleRequestRef.current) return unresolvedPrescriptionModuleRequestRef.current;
        setUnresolvedPrescriptionModuleError(null);
        const request = import('./UnresolvedPrescriptionManager')
            .then((module) => { if (mountedRef.current) setUnresolvedPrescriptionManagerComponent(() => module.default); })
            .catch(() => { if (mountedRef.current) setUnresolvedPrescriptionManagerComponent(null); if (mountedRef.current) setUnresolvedPrescriptionModuleError('Could not load unresolved prescriptions. Try again.'); })
            .finally(() => { unresolvedPrescriptionModuleRequestRef.current = null; });
        unresolvedPrescriptionModuleRequestRef.current = request;
        return request;
    }, [UnresolvedPrescriptionManagerComponent]);

    const loadPreviewModule = React.useCallback(() => {
        if (CoachMediaPreviewComponent || previewModuleRequestRef.current) return previewModuleRequestRef.current;
        setPreviewModuleError(null);
        const request = import('./CoachMediaPreview')
            .then((module) => { if (mountedRef.current) setCoachMediaPreviewComponent(() => module.default); })
            .catch(() => { if (mountedRef.current) setPreviewModuleError('Could not load the media preview. Try again.'); })
            .finally(() => { previewModuleRequestRef.current = null; });
        previewModuleRequestRef.current = request;
        return request;
    }, [CoachMediaPreviewComponent]);

    React.useEffect(() => {
        if (editorExerciseId) void loadEditorModule();
    }, [editorExerciseId, loadEditorModule]);

    React.useEffect(() => {
        if (showVocabulary) void loadVocabularyModule();
    }, [loadVocabularyModule, showVocabulary]);

    React.useEffect(() => {
        if (showVocabulary && !VocabularyManagerComponent) requestAnimationFrame(() => vocabularyFallbackCloseRef.current?.focus());
    }, [VocabularyManagerComponent, showVocabulary]);

    React.useEffect(() => {
        if (shouldShowUnresolvedPrescriptions) void loadUnresolvedPrescriptionModule();
    }, [loadUnresolvedPrescriptionModule, shouldShowUnresolvedPrescriptions]);

    React.useEffect(() => {
        if (previewExercise && (previewExercise.media.length > 0 || previewExercise.default_demo_url || previewExercise.anatomyDemo?.motionId)) void loadPreviewModule();
    }, [loadPreviewModule, previewExercise]);

    const patchLoadedExercise = React.useCallback((stableId: string, patch: Partial<Exercise>) => {
        const current = detailsByIdRef.current[stableId];
        if (!current) return;
        const exercise = { ...current, ...patch };
        detailRevisionsRef.current.set(stableId, (detailRevisionsRef.current.get(stableId) || 0) + 1);
        detailsByIdRef.current = { ...detailsByIdRef.current, [stableId]: exercise };
        setDetailsById(detailsByIdRef.current);
        setAllExercises((previous) => previous.map((candidate) => candidate.stableId === stableId ? toLibraryBrowseExercise(exercise) : candidate));
    }, []);


    const loadWorkStates = React.useCallback(async () => {
        setWorkStateLoad('loading');
        try {
            const response = await fetch('/api/exercise-work-state');
            if (!response.ok) throw new Error('Unable to load exercise work state');
            const payload = await response.json() as { states: Array<{ exerciseStableId: string; status: 'clear' | 'needs-refilming' }> };
            setWorkStates(Object.fromEntries(payload.states.map((state) => [state.exerciseStableId, state.status])));
            setWorkStateLoad('ready');
        } catch { setWorkStateLoad('failed'); }
    }, []);

    React.useEffect(() => {
        void loadWorkStates();
    }, []);

    async function setNeedsRefilming(stableId: string, value: boolean) {
        if (workStatePendingRef.current.has(stableId)) return;
        const status = value ? 'needs-refilming' : 'clear';
        workStatePendingRef.current.add(stableId);
        setWorkStatePending(new Set(workStatePendingRef.current));
        setWorkStateErrors((errors) => { const next = { ...errors }; delete next[stableId]; return next; });
        try {
            const response = await fetch('/api/exercise-work-state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ exerciseStableId: stableId, status }) });
            if (!response.ok) throw new Error('Unable to save exercise work state');
            setWorkStates((states) => ({ ...states, [stableId]: status }));
        } catch {
            setWorkStateErrors((errors) => ({ ...errors, [stableId]: true }));
        } finally {
            workStatePendingRef.current.delete(stableId);
            setWorkStatePending(new Set(workStatePendingRef.current));
        }
    }

    React.useEffect(() => {
        if (!previewExercise) return;
        previewDialogRef.current?.focus();
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') closePreview();
            if (event.key === 'Tab' && previewDialogRef.current) {
                const focusable = Array.from(previewDialogRef.current.querySelectorAll<HTMLElement>('button, a[href], iframe, [tabindex]:not([tabindex="-1"])'))
                    .filter((element) => !element.hasAttribute('disabled'));
                if (focusable.length === 0) {
                    event.preventDefault();
                    previewDialogRef.current.focus();
                    return;
                }
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (event.shiftKey && (document.activeElement === first || document.activeElement === previewDialogRef.current)) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [previewExercise]);

    const draftExercises = allExercises.filter((exercise) => exercise.isDraft);
    // Tiles have no quality badges. Unresolved prescriptions use a separate list.
    const filterByQuality = issueFilter !== 'unresolved-prescription'
        && (view === 'attention' || issueFilter !== 'all');
    const quality = useMemo(() => {
        if (!filterByQuality) return null;
        const candidates = allExercises.filter((exercise) => !exercise.isDraft).map(toQualityExercise);
        return qualityAnalyzer.evaluate(candidates, resolutions);
    }, [allExercises, filterByQuality, qualityAnalyzer, resolutions]);
    const filteredExercises = useMemo(() => {
        return allExercises.filter(ex => !ex.isDraft).filter(ex => {
            const matchesSearch = ex.name.toLowerCase().includes(searchTerm.toLowerCase());
            const matchesModality = selectedModality === 'All' || ex.modality === selectedModality;
            const matchesGuide = matchesGuideFilter(ex.guides, selectedGuide);
            const matchesTag = !selectedTag || ex.tagTerms.some((term) => term.name.toLowerCase() === selectedTag.toLowerCase());
            const issues = quality?.get(ex.stableId)?.issues;
            const isUnused = ex.historicalPrescriptionCount + ex.directAssignmentCount === 0;
            const matchesUsage = usageFilter === 'all' || (usageFilter === 'unused' ? isUnused : !isUnused);
            const matchesView = view === 'all' || Boolean(issues?.length);
            const matchesIssue = issueFilter === 'all' || (issueFilter !== 'unresolved-prescription' && issues?.includes(issueFilter));
            const stagedLifecycle = stagedChanges.find((change) => change.stableId === ex.stableId && change.field === 'lifecycle');
            const browseLifecycleIsActive = stagedLifecycle ? stagedLifecycle.baselineValue === 'true' : ex.isActive;
            const matchesLifecycle = lifecycleFilter === 'all' || (lifecycleFilter === 'active' ? browseLifecycleIsActive : !browseLifecycleIsActive);
            const matchesRefilming = !refilmingOnly || workStates[ex.stableId] === 'needs-refilming';
            return matchesSearch && matchesModality && matchesGuide && matchesTag && matchesUsage && matchesView && matchesIssue && matchesLifecycle && matchesRefilming;
        }).sort((a, b) => sortOrder === 'name-asc' ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name));
    }, [searchTerm, selectedModality, selectedGuide, selectedTag, usageFilter, sortOrder, allExercises, stagedChanges, quality, view, issueFilter, lifecycleFilter, refilmingOnly, workStates]);

    React.useEffect(() => {
        if (!pendingDraftFocus) return;
        const input = document.querySelector<HTMLInputElement>(`[data-draft-name="${pendingDraftFocus}"]`);
        if (input) {
            input.focus();
            setPendingDraftFocus(null);
        }
    }, [pendingDraftFocus, allExercises, detailsById, ExerciseLibraryCardComponent]);

    const totalPages = Math.max(1, Math.ceil(filteredExercises.length / PAGE_SIZE));
    const page = Math.min(currentPage, totalPages);
    const exercises = filteredExercises.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const browserExercises = [...draftExercises.filter((exercise) => !refilmingOnly || workStates[exercise.stableId] === 'needs-refilming'), ...exercises];
    const editorBrowseExercise = allExercises.find((exercise) => exercise.stableId === editorExerciseId) || null;
    const editorExercise = editorExerciseId ? detailsById[editorExerciseId] || null : null;

    const exerciseQuality = useMemo(() => {
        if (!editorExercise) return null;
        const existing = quality?.get(editorExercise.stableId);
        if (existing) return existing;
        // Published rows use the same browse projection as the filter. Drafts
        // also check other drafts and use their full, editable composition.
        const selected = editorExercise.isDraft ? editorExercise : editorBrowseExercise ?? editorExercise;
        const peers = allExercises.filter(candidate => editorExercise.isDraft || !candidate.isDraft);
        return evaluateExerciseQuality(toQualityExercise(selected), peers.map(toQualityExercise), resolutions);
    }, [allExercises, editorBrowseExercise, editorExercise, quality, resolutions]);

    const loadExerciseDetail = React.useCallback((stableId: string): Promise<Exercise> => {
        const cached = detailsByIdRef.current[stableId];
        if (cached) return Promise.resolve(cached);
        const pending = detailRequestsRef.current.get(stableId);
        if (pending) return pending;
        setDetailStates((states) => ({ ...states, [stableId]: 'loading' }));
        const request = (async () => {
            while (true) {
                const revision = detailRevisionsRef.current.get(stableId) || 0;
                const response = await fetch(`/api/library-exercise?stableId=${encodeURIComponent(stableId)}`);
                const payload = await response.json() as { baselineVersion?: string; exercise?: Exercise; error?: string };
                if (!response.ok || !payload.exercise) throw new Error(payload.error || 'Unable to load exercise details.');
                if ((payload.baselineVersion || undefined) !== baselineVersion) {
                    throw new Error('The Library Baseline changed. Reload the Library before editing this exercise.');
                }
                // A browse-wide mutation can complete while this request is in
                // flight. Refetch rather than allowing an older baseline to
                // replace its local result.
                if (revision !== (detailRevisionsRef.current.get(stableId) || 0)) continue;
                detailsByIdRef.current = { ...detailsByIdRef.current, [stableId]: payload.exercise };
                setDetailsById(detailsByIdRef.current);
                setDetailStates((states) => {
                    const next = { ...states };
                    delete next[stableId];
                    return next;
                });
                setDetailErrors((errors) => { const next = { ...errors }; delete next[stableId]; return next; });
                return payload.exercise;
            }
        })()
            .catch((error) => {
                setDetailStates((states) => ({ ...states, [stableId]: 'failed' }));
                setDetailErrors((errors) => ({ ...errors, [stableId]: error instanceof Error ? error.message : 'Unable to load exercise details.' }));
                throw error;
            })
            .finally(() => detailRequestsRef.current.delete(stableId));
        detailRequestsRef.current.set(stableId, request);
        return request;
    }, []);

    React.useEffect(() => {
        if (!editorExerciseId || detailsById[editorExerciseId]) return;
        void loadExerciseDetail(editorExerciseId).catch(() => undefined);
    }, [detailsById, editorExerciseId, loadExerciseDetail]);

    React.useEffect(() => {
        if (currentPage > totalPages) setCurrentPage(totalPages);
    }, [currentPage, totalPages]);

    React.useEffect(() => {
        const url = new URL(window.location.href);
        setQueryParam(url, 'q', searchTerm);
        setQueryParam(url, 'sort', sortOrder === 'name-asc' ? '' : sortOrder);
        setQueryParam(url, 'page', page === 1 ? '' : String(page));
        setQueryParam(url, 'modality', selectedModality === 'All' ? '' : selectedModality);
        setQueryParam(url, 'guide', selectedGuide === 'all' ? '' : selectedGuide);
        setQueryParam(url, 'tag', selectedTag);
        setQueryParam(url, 'unused', usageFilter === 'unused' ? '1' : '');
        setQueryParam(url, 'usage', usageFilter === 'all' ? '' : usageFilter);
        setQueryParam(url, 'view', view);
        setQueryParam(url, 'issue', issueFilter === 'all' ? '' : issueFilter);
        setQueryParam(url, 'lifecycle', lifecycleFilter === 'active' ? '' : lifecycleFilter);
        setQueryParam(url, 'refilm', refilmingOnly ? '1' : '');
        window.history.replaceState(window.history.state, '', url);
    }, [searchTerm, sortOrder, page, selectedModality, selectedGuide, selectedTag, usageFilter, view, issueFilter, lifecycleFilter, refilmingOnly]);

    React.useEffect(() => {
        const restoreKey = `coach-os:library-scroll:${window.location.search}`;
        const savedPosition = Number(window.sessionStorage.getItem(restoreKey) || 0);
        if (savedPosition > 0) requestAnimationFrame(() => window.scrollTo(0, savedPosition));

        const rememberPosition = () => {
            window.sessionStorage.setItem(`coach-os:library-scroll:${window.location.search}`, String(window.scrollY));
        };
        window.addEventListener('pagehide', rememberPosition);
        return () => window.removeEventListener('pagehide', rememberPosition);
    }, []);

    const [publicationState, setPublicationState] = useState<'idle' | 'publishing' | 'conflict' | 'failed' | 'published-refresh-needed'>('idle');
    const [publicationError, setPublicationError] = useState('');
    const [publicationExerciseId, setPublicationExerciseId] = useState<string | null>(null);
    const [recoveringPublication, setRecoveringPublication] = useState(false);
    const [toolRecoveryMessage, setToolRecoveryMessage] = useState<string | null>(null);
    const [reloadingTools, setReloadingTools] = useState(false);
    const publicationStateRef = React.useRef(publicationState);
    const recoveringPublicationRef = React.useRef(recoveringPublication);
    const toolRecoveryReloadRef = React.useRef(false);
    const toolRecoveryGenerationRef = React.useRef(0);
    publicationStateRef.current = publicationState;
    recoveringPublicationRef.current = recoveringPublication;
    React.useEffect(() => {
        let disposed = false;
        let timer: ReturnType<typeof setTimeout>;
        async function checkRecovery() {
            try {
                const response = await fetch('/api/library-recovery');
                if (!response.ok || disposed) return;
                const result = await response.json();
                if (disposed) return;
                if (result.pending && !result.active) {
                    setPublicationState('published-refresh-needed');
                    setPublicationError(result.publicationId ? 'Published remotely; recover the local Library to continue.' : 'A previous publication needs verification. Recover the Library before publishing again.');
                } else if (result.active) timer = setTimeout(checkRecovery, 2000);
            } catch { /* The publish endpoint independently enforces recovery. */ }
        }
        void checkRecovery();
        return () => { disposed = true; clearTimeout(timer); };
    }, []);

    async function recoverPublication() {
        if (recoveringPublication) return;
        setRecoveringPublication(true);
        try {
            const response = await fetch('/api/library-recovery', { method: 'POST' });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Recovery failed. Try again.');
            window.location.reload();
        } catch (error) {
            setPublicationError(error instanceof Error ? error.message : 'Recovery failed. Try again.');
        } finally { setRecoveringPublication(false); }
    }

    function cancelToolRecovery() {
        toolRecoveryGenerationRef.current += 1;
        toolRecoveryReloadRef.current = false;
        setReloadingTools(false);
        setToolRecoveryMessage(null);
    }

    function closeVocabulary() {
        cancelToolRecovery();
        setShowVocabulary(false);
    }

    const reloadLibraryForToolRecovery = async () => {
        if (toolRecoveryReloadRef.current) return;
        toolRecoveryReloadRef.current = true;
        const generation = toolRecoveryGenerationRef.current;
        setReloadingTools(true);
        setToolRecoveryMessage(null);
        const queuedSaves = [...fieldSaveQueuesRef.current.values()];
        if (queuedSaves.length > 0) {
            setToolRecoveryMessage('Waiting for local saves before reloading…');
            await Promise.allSettled(queuedSaves);
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        if (!mountedRef.current || generation !== toolRecoveryGenerationRef.current) return;
        const hasActiveMutation = publicationStateRef.current === 'publishing'
            || recoveringPublicationRef.current
            || directPublishLockRef.current
            || lifecycleStagePendingRef.current.size > 0
            || workStatePendingRef.current.size > 0
            || Object.values(cardSaveActivityRef.current).some((activity) => activity.pending > 0);
        if (hasActiveMutation) {
            setToolRecoveryMessage('Finish the active Library update before reloading.');
            setReloadingTools(false);
            toolRecoveryReloadRef.current = false;
            return;
        }
        const hasFailedSave = Object.values(cardSaveActivityRef.current).some((activity) => activity.failed);
        if (hasFailedSave && !window.confirm('Some local saves failed. Reloading will discard those unsaved edits. Reload Library?')) {
            setToolRecoveryMessage('Library reload cancelled. Your unsaved edits are still here.');
            setReloadingTools(false);
            toolRecoveryReloadRef.current = false;
            return;
        }
        window.location.reload();
    };


    const modalities = useMemo(() => {
        const set = new Set(allExercises.map(ex => ex.modality).filter(Boolean));
        return ['All', ...Array.from(set)];
    }, [allExercises]);
    const tags = useMemo(() => [...new Set(allExercises.flatMap((exercise) => exercise.tagTerms.map((term) => term.name)))].sort(), [allExercises]);

    const changeBrowseState = (change: () => void) => {
        setCurrentPage(1);
        change();
    };

    const openEditor = (stableId: string) => {
        setEditorExerciseId(stableId);
        requestAnimationFrame(() => {
            const isMobile = window.matchMedia('(max-width: 640px)').matches;
            editorRef.current?.focus({ preventScroll: true });
            if (isMobile) editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    };

    const closeEditor = () => {
        cancelToolRecovery();
        const selectedTileButton = document.querySelector<HTMLButtonElement>('.library-tile[data-selected="true"] .library-tile__open');
        setEditorExerciseId(null);
        requestAnimationFrame(() => {
            const returnTarget = selectedTileButton || document.querySelector<HTMLInputElement>('#exercise-search');
            returnTarget?.focus({ preventScroll: Boolean(selectedTileButton) });
        });
    };

    function closePreview() {
        cancelToolRecovery();
        previewRequestRef.current += 1;
        setPreviewExercise(null);
        requestAnimationFrame(() => previewTriggerRef.current?.focus());
    }

    const requestPreview = (stableId: string, trigger: HTMLButtonElement) => {
        previewTriggerRef.current = trigger;
        const requestId = ++previewRequestRef.current;
        void loadExerciseDetail(stableId).then((exercise) => {
            if (previewRequestRef.current === requestId) setPreviewExercise(exercise);
        }).catch(() => undefined);
    };

    const applyPersistedField = (exercise: Exercise, field: EditableField, value: string | null) => {
        const definition = EDITABLE_FIELDS[field];
        patchLoadedExercise(exercise.stableId, definition.committedPatch(value));
        if (exercise.isDraft) return;
        const baselineValue = definition.baselineValue(exercise);
        setStagedChanges((previous) => {
            const next = [
                ...previous.filter((change) => !(change.stableId === exercise.stableId && change.field === field)),
                ...(value === baselineValue ? [] : [{ stableId: exercise.stableId, field, baselineValue, proposedValue: value, baselineVersion: baselineVersion! }]),
            ];
            setChangeCount(next.length);
            return next;
        });
    };

    const commitField = (exercise: Exercise, field: EditableField, workingValue: string) => {
        const definition = EDITABLE_FIELDS[field];
        const workingExercise = { ...exercise, ...definition.workingPatch(workingValue) };
        const proposedValue = definition.normalize(workingExercise);
        const committedValue = definition.committedValue(exercise);
        if (proposedValue === committedValue) return;
        if (!exercise.isDraft && !baselineVersion) return;
        const saveKey = `${exercise.stableId}:${field}`;
        const generation = (fieldSaveGenerationsRef.current.get(saveKey) ?? 0) + 1;
        fieldSaveGenerationsRef.current.set(saveKey, generation);
        beginCardSave(exercise.stableId);
        const save = async () => {
          try {
            const response = exercise.isDraft
                ? await fetch('/api/library-drafts', {
                    method: 'PUT', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ stableId: exercise.stableId, field, value: proposedValue }),
                })
                : await fetch('/api/library-changes', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ operations: [{
                        stableId: exercise.stableId,
                        field,
                        baselineValue: definition.baselineValue(exercise),
                        proposedValue,
                        baselineVersion,
                    }] }),
                });
            if (!response.ok) throw new Error('Local save failed');
            await response.json();
            fieldSaveSuccessesRef.current.set(saveKey, { generation, value: proposedValue });
            const isLatestSave = fieldSaveGenerationsRef.current.get(saveKey) === generation;
            if (isLatestSave) applyPersistedField(exercise, field, proposedValue);
            finishCardSave(exercise.stableId, 'saved');
          } catch (err) {
            console.error(err);
            if (fieldSaveGenerationsRef.current.get(saveKey) === generation) {
                const lastSuccess = fieldSaveSuccessesRef.current.get(saveKey);
                if (lastSuccess && lastSuccess.generation < generation) {
                    applyPersistedField(exercise, field, lastSuccess.value);
                    // Keep the failed attempt visible when this editor is reopened while
                    // leaving the last successful value as the committed baseline.
                    updateWorkingField(exercise, field, workingValue);
                }
                failCardSave(exercise.stableId);
            } else {
                finishCardSave(exercise.stableId, 'saved');
            }
          }
        };
        const queuedSave = (fieldSaveQueuesRef.current.get(saveKey) ?? Promise.resolve()).then(save, save);
        fieldSaveQueuesRef.current.set(saveKey, queuedSave);
        void queuedSave.finally(() => {
            if (fieldSaveQueuesRef.current.get(saveKey) === queuedSave) fieldSaveQueuesRef.current.delete(saveKey);
        });
    };

    const stageExerciseMedia = async (exercise: Exercise, composition: ExerciseMediaSnapshot[]) => {
        if (!exercise.isDraft && !baselineVersion) throw new Error('Pull a Library Baseline before staging media');
        beginCardSave(exercise.stableId);
        const normalized = composition.map((item, index) => ({ ...item, isPrimary: index === 0, displayOrder: index }));
        const primary = normalized[0] || null;
        const operation: StagedChange = {
            stableId: exercise.stableId,
            field: 'exerciseMedia',
            baselineValue: JSON.stringify(exercise.baselineMedia),
            proposedValue: JSON.stringify(normalized),
            baselineVersion: baselineVersion || '',
        };
        try {
            const response = exercise.isDraft
                ? await fetch('/api/library-drafts', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId: exercise.stableId, field: 'exerciseMedia', value: normalized }) })
                : await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [operation] }) });
            if (!response.ok) throw new Error('Exercise Media could not be staged');
            patchLoadedExercise(exercise.stableId, {
                media: normalized,
                default_demo_url: primary?.url || null,
                committedDemoUrl: primary?.url || null,
                primaryDemoMediaAssetStableId: primary?.mediaAssetStableId || null,
                committedMediaAssetStableId: primary?.mediaAssetStableId || null,
                primaryDemoThumbnailTimeSeconds: primary?.thumbnail?.timeSeconds ?? null,
                committedThumbnailTimeSeconds: primary?.thumbnail?.timeSeconds ?? null,
                primaryDemoTitle: primary?.caption || null,
                primaryDemoSpokenInstruction: primary?.mediaAssetStableId
                    ? Boolean(mediaAssetSpokenInstruction[primary.mediaAssetStableId])
                    : false,
            });
            if (!exercise.isDraft) setStagedChanges((previous) => {
                const next = [...previous.filter((change) => !(change.stableId === exercise.stableId && change.field === 'exerciseMedia')), ...(operation.proposedValue === operation.baselineValue ? [] : [operation])];
                setChangeCount(next.length);
                return next;
            });
            finishCardSave(exercise.stableId, 'saved');
        } catch (cause) {
            failCardSave(exercise.stableId);
            throw cause;
        }
    };

    const stageAnatomyDemo = async (exercise: Exercise, anatomyDemo: AnatomyDemoSpec | null) => {
        if (!exercise.isDraft && !baselineVersion) throw new Error('Pull a Library Baseline before staging 3D anatomy');
        beginCardSave(exercise.stableId);
        const normalized = normalizeAnatomyDemo(anatomyDemo);
        const baselineValue = serializeAnatomyDemo(exercise.baselineAnatomyDemo);
        const proposedValue = serializeAnatomyDemo(normalized);
        const operation: StagedChange = {
            stableId: exercise.stableId,
            field: 'anatomyDemo',
            baselineValue,
            proposedValue,
            baselineVersion: baselineVersion || '',
        };
        try {
            const response = exercise.isDraft
                ? await fetch('/api/library-drafts', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId: exercise.stableId, field: 'anatomyDemo', value: normalized }) })
                : await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [operation] }) });
            if (!response.ok) throw new Error('3D Anatomy Demo could not be staged');
            patchLoadedExercise(exercise.stableId, { anatomyDemo: normalized });
            if (!exercise.isDraft) setStagedChanges((previous) => {
                const next = [...previous.filter((change) => !(change.stableId === exercise.stableId && change.field === 'anatomyDemo')), ...(operation.proposedValue === operation.baselineValue ? [] : [operation])];
                setChangeCount(next.length);
                return next;
            });
            finishCardSave(exercise.stableId, 'saved');
        } catch (cause) {
            failCardSave(exercise.stableId);
            throw cause;
        }
    };

    const handleDiscard = (exercise: Exercise, field: EditableField) => {
        const definition = EDITABLE_FIELDS[field];
        const saveKey = `${exercise.stableId}:${field}`;
        const generation = (fieldSaveGenerationsRef.current.get(saveKey) ?? 0) + 1;
        fieldSaveGenerationsRef.current.set(saveKey, generation);
        beginCardSave(exercise.stableId);
        const discard = async () => {
          try {
            const response = await fetch('/api/library-changes', {
                method: 'DELETE', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stableId: exercise.stableId, field }),
            });
            if (!response.ok) throw new Error('Discard failed');
            await response.json();
            fieldSaveSuccessesRef.current.set(saveKey, { generation, value: definition.baselineValue(exercise) });
            if (fieldSaveGenerationsRef.current.get(saveKey) === generation) {
                patchLoadedExercise(exercise.stableId, definition.committedPatch(definition.baselineValue(exercise)));
                setStagedChanges((previous) => {
                    const next = previous.filter((change) => !(change.stableId === exercise.stableId && change.field === field));
                    setChangeCount(next.length);
                    return next;
                });
            }
            finishCardSave(exercise.stableId, 'discarded');
          } catch (err) {
            console.error(err);
            if (fieldSaveGenerationsRef.current.get(saveKey) === generation) {
                const lastSuccess = fieldSaveSuccessesRef.current.get(saveKey);
                if (lastSuccess && lastSuccess.generation < generation) {
                    applyPersistedField(exercise, field, lastSuccess.value);
                }
                failCardSave(exercise.stableId);
            } else {
                finishCardSave(exercise.stableId, 'saved');
            }
          }
        };
        const queuedDiscard = (fieldSaveQueuesRef.current.get(saveKey) ?? Promise.resolve()).then(discard, discard);
        fieldSaveQueuesRef.current.set(saveKey, queuedDiscard);
        void queuedDiscard.finally(() => {
            if (fieldSaveQueuesRef.current.get(saveKey) === queuedDiscard) fieldSaveQueuesRef.current.delete(saveKey);
        });
    };

    const handleAddDraft = async () => {
        const response = await fetch('/api/library-drafts', { method: 'POST' });
        if (!response.ok) return;
        const draft = await response.json() as { stableId: string; canonicalName: string; primaryDemoUrl: string | null; primaryDemoMediaAssetStableId: string | null; primaryDemoThumbnailTimeSeconds: number | null };
        setAllExercises((previous) => [{
            id: -Date.now(),
            stableId: draft.stableId,
            name: draft.canonicalName,
            committedName: draft.canonicalName,
            baselineName: '',
            tags: '[]',
            tagTerms: [],
            baselineTagIds: [],
            modality: null,
            modalityTerms: [],
            baselineModalityIds: [],
            guides: [],
            baselineGuides: [],
            default_demo_url: draft.primaryDemoUrl,
            committedDemoUrl: draft.primaryDemoUrl,
            baselineDemoUrl: null,
            primaryDemoMediaAssetStableId: draft.primaryDemoMediaAssetStableId,
            committedMediaAssetStableId: draft.primaryDemoMediaAssetStableId,
            baselineMediaAssetStableId: null,
            primaryDemoThumbnailTimeSeconds: draft.primaryDemoThumbnailTimeSeconds ?? null,
            committedThumbnailTimeSeconds: draft.primaryDemoThumbnailTimeSeconds ?? null,
            baselineThumbnailTimeSeconds: null,
            primaryDemo: null,
            anatomyDemo: null,
            isActive: true,
            baselineIsActive: true,
            historicalPrescriptionCount: 0,
            directAssignmentCount: 0,
            aliasCount: 0,
            aliases: [],
            malformedLegacyFields: [],
            baselineMalformedLegacyFields: [],
            isDraft: true,
        }, ...previous]);
        setEditorExerciseId(draft.stableId);
        setPendingDraftFocus(draft.stableId);
    };

    const handleDiscardDraft = async (exercise: Exercise) => {
        const response = await fetch('/api/library-drafts', {
            method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId: exercise.stableId }),
        });
        if (response.ok) {
            setAllExercises((previous) => previous.filter((candidate) => candidate.stableId !== exercise.stableId));
            const nextDetails = { ...detailsByIdRef.current };
            delete nextDetails[exercise.stableId];
            detailsByIdRef.current = nextDetails;
            detailRevisionsRef.current.set(exercise.stableId, (detailRevisionsRef.current.get(exercise.stableId) || 0) + 1);
            setDetailsById(nextDetails);
            setEditorExerciseId((current) => current === exercise.stableId ? null : current);
        }
    };

    const stageClassification = async (exercise: Exercise, type: GovernedTerm['type'], nextTerms: GovernedTerm[]) => {
        const field = type === 'tag' ? 'tags' : 'modalities';
        if (exercise.isDraft) {
            beginCardSave(exercise.stableId);
            try {
                const response = await fetch('/api/library-drafts', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId: exercise.stableId, field, value: nextTerms.map((term) => term.stableId) }) });
                if (!response.ok) throw new Error('Draft classification save failed');
                patchLoadedExercise(exercise.stableId, type === 'tag' ? { tagTerms: nextTerms, tags: JSON.stringify(nextTerms.map((term) => term.name)) } : { modalityTerms: nextTerms, modality: nextTerms[0]?.name || null });
                finishCardSave(exercise.stableId, 'saved');
            } catch (error) {
                console.error(error);
                failCardSave(exercise.stableId);
            }
            return;
        }
        if (!baselineVersion) return;
        const baselineIds = type === 'tag' ? exercise.baselineTagIds : exercise.baselineModalityIds;
        const proposedIds = nextTerms.map((term) => term.stableId);
        const change: StagedChange = { stableId: exercise.stableId, field, baselineValue: JSON.stringify(baselineIds), proposedValue: JSON.stringify(proposedIds), baselineVersion };
        beginCardSave(exercise.stableId);
        try {
            const response = await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [change] }) });
            if (!response.ok) throw new Error('Classification save failed');
            patchLoadedExercise(exercise.stableId, {
                ...(type === 'tag' ? { tagTerms: nextTerms, tags: JSON.stringify(nextTerms.map((term) => term.name)) } : { modalityTerms: nextTerms, modality: nextTerms[0]?.name || null }),
                malformedLegacyFields: exercise.malformedLegacyFields.filter((malformedField) => malformedField !== field),
            });
            setStagedChanges((previous) => {
                const next = [...previous.filter((item) => !(item.stableId === exercise.stableId && item.field === field)), ...(change.proposedValue === change.baselineValue ? [] : [change])];
                setChangeCount(next.length);
                return next;
            });
            finishCardSave(exercise.stableId, 'saved');
        } catch (error) {
            console.error(error);
            failCardSave(exercise.stableId);
        }
    };

    const stageDraftAddition = async (exercise: Exercise, revealReview = true) => {
        if (!baselineVersion || !exercise.isDraft || !isLibraryReady(toQualityExercise(exercise), allExercisesRef.current.filter((candidate) => candidate.stableId !== exercise.stableId).map(toQualityExercise), resolutions)) return;
        const change: StagedChange = { stableId: exercise.stableId, field: 'newExercise', baselineValue: null, proposedValue: JSON.stringify({ canonicalName: exercise.name, primaryDemo: exercise.default_demo_url, primaryDemoMediaAssetStableId: exercise.primaryDemoMediaAssetStableId, primaryDemoThumbnailTimeSeconds: exercise.primaryDemoThumbnailTimeSeconds, ...(exercise.media.length ? { media: exercise.media } : {}), ...(exercise.anatomyDemo ? { anatomyDemo: exercise.anatomyDemo } : {}), tagStableIds: exercise.tagTerms.map((term) => term.stableId), modalityStableIds: exercise.modalityTerms.map((term) => term.stableId) }), baselineVersion };
        beginCardSave(exercise.stableId);
        try {
          const response = await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [change] }) });
          if (response.ok) {
            if (revealReview) setReviewOpen(true);
            setStagedChanges((previous) => { const next = [...previous.filter((item) => !(item.stableId === change.stableId && item.field === change.field)), change]; setChangeCount(next.length); return next; });
            finishCardSave(exercise.stableId, 'saved');
            return change;
          }
          throw new Error((await response.json().catch(() => ({})) as { error?: string }).error || 'Draft could not be added to the Library Change Set.');
        } catch (error) {
          failCardSave(exercise.stableId);
          console.error(error);
          setPublicationError(error instanceof Error ? error.message : 'Draft could not be added to the Library Change Set.');
          return undefined;
        }
    };

    const stageDraftForReview = async (exercise: Exercise) => {
        setPublicationExerciseId(exercise.stableId);
        setPublicationError('');
        try {
            await stageDraftAddition(exercise);
        } catch (error) {
            setPublicationError(error instanceof Error ? error.message : 'Draft could not be added to Review & Publish.');
        }
    };

    const stageOperations = async (operations: StagedChange[], patches: Map<string, Partial<BrowseExercise>>, retainNoops = false) => {
        if (operations.length === 0) return true;
        const response = await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations }) });
        if (!response.ok) return false;
        setAllExercises((previous) => previous.map((exercise) => ({ ...exercise, ...(patches.get(exercise.stableId) || {}) })));
        for (const [stableId, patch] of patches) {
            if (detailsByIdRef.current[stableId]) {
                patchLoadedExercise(stableId, {
                    ...patch,
                    ...(patch.tagTerms ? { tags: JSON.stringify(patch.tagTerms.map((term) => term.name)) } : {}),
                });
            } else {
                detailRevisionsRef.current.set(stableId, (detailRevisionsRef.current.get(stableId) || 0) + 1);
            }
        }
        setStagedChanges((previous) => {
            const keys = new Set(operations.map((operation) => `${operation.stableId}:${operation.field}`));
            const next = [...previous.filter((change) => !keys.has(`${change.stableId}:${change.field}`)), ...operations.filter((operation) => retainNoops || operation.proposedValue !== operation.baselineValue)];
            setChangeCount(next.length);
            return next;
        });
        return true;
    };

    const stageBulkTerm = async (type: GovernedTerm['type'], stableId: string, mode: 'add' | 'remove') => {
        if (!baselineVersion || !stableId) return;
        const selected = allExercises.filter((exercise) => selectedExerciseIds.has(exercise.stableId) && !exercise.isDraft);
        const field = type === 'tag' ? 'tags' : 'modalities';
        const operations: StagedChange[] = [];
        const patches = new Map<string, Partial<BrowseExercise>>();
        for (const exercise of selected) {
            const current = type === 'tag' ? exercise.tagTerms : exercise.modalityTerms;
            const next = mode === 'add'
                ? [...current, ...(!current.some((term) => term.stableId === stableId) ? vocabulary.filter((term) => term.stableId === stableId) : [])]
                : current.filter((term) => term.stableId !== stableId);
            const baselineIds = type === 'tag' ? exercise.baselineTagIds : exercise.baselineModalityIds;
            operations.push({ stableId: exercise.stableId, field, baselineValue: JSON.stringify(baselineIds), proposedValue: JSON.stringify(next.map((term) => term.stableId)), baselineVersion });
            patches.set(exercise.stableId, type === 'tag' ? { tagTerms: next, malformedLegacyFields: exercise.malformedLegacyFields.filter((item) => item !== 'tags') } : { modalityTerms: next, modality: next[0]?.name || null, malformedLegacyFields: exercise.malformedLegacyFields.filter((item) => item !== 'modalities') });
        }
        await stageOperations(operations, patches);
    };

    // Guide Links (ADR 0041) are staged as one `guides` change per Exercise;
    // only publishing the Library Change Set writes them to production.
    const stageGuideLinks = async (exercise: Exercise, nextSlugs: string[]) => {
        if (exercise.isDraft || !baselineVersion) return;
        const change: StagedChange = { stableId: exercise.stableId, field: 'guides', baselineValue: JSON.stringify(exercise.baselineGuides), proposedValue: JSON.stringify(nextSlugs), baselineVersion };
        // The checkbox reflects the choice at once; a failed save puts it back.
        patchLoadedExercise(exercise.stableId, { guides: nextSlugs });
        beginCardSave(exercise.stableId);
        try {
            const response = await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [change] }) });
            if (!response.ok) throw new Error('Guide Links save failed');
            setStagedChanges((previous) => {
                const next = [...previous.filter((item) => !(item.stableId === exercise.stableId && item.field === 'guides')), ...(change.proposedValue === change.baselineValue ? [] : [change])];
                setChangeCount(next.length);
                return next;
            });
            finishCardSave(exercise.stableId, 'saved');
        } catch (error) {
            console.error(error);
            patchLoadedExercise(exercise.stableId, { guides: exercise.guides });
            failCardSave(exercise.stableId);
        }
    };

    const discardGuideLinks = async (exercise: Exercise) => {
        const response = await fetch('/api/library-changes', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId: exercise.stableId, field: 'guides' }) });
        if (!response.ok) return;
        patchLoadedExercise(exercise.stableId, { guides: exercise.baselineGuides });
        setStagedChanges((previous) => { const next = previous.filter((change) => !(change.stableId === exercise.stableId && change.field === 'guides')); setChangeCount(next.length); return next; });
    };

    const stageBulkGuide = async (slug: string, mode: 'add' | 'remove') => {
        if (!baselineVersion || !slug) return;
        const operations: StagedChange[] = [];
        const patches = new Map<string, Partial<BrowseExercise>>();
        for (const exercise of allExercises.filter((candidate) => selectedExerciseIds.has(candidate.stableId) && !candidate.isDraft)) {
            const next = withGuideLink(exercise.guides, slug, mode);
            operations.push({ stableId: exercise.stableId, field: 'guides', baselineValue: JSON.stringify(exercise.baselineGuides), proposedValue: JSON.stringify(next), baselineVersion });
            patches.set(exercise.stableId, { guides: next });
        }
        await stageOperations(operations, patches);
    };

    const stageLifecycle = async (targets: BrowseExercise[], isActive: boolean) => {
        if (!baselineVersion || publicationState === 'publishing' || publicationState === 'published-refresh-needed' || directPublishLockRef.current) return;
        const availableTargets = targets.filter((exercise) => !lifecycleStagePendingRef.current.has(exercise.stableId));
        if (availableTargets.length === 0) return;
        const operations = availableTargets.filter((exercise) => exercise.isActive !== isActive).map((exercise) => ({ stableId: exercise.stableId, field: 'lifecycle' as const, baselineValue: String(exercise.baselineIsActive), proposedValue: String(isActive), baselineVersion }));
        const targetIds = availableTargets.map((exercise) => exercise.stableId);
        targetIds.forEach((stableId) => lifecycleStagePendingRef.current.add(stableId));
        setLifecycleStagePending((previous) => new Set([...previous, ...targetIds]));
        setLifecycleStageErrors((previous) => Object.fromEntries(Object.entries(previous).filter(([stableId]) => !targetIds.includes(stableId))));
        try {
            const staged = await stageOperations(operations, new Map(availableTargets.map((exercise) => [exercise.stableId, { isActive }])));
            if (!staged) throw new Error('Could not stage lifecycle change. Try again.');
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Could not stage lifecycle change. Try again.';
            setLifecycleStageErrors((previous) => ({ ...previous, ...Object.fromEntries(targetIds.map((stableId) => [stableId, message])) }));
        } finally {
            targetIds.forEach((stableId) => lifecycleStagePendingRef.current.delete(stableId));
            setLifecycleStagePending((previous) => new Set([...previous].filter((stableId) => !targetIds.includes(stableId))));
        }
    };

    const cleanMalformedBlanks = async () => {
        if (!baselineVersion) return;
        const operations: StagedChange[] = [];
        const patches = new Map<string, Partial<BrowseExercise>>();
        for (const exercise of allExercises.filter((candidate) => selectedExerciseIds.has(candidate.stableId))) {
            for (const field of exercise.malformedLegacyFields) {
                const baselineIds = field === 'tags' ? exercise.baselineTagIds : exercise.baselineModalityIds;
                operations.push({ stableId: exercise.stableId, field, baselineValue: JSON.stringify(baselineIds), proposedValue: '[]', baselineVersion });
                patches.set(exercise.stableId, { ...(patches.get(exercise.stableId) || {}), ...(field === 'tags' ? { tagTerms: [], tags: '[]' } : { modalityTerms: [], modality: null }), malformedLegacyFields: [] });
            }
        }
        await stageOperations(operations, patches, true);
    };

    const stageDuplicateDecision = async (action: 'not-duplicates' | 'merge') => {
        if (!baselineVersion || !duplicateReviewExercise || !duplicateCandidateId) return;
        const candidate = allExercises.find((exercise) => exercise.stableId === duplicateCandidateId);
        if (!candidate) return;
        const ranked = rankDuplicateCandidates(toQualityExercise(duplicateReviewExercise), allExercises.filter((exercise) => !exercise.isDraft).map(toQualityExercise), resolutions).find((item) => item.exercise.stableId === candidate.stableId);
        if (!ranked) return;
        const change: StagedChange = action === 'not-duplicates'
            ? { stableId: `resolution:${[duplicateReviewExercise.stableId, candidate.stableId].sort().join(':')}`, field: 'resolution', baselineValue: null, proposedValue: JSON.stringify({ action, subjectStableId: duplicateReviewExercise.stableId, otherStableId: candidate.stableId, evidenceFingerprint: ranked.evidenceFingerprint }), baselineVersion }
            : { stableId: `merge:${candidate.stableId}`, field: 'exerciseMerge', baselineValue: ranked.evidenceFingerprint, proposedValue: JSON.stringify({ survivorStableId: mergeSurvivorId, losingStableId: mergeSurvivorId === duplicateReviewExercise.stableId ? candidate.stableId : duplicateReviewExercise.stableId, primaryDemoSourceStableId: mergeDemoSourceId }), baselineVersion };
        const response = await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [change] }) });
        if (!response.ok) return;
        setStagedChanges((previous) => { const next = [...previous.filter((item) => !(item.stableId === change.stableId && item.field === change.field)), change]; setChangeCount(next.length); return next; });
        closeDuplicateReview();
    };

    const openDuplicateReview = (exercise: Exercise) => {
        setDuplicateReviewExercise(exercise);
        setDuplicateCandidateId('');
        setMergeSurvivorId(exercise.stableId);
        setMergeDemoSourceId('');
    };

    const closeDuplicateReview = () => {
        setDuplicateReviewExercise(null);
        setDuplicateCandidateId('');
        setMergeSurvivorId('');
        setMergeDemoSourceId('');
    };

    const stageResolutionReversal = async (resolution: LibraryResolution) => {
        if (!baselineVersion) return;
        try {
            const details = JSON.parse(resolution.detailsJson) as { otherStableId: string; evidenceFingerprint: string };
            const change: StagedChange = { stableId: resolution.id, field: 'resolution', baselineValue: resolution.detailsJson, proposedValue: JSON.stringify({ action: 'reverse', subjectStableId: resolution.subjectStableId, otherStableId: details.otherStableId, evidenceFingerprint: details.evidenceFingerprint }), baselineVersion };
            const response = await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [change] }) });
            if (!response.ok) return;
            setStagedChanges((previous) => { const next = [...previous.filter((item) => !(item.stableId === change.stableId && item.field === change.field)), change]; setChangeCount(next.length); return next; });
        } catch { return; }
    };

    const addTerm = (exercise: Exercise, type: GovernedTerm['type'], name: string) => {
        const term = vocabulary.find((candidate) => candidate.type === type && candidate.name.toLocaleLowerCase() === name.toLocaleLowerCase());
        if (!term) return;
        const current = type === 'tag' ? exercise.tagTerms : exercise.modalityTerms;
        if (!current.some((candidate) => candidate.stableId === term.stableId)) void stageClassification(exercise, type, [...current, term]);
    };

    const removeTerm = (exercise: Exercise, type: GovernedTerm['type'], stableId: string) => {
        const current = type === 'tag' ? exercise.tagTerms : exercise.modalityTerms;
        void stageClassification(exercise, type, current.filter((term) => term.stableId !== stableId));
    };

    const discardClassification = async (exercise: Exercise, type: GovernedTerm['type']) => {
        const field = type === 'tag' ? 'tags' : 'modalities';
        const response = await fetch('/api/library-changes', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId: exercise.stableId, field }) });
        if (!response.ok) return;
        const baselineIds = type === 'tag' ? exercise.baselineTagIds : exercise.baselineModalityIds;
        const terms = baselineIds.map((id) => vocabulary.find((term) => term.stableId === id)).filter((term): term is GovernedTerm => Boolean(term));
        patchLoadedExercise(exercise.stableId, { ...(type === 'tag' ? { tagTerms: terms, tags: JSON.stringify(terms.map((term) => term.name)) } : { modalityTerms: terms, modality: terms[0]?.name || null }), malformedLegacyFields: exercise.baselineMalformedLegacyFields });
        setStagedChanges((previous) => { const next = previous.filter((change) => !(change.stableId === exercise.stableId && change.field === field)); setChangeCount(next.length); return next; });
    };

    const createTerm = async (exercise: Exercise, type: GovernedTerm['type'], name: string) => {
        if (!baselineVersion) return;
        beginCardSave(exercise.stableId);
        const term: GovernedTerm = { stableId: `term:${crypto.randomUUID()}`, type, name: name.trim(), governanceStatus: 'provisional' };
        const change: StagedChange = { stableId: term.stableId, field: 'vocabulary', baselineValue: null, proposedValue: JSON.stringify({ action: 'create', term }), baselineVersion };
        try {
            const response = await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [change] }) });
            if (!response.ok) throw new Error('Vocabulary save failed');
            setVocabulary((previous) => [...previous, term]);
            setStagedChanges((previous) => { const next = [...previous, change]; setChangeCount(next.length); return next; });
            await stageClassification(exercise, type, [...(type === 'tag' ? exercise.tagTerms : exercise.modalityTerms), term]);
            finishCardSave(exercise.stableId, 'saved');
        } catch (error) {
            console.error(error);
            failCardSave(exercise.stableId);
        }
    };

    const stageVocabularyDecision = async (decision: VocabularyDecision) => {
        if (!baselineVersion) return;
        const change: StagedChange = { stableId: decision.term.stableId, field: 'vocabulary', baselineValue: JSON.stringify(decision.term), proposedValue: JSON.stringify(decision), baselineVersion };
        const response = await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [change] }) });
        if (!response.ok) return;
        const nextVocabulary = applyVocabularyDecisionToTerms(vocabulary, decision);
        setVocabulary(nextVocabulary);
        const nextDetails = Object.fromEntries(Object.entries(detailsByIdRef.current).map(([stableId, exercise]) => {
            const assignments = applyVocabularyDecisionToAssignments({ tagIds: exercise.tagTerms.map((term) => term.stableId), modalityIds: exercise.modalityTerms.map((term) => term.stableId) }, decision);
            const tagTerms = assignments.tagIds.map((id) => nextVocabulary.find((term) => term.stableId === id)).filter((term): term is GovernedTerm => Boolean(term));
            const modalityTerms = assignments.modalityIds.map((id) => nextVocabulary.find((term) => term.stableId === id)).filter((term): term is GovernedTerm => Boolean(term));
            detailRevisionsRef.current.set(stableId, (detailRevisionsRef.current.get(stableId) || 0) + 1);
            return [stableId, { ...exercise, tagTerms, modalityTerms, tags: JSON.stringify(tagTerms.map((term) => term.name)), modality: modalityTerms[0]?.name || null }];
        })) as Record<string, Exercise>;
        detailsByIdRef.current = nextDetails;
        setDetailsById(nextDetails);
        allExercises.forEach((exercise) => {
            if (!nextDetails[exercise.stableId]) detailRevisionsRef.current.set(exercise.stableId, (detailRevisionsRef.current.get(exercise.stableId) || 0) + 1);
        });
        setAllExercises((previous) => previous.map((exercise) => {
            const assignments = applyVocabularyDecisionToAssignments({ tagIds: exercise.tagTerms.map((term) => term.stableId), modalityIds: exercise.modalityTerms.map((term) => term.stableId) }, decision);
            const tagTerms = assignments.tagIds.map((id) => nextVocabulary.find((term) => term.stableId === id)).filter((term): term is GovernedTerm => Boolean(term));
            const modalityTerms = assignments.modalityIds.map((id) => nextVocabulary.find((term) => term.stableId === id)).filter((term): term is GovernedTerm => Boolean(term));
            return { ...exercise, tagTerms, modalityTerms, modality: modalityTerms[0]?.name || null };
        }));
        setStagedChanges((previous) => {
            const next = [...previous.filter((item) => !(item.stableId === change.stableId && item.field === 'vocabulary')), change];
            setChangeCount(next.length);
            return next;
        });
    };

    const updateWorkingField = (exercise: Exercise, field: EditableField, value: string) => {
        const definition = EDITABLE_FIELDS[field];
        patchLoadedExercise(exercise.stableId, definition.workingPatch(value));
        setCardSaveActivity((activities) => {
            const current = activities[exercise.stableId];
            if (current?.pending) return activities;
            return { ...activities, [exercise.stableId]: { pending: 0, failed: false, outcome: 'idle' } };
        });
    };

    const handleFieldKeyDown = (event: React.KeyboardEvent<HTMLInputElement>, exercise: Exercise, field: EditableField) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            event.currentTarget.blur();
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            cancelledFieldsRef.current.add(`${exercise.stableId}:${field}`);
            updateWorkingField(exercise, field, EDITABLE_FIELDS[field].committedValue(exercise) || '');
            event.currentTarget.blur();
        }
    };

    const handleFieldBlur = (exercise: Exercise, field: EditableField, value: string) => {
        const key = `${exercise.stableId}:${field}`;
        if (cancelledFieldsRef.current.delete(key)) return;
        updateWorkingField(exercise, field, value);
        void commitField(exercise, field, value);
    };

    function beginCardSave(stableId: string) {
        setCardSaveActivity((activities) => {
            const current = activities[stableId] || { pending: 0, failed: false, outcome: 'idle' };
            return { ...activities, [stableId]: { ...current, pending: current.pending + 1, failed: current.pending === 0 ? false : current.failed } };
        });
    }

    function finishCardSave(stableId: string, outcome: 'saved' | 'discarded') {
        setCardSaveActivity((activities) => {
            const current = activities[stableId] || { pending: 1, failed: false, outcome: 'idle' };
            return { ...activities, [stableId]: { ...current, pending: Math.max(0, current.pending - 1), outcome } };
        });
    }

    function failCardSave(stableId: string) {
        setCardSaveActivity((activities) => {
            const current = activities[stableId] || { pending: 1, failed: false, outcome: 'idle' };
            return { ...activities, [stableId]: { ...current, pending: Math.max(0, current.pending - 1), failed: true } };
        });
    }

    const handlePublish = async (change: StagedChange) => {
        if (lifecycleStagePendingRef.current.size > 0) return;
        setPublicationExerciseId(null);
        setPublicationState('publishing');
        setPublicationError('');
        try {
            const response = await fetch('/api/library-publish', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(change),
            });
            if (response.ok) {
                const url = new URL(window.location.href);
                url.searchParams.set('published', '1');
                window.location.assign(url);
                return;
            }
            const payload = await response.json().catch(() => ({})) as { error?: string; status?: string; publicationId?: string };
            const remoteSucceeded = response.status === 502 && payload.status === 'published-refresh-needed';
            setPublicationError(remoteSucceeded ? (payload.publicationId ? `Published remotely; recover the local Library to continue (publication ${payload.publicationId}).` : payload.error || 'Publication needs recovery before trying again.') : payload.error || (response.status === 409 ? 'The production Library changed; review this conflict.' : 'The server did not provide an error message.'));
            setReviewOpen(true);
            setPublicationState(remoteSucceeded ? 'published-refresh-needed' : response.status === 409 ? 'conflict' : 'failed');
        } catch (error) {
            console.error(error);
            setPublicationError(error instanceof Error ? error.message : 'Library publication request failed.');
            setReviewOpen(true);
            setPublicationState('failed');
        }
    };

    const selectedPublication = publicationDependencyClosure(stagedChanges, stagedChanges.filter((change) => selectedPublicationKeys.has(publicationOperationKey(change))));
    const conflictKeys = new Set(stagedChanges.filter((change) => change.baselineVersion !== baselineVersion).map(publicationOperationKey));
    const libraryErrorKeys = new Set(stagedChanges.filter((change) => {
        if (change.field !== 'lifecycle' || change.proposedValue !== 'true') return false;
        const exercise = allExercises.find((candidate) => candidate.stableId === change.stableId);
        return !exercise || !isLibraryReady({ ...toQualityExercise(exercise), isActive: true }, allExercises.filter((candidate) => candidate.stableId !== change.stableId).map(toQualityExercise), resolutions);
    }).map(publicationOperationKey));
    const selectedIsBlocked = selectedPublication.operations.some((change) => conflictKeys.has(publicationOperationKey(change)) || libraryErrorKeys.has(publicationOperationKey(change)));
    const groupedStagedChanges = groupReviewChanges(stagedChanges);

    const handlePublishBatch = async () => {
        if (lifecycleStagePendingRef.current.size > 0) return;
        setPublicationExerciseId(null);
        if (selectedPublication.operations.length === 0) return;
        setPublicationState('publishing');
        setPublicationError('');
        try {
            const response = await fetch('/api/library-publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: selectedPublication.operations }) });
            if (response.ok) {
                const url = new URL(window.location.href);
                url.searchParams.set('published', '1');
                window.location.assign(url);
                return;
            }
            const payload = await response.json().catch(() => ({})) as { error?: string; status?: string; publicationId?: string };
            const remoteSucceeded = response.status === 502 && payload.status === 'published-refresh-needed';
            setPublicationError(remoteSucceeded ? (payload.publicationId ? `Published remotely; recover the local Library to continue (publication ${payload.publicationId}).` : payload.error || 'Publication needs recovery before trying again.') : payload.error || (response.status === 409 ? 'The production Library changed; review this conflict.' : 'The server did not provide an error message.'));
            setReviewOpen(true);
            setPublicationState(remoteSucceeded ? 'published-refresh-needed' : response.status === 409 ? 'conflict' : 'failed');
        } catch (error) {
            console.error(error);
            setPublicationError(error instanceof Error ? error.message : 'Library publication request failed.');
            setReviewOpen(true);
            setPublicationState('failed');
        }
    };

    const handlePublishExercise = async (stableId: string) => {
        if (directPublishLockRef.current || lifecycleStagePendingRef.current.size > 0 || publicationState === 'published-refresh-needed') return;
        directPublishLockRef.current = true;
        setPublicationExerciseId(stableId);
        setPublicationError('');
        const queuedFieldSaves = [...fieldSaveQueuesRef.current.entries()].filter(([key]) => key.startsWith(`${stableId}:`)).map(([, save]) => save);
        await Promise.allSettled(queuedFieldSaves);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const activity = cardSaveActivityRef.current[stableId];
        if (activity?.pending || activity?.failed) {
            setPublicationError(activity.failed ? 'Fix the failed local save before publishing.' : 'Wait for local saves to finish before publishing.');
            setPublicationState('failed');
            directPublishLockRef.current = false;
            return;
        }
        const exercise = detailsByIdRef.current[stableId];
        if (!exercise) {
            directPublishLockRef.current = false;
            return;
        }
        setPublicationState('publishing');
        try {
            let selected = stagedChangesRef.current.filter((change) => change.stableId === stableId);
            if (exercise.isDraft) {
                const addition = await stageDraftAddition(exercise, false);
                if (!addition) throw new Error('The draft is not ready to publish.');
                selected = [addition];
            }
            const publication = publicationDependencyClosure(stagedChangesRef.current, selected);
            if (publication.operations.length === 0) throw new Error('There are no saved changes to publish.');
            const response = await fetch('/api/library-publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: publication.operations }) });
            if (response.ok) {
                const url = new URL(window.location.href);
                url.searchParams.set('published', '1');
                window.location.assign(url);
                return;
            }
            const payload = await response.json().catch(() => ({})) as { error?: string; status?: string; publicationId?: string };
            const remoteSucceeded = response.status === 502 && payload.status === 'published-refresh-needed';
            setPublicationError(remoteSucceeded ? (payload.publicationId ? `Published remotely; recover the local Library to continue (publication ${payload.publicationId}).` : payload.error || 'Publication needs recovery before trying again.') : payload.error || (response.status === 409 ? 'The production Library changed; review this conflict.' : 'The server did not provide an error message.'));
            setPublicationState(remoteSucceeded ? 'published-refresh-needed' : response.status === 409 ? 'conflict' : 'failed');
        } catch (error) {
            console.error(error);
            setPublicationError(error instanceof Error ? error.message : 'Library publication request failed.');
            setPublicationState('failed');
        } finally {
            directPublishLockRef.current = false;
        }
    };

    const discardStagedChange = async (change: StagedChange) => {
        const response = await fetch('/api/library-changes', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId: change.stableId, field: change.field }) });
        if (response.ok) window.location.reload();
    };

    const keepLocalConflictValue = async (change: StagedChange) => {
        const response = await fetch('/api/library-changes', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId: change.stableId, field: change.field, action: 'keep-local' }) });
        if (response.ok) window.location.reload();
    };

    return (
        <div className="library-workspace container mx-auto p-6">
            <div className="library-toolbar mb-8 flex flex-col gap-4 xl:flex-row xl:items-start">
                <div className="flex shrink-0 items-baseline gap-3">
                    <h1 className="text-3xl font-extrabold tracking-tight text-coach-ink">Exercise Library</h1>
                    <p aria-live="polite" className="text-sm font-semibold text-coach-accent">{changeCount} staged changes</p>
                </div>
                <div aria-label="Exercise Library controls" className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
                    <button type="button" onClick={handleAddDraft} className="flex items-center gap-2 rounded-lg bg-coach-accent px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-coach-accent-hover">
                        <Plus size={16} /> Add Exercise
                    </button>
                    <label className="sr-only" htmlFor="exercise-search">Search exercises</label>
                    <input 
                        id="exercise-search"
                        type="text" 
                        placeholder="Search exercises..." 
                        className="coach-search w-full rounded-lg border border-coach-border px-4 py-2 md:w-64"
                        value={searchTerm}
                        onChange={(e) => changeBrowseState(() => setSearchTerm(e.target.value))}
                    />
                    <label className="sr-only" htmlFor="exercise-sort">Sort exercises</label>
                    <select
                        id="exercise-sort"
                        className="rounded-lg border border-coach-border bg-coach-card px-4 py-2 text-coach-ink"
                        value={sortOrder}
                        onChange={(e) => changeBrowseState(() => setSortOrder(e.target.value as 'name-asc' | 'name-desc'))}
                    >
                        <option value="name-asc">Name A–Z</option>
                        <option value="name-desc">Name Z–A</option>
                    </select>
                    <div role="group" aria-label="Library layout" className="flex rounded-lg border border-coach-border bg-coach-card p-1">
                        <button type="button" aria-pressed={layout === 'gallery'} onClick={() => setLayout('gallery')} className={`rounded px-3 py-1 text-sm font-bold transition-colors ${layout === 'gallery' ? 'bg-coach-accent-soft text-coach-accent' : 'text-coach-muted hover:text-coach-ink'}`}>Gallery</button>
                        <button type="button" aria-pressed={layout === 'list'} onClick={() => setLayout('list')} className={`rounded px-3 py-1 text-sm font-bold transition-colors ${layout === 'list' ? 'bg-coach-accent-soft text-coach-accent' : 'text-coach-muted hover:text-coach-ink'}`}>List</button>
                    </div>
                    <details className="w-full rounded-lg border border-gray-200 bg-white px-4 py-2 xl:w-auto">
                        <summary className="cursor-pointer text-sm font-bold text-gray-700">Filters &amp; maintenance</summary>
                        <div className="mt-3 flex flex-wrap items-center gap-3">
                            <button ref={vocabularyTriggerRef} type="button" onClick={() => setShowVocabulary(true)} className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-bold text-gray-700">Manage Vocabulary</button>
                            <button type="button" onClick={() => changeBrowseState(() => setView(view === 'attention' ? 'all' : 'attention'))} className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2 text-sm font-bold text-amber-900">{view === 'attention' ? 'Showing Needs Attention' : 'Showing All Exercises'}</button>
                            <label className="sr-only" htmlFor="exercise-issue">Filter by Library Issue</label>
                            <select id="exercise-issue" aria-label="Filter by Library Issue" value={issueFilter} onChange={(event) => changeBrowseState(() => setIssueFilter(event.target.value as LibraryBrowseIssue | 'all'))} className="rounded-lg border bg-white px-3 py-2 text-sm"><option value="all">All issue classes</option>{Object.entries(libraryIssueDefinitions).map(([id, label]) => <option key={id} value={id}>{label}</option>)}<option value="unresolved-prescription">Unresolved Prescription</option></select>
                            <label className="sr-only" htmlFor="exercise-lifecycle">Filter by lifecycle</label>
                            <select id="exercise-lifecycle" aria-label="Filter by lifecycle" value={lifecycleFilter} onChange={(event) => changeBrowseState(() => setLifecycleFilter(event.target.value as 'all' | 'active' | 'archived'))} className="rounded-lg border bg-white px-3 py-2 text-sm"><option value="all">All lifecycle states</option><option value="active">Active</option><option value="archived">Archived</option></select>
                            <label className="flex items-center gap-2 rounded-lg border bg-white px-3 py-2 text-sm font-bold"><input type="checkbox" checked={refilmingOnly} disabled={workStateLoad !== 'ready'} onChange={(event) => changeBrowseState(() => setRefilmingOnly(event.target.checked))} /> Refilming queue</label>
                            {workStateLoad === 'failed' && <span role="alert" className="text-xs font-bold text-red-700">Unable to load refilming queue. <button type="button" className="underline" onClick={() => void loadWorkStates()}>Retry</button></span>}
                            <label className="sr-only" htmlFor="exercise-tag">Filter by tag</label>
                            <select id="exercise-tag" aria-label="Filter by tag" value={selectedTag} onChange={(event) => changeBrowseState(() => setSelectedTag(event.target.value))} className="rounded-lg border bg-white px-3 py-2 text-sm"><option value="">All Tags</option>{tags.map((tag) => <option key={tag} value={tag}>{tag}</option>)}</select>
                            <label className="sr-only" htmlFor="exercise-modality">Filter by modality</label>
                            <select id="exercise-modality" className="rounded-lg border bg-white px-3 py-2 text-sm" value={selectedModality} onChange={(event) => changeBrowseState(() => setSelectedModality(event.target.value))}>{modalities.map((modality) => <option key={modality} value={modality!}>{modality}</option>)}</select>
                            <label className="sr-only" htmlFor="exercise-guide">Filter by guide</label>
                            <select id="exercise-guide" aria-label="Filter by guide" className="rounded-lg border bg-white px-3 py-2 text-sm" value={selectedGuide} onChange={(event) => changeBrowseState(() => setSelectedGuide(event.target.value))}><option value="all">All Guides</option>{guideLinkOptions().map((guide) => <option key={guide.slug} value={guide.slug}>{guide.title}</option>)}<option value="none">No Guide</option></select>
                            {selectedTag && <button type="button" onClick={() => changeBrowseState(() => setSelectedTag(''))} className="flex items-center gap-1.5 rounded-lg border border-coach-border bg-coach-accent-soft px-3 py-2 text-sm font-bold text-coach-accent transition-colors hover:bg-coach-accent hover:text-white"><Tag size={14} />{selectedTag}<X size={12} /></button>}
                            <label className="sr-only" htmlFor="exercise-usage">Filter by usage</label>
                            <select id="exercise-usage" aria-label="Filter by usage" value={usageFilter} onChange={(event) => changeBrowseState(() => setUsageFilter(event.target.value as 'all' | 'used' | 'unused'))} className="rounded-lg border bg-white px-3 py-2 text-sm"><option value="all">All usage</option><option value="used">Used</option><option value="unused">Unused</option></select>
                        </div>
                    </details>
                </div>
            </div>

            {publicationMessage && <p role="status" className="mb-4 rounded-lg bg-green-50 px-4 py-3 font-semibold text-green-800">Published change</p>}
            {publicationState === 'conflict' && <p role="alert" className="mb-4 rounded-lg bg-amber-50 px-4 py-3 font-semibold text-amber-800">Publication Conflict: {publicationError}</p>}
            {publicationState === 'published-refresh-needed' && (!publicationExerciseId || publicationExerciseId !== editorExerciseId) && <p role="alert" className="mb-4 rounded-lg bg-amber-50 px-4 py-3 font-semibold text-amber-800">{publicationError}</p>}
            {publicationState === 'published-refresh-needed' && <div className="mb-4 flex items-center gap-3"><button type="button" disabled={recoveringPublication} onClick={() => void recoverPublication()} className="rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-50">{recoveringPublication ? 'Recovering…' : 'Recover Library'}</button><a href="/publications" className="text-sm font-semibold text-coach-accent underline hover:text-coach-accent-hover">Publication history</a></div>}
            {publicationState === 'failed' && <p role="alert" className="mb-4 rounded-lg bg-red-50 px-4 py-3 font-semibold text-red-800">Publication failed: {publicationError}</p>}
            {toolRecoveryMessage && <p role="status" className="mb-4 rounded-lg bg-slate-100 px-4 py-3 text-sm font-semibold text-slate-700">{toolRecoveryMessage}</p>}
            {resolutions.some((resolution) => resolution.resolutionType === 'not-duplicates') && <details className="mb-4 rounded-xl border bg-white p-4"><summary className="cursor-pointer font-extrabold">Maintenance</summary><section aria-label="Not-duplicates resolutions" className="mt-3"><h2 className="font-extrabold">Not-duplicates resolutions</h2><div className="mt-2 space-y-2">{resolutions.filter((resolution) => resolution.resolutionType === 'not-duplicates').map((resolution) => { try { const details = JSON.parse(resolution.detailsJson) as { otherStableId: string }; const subject = allExercises.find((exercise) => exercise.stableId === resolution.subjectStableId)?.name || resolution.subjectStableId; const other = allExercises.find((exercise) => exercise.stableId === details.otherStableId)?.name || details.otherStableId; return <article key={resolution.id} className="flex items-center justify-between rounded border p-3 text-sm"><span>{subject} ↔ {other}</span><button type="button" onClick={() => void stageResolutionReversal(resolution)} className="font-bold text-red-700">Reverse resolution</button></article>; } catch { return null; } })}</div></section></details>}
            {selectedExerciseIds.size > 0 && <section inert={publicationState === 'publishing'} aria-label="Bulk Exercise actions" className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-coach-border bg-coach-accent-soft p-4">
                <p className="font-bold text-coach-ink">{selectedExerciseIds.size} Exercises selected</p>
                <label className="sr-only" htmlFor="bulk-tag">Bulk Tag</label>
                <select id="bulk-tag" aria-label="Bulk Tag" value={bulkTagId} onChange={(event) => setBulkTagId(event.target.value)} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink"><option value="">Choose Tag</option>{vocabulary.filter((term) => term.type === 'tag' && term.governanceStatus !== 'archived' && term.governanceStatus !== 'merged').map((term) => <option key={term.stableId} value={term.stableId}>{term.name}</option>)}</select>
                <button type="button" disabled={!bulkTagId} onClick={() => void stageBulkTerm('tag', bulkTagId, 'add')} className="rounded bg-coach-accent px-3 py-2 text-sm font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-40">Add Tag</button>
                <button type="button" disabled={!bulkTagId} onClick={() => void stageBulkTerm('tag', bulkTagId, 'remove')} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-bold text-coach-ink disabled:opacity-40">Remove Tag</button>
                <label className="sr-only" htmlFor="bulk-modality">Bulk Modality</label>
                <select id="bulk-modality" aria-label="Bulk Modality" value={bulkModalityId} onChange={(event) => setBulkModalityId(event.target.value)} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink"><option value="">Choose Modality</option>{vocabulary.filter((term) => term.type === 'modality' && term.governanceStatus !== 'archived' && term.governanceStatus !== 'merged').map((term) => <option key={term.stableId} value={term.stableId}>{term.name}</option>)}</select>
                <button type="button" disabled={!bulkModalityId} onClick={() => void stageBulkTerm('modality', bulkModalityId, 'add')} className="rounded bg-coach-accent px-3 py-2 text-sm font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-40">Add Modality</button>
                <button type="button" disabled={!bulkModalityId} onClick={() => void stageBulkTerm('modality', bulkModalityId, 'remove')} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-bold text-coach-ink disabled:opacity-40">Remove Modality</button>
                <label className="sr-only" htmlFor="bulk-guide">Bulk Guide</label>
                <select id="bulk-guide" aria-label="Bulk Guide" value={bulkGuideSlug} onChange={(event) => setBulkGuideSlug(event.target.value)} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink"><option value="">Choose Guide</option>{guideLinkOptions().map((guide) => <option key={guide.slug} value={guide.slug}>{guide.title}</option>)}</select>
                <button type="button" disabled={!bulkGuideSlug} onClick={() => void stageBulkGuide(bulkGuideSlug, 'add')} className="rounded bg-coach-accent px-3 py-2 text-sm font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-40">Add Guide</button>
                <button type="button" disabled={!bulkGuideSlug} onClick={() => void stageBulkGuide(bulkGuideSlug, 'remove')} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-bold text-coach-ink disabled:opacity-40">Remove Guide</button>
                <button type="button" onClick={() => void stageLifecycle(allExercises.filter((exercise) => selectedExerciseIds.has(exercise.stableId)), false)} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-bold text-coach-ink">Archive</button>
                <button type="button" onClick={() => void stageLifecycle(allExercises.filter((exercise) => selectedExerciseIds.has(exercise.stableId)), true)} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-bold text-coach-ink">Restore</button>
                <button type="button" onClick={() => void cleanMalformedBlanks()} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-bold text-coach-ink">Clean malformed blanks</button>
                <button type="button" onClick={() => setSelectedExerciseIds(new Set())} className="text-sm font-bold text-coach-accent hover:text-coach-accent-hover">Clear selection</button>
            </section>}
            {shouldShowUnresolvedPrescriptions && (UnresolvedPrescriptionManagerComponent ? <UnresolvedPrescriptionManagerComponent items={unresolvedPrescriptions} exercises={allExercises} vocabulary={vocabulary} baselineVersion={baselineVersion} onStaged={(change: PrescriptionResolutionChange) => setStagedChanges((previous) => { const next = [...previous.filter((item) => !(item.stableId === change.stableId && item.field === change.field)), change]; setChangeCount(next.length); return next; })} /> : unresolvedPrescriptionModuleError ? <section aria-label="Unresolved Prescriptions" role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 p-4 text-red-800">{unresolvedPrescriptionModuleError} <button type="button" disabled={reloadingTools} className="font-bold underline disabled:opacity-50" onClick={() => void reloadLibraryForToolRecovery()}>Reload Library</button></section> : <section aria-label="Unresolved Prescriptions" role="status" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-950">Loading unresolved prescriptions…</section>)}
            {stagedChanges.length > 0 && (
                <details open={reviewOpen} onToggle={(event) => setReviewOpen(event.currentTarget.open)} className="mb-6 rounded-2xl border border-coach-border bg-coach-accent-soft p-5">
                    <summary className="cursor-pointer text-lg font-extrabold text-coach-ink">Review &amp; Publish ({stagedChanges.length})</summary>
                    <section aria-label="Review staged changes">
                    <button type="button" onClick={() => void handlePublishBatch()} disabled={publicationState === 'publishing' || publicationState === 'published-refresh-needed' || lifecycleStagePending.size > 0 || selectedPublication.operations.length === 0 || selectedIsBlocked} className="mt-3 rounded-lg bg-coach-accent px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-60">{publicationState === 'publishing' ? 'Publishing…' : `Publish selected ${selectedPublication.operations.length} changes atomically`}</button>
                    <div className="mt-4 space-y-3">
                        {groupedStagedChanges.map((group) => <section key={group.label} aria-label={`${group.label} staged changes`} className="space-y-3"><h3 className="font-extrabold text-coach-ink">{group.label}</h3>{group.changes.map((change) => {
                            const subjectName = reviewSubjectName(change, allExercises);
                            return (
                            <article key={`${change.stableId}:${change.field}`} aria-label={`${reviewTitle(change)} for ${subjectName}`} className="rounded-xl border border-coach-border bg-coach-card p-4">
                                <label className="flex items-center gap-2 text-sm font-semibold"><input type="checkbox" aria-label="Include in Publication Batch" checked={selectedPublicationKeys.has(publicationOperationKey(change)) || selectedPublication.automaticallyIncluded.has(publicationOperationKey(change))} disabled={conflictKeys.has(publicationOperationKey(change)) || libraryErrorKeys.has(publicationOperationKey(change)) || selectedPublication.automaticallyIncluded.has(publicationOperationKey(change))} onChange={(event) => setSelectedPublicationKeys((previous) => { const next = new Set(previous); const key = publicationOperationKey(change); if (event.target.checked) next.add(key); else next.delete(key); return next; })} /> Include in Publication Batch</label>
                                {conflictKeys.has(publicationOperationKey(change)) && <p className="mt-1 text-xs font-bold text-amber-700">Publication Conflict</p>}
                                {libraryErrorKeys.has(publicationOperationKey(change)) && <p className="mt-1 text-xs font-bold text-red-700">Library Error · Exercise must be Library-Ready before restore</p>}
                                {selectedPublication.automaticallyIncluded.has(publicationOperationKey(change)) && <p className="mt-1 text-xs font-bold text-coach-accent">Automatically included dependency</p>}
                                <p className="font-bold text-coach-ink">{reviewTitle(change)}</p>
                                <p className="text-sm font-semibold text-coach-muted">{subjectName}</p>
                                <dl className="mt-2 grid gap-2 text-sm sm:grid-cols-2">
                                    <div><dt className="font-semibold text-coach-muted">Library Baseline</dt><dd>{change.field === 'guides' ? describeGuideLinks(change.baselineValue) : change.baselineValue || 'No Primary Demo'}</dd></div>
                                    <div><dt className="font-semibold text-coach-muted">Proposed value</dt><dd>{reviewValue(change, allExercises)}</dd></div>
                                </dl>
                                <button
                                    onClick={() => handlePublish(change)}
                                    disabled={publicationState === 'publishing' || publicationState === 'published-refresh-needed' || lifecycleStagePending.size > 0 || conflictKeys.has(publicationOperationKey(change)) || libraryErrorKeys.has(publicationOperationKey(change))}
                                    className="mt-4 rounded-lg bg-coach-accent px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:cursor-wait disabled:opacity-60"
                                >
                                    {publicationState === 'publishing' ? 'Publishing…' : 'Publish staged change'}
                                </button>
                                {conflictKeys.has(publicationOperationKey(change)) && <button type="button" onClick={() => void keepLocalConflictValue(change)} className="ml-2 mt-4 rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-bold text-amber-800">Keep local value</button>}
                                <button type="button" onClick={() => void discardStagedChange(change)} className="ml-2 mt-4 rounded-lg border border-red-200 bg-white px-4 py-2 text-sm font-bold text-red-700">Discard staged change</button>
                            </article>
                        )})}</section>)}
                    </div>
                    </section>
                </details>
            )}

            <div className="mb-4 flex items-center justify-between text-sm text-gray-600">
                <p>{filteredExercises.length === 0 ? 'No exercises' : `${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, filteredExercises.length)} of ${filteredExercises.length} exercises`}</p>
                <p>Page {page} of {totalPages}</p>
            </div>

            <div className="library-browser-editor">
                <section aria-label="Exercise browser" className="library-results">
                    <div className={layout === 'gallery' ? 'library-grid' : 'library-list'}>
                    {browserExercises.map((ex) => {
                        const lifecycleChange = stagedChanges.find((change) => change.stableId === ex.stableId && change.field === 'lifecycle');
                        return (
                        <ExerciseLibraryTile
                            key={ex.stableId}
                            exercise={ex}
                            selected={editorExerciseId === ex.stableId}
                            bulkSelected={selectedExerciseIds.has(ex.stableId)}
                            onOpen={() => openEditor(ex.stableId)}
                            onSelectedChange={(selected) => setSelectedExerciseIds((previous) => { const next = new Set(previous); selected ? next.add(ex.stableId) : next.delete(ex.stableId); return next; })}
                            onPreview={(trigger) => requestPreview(ex.stableId, trigger)}
                            onToggleLifecycle={() => void stageLifecycle([ex], !ex.isActive)}
                            lifecycleChange={lifecycleChange?.proposedValue === lifecycleChange?.baselineValue ? null : lifecycleChange?.proposedValue === 'true' ? 'restore' : lifecycleChange?.proposedValue === 'false' ? 'archive' : null}
                            lifecyclePending={lifecycleStagePending.has(ex.stableId)}
                            lifecycleDisabled={publicationState === 'publishing' || publicationState === 'published-refresh-needed'}
                            lifecycleError={lifecycleStageErrors[ex.stableId]}
                            layout={layout}
                            needsRefilming={workStates[ex.stableId] === 'needs-refilming'}
                        />
                        );
                    })}
                    </div>
                    {browserExercises.length === 0 && <div className="rounded-2xl border border-gray-200 bg-white p-12 text-center italic text-gray-500">No exercises found matching your filters.</div>}
                </section>

                <aside ref={editorRef} tabIndex={-1} aria-label="Selected exercise editor" className={`library-editor ${editorExercise ? '' : 'library-editor-empty'}`}>
                {editorExercise && exerciseQuality ? (() => {
                    const ex = editorExercise;
                    const saveActivity = cardSaveActivity[ex.stableId] || { pending: 0, failed: false, outcome: 'idle' };
                    const saveState = saveActivity.failed ? 'failed' : saveActivity.pending > 0 ? 'saving' : saveActivity.outcome;
                    const stagedName = stagedChanges.some((change) => change.stableId === ex.stableId && change.field === 'canonicalName');
                    const stagedDemo = stagedChanges.some((change) => change.stableId === ex.stableId && (change.field === 'primaryDemo' || change.field === 'exerciseMedia'));
                    const stagedAnatomyDemo = stagedChanges.some((change) => change.stableId === ex.stableId && change.field === 'anatomyDemo');
                    const stagedTags = stagedChanges.some((change) => change.stableId === ex.stableId && change.field === 'tags');
                    const stagedModalities = stagedChanges.some((change) => change.stableId === ex.stableId && change.field === 'modalities');
                    const stagedGuides = stagedChanges.some((change) => change.stableId === ex.stableId && change.field === 'guides');
                    const hasExerciseChanges = stagedChanges.some((change) => change.stableId === ex.stableId);
                    const directPublication = publicationDependencyClosure(stagedChanges, stagedChanges.filter((change) => change.stableId === ex.stableId));
                    const directPublicationBlocked = directPublication.operations.some((change) => conflictKeys.has(publicationOperationKey(change)) || libraryErrorKeys.has(publicationOperationKey(change)));
                    return (
                        <>
                        <div className="library-editor-heading flex items-center justify-between"><h2>Edit exercise</h2><button type="button" onClick={closeEditor} className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label="Close exercise editor"><X size={18} /></button></div>
                        {!ExerciseLibraryCardComponent && !editorModuleError && <p role="status">Loading exercise editor…</p>}
                        {editorModuleError && <p role="alert">{editorModuleError} <button type="button" disabled={reloadingTools} className="font-bold underline disabled:opacity-50" onClick={() => void reloadLibraryForToolRecovery()}>Reload Library</button></p>}
                        {ExerciseLibraryCardComponent && <ExerciseLibraryCardComponent
                            key={ex.stableId}
                            exercise={ex}
                            saveState={saveState}
                            stagedName={stagedName}
                            stagedDemo={stagedDemo}
                            stagedAnatomyDemo={stagedAnatomyDemo}
                            stagedTags={stagedTags}
                            stagedModalities={stagedModalities}
                            stagedGuides={stagedGuides}
                            onPreview={(trigger) => { previewTriggerRef.current = trigger; previewRequestRef.current += 1; setPreviewExercise(ex); }}
                            onFieldBlur={(field, value) => handleFieldBlur(ex, field, value)}
                            onFieldKeyDown={(event, field) => handleFieldKeyDown(event, ex, field)}
                            onDiscardField={(field) => handleDiscard(ex, field)}
                            onDiscardMedia={() => { const change = stagedChanges.find((item) => item.stableId === ex.stableId && item.field === 'exerciseMedia'); if (change) void discardStagedChange(change); }}
                            onStageMedia={(composition) => stageExerciseMedia(ex, composition)}
                            onDiscardAnatomyDemo={() => { const change = stagedChanges.find((item) => item.stableId === ex.stableId && item.field === 'anatomyDemo'); if (change) void discardStagedChange(change); }}
                            onStageAnatomyDemo={(nextAnatomy) => stageAnatomyDemo(ex, nextAnatomy)}
                            onDiscardDraft={() => handleDiscardDraft(ex)}
                            onStageDraft={() => void stageDraftForReview(ex)}
                            onPublish={() => void handlePublishExercise(ex.stableId)}
                            publishDisabled={(ex.isDraft ? !exerciseQuality.ready : directPublicationBlocked) || saveState === 'saving' || saveState === 'failed' || lifecycleStagePending.has(ex.stableId) || publicationState === 'publishing' || publicationState === 'published-refresh-needed' || (!ex.isDraft && !hasExerciseChanges)}
                            publishing={publicationState === 'publishing'}
                            hasChanges={hasExerciseChanges}
                            publishError={publicationExerciseId === ex.stableId ? publicationError : ''}
                            vocabulary={vocabulary}
                            onAddTerm={(type, name) => addTerm(ex, type, name)}
                            onRemoveTerm={(type, stableId) => removeTerm(ex, type, stableId)}
                            onCreateTerm={(type, name) => void createTerm(ex, type, name)}
                            onDiscardClassification={(type) => void discardClassification(ex, type)}
                            onToggleGuide={(slug, linked) => void stageGuideLinks(ex, withGuideLink(ex.guides, slug, linked ? 'add' : 'remove'))}
                            onDiscardGuides={() => void discardGuideLinks(ex)}
                            issues={exerciseQuality.issues.map((id) => ({ id, label: libraryIssueDefinitions[id] }))}
                            libraryReady={exerciseQuality.ready}
                            selected={selectedExerciseIds.has(ex.stableId)}
                            onSelectedChange={(selected) => setSelectedExerciseIds((previous) => { const next = new Set(previous); selected ? next.add(ex.stableId) : next.delete(ex.stableId); return next; })}
                            onToggleLifecycle={() => void stageLifecycle([toLibraryBrowseExercise(ex)], !ex.isActive)}
                            onReviewDuplicates={() => openDuplicateReview(ex)}
                            needsRefilming={workStates[ex.stableId] === 'needs-refilming'}
                            onNeedsRefilmingChange={(value) => void setNeedsRefilming(ex.stableId, value)}
                            workStateDisabled={workStateLoad !== 'ready' || workStatePending.has(ex.stableId)}
                            workStateError={workStateErrors[ex.stableId] ? 'Could not save refilming state.' : undefined}
                            onRetryWorkState={() => void setNeedsRefilming(ex.stableId, workStates[ex.stableId] !== 'needs-refilming')}
                            onReloadTools={() => void reloadLibraryForToolRecovery()}
                            onCancelToolRecovery={cancelToolRecovery}
                            toolRecoveryMessage={toolRecoveryMessage}
                            reloadingTools={reloadingTools}
                        />}
                        </>
                    );
                })() : editorBrowseExercise && detailStates[editorBrowseExercise.stableId] === 'loading' ? <p role="status">Loading exercise details…</p> : editorBrowseExercise && detailStates[editorBrowseExercise.stableId] === 'failed' ? <p role="alert">{detailErrors[editorBrowseExercise.stableId] || 'Could not load exercise details.'} {detailErrors[editorBrowseExercise.stableId]?.startsWith('The Library Baseline changed') ? <button type="button" className="font-bold underline" onClick={() => window.location.reload()}>Reload Library</button> : <button type="button" className="font-bold underline" onClick={() => void loadExerciseDetail(editorBrowseExercise.stableId).catch(() => undefined)}>Retry</button>}</p> : <p>Select an exercise to view and edit its details.</p>}
                </aside>
            </div>

            <nav aria-label="Exercise pages" className="mt-8 flex items-center justify-center gap-4">
                <button type="button" aria-label="Previous page" disabled={page === 1} onClick={() => { setCurrentPage(page - 1); window.scrollTo({ top: 0, behavior: 'smooth' }); }} className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-bold text-gray-700 disabled:opacity-40">Previous</button>
                <span className="text-sm font-semibold text-gray-600">Page {page} of {totalPages}</span>
                <button type="button" aria-label="Next page" disabled={page === totalPages} onClick={() => { setCurrentPage(page + 1); window.scrollTo({ top: 0, behavior: 'smooth' }); }} className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-bold text-gray-700 disabled:opacity-40">Next</button>
            </nav>

            {showVocabulary && (VocabularyManagerComponent ? <VocabularyManagerComponent vocabulary={vocabulary} exercises={allExercises} returnFocusTo={vocabularyTriggerRef.current} onClose={closeVocabulary} onDecision={(decision) => void stageVocabularyDecision(decision)} /> : <div tabIndex={-1} role="dialog" aria-modal="true" aria-label="Manage Vocabulary" onKeyDown={(event) => trapFallbackDialogFocus(event, closeVocabulary)} className="fixed inset-0 z-50 flex justify-end bg-black/40"><section className="h-full w-full max-w-2xl overflow-y-auto bg-white p-6 shadow-2xl">{toolRecoveryMessage && <p role="status" className="mb-3 text-sm font-semibold">{toolRecoveryMessage}</p>}{vocabularyModuleError ? <div role="alert"><p>{vocabularyModuleError}</p><div className="mt-4 flex gap-3"><button ref={vocabularyFallbackCloseRef} type="button" aria-label="Close vocabulary manager" className="rounded border border-coach-border px-3 py-2 font-bold" onClick={closeVocabulary}>Close</button><button type="button" disabled={reloadingTools} className="rounded bg-coach-accent px-3 py-2 font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-50" onClick={() => void reloadLibraryForToolRecovery()}>Reload Library</button></div></div> : <div><p role="status">Loading vocabulary management…</p><button ref={vocabularyFallbackCloseRef} type="button" aria-label="Close vocabulary manager" className="mt-4 rounded border border-coach-border px-3 py-2 font-bold" onClick={closeVocabulary}>Close</button></div>}</section></div>)}

            {duplicateReviewExercise && (() => {
                const candidates = rankDuplicateCandidates(toQualityExercise(duplicateReviewExercise), allExercises.filter((exercise) => !exercise.isDraft).map(toQualityExercise), resolutions);
                const candidate = allExercises.find((exercise) => exercise.stableId === duplicateCandidateId);
                const selectedEvidence = candidates.find((item) => item.exercise.stableId === duplicateCandidateId);
                const demosConflict = Boolean(candidate?.default_demo_url && duplicateReviewExercise.default_demo_url && candidate.default_demo_url !== duplicateReviewExercise.default_demo_url);
                return <div role="dialog" aria-modal="true" aria-label={`Review Possible Duplicates for ${duplicateReviewExercise.name}`} className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6">
                    <div className="max-h-[90vh] w-full max-w-2xl overflow-auto rounded-2xl bg-white p-6 shadow-2xl">
                        <div className="flex justify-between"><h2 className="text-xl font-extrabold">Review Possible Duplicates</h2><button type="button" aria-label="Close duplicate review" onClick={closeDuplicateReview}>×</button></div>
                        <label className="mt-4 block text-sm font-bold" htmlFor="duplicate-candidate">Duplicate candidate</label>
                        <select id="duplicate-candidate" aria-label="Duplicate candidate" value={duplicateCandidateId} onChange={(event) => { setDuplicateCandidateId(event.target.value); setMergeDemoSourceId(''); }} className="mt-1 w-full rounded border px-3 py-2"><option value="">Choose candidate</option>{candidates.map((item) => <option key={item.exercise.stableId} value={item.exercise.stableId}>{item.exercise.canonicalName}</option>)}</select>
                        {candidate && selectedEvidence && <div className="mt-4 space-y-4">
                            <div><p className="font-bold">Ranked evidence · score {selectedEvidence.score}</p><ul className="list-disc pl-5 text-sm">{selectedEvidence.evidence.map((item) => <li key={item}>{item}</li>)}</ul></div>
                            <div className="grid gap-3 sm:grid-cols-2"><DuplicateSummary exercise={duplicateReviewExercise} /><DuplicateSummary exercise={candidate} /></div>
                            <section aria-label="Merged metadata outcome" className="rounded border border-coach-border bg-coach-accent-soft p-3 text-sm text-coach-ink"><h3 className="font-extrabold">Merged metadata outcome</h3><p>References: {duplicateReviewExercise.historicalPrescriptionCount + candidate.historicalPrescriptionCount} historical Prescriptions · {duplicateReviewExercise.directAssignmentCount + candidate.directAssignmentCount} direct assignments</p><p>Tags combine: {[...new Set([...duplicateReviewExercise.tagTerms, ...candidate.tagTerms].map((term) => term.name))].join(', ') || 'None'}</p><p>Modalities combine: {[...new Set([...duplicateReviewExercise.modalityTerms, ...candidate.modalityTerms].map((term) => term.name))].join(', ') || 'None'}</p><p>Guides combine: {(mergeSurvivorId === candidate.stableId ? mergedGuideSlugs(candidate.guides, duplicateReviewExercise.guides) : mergedGuideSlugs(duplicateReviewExercise.guides, candidate.guides)).map(guideTitle).join(', ') || 'None'}</p><p>Aliases retain: {[...new Set([...duplicateReviewExercise.aliases, ...candidate.aliases, mergeSurvivorId === candidate.stableId ? duplicateReviewExercise.name : candidate.name])].join(', ')}</p></section>
                            <label className="block text-sm font-bold" htmlFor="merge-survivor">Surviving Exercise</label>
                            <select id="merge-survivor" aria-label="Surviving Exercise" value={mergeSurvivorId} onChange={(event) => setMergeSurvivorId(event.target.value)} className="w-full rounded border border-coach-border px-3 py-2"><option value={duplicateReviewExercise.stableId}>{duplicateReviewExercise.name}</option><option value={candidate.stableId}>{candidate.name}</option></select>
                            <label className="block text-sm font-bold" htmlFor="merge-demo">Primary Demo outcome</label>
                            <select id="merge-demo" aria-label="Primary Demo outcome" value={mergeDemoSourceId} onChange={(event) => setMergeDemoSourceId(event.target.value)} className="w-full rounded border border-coach-border px-3 py-2"><option value="">{demosConflict ? 'Resolve Primary Demo conflict' : 'Choose Primary Demo'}</option>{duplicateReviewExercise.default_demo_url && <option value={duplicateReviewExercise.stableId}>Keep {duplicateReviewExercise.name} demo</option>}{candidate.default_demo_url && <option value={candidate.stableId}>Keep {candidate.name} demo</option>}</select>
                            <div className="flex gap-3"><button type="button" onClick={() => void stageDuplicateDecision('not-duplicates')} className="rounded border border-coach-border px-4 py-2 font-bold">Record not duplicates</button><button type="button" disabled={!mergeSurvivorId || (demosConflict && !mergeDemoSourceId)} onClick={() => void stageDuplicateDecision('merge')} className="rounded bg-coach-accent px-4 py-2 font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-40">Stage merge</button></div>
                        </div>}
                    </div>
                </div>;
            })()}

            {previewExercise && (previewExercise.media.length > 0 || previewExercise.default_demo_url || previewExercise.anatomyDemo?.motionId) && (
                <div ref={previewDialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={`Preview ${previewExercise.name}`} className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 outline-none">
                    <div className="w-full max-w-4xl rounded-2xl bg-coach-card p-4 shadow-2xl">
                        <div className="mb-3 flex items-center justify-between text-coach-ink">
                            <h2 className="font-bold">{previewExercise.name}</h2>
                            <button type="button" aria-label="Close preview" onClick={closePreview} className="rounded-lg p-2 hover:bg-white/10"><X size={20} /></button>
                        </div>
                        <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-xl bg-black">
                            {!CoachMediaPreviewComponent && !previewModuleError && <p role="status" className="p-5 text-sm font-semibold text-white">Loading media preview…</p>}
                            {previewModuleError && <div role="alert" className="p-5 text-center text-white"><p>{previewModuleError}</p>{toolRecoveryMessage && <p role="status" className="mt-3 text-sm">{toolRecoveryMessage}</p>}<button type="button" disabled={reloadingTools} onClick={() => void reloadLibraryForToolRecovery()} className="mt-3 rounded border border-white px-3 py-1 text-sm font-semibold disabled:opacity-50">Reload Library</button></div>}
                            {CoachMediaPreviewComponent && <CoachMediaPreviewComponent exerciseName={previewExercise.name} media={previewExercise.media} anatomyDemo={previewExercise.anatomyDemo} mediaAssetSpokenInstruction={mediaAssetSpokenInstruction} fallbackUrl={previewExercise.default_demo_url} />}
                        </div>
                    </div>
                </div>
            )}

        </div>
    );
}

function setQueryParam(url: URL, key: string, value: string) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
}

function trapFallbackDialogFocus(event: React.KeyboardEvent<HTMLDivElement>, onClose: () => void) {
    if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) {
        event.preventDefault();
        event.currentTarget.focus();
    } else if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
    }
}

function toQualityExercise(exercise: Exercise | BrowseExercise): QualityExercise {
    const primaryDemo = 'primaryDemo' in exercise
        ? exercise.primaryDemo
        : exercise.default_demo_url ? legacyExerciseMediaSnapshot(`exercise-media:working:${exercise.stableId}`, exercise.default_demo_url) : null;
    if (primaryDemo && !('primaryDemo' in exercise)) {
        primaryDemo.mediaAssetStableId = exercise.primaryDemoMediaAssetStableId;
        primaryDemo.thumbnail = exercise.primaryDemoThumbnailTimeSeconds === null
            ? null
            : { mediaAssetStableId: null, timeSeconds: exercise.primaryDemoThumbnailTimeSeconds };
    }
    return {
        stableId: exercise.stableId,
        canonicalName: exercise.name,
        isActive: exercise.isActive,
        primaryDemo,
        anatomyDemo: exercise.anatomyDemo ?? null,
        tags: exercise.tagTerms,
        modalities: exercise.modalityTerms,
        aliases: exercise.aliases,
        historicalPrescriptionCount: exercise.historicalPrescriptionCount,
        directAssignmentCount: exercise.directAssignmentCount,
        malformedLegacyFields: exercise.malformedLegacyFields,
    };
}

function normalizeCanonicalName(value: string) {
  return value.trim().replace(/\s+/g, ' ');
}

function groupReviewChanges(changes: StagedChange[]) {
    const labels: Array<{ label: string; matches: (change: StagedChange) => boolean }> = [
        { label: 'Additions', matches: (change) => change.field === 'newExercise' },
        { label: 'Edits', matches: (change) => ['canonicalName', 'primaryDemo', 'exerciseMedia', 'anatomyDemo', 'tags', 'modalities', 'guides'].includes(change.field) },
        { label: 'Archives & Restores', matches: (change) => change.field === 'lifecycle' },
        { label: 'Vocabulary', matches: (change) => change.field === 'vocabulary' },
        { label: 'Merges', matches: (change) => change.field === 'exerciseMerge' },
        { label: 'Library Resolutions', matches: (change) => change.field === 'resolution' || change.field === 'prescriptionResolution' },
    ];
    return labels.map((group) => ({ label: group.label, changes: changes.filter(group.matches) })).filter((group) => group.changes.length > 0);
}

function DuplicateSummary({ exercise }: { exercise: Exercise | BrowseExercise }) {
    return <article className="rounded border p-3 text-sm"><h3 className="font-extrabold">{exercise.name}</h3><p>{exercise.historicalPrescriptionCount} historical Prescription{exercise.historicalPrescriptionCount === 1 ? '' : 's'}</p><p>{exercise.directAssignmentCount} direct assignment{exercise.directAssignmentCount === 1 ? '' : 's'}</p><p>Tags: {exercise.tagTerms.map((term) => term.name).join(', ') || 'None'}</p><p>Modalities: {exercise.modalityTerms.map((term) => term.name).join(', ') || 'None'}</p><p>Guides: {exercise.guides.map(guideTitle).join(', ') || 'None'}</p><p>Aliases: {exercise.aliases.join(', ') || 'None'}</p><p>Primary Demo: {exercise.default_demo_url || 'None'}</p></article>;
}

function reviewValue(change: StagedChange, exercises: BrowseExercise[]) {
    if (change.field === 'newExercise' && change.proposedValue) {
        try { return (JSON.parse(change.proposedValue) as { canonicalName: string }).canonicalName; } catch { return change.proposedValue; }
    }
    if (change.field === 'guides') return describeGuideLinks(change.proposedValue);
    if (change.field === 'anatomyDemo') {
        if (!change.proposedValue) return 'Removed 3D Anatomy';
        try { return (JSON.parse(change.proposedValue) as { motionId?: string }).motionId || '3D Anatomy'; } catch { return change.proposedValue; }
    }
    if (change.field === 'primaryDemo' && change.proposedMediaAssetStableId) return exercises.find((exercise) => exercise.stableId === change.stableId)?.default_demo_url || change.proposedMediaAssetStableId;
    if (change.field !== 'exerciseMerge' || !change.proposedValue) return change.proposedValue || 'No Primary Demo';
    try {
        const value = JSON.parse(change.proposedValue) as { survivorStableId: string; losingStableId: string };
        const survivor = exercises.find((exercise) => exercise.stableId === value.survivorStableId)?.name || value.survivorStableId;
        const losing = exercises.find((exercise) => exercise.stableId === value.losingStableId)?.name || value.losingStableId;
        return `${losing} → ${survivor}`;
    } catch { return change.proposedValue; }
}

function reviewSubjectName(change: StagedChange, exercises: BrowseExercise[]) {
    if (change.field === 'newExercise' && change.proposedValue) {
        try { return (JSON.parse(change.proposedValue) as { canonicalName: string }).canonicalName; } catch { /* use stable identity */ }
    }
    return exercises.find((exercise) => exercise.stableId === change.stableId)?.name || change.stableId;
}

function reviewTitle(change: StagedChange) {
    if (change.field === 'resolution' && change.proposedValue) {
        try { return (JSON.parse(change.proposedValue) as { action?: string }).action === 'reverse' ? 'Reverse not duplicates' : 'Not duplicates'; } catch { return 'Not duplicates'; }
    }
    if (change.field === 'prescriptionResolution' && change.proposedValue) {
        try { const action = (JSON.parse(change.proposedValue) as { action?: string }).action; return action === 'alias' ? 'Prescription Alias' : action === 'create-exercise' ? 'Create Exercise from Prescription' : 'Historical-only Prescription'; } catch { return 'Prescription Resolution'; }
    }
    if (change.field === 'resolution') return 'Not duplicates';
    if (change.field === 'prescriptionResolution') return 'Prescription Resolution';
    return { canonicalName: 'Canonical Name', primaryDemo: 'Primary Demo', exerciseMedia: 'Exercise Media', anatomyDemo: '3D Anatomy Demo', tags: 'Tags', modalities: 'Modalities', guides: 'Guides', vocabulary: 'Vocabulary', lifecycle: 'Lifecycle', newExercise: 'Add Exercise', exerciseMerge: 'Merge Exercises' }[change.field];
}
