import type { reviewPublication } from '../lib/planBuilderPublication';
import CoachDialog from './CoachDialog';
import { useState, useMemo, useEffect } from 'react';
import { Save, Calendar, FileText, Bookmark, StickyNote } from 'lucide-react';
import MediaFixDrawer from './MediaFixDrawer';
import GroupCanvas from './GroupCanvas';
import { BuildDragProvider } from './BuildDrag';
import WeekCanvas from './WeekCanvas';
import CoachNotesDrawer from './CoachNotesDrawer';
import type { BuildPanel } from './ClientSettings';
import MobileExercisePicker from './build/MobileExercisePicker';
import WorkoutHistoryDrawer from './WorkoutHistoryDrawer';
import PrescriptionHistoryPanel from './PrescriptionHistoryPanel';
import LibraryRail from './build/LibraryRail';
import MediaCoverageNotice from './build/MediaCoverageNotice';
import DayFeedback from './build/DayFeedback';
import { DayTabs, WeekNavigator } from './build/WeekDayNavigation';
import { ClientResourcesPanel, ResourceDialog, useClientResources } from './build/ClientResources';
import { TemplateDialog, useWorkoutTemplates } from './build/WorkoutTemplates';
import { DayCopyControls, WeekCopyControls, useWorkoutCopy } from './build/WorkoutCopy';
import { usePlanDraft } from './build/usePlanDraft';
import { usePrescriptionHistory } from './build/usePrescriptionHistory';
import { useInstructionVocabulary } from './build/useInstructionVocabulary';
import { useRowSwap } from './build/useRowSwap';
import { todayKey, type BuildMessage, type Exercise, type FeedbackRecord, type HistoryRecord, type Resource } from './build/types';
import { sessionToDay, appendGroupOfOne, markDraftPrescriptions, type ProgramDay, type ProgramNode } from '../lib/programGroups';
import { BUILD_DAYS, railPrescription } from '../lib/planBuilderDraft';
import { addDaysToKey, isDateKey, weekIndexOf, weekStartOf } from '../lib/dateKeys';
import type { RecordedHistoryPayload } from '../lib/recordedHistory';
import { brandingFromDocument } from '../../../../src/lib/coachBranding';

type ClientData = {
    name: string;
    email?: string;
    coachNotes?: string;
    trainingPlan: ProgramDay[];
};

type Props = {
    clientEmail: string;
    initialExercises: Exercise[];
    clientHistory: HistoryRecord[];
    initialData: ClientData | null;
    initialAssignedExercises: number[];
    initialResources: Resource[];
    draftSavedAt?: number | null;
    initialWeekStart?: string | null;
    /** Dates the saved draft holds a session for. */
    draftDates?: string[];
    clientFeedback?: FeedbackRecord[];
    focusPanel?: { target: BuildPanel };
    onPickDate?: (date: string) => void;
    active?: boolean;
    /** Size of the library change set — the rail's quiet pointer (#67 §7). */
    libraryChangeCount?: number;
    onDirtyChange?: (dirty: boolean) => void;
    publishedWorkouts?: ProgramDay[];
    publishedWorkoutDates?: string[];
    /** Dates the client's dashboard showed a workout on when the workspace loaded. */
    publishedDates?: string[];
    draftOriginals?: ProgramDay[];
    publishedNotes?: string;
    /** Hash of the published plan the workspace loaded; null when the client had none. */
    publishedPlanHash?: string | null;
    /** External request to reveal a workout while preserving the current working week. */
    focusWorkoutDate?: { date: string; revision: number } | null;
    /** The client's recorded sets from the mirror (#532); null when they could not be read. */
    recordedHistory?: RecordedHistoryPayload | null;
};

/**
 * Build: one client's week on the canvas beside the Library Rail. This shell
 * holds what the canvas and Rail share (the active day, zoom and tab) and wires
 * the extracted parts together: `usePlanDraft` for the draft, its saving and
 * publication; `useWorkoutCopy` for day/week copy and workout reuse;
 * `useWorkoutTemplates`; `useClientResources`; and `LibraryRail` (#506).
 * `ClientSpace` imports it lazily when Build opens.
 */
export default function PlanBuilder({ clientEmail, initialExercises, clientHistory, initialData, initialAssignedExercises, initialResources, draftSavedAt: initialDraftSavedAt, initialWeekStart, draftDates = [], clientFeedback = [], focusPanel, onPickDate, active = true, libraryChangeCount = 0, onDirtyChange, publishedWorkouts, publishedWorkoutDates, publishedDates = [], draftOriginals = [], publishedNotes = '', publishedPlanHash, focusWorkoutDate = null, recordedHistory = null }: Props) {
    // Default to today's day index if opening the current week (not a draft week)
    const [activeDayIndex, setActiveDayIndex] = useState(initialWeekStart ? 0 : weekIndexOf(todayKey()));
    const [mediaFixExercise, setMediaFixExercise] = useState<Exercise | null>(null);
    // The density zoom (#67 §6): Week reads-and-arranges, Day composes.
    const [reviewing, setReviewing] = useState(false);
    const [density, setDensity] = useState<'week' | 'day'>('day');
    // Section clipboard for the Group canvas. Lives here (not in GroupCanvas) so a
    // copied section survives switching days — that's what makes paste cross-day.
    const [nodeClipboard, setNodeClipboard] = useState<{ node: ProgramNode; label: string } | null>(null);
    const [message, setMessage] = useState<BuildMessage | null>(null);
    const flash = (text: string) => {
        setMessage({ text, type: 'success' });
        setTimeout(() => setMessage(null), 2000);
    };
    const [expandedFeedbackDate, setExpandedFeedbackDate] = useState<string | null>(null);
    const [showWorkoutHistory, setShowWorkoutHistory] = useState(false);
    const [showCoachNotes, setShowCoachNotes] = useState(false);
    const [dayNoteOpenDate, setDayNoteOpenDate] = useState<string | null>(null);
    const [activeTab, setActiveTab] = useState<'builder' | 'resources'>('builder');

    const [adding, setAdding] = useState(false);
    const [narrow, setNarrow] = useState(false);
    useEffect(() => {
        const desktop = window.matchMedia('(min-width: 64rem)');
        const sync = () => {
            setNarrow(!desktop.matches);
            if (desktop.matches) setAdding(false);
        };
        sync();
        desktop.addEventListener('change', sync);
        return () => desktop.removeEventListener('change', sync);
    }, []);

    const feedbackByDate = useMemo(() => {
        const map: Record<string, FeedbackRecord[]> = {};
        for (const fb of clientFeedback) {
            if (fb.workoutDate) {
                if (!map[fb.workoutDate]) map[fb.workoutDate] = [];
                map[fb.workoutDate].push(fb);
            }
        }
        return map;
    }, [clientFeedback]);

    const vocabulary = useInstructionVocabulary();
    const resources = useClientResources(clientEmail, initialResources);
    const history = usePrescriptionHistory(clientHistory, initialExercises, recordedHistory);

    const trainingPlan = useMemo(() => initialData?.trainingPlan || [], [initialData]);
    const historyWorkouts = useMemo(() => {
        if (!publishedWorkoutDates) return publishedWorkouts ?? [];
        // A saved draft can hide a past workout. Reuse the published original.
        const byDate = new Map([...trainingPlan, ...draftOriginals].map(day => [day.date, day]));
        return publishedWorkoutDates.flatMap(date => byDate.get(date) ?? []);
    }, [publishedWorkoutDates, trainingPlan, draftOriginals, publishedWorkouts]);
    const draft = usePlanDraft({
        clientEmail,
        trainingPlan,
        draftOriginals,
        publishedNotes,
        initialCoachNotes: initialData?.coachNotes || '',
        initialDraftSavedAt: initialDraftSavedAt ?? null,
        initialWeekStart,
        draftDates,
        publishedDates,
        publishedPlanHash,
        onDirtyChange,
        setMessage,
    });
    const { weekPlan, setWeekPlan, weekDates } = draft;

    useEffect(() => {
        if (!focusWorkoutDate || !isDateKey(focusWorkoutDate.date)) return;
        const target = focusWorkoutDate.date;

        // Moving to feedback from another week must not strand the currently
        // edited sessions. The normal week initializer reads these snapshots.
        draft.setStagedSessionsByDate((current) => {
            const next = { ...current };
            for (const session of weekPlan) next[session.date] = JSON.parse(JSON.stringify(session));
            return next;
        });
        draft.setWeekStart(weekStartOf(target));
        setActiveDayIndex(weekIndexOf(target));
        setDensity('day');
        setActiveTab('builder');
    }, [focusWorkoutDate?.revision]);

    const selectedDate = weekDates[activeDayIndex];
    useEffect(() => { onPickDate?.(selectedDate); }, [selectedDate, onPickDate]);
    useEffect(() => {
        if (!focusPanel) return;
        setActiveTab(focusPanel.target === 'resources' ? 'resources' : 'builder');
        setShowCoachNotes(focusPanel.target === 'notes');
    }, [focusPanel]);

    // The tree is the session (#131) — there is no second flat copy to keep in
    // step, which is what used to let a section's notes fall on the floor.
    const commitGroupDay = (dayIndex: number, newDay: ProgramDay) => {
        setWeekPlan(prev => {
            const next = [...prev];
            next[dayIndex] = { ...next[dayIndex], title: newDay.title, nodes: newDay.nodes };
            return next;
        });
    };
    const handleGroupEdit = (newDay: ProgramDay) => commitGroupDay(activeDayIndex, newDay);

    // Draft exercises (#67 §7) are flagged from the *current* library rather than
    // frozen when they were pulled, so the highlight clears itself once the
    // exercise is solidified in the workshop.
    const draftStableIds = useMemo(
        () => new Set(initialExercises.filter(ex => ex.isDraft && ex.stableId).map(ex => ex.stableId as string)),
        [initialExercises]
    );
    const readDay = (session: ProgramDay): ProgramDay =>
        markDraftPrescriptions(sessionToDay(session), draftStableIds);

    const activeSession = weekPlan[activeDayIndex];
    const activeProgramDay = activeSession ? readDay(activeSession) : null;
    // Week view (#67 S5) reads the same tree the Day view edits, and its arrange
    // ops rewrite several days at once — so the whole week commits in a single
    // pass rather than day-by-day.
    const weekDays = useMemo<ProgramDay[]>(
        () => weekPlan.map(readDay),
        [weekPlan, draftStableIds]
    );
    const commitWeekDays = (days: ProgramDay[]) => {
        setWeekPlan(prev => prev.map((session, i) => {
            const day = days[i];
            if (!day) return session;
            return { ...session, title: day.title, nodes: day.nodes };
        }));
    };
    const defaultDayTitle = (date: string) => {
        const idx = weekDates.indexOf(date);
        return `${BUILD_DAYS[idx >= 0 ? idx : 0]} Workout`;
    };

    const swap = useRowSwap({
        activeSession,
        density,
        escapeBlocked: reviewing || mediaFixExercise !== null,
        onCommit: (day) => commitGroupDay(activeDayIndex, day),
    });

    const addExerciseToDay = (exercise: Exercise) => {
        // The rail composes, and composing is the Day zoom — so a pull from the
        // week zooms in rather than dropping an exercise onto an unseen day.
        if (density === 'week') setDensity('day');

        // Append to the rich model (the source of truth) so the new exercise shows
        // on the canvas and grouping/ramps persist. + lands in the last block;
        // dragging the card places it anywhere (#284).
        const day = sessionToDay(weekPlan[activeDayIndex]);
        commitGroupDay(activeDayIndex, appendGroupOfOne(day, railPrescription(exercise), 3));
    };

    const copy = useWorkoutCopy({
        weekPlan,
        setWeekPlan,
        setStagedSessionsByDate: draft.setStagedSessionsByDate,
        weekDates,
        weekStart: draft.weekStart,
        activeDayIndex,
        destinationDays: draft.destinationDays,
        setMessage,
        flash,
    });

    const templates = useWorkoutTemplates({
        activeDay: activeSession,
        onApply: (day) => setWeekPlan(prev => prev.map((session, i) => i === activeDayIndex ? day : session)),
        flash,
    });

    if (weekPlan.length === 0) return null;

    return (
        // Spans the canvas and the Rail, so Rail cards can drop onto the day (#284).
        <BuildDragProvider day={density === 'day' ? activeProgramDay : null} onEdit={handleGroupEdit} instructionMarkerDefinitions={vocabulary.definitions}>
        <div className="client-build flex overflow-hidden bg-coach-surface font-sans text-sm text-coach-ink md:text-base">

            {/* LEFT: Builder Canvas */}
            <div className="min-w-0 flex-1 overflow-y-auto border-r border-coach-border p-3 md:p-5">
                <div className="mx-auto max-w-4xl">

                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-coach-border pb-2">
                        <div className="flex flex-wrap items-center gap-4">
                            <button
                                onClick={() => setActiveTab('builder')}
                                className={`text-sm font-semibold pb-1 border-b-2 transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                    activeTab === 'builder' ? 'border-coach-accent text-coach-accent' : 'border-transparent text-coach-muted hover:text-coach-ink'
                                }`}
                            >
                                Program Builder
                            </button>
                            <button
                                onClick={() => setActiveTab('resources')}
                                className={`text-sm font-semibold pb-1 border-b-2 transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                    activeTab === 'resources' ? 'border-coach-accent text-coach-accent' : 'border-transparent text-coach-muted hover:text-coach-ink'
                                }`}
                            >
                                Client Resources
                            </button>
                        </div>
                        <h1 className="sr-only">{initialData?.name || clientEmail}</h1>
                        {/* The client-wide notes rarely change, so they open in a side panel (#341). */}
                        <button
                            type="button"
                            onClick={() => setShowCoachNotes(true)}
                            aria-haspopup="dialog"
                            className="inline-flex items-center gap-1.5 rounded-lg border border-coach-border bg-coach-card px-3 py-1.5 text-xs font-bold text-coach-ink transition-colors hover:border-coach-accent hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                        >
                            <StickyNote size={14} />
                            {`Notes from ${brandingFromDocument().coachName}`}
                            {draft.coachNotes.trim() && <>
                                <span aria-hidden="true" data-testid="coach-notes-marker" className="h-2 w-2 rounded-full bg-coach-accent" />
                                <span className="sr-only">(has notes)</span>
                            </>}
                        </button>
                    </div>

                    {activeTab === 'resources' && <ClientResourcesPanel state={resources} />}

                    <div hidden={activeTab !== 'builder'}>
                    {/* Week nav: calendar picker + week label */}
                    <div className="build-week flex flex-wrap items-center justify-between gap-2 mb-1">
                        <div className="flex items-center gap-2 text-[10px] font-bold text-coach-muted uppercase tracking-widest bg-coach-card border border-coach-border px-3 py-1 rounded-full">
                            <Calendar size={12} />
                            Week of {weekDates[0]}
                            {draft.draftSavedAt && (
                                <span className="text-amber-600 ml-2">
                                    · Draft {new Date(draft.draftSavedAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </span>
                            )}
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-2">
                        <WeekCopyControls copy={copy} />
                        {/* Density zoom (#67 §6) — granularity reduces as we zoom out */}
                        <div className="flex bg-coach-card rounded-lg border border-coach-border p-1">
                            {(['week', 'day'] as const).map(level => (
                                <button
                                    key={level}
                                    onClick={() => setDensity(level)}
                                    className={`px-2.5 py-1 rounded text-[10px] font-black uppercase tracking-widest transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                        density === level ? 'bg-coach-ink text-white' : 'text-coach-muted hover:bg-coach-surface hover:text-coach-ink'
                                    }`}
                                    title={level === 'week' ? 'Week — read and arrange' : 'Day — compose'}
                                >
                                    {level}
                                </button>
                            ))}
                        </div>
                        <WeekNavigator
                            datesWithContent={draft.datesWithContent}
                            onPreviousWeek={() => draft.setWeekStart(d => addDaysToKey(d, -7))}
                            onNextWeek={() => draft.setWeekStart(d => addDaysToKey(d, 7))}
                            onPickDate={(date) => {
                                draft.setWeekStart(weekStartOf(date));
                                setActiveDayIndex(weekIndexOf(date));
                            }}
                        />
                        </div>
                    </div>

                    {density === 'day' && <DayTabs
                        weekPlan={weekPlan}
                        weekDates={weekDates}
                        feedbackByDate={feedbackByDate}
                        activeDayIndex={activeDayIndex}
                        isDayZoom={density === 'day'}
                        onPickDay={(idx) => { setActiveDayIndex(idx); setDensity('day'); }}
                    />}

                    {/* Media identity coverage — informational, blocks nothing (#90) */}
                    <MediaCoverageNotice sessions={draft.draftSessions} exercises={initialExercises} />

                    {/* A message can be a paragraph (the Worker names every bad ramp),
                        so it takes its own row instead of squeezing the buttons. */}
                    {message && (
                        <p role={message.type === 'error' ? 'alert' : undefined} className={`mt-3 rounded-lg px-3 py-2 text-xs font-bold ${
                            message.type === 'success' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
                        }`}>{message.text}</p>
                    )}
                    {/* Save / Publish actions */}
                    <div className="build-actions flex flex-wrap items-center justify-end gap-2 my-3">
                        {draft.isDraftDirty && (
                            <span role="status" className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-semibold text-amber-700">
                                <span aria-hidden="true" className="h-2 w-2 rounded-full bg-amber-500" />
                                Unsaved changes
                            </span>
                        )}
                        {draft.stagedSessionCount > 0 && (
                            <span className="text-xs font-bold px-3 py-1 rounded-lg bg-coach-accent-soft text-coach-accent">
                                {draft.stagedSessionCount} future {draft.stagedSessionCount === 1 ? 'day' : 'days'} staged
                            </span>
                        )}
                        <button type="button" onClick={() => setShowWorkoutHistory(true)} className="rounded-lg border border-coach-border bg-coach-card px-4 py-2 text-sm font-bold text-coach-ink transition-colors hover:border-coach-accent hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Reuse workout</button>
                        <button
                            onClick={draft.saveDraft}
                            disabled={draft.isSavingDraft}
                            className="bg-coach-ink text-white px-4 py-2 rounded-lg font-bold shadow-sm hover:bg-coach-ink/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-50 flex items-center gap-2 transition-all text-sm"
                        >
                            <Save size={16} />
                            {draft.isSavingDraft ? 'Saving…' : 'Save Draft'}
                        </button>
                        <button
                            onClick={() => setReviewing(true)}
                            disabled={draft.isPublishing}
                            className="bg-coach-accent text-white px-6 py-2 rounded-lg font-bold shadow-sm hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-50 flex items-center gap-2 transition-all text-sm"
                            title="Publish the plan to the client's dashboard"
                        >
                            <Save size={16} />
                            {draft.isPublishing ? 'Publishing…' : 'Review changes'}
                        </button>
                    </div>

                    {reviewing && <CoachDialog aria-label="Review changes" onClose={() => setReviewing(false)}>
                        <div className="space-y-4 p-5">
                            <h2 className="text-lg font-bold">Review changes · {initialData?.name || clientEmail}</h2>
                            <PublicationDates changes={draft.review()} />
                            {draft.notesChanged && <p>Client-facing notes changed.</p>}
                            <MediaCoverageNotice sessions={draft.draftSessions} exercises={initialExercises} />
                            <div className="flex flex-wrap justify-end gap-3">
                                <button type="button" onClick={() => setReviewing(false)}>Keep editing</button>
                                <button type="button" className="ledger-button" data-primary onClick={() => {
                                    setReviewing(false);
                                    void draft.publish(copy.settleOnPublish());
                                }}>Publish to client</button>
                            </div>
                        </div>
                    </CoachDialog>}

                    {/* Zoomed out: the week, read-and-arrange (#67 §6) */}
                    {density === 'week' ? (
                    <WeekCanvas
                        days={weekDays}
                        todayDate={todayKey()}
                        activeDate={weekDates[activeDayIndex]}
                        onOpenDay={(date) => {
                            const idx = weekDates.indexOf(date);
                            if (idx >= 0) setActiveDayIndex(idx);
                            setDensity('day');
                        }}
                        onArrange={commitWeekDays}
                        defaultTitleFor={defaultDayTitle}
                    />
                    ) : (
                    /* Active Day Content */
                    <div className="space-y-3 pb-16">
                        <div className="rounded-xl border border-coach-border bg-coach-card p-4">
                            <div className="mb-4 flex flex-wrap items-center gap-2">
                                <input
                                    className="min-w-0 flex-1 basis-full sm:basis-40 rounded border-none bg-transparent text-xl font-black text-coach-ink outline-none placeholder-coach-faint focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus md:text-2xl"
                                    value={activeSession.title}
                                    onChange={(e) => {
                                        // Replace, never mutate: publication and draft saves snapshot weekPlan by reference.
                                        const next = [...weekPlan];
                                        next[activeDayIndex] = { ...next[activeDayIndex], title: e.target.value };
                                        setWeekPlan(next);
                                    }}
                                    placeholder="Workout Title..."
                                />
                                {/* Day-level toolbar */}
                                <div className="flex items-center gap-1 shrink-0">
                                    <button
                                        type="button"
                                        onClick={() => setDayNoteOpenDate((current) => (current === activeSession.date ? null : activeSession.date))}
                                        className={`p-1.5 rounded-lg transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                            activeSession.notes || dayNoteOpenDate === activeSession.date
                                                ? 'bg-coach-accent-soft text-coach-accent'
                                                : 'text-coach-faint hover:text-coach-accent hover:bg-coach-accent-soft'
                                        }`}
                                        title={activeSession.notes ? 'Day note' : 'Add day note'}
                                        aria-label={activeSession.notes ? 'Day note' : 'Add day note'}
                                        aria-expanded={Boolean(activeSession.notes) || dayNoteOpenDate === activeSession.date}
                                    >
                                        <StickyNote className="inline" size={14} /> Note
                                    </button>
                                    <button
                                        onClick={templates.save}
                                        className="text-xs p-1.5 text-coach-muted hover:text-coach-accent hover:bg-coach-accent-soft rounded-lg transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                        title="Save as Template"
                                    >
                                        <Bookmark className="inline" size={14} /> Save template
                                    </button>
                                    <button
                                        onClick={templates.open}
                                        className="text-xs p-1.5 text-coach-muted hover:text-coach-accent hover:bg-coach-accent-soft rounded-lg transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                        title="Load Template"
                                    >
                                        <FileText className="inline" size={14} /> Load template
                                    </button>
                                    <div className="w-px h-4 bg-coach-border mx-0.5"></div>
                                    <DayCopyControls
                                        copy={copy}
                                        activeDate={activeSession.date}
                                        weekPlan={weekPlan}
                                        stagedSessionsByDate={draft.stagedSessionsByDate}
                                        datesWithContent={draft.datesWithContent}
                                    />
                                </div>
                            </div>

                            {/* Day-level note shown directly under this day's title on the client dashboard */}
                            {(Boolean(activeSession.notes) || dayNoteOpenDate === activeSession.date) && (
                                <div className="mb-4 rounded-lg border border-coach-border bg-coach-surface p-2.5">
                                    <div className="mb-1.5 flex items-center justify-between gap-2">
                                        <label htmlFor={`day-note-${activeSession.date}`} className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-coach-muted">
                                            <StickyNote size={12} className="text-coach-accent" aria-hidden="true" />
                                            Day note
                                        </label>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const next = [...weekPlan];
                                                const { notes: _removed, ...rest } = next[activeDayIndex];
                                                next[activeDayIndex] = rest;
                                                setWeekPlan(next);
                                                setDayNoteOpenDate(null);
                                            }}
                                            className="rounded px-1.5 py-0.5 text-[11px] font-semibold text-coach-muted transition-colors hover:bg-coach-card hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                        >
                                            {activeSession.notes ? 'Remove' : 'Close'}
                                        </button>
                                    </div>
                                    <textarea
                                        id={`day-note-${activeSession.date}`}
                                        rows={2}
                                        className="w-full resize-y rounded-md border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink outline-none transition-colors placeholder:text-coach-faint focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20"
                                        placeholder="Short note shown only on this day (Markdown supported)..."
                                        value={activeSession.notes ?? ''}
                                        onChange={(e) => {
                                            const value = e.target.value;
                                            const next = [...weekPlan];
                                            if (value) {
                                                next[activeDayIndex] = { ...next[activeDayIndex], notes: value };
                                            } else {
                                                const { notes: _removed, ...rest } = next[activeDayIndex];
                                                next[activeDayIndex] = rest;
                                            }
                                            setWeekPlan(next);
                                        }}
                                    />
                                </div>
                            )}

                            {/* Client Feedback for this day */}
                            <DayFeedback
                                feedback={feedbackByDate[weekDates[activeDayIndex]]}
                                expanded={expandedFeedbackDate === weekDates[activeDayIndex]}
                                onToggle={() => {
                                    const dayDate = weekDates[activeDayIndex];
                                    setExpandedFeedbackDate(expandedFeedbackDate === dayDate ? null : dayDate);
                                }}
                            />

                            <GroupCanvas
                                key={activeProgramDay!.date}
                                day={activeProgramDay!}
                                instructionMarkerDefinitions={vocabulary.definitions}
                                onEdit={handleGroupEdit}
                                clipboard={nodeClipboard}
                                onCopyNode={(node, label) => { setNodeClipboard({ node, label }); setMessage({ text: `Section "${label}" copied!`, type: 'success' }); }}
                                onViewHistory={history.openForPrescription}
                                recordedHint={history.hintFor}
                                swapTargetPath={swap.activeSwap?.rowPath ?? null}
                                onSwapRow={swap.request}
                            />
                            <button type="button" className="ledger-button mt-3 w-full lg:hidden" onClick={() => setAdding(true)}>
                                Add exercise
                            </button>
                        </div>
                    </div>
                    )}
                    </div>
                </div>
            </div>

            {active && activeTab === 'builder' && narrow && (adding || swap.activeSwap) && (
                <MobileExercisePicker
                    exercises={initialExercises}
                    swapName={swap.activeSwap?.name}
                    onClose={() => { swap.cancel(); setAdding(false); }}
                    onPick={exercise => {
                        if (swap.activeSwap) swap.swapIn(exercise);
                        else addExerciseToDay(exercise);
                        setAdding(false);
                    }}
                />
            )}

            {/* RIGHT: Library & History Panel */}
            <div hidden={activeTab !== 'builder'} className="build-rail">
            <LibraryRail
                active={active && activeTab === 'builder'}
                clientEmail={clientEmail}
                exercises={initialExercises}
                clientHistory={clientHistory}
                initialAssignedExercises={initialAssignedExercises}
                libraryChangeCount={libraryChangeCount}
                instructionVocabularyChangeCount={vocabulary.changeCount}
                swapName={swap.activeSwap?.name ?? null}
                onCancelSwap={swap.cancel}
                onPick={(exercise) => { if (swap.activeSwap) swap.swapIn(exercise); else addExerciseToDay(exercise); }}
                onOpenHistory={history.openForExercise}
                onFixMedia={setMediaFixExercise}
                onError={(text) => setMessage({ text, type: 'error' })}
            >
                {history.selection && (
                    <PrescriptionHistoryPanel
                        exerciseName={history.selection.exerciseName}
                        records={history.records}
                        recorded={history.recordedDays}
                        asOf={history.asOf}
                        recordedAvailable={history.recordedAvailable}
                        unavailable={history.selection.unavailable}
                        onClose={history.close}
                        className="h-1/2"
                    />
                )}
            </LibraryRail>
            </div>

            {history.selection && (
                <PrescriptionHistoryPanel
                    exerciseName={history.selection.exerciseName}
                    records={history.records}
                    recorded={history.recordedDays}
                    asOf={history.asOf}
                    recordedAvailable={history.recordedAvailable}
                    unavailable={history.selection.unavailable}
                    onClose={history.close}
                    className="fixed inset-x-0 bottom-0 z-40 h-full max-h-[70vh] shadow-2xl lg:hidden"
                />
            )}

            <TemplateDialog state={templates} />
            <ResourceDialog state={resources} />

            {/* T1 media-fix drawer (#64) — summoned, lazy */}
            {mediaFixExercise && (
                <MediaFixDrawer
                    exerciseName={mediaFixExercise.name}
                    media={mediaFixExercise.exerciseMedia}
                    anatomyDemo={mediaFixExercise.anatomyDemo}
                    fallbackUrl={mediaFixExercise.default_demo_url}
                    workshopHref="/library"
                    onClose={() => setMediaFixExercise(null)}
                />
            )}
            {showCoachNotes && <CoachNotesDrawer
                value={draft.coachNotes}
                onChange={draft.setCoachNotes}
                onClose={() => setShowCoachNotes(false)}
            />}
            {showWorkoutHistory && <WorkoutHistoryDrawer
                workouts={historyWorkouts}
                destinations={draft.destinationDays}
                recordedHint={history.hintFor}
                onApply={copy.applyReuse}
                onUndo={copy.undoReuse}
                undoAvailable={copy.reuseUndoAvailable}
                undoError={copy.reuseError}
                onClose={() => setShowWorkoutHistory(false)}
            />}
        </div>
        </BuildDragProvider>
    );
}

function PublicationDates({ changes }: { changes: ReturnType<typeof reviewPublication> }) {
    if (!changes.length) return <p>No workout dates changed.</p>;
    const weeks = [...new Set(changes.map(change => weekStartOf(change.date)))];
    return <div className="space-y-3 text-sm">
        {weeks.map(week => <section key={week}>
            <h3 className="font-semibold text-coach-muted">Week of {week}</h3>
            {changes.filter(change => weekStartOf(change.date) === week).map(change =>
                <div key={change.date} className="flex justify-between gap-4 border-b border-coach-border py-2">
                    <span>{change.date} · {change.title}</span>
                    <strong className={change.kind === 'Removed' ? 'text-red-300' : 'text-coach-accent'}>{change.kind}</strong>
                </div>)}
        </section>)}
    </div>;
}
