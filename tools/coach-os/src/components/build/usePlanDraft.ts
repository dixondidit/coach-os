import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ProgramDay } from '../../lib/programGroups';
import { reviewPublication, clearedPublishedDates, settlePublication, type PublicationCapture } from '../../lib/planBuilderPublication';
import {
    datesWithContent as datesWithContentOf,
    destinationDays as destinationDaysOf,
    draftSignature,
    initialStagedSessions,
    mergeDraftSessions,
    publishSessions,
    sessionHasContent,
    stageWeek,
    weekDatesFrom,
    weekSessionsFor,
} from '../../lib/planBuilderDraft';
import { isDateKey, savedWeekStart, weekStartOf } from '../../lib/dateKeys';
import { todayKey, type BuildMessage } from './types';

type Options = {
    clientEmail: string;
    /** The plan the workspace loaded: the saved draft when there is one, else what is published. */
    trainingPlan: ProgramDay[];
    initialCoachNotes: string;
    draftOriginals: ProgramDay[];
    publishedNotes: string;
    initialDraftSavedAt: number | null;
    initialWeekStart: string | null | undefined;
    /** Dates the saved draft holds a session for. */
    draftDates: string[];
    /** Dates the client's dashboard showed a workout on when the workspace loaded. */
    publishedDates: string[];
    /** Hash of the published plan the workspace loaded; null when the client had none. */
    publishedPlanHash: string | null | undefined;
    onDirtyChange?: (dirty: boolean) => void;
    setMessage: Dispatch<SetStateAction<BuildMessage | null>>;
};

/**
 * Build's working draft: the week on screen, the staged days off screen, the
 * client-wide notes, and their saving and publication (#506).
 *
 * `PlanBuilder` calls it once and reads everything from the result. Edits go
 * through `setWeekPlan` and `setStagedSessionsByDate`; `saveDraft` and `publish`
 * talk to `/api/draft` and `/api/publish`. The dirty flag is the same signature
 * comparison the leave-page and switch-client guards use (`onDirtyChange`).
 *
 * Editing and saving stay open while a publication is pending, so `publish`
 * captures what it sends and settles only that (`settlePublication`).
 */
export function usePlanDraft({
    clientEmail,
    trainingPlan,
    initialCoachNotes,
    draftOriginals,
    publishedNotes,
    initialDraftSavedAt,
    initialWeekStart,
    draftDates,
    publishedDates,
    publishedPlanHash,
    onDirtyChange,
    setMessage,
}: Options) {
    const [isPublishing, setIsPublishing] = useState(false);
    const [lastNotes, setLastNotes] = useState(publishedNotes);
    const [coachNotes, setCoachNotes] = useState(initialCoachNotes);

    // Sessions this editor has published since load. The workspace is loaded
    // once, so a reopened week reads these before the load-time plan.
    const [publishedSessionsByDate, setPublishedSessionsByDate] = useState<Record<string, ProgramDay>>({});
    // Whether the client's dashboard holds a workout on this date: what this
    // editor last published there (an empty session once it cleared the day),
    // else what was published at load (#350).
    const loadPublishedDates = useMemo(() => new Set(publishedDates), [publishedDates.join(',')]);
    const isPublishedDate = (date: string) => date in publishedSessionsByDate
        ? sessionHasContent(publishedSessionsByDate[date])
        : loadPublishedDates.has(date);

    const datesWithContent = useMemo(
        () => datesWithContentOf(trainingPlan, publishedSessionsByDate),
        [trainingPlan, publishedSessionsByDate],
    );

    const [stagedSessionsByDate, setStagedSessionsByDate] = useState<Record<string, ProgramDay>>(
        () => initialStagedSessions(initialWeekStart, draftDates, trainingPlan),
    );
    const stagedSessionsRef = useRef(stagedSessionsByDate);
    stagedSessionsRef.current = stagedSessionsByDate;

    const [draftSavedAt, setDraftSavedAt] = useState<number | null>(initialDraftSavedAt);
    // The server saved_at of the latest draft this editor loaded or saved. A
    // publication sends it so the server may remove exactly that draft, which the
    // editor's state supersedes; a save the editor never saw keeps another value.
    const knownDraftSavedAtRef = useRef<number | null>(initialDraftSavedAt);
    // The published plan this editor last saw, loaded or published by it. A
    // publication sends it so the server refuses to overwrite a plan changed elsewhere.
    const basePlanHashRef = useRef(publishedPlanHash);
    const [isSavingDraft, setIsSavingDraft] = useState(false);

    // Week control — start on draft week if one was loaded, on the Monday it
    // stands for when it was saved shifted (#351).
    const [weekStart, setWeekStart] = useState<string>(() =>
        isDateKey(initialWeekStart) ? savedWeekStart(initialWeekStart) : weekStartOf(todayKey())
    );
    const weekDates = useMemo(() => weekDatesFrom(weekStart), [weekStart]);
    // The week of the draft `knownDraftSavedAtRef` names. The editor keeps that
    // draft's days whatever week is on screen, so a publication supersedes it
    // under its own week.
    const knownDraftWeekRef = useRef(weekStart);

    const stagedSessionCount = useMemo(() => {
        return Object.keys(stagedSessionsByDate).filter(date => !weekDates.includes(date)).length;
    }, [stagedSessionsByDate, weekDates]);

    // The "Working Draft" of the weekly plan (7 days)
    const [weekPlan, setWeekPlan] = useState<ProgramDay[]>([]);
    const savedDraftSignatureRef = useRef<string | null>(null);
    const draftDirtyRef = useRef(false);
    // The same comparison the leave-page and switch-client guards use, as state
    // so the header can show it.
    const [isDraftDirty, setIsDraftDirty] = useState(false);
    // Every change of the saved baseline bumps this, so a pending publication can
    // tell whether a draft save or week change re-baselined the editor meanwhile.
    const savedRevisionRef = useRef(0);
    const [savedRevision, setSavedRevision] = useState(0);
    const draftSaveCountRef = useRef(0);
    // The week as last initialized, and the week now shown, for a publication
    // that completes after the coach has moved to another week.
    const weekInitPlanRef = useRef<ProgramDay[]>([]);
    const weekStartRef = useRef(weekStart);
    weekStartRef.current = weekStart;
    const markSaved = (signature: string) => {
        savedDraftSignatureRef.current = signature;
        savedRevisionRef.current += 1;
        setSavedRevision(savedRevisionRef.current);
    };

    // Initialize the week whenever the week (or the loaded plan) changes.
    useEffect(() => {
        const newPlan = weekSessionsFor(weekDates, {
            staged: stagedSessionsByDate,
            published: publishedSessionsByDate,
            trainingPlan,
        });
        if (!draftDirtyRef.current) {
            savedDraftSignatureRef.current = draftSignature(mergeDraftSessions(stagedSessionsByDate, newPlan), weekStart, coachNotes);
            savedRevisionRef.current += 1;
            onDirtyChange?.(false);
        }
        weekInitPlanRef.current = newPlan;
        setWeekPlan(newPlan);
    }, [weekDates, trainingPlan]);

    /** Show another week, staging the one on screen so nothing in it is lost. */
    const changeWeek = (next: string) => {
        if (next === weekStart) return;
        // A link to a dated workout moves on mount, before the loaded week is on screen.
        const leaving = weekPlan.length ? weekPlan : weekInitPlanRef.current;
        setStagedSessionsByDate(current => stageWeek(current, leaving, { published: publishedSessionsByDate, trainingPlan, draftDates, draftOriginals }));
        setWeekStart(next);
    };

    const draftSessions = useMemo(
        () => mergeDraftSessions(stagedSessionsByDate, weekPlan),
        [stagedSessionsByDate, weekPlan],
    );
    const workingDraftSignature = useMemo(
        () => draftSignature(draftSessions, weekStart, coachNotes),
        [draftSessions, weekStart, coachNotes],
    );
    useEffect(() => {
        if (!weekPlan.length) return;
        if (savedDraftSignatureRef.current === null) savedDraftSignatureRef.current = workingDraftSignature;
        const dirty = workingDraftSignature !== savedDraftSignatureRef.current;
        draftDirtyRef.current = dirty;
        setIsDraftDirty(dirty);
        onDirtyChange?.(dirty);
    }, [workingDraftSignature, weekPlan.length, onDirtyChange, savedRevision]);

    const destinationDays = useMemo(
        () => destinationDaysOf(trainingPlan, publishedSessionsByDate, stagedSessionsByDate, weekPlan),
        [trainingPlan, publishedSessionsByDate, stagedSessionsByDate, weekPlan],
    );

    // The saved draft is the server's to report: publication removes only the
    // draft this editor superseded, and a later save must not be overwritten by
    // this read. `publishedBaseline` is the saved state to fall back to when the
    // editor's own later draft turns out to be gone.
    const refreshDraftSavedAt = async (publishedBaseline: string | null) => {
        const saves = draftSaveCountRef.current;
        const known = knownDraftSavedAtRef.current;
        try {
            const response = await fetch(`/api/draft?email=${encodeURIComponent(clientEmail)}`);
            if (!response.ok) return;
            const draft = await response.json() as { savedAt?: number | null } | null;
            if (draftSaveCountRef.current !== saves) return;
            const savedAt = draft?.savedAt ?? null;
            setDraftSavedAt(savedAt);
            const stillOurs = savedAt !== null && savedAt === known;
            // A draft saved by someone else is shown but not superseded by this editor.
            knownDraftSavedAtRef.current = stillOurs ? savedAt : null;
            if (!stillOurs && publishedBaseline !== null) markSaved(publishedBaseline);
        } catch (e: any) {
            console.error('Draft status refresh failed:', e.message);
        }
    };

    /**
     * Publish the whole draft. `onSettled` runs only after a successful
     * publication, so a caller can drop state the publication superseded.
     */
    const publish = async (onSettled?: () => void) => {
        setIsPublishing(true);
        setMessage(null);
        // Editing and draft saving stay open while this request is pending, so
        // capture exactly what it carries; success settles only that. A cleared
        // published day settles as an empty session, so reopening its week
        // shows it empty instead of the load-time workout.
        const sessions = draftSessions;
        const clearedDates = clearedPublishedDates(sessions, isPublishedDate, sessionHasContent);
        const capture: PublicationCapture<ProgramDay> = {
            staged: stagedSessionsByDate,
            published: JSON.parse(JSON.stringify(sessions.filter(session => sessionHasContent(session) || clearedDates.includes(session.date)))),
            savedRevision: savedRevisionRef.current,
            draftSaves: draftSaveCountRef.current,
        };
        try {
            const response = await fetch('/api/publish', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    email: clientEmail,
                    weekStart: knownDraftSavedAtRef.current === null ? weekStart : knownDraftWeekRef.current,
                    coachNotes,
                    supersedesDraftSavedAt: knownDraftSavedAtRef.current,
                    basePlanHash: basePlanHashRef.current,
                    trainingPlan: publishSessions(sessions),
                    clearedDates,
                })
            });

            const result = await response.json();
            if (response.ok) {
                basePlanHashRef.current = result.planHash;
                setLastNotes(coachNotes);
                const coverage = result.mediaCoverage as { total: number; withIdentity: number } | null;
                const removed = Array.isArray(result.removedDates) ? result.removedDates.length : 0;
                const removedNote = removed ? ` Removed ${removed} cleared day${removed === 1 ? '' : 's'} from the client's dashboard.` : '';
                setMessage({
                    text: coverage
                        ? `Published to client! ${coverage.withIdentity}/${coverage.total} prescriptions carry media identity.${removedNote}`
                        : `Published to client!${result.mediaCoverageError ? ' Media identity was not composed — the Exercise Library snapshot was unavailable.' : ''}${removedNote}`,
                    type: 'success',
                });
                const settlement = settlePublication(capture, { staged: stagedSessionsRef.current, savedRevision: savedRevisionRef.current, draftSaves: draftSaveCountRef.current });
                setStagedSessionsByDate(settlement.staged);
                setPublishedSessionsByDate(previous => ({ ...previous, ...settlement.published }));
                onSettled?.();
                // Edits made while pending stay dirty: the dirty check compares
                // them with the published content instead of being forced clean.
                const sameWeek = weekStartRef.current === weekStart;
                const publishedBaseline = sameWeek
                    ? draftSignature(weekPlan, weekStart, coachNotes)
                    : draftSignature(weekInitPlanRef.current, weekStartRef.current, coachNotes);
                if (settlement.adoptBaseline) markSaved(publishedBaseline);
                // When a draft saved during the request was kept, it stays the
                // saved state; if the server removed it, fall back to the publication.
                void refreshDraftSavedAt(settlement.adoptBaseline ? null : publishedBaseline);
            } else {
                setMessage({ text: `Error: ${result.error}`, type: 'error' });
            }
        } catch (e: any) {
            setMessage({ text: `Network Error: ${e.message}`, type: 'error' });
        } finally {
            setIsPublishing(false);
        }
    };

    const saveDraft = async () => {
        setIsSavingDraft(true);
        // The signature of what this request sends; edits made while it is
        // pending remain dirty afterward.
        const sentSignature = workingDraftSignature;
        try {
            const response = await fetch('/api/draft', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    email: clientEmail,
                    weekStart,
                    weekPlan: draftSessions,
                    coachNotes,
                    // The draft this editor last loaded or saved. A draft saved
                    // since, by another tab or the Friday draft-workout job, is
                    // refused with 409 instead of overwritten (#372).
                    expectedSavedAt: knownDraftSavedAtRef.current,
                })
            });
            if (response.status === 409) {
                setMessage({ text: 'This client\'s draft was changed elsewhere (another tab or the draft-workout job). Nothing was saved. Reload to see it; edits on this screen that are not saved will be lost.', type: 'error' });
            } else if (response.ok) {
                const result = await response.json().catch(() => ({})) as { savedAt?: number | null };
                draftSaveCountRef.current += 1;
                knownDraftSavedAtRef.current = result.savedAt ?? null;
                knownDraftWeekRef.current = weekStart;
                setDraftSavedAt(result.savedAt ?? Math.floor(Date.now() / 1000));
                markSaved(sentSignature);
            }
        } catch (e: any) {
            console.error('Draft save failed:', e.message);
        } finally {
            setIsSavingDraft(false);
        }
    };

    return {
        weekStart,
        changeWeek,
        weekDates,
        weekPlan,
        setWeekPlan,
        stagedSessionsByDate,
        setStagedSessionsByDate,
        stagedSessionCount,
        draftSessions,
        review: () => {
            const baseline = new Map(trainingPlan.map(day => [day.date, day]));
            for (const date of draftDates) baseline.delete(date);
            for (const day of [...draftOriginals, ...Object.values(publishedSessionsByDate)]) baseline.set(day.date, day);
            return reviewPublication(draftSessions, [...baseline.values()]);
        },
        notesChanged: coachNotes !== lastNotes,
        destinationDays,
        datesWithContent,
        coachNotes,
        setCoachNotes,
        draftSavedAt,
        isDraftDirty,
        isSavingDraft,
        isPublishing,
        saveDraft,
        publish,
    };
}
