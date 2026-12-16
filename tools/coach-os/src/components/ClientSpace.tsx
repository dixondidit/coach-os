import { useEffect, useRef, useState, type ComponentType } from 'react';
import { LayoutGrid, MessageSquare, Hammer, NotebookPen, Eye, TrendingUp } from 'lucide-react';
import ClientCockpit from './ClientCockpit';
import ClientMessages from './ClientMessages';
import ClientProgress from './ClientProgress';
import ClientDashboardPreview from './ClientDashboardPreview';
import { canLeaveClientWorkspace } from '../lib/clientWorkspaceNavigation';
import type { RecordedHistoryPayload } from '../lib/recordedHistory';

/**
 * Client Space — one canvas that switches modes from a persistent mode strip
 * (ADR 0031). Client-first: everything here runs inside a chosen client
 * (ADR 0032, principle 8). Visible over hidden (principle 6): the mode strip is
 * always shown and swaps the canvas rather than hiding state behind tabs.
 *
 * Cockpit (bare URL) is the read-first home; Progress (`?view=progress`) shows
 * the days work was recorded and one exercise's logged numbers over weeks
 * (#464); Messages (`?view=messages`) holds Communication and is not mounted
 * until opened, so the Cockpit never fetches or marks client messages read.
 * Cockpit, Progress, Messages, Sessions, Dashboard, and Build retain their
 * working state while the coach changes modes. All but the Cockpit load only
 * when first opened. `?date=` carries a selected day: the
 * Cockpit opens on it, and Build moves to it on arrival.
 */

type Mode = 'overview' | 'progress' | 'messages' | 'sessions' | 'dashboard' | 'build';

// Mirrors the props builder/[email].astro already assembles. The whole object is
// forwarded to PlanBuilder; Overview reads the subset it needs.
type WorkspaceData = {
    clientEmail: string;
    initialExercises: any[];
    clientHistory: any[];
    initialData: { name?: string; trainingPlan?: any[] } | null;
    initialAssignedExercises: number[];
    initialResources: any[];
    draftSavedAt?: number | null;
    initialWeekStart?: string | null;
    draftDates?: string[];
    clientFeedback?: any[];
    initialActivity?: any[];
    libraryChangeCount?: number;
    publishedWorkouts: any[];
    publishedDates?: string[];
    publishedPlanHash?: string | null;
    recordedHistory?: RecordedHistoryPayload | null;
};
type Props = { clientEmail: string; clientName: string; clientOptions: Array<{ email: string; name: string }>; initialMode?: Mode; initialDate?: string; initialSessionId?: string };

const SEGMENTS: { mode: Mode; label: string; Icon: typeof LayoutGrid }[] = [
    { mode: 'overview', label: 'Cockpit', Icon: LayoutGrid },
    { mode: 'progress', label: 'Progress', Icon: TrendingUp },
    { mode: 'messages', label: 'Messages', Icon: MessageSquare },
    { mode: 'sessions', label: 'Sessions', Icon: NotebookPen },
    { mode: 'dashboard', label: 'Dashboard', Icon: Eye },
    { mode: 'build', label: 'Build', Icon: Hammer },
];

export default function ClientSpace(props: Props) {
    const [mode, setMode] = useState<Mode>(props.initialMode || 'overview');
    const [hasOpenedCockpit, setHasOpenedCockpit] = useState(!props.initialMode || props.initialMode === 'overview');
    const [hasOpenedProgress, setHasOpenedProgress] = useState(props.initialMode === 'progress');
    const [hasOpenedMessages, setHasOpenedMessages] = useState(props.initialMode === 'messages');
    const [hasOpenedDashboard, setHasOpenedDashboard] = useState(props.initialMode === 'dashboard');
    const [hasOpenedSessions, setHasOpenedSessions] = useState(props.initialMode === 'sessions');
    const [SessionsComponent, setSessionsComponent] = useState<ComponentType<{ clientEmail: string; clientName: string; onDirtyChange?: (dirty: boolean) => void; initialSessionId?: string; active?: boolean; agendaSaves?: number }> | null>(null);
    const [sessionsError, setSessionsError] = useState<string | null>(null);
    const sessionsImportRef = useRef<Promise<void> | null>(null);
    const [hasOpenedBuilder, setHasOpenedBuilder] = useState(props.initialMode === 'build');
    const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
    const [workspaceError, setWorkspaceError] = useState<string | null>(null);
    const workspaceRequestRef = useRef<Promise<void> | null>(null);
    const workspaceAbortRef = useRef<AbortController | null>(null);
    const [BuilderComponent, setBuilderComponent] = useState<ComponentType<any> | null>(null);
    const [builderImportError, setBuilderImportError] = useState<string | null>(null);
    const builderImportRef = useRef<Promise<void> | null>(null);
    const mountedRef = useRef(true);
    const [workoutFocus, setWorkoutFocus] = useState<{ date: string; revision: number; context?: string; label?: string } | null>(() => (props.initialMode === 'build' && props.initialDate ? { date: props.initialDate, revision: 1 } : null));
    const [messageFocus, setMessageFocus] = useState<{ conversationId: string; messageId?: string; revision: number } | null>(null);
    const clientName = workspace?.initialData?.name || props.clientName;
    // The day the coach has picked in the Cockpit (or arrived on); undefined until they pick one.
    const cockpitDateRef = useRef(props.initialDate);
    const builderDirtyRef = useRef(false);
    const communicationDirtyRef = useRef(false);
    const sessionsDirtyRef = useRef(false);
    // True only while a Cockpit agenda edit is unsaved or its save failed; an autosaved note never holds the page.
    const cockpitDirtyRef = useRef(false);
    // Counts Cockpit agenda writes as they are stored, so an open Session Review reads its live capture again.
    const [agendaSaves, setAgendaSaves] = useState(0);
    const isDirty = () => builderDirtyRef.current || communicationDirtyRef.current || sessionsDirtyRef.current || cockpitDirtyRef.current;
    const allowNavigationRef = useRef(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const stripRef = useRef<HTMLDivElement>(null);

    // The mode strip wraps to two lines in a narrow window. Anything that sticks under it (the Cockpit's agenda card) reads its height here.
    useEffect(() => {
        const strip = stripRef.current;
        if (!strip) return;
        const observer = new ResizeObserver(() => rootRef.current?.style.setProperty('--client-strip-height', `${strip.offsetHeight}px`));
        observer.observe(strip);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
            if (!isDirty() || allowNavigationRef.current) return;
            event.preventDefault();
            event.returnValue = '';
        };
        window.addEventListener('beforeunload', warnBeforeLeaving);
        return () => { mountedRef.current = false; window.removeEventListener('beforeunload', warnBeforeLeaving); workspaceAbortRef.current?.abort(); };
    }, []);

    const switchClient = (email: string) => {
        if (!email || email === props.clientEmail) return;
        if (!canLeaveClientWorkspace(isDirty(), () => window.confirm('Switch clients? Unsaved changes in this workspace will be lost.'))) return;
        allowNavigationRef.current = true;
        const view = mode === 'overview' ? '' : `?view=${mode}`;
        window.location.assign(`/builder/${encodeURIComponent(email)}${view}`);
    };
    const loadWorkspace = () => {
        if (workspace || workspaceRequestRef.current) return workspaceRequestRef.current;
        setWorkspaceError(null);
        const controller = new AbortController();
        workspaceAbortRef.current = controller;
        let timedOut = false;
        const timeout = window.setTimeout(() => { timedOut = true; controller.abort(); }, 35_000);
        const request = fetch(`/api/client-workspace?email=${encodeURIComponent(props.clientEmail)}`, { signal: controller.signal })
            .then(async response => {
                const payload = await response.json();
                if (!response.ok) throw new Error(payload?.error || 'Could not load this client workspace.');
                if (payload?.clientEmail !== props.clientEmail) throw new Error('The server returned a different client workspace.');
                if (mountedRef.current) setWorkspace(payload);
            })
            .catch(error => { if (mountedRef.current) setWorkspaceError(timedOut ? 'Loading the client workspace timed out.' : error instanceof Error ? error.message : 'Could not load this client workspace.'); })
            .finally(() => { window.clearTimeout(timeout); if (workspaceAbortRef.current === controller) workspaceAbortRef.current = null; workspaceRequestRef.current = null; });
        workspaceRequestRef.current = request;
        return request;
    };
    const loadBuilderModule = () => {
        if (BuilderComponent || builderImportRef.current) return builderImportRef.current;
        setBuilderImportError(null);
        const request = import('./PlanBuilder')
            .then(module => { if (mountedRef.current) setBuilderComponent(() => module.default); })
            .catch(error => { if (mountedRef.current) setBuilderImportError(error instanceof Error ? error.message : 'Could not load the program builder.'); })
            .finally(() => { builderImportRef.current = null; });
        builderImportRef.current = request;
        return request;
    };
    const loadSessionsModule = () => {
        if (SessionsComponent || sessionsImportRef.current) return sessionsImportRef.current;
        setSessionsError(null);
        const request = import('./SessionReviewWorkspace')
            .then(module => { if (mountedRef.current) setSessionsComponent(() => module.default); })
            .catch(error => { if (mountedRef.current) setSessionsError(error instanceof Error ? error.message : 'Could not load session reviews.'); })
            .finally(() => { sessionsImportRef.current = null; });
        sessionsImportRef.current = request;
        return request;
    };
    useEffect(() => {
        if (hasOpenedSessions) void loadSessionsModule();
    }, [hasOpenedSessions]);
    // A `?view=build` deep link (the Today page) opens the builder on arrival.
    useEffect(() => {
        if (hasOpenedBuilder) { void loadWorkspace(); void loadBuilderModule(); }
    }, [hasOpenedBuilder]);
    const openMode = (nextMode: Mode) => {
        if (nextMode === 'build') { setHasOpenedBuilder(true); void loadWorkspace(); void loadBuilderModule(); }
        if (nextMode === 'dashboard') setHasOpenedDashboard(true);
        if (nextMode === 'sessions') setHasOpenedSessions(true);
        if (nextMode === 'overview') setHasOpenedCockpit(true);
        if (nextMode === 'progress') setHasOpenedProgress(true);
        if (nextMode === 'messages') setHasOpenedMessages(true);
        setMode(nextMode);
    };

    // Opens Build; a date moves it there with no context, so no aside shows.
    const openBuild = (date?: string) => {
        if (date) setWorkoutFocus({ date, revision: Date.now() });
        openMode('build');
    };
    // Opens Build on a workout with the feedback or completion context shown above it.
    const openWorkout = (date: string, context: string, label = 'Feedback') => {
        setWorkoutFocus({ date, context, label, revision: Date.now() });
        openMode('build');
    };
    // Opens Messages directly to a conversation and client video message (from Day Ledger video badges).
    const openVideoInMessages = (target: { conversationId: string; messageId: string }) => {
        setMessageFocus({ ...target, revision: Date.now() });
        openMode('messages');
    };

    return (
        <div ref={rootRef} className="min-h-screen bg-coach-surface text-coach-ink">
            {/* Mode strip — persistent, swaps the canvas */}
            <div ref={stripRef} className="sticky top-0 z-20 border-b border-coach-border bg-coach-card/95 backdrop-blur">
                <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 py-2">
                    <label className="flex min-w-0 items-center gap-2 text-xs font-bold uppercase tracking-wide text-coach-muted">
                        Client
                        <select aria-label="Switch client workspace" value={props.clientEmail} onChange={(event) => switchClient(event.target.value)} className="max-w-[16rem] truncate rounded-md border border-coach-border bg-coach-card px-3 py-1.5 text-sm font-semibold normal-case tracking-normal text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">
                            {props.clientOptions.map((client) => <option key={client.email} value={client.email}>{client.name} — {client.email}</option>)}
                        </select>
                    </label>
                    <div className="ml-auto flex flex-wrap items-center gap-1 rounded-lg border border-coach-border bg-coach-surface p-1">
                        {SEGMENTS.map(({ mode: m, label, Icon }) => (
                            <button
                                key={m}
                                // The first time Build opens it lands on the day picked in the Cockpit; after that it stays where the coach left it.
                                onClick={() => (m === 'build' && !hasOpenedBuilder ? openBuild(cockpitDateRef.current) : openMode(m))}
                                aria-pressed={mode === m}
                                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                    mode === m ? 'bg-coach-accent-soft text-coach-accent' : 'text-coach-muted hover:text-coach-ink'
                                }`}
                            >
                                <Icon size={14} />
                                {label}
                            </button>
                        ))}
                    </div>
                </div>
            </div>

            {hasOpenedCockpit && <div hidden={mode !== 'overview'} aria-hidden={mode !== 'overview'}>
                <ClientCockpit
                    clientName={clientName}
                    email={props.clientEmail}
                    initialDate={props.initialDate}
                    active={mode === 'overview'}
                    onPickDate={(date) => { cockpitDateRef.current = date; }}
                    onDirtyChange={(dirty) => { cockpitDirtyRef.current = dirty; }}
                    onAgendaStored={() => setAgendaSaves((count) => count + 1)}
                    onOpenBuild={openBuild}
                    onOpenProgress={() => openMode('progress')}
                    onOpenVideo={openVideoInMessages}
                />
            </div>}

            {hasOpenedProgress && <div hidden={mode !== 'progress'} aria-hidden={mode !== 'progress'}>
                <ClientProgress email={props.clientEmail} clientName={clientName} active={mode === 'progress'} />
            </div>}

            {hasOpenedMessages && <div hidden={mode !== 'messages'} aria-hidden={mode !== 'messages'}>
                <ClientMessages
                    clientName={clientName}
                    email={props.clientEmail}
                    onOpenBuild={() => openBuild()}
                    onDirtyChange={(dirty) => { communicationDirtyRef.current = dirty; }}
                    onOpenWorkout={openWorkout}
                    focusMessage={messageFocus}
                />
            </div>}

            {hasOpenedSessions && <div hidden={mode !== 'sessions'} aria-hidden={mode !== 'sessions'}>
                {!SessionsComponent && !sessionsError && <div role="status" className="mx-auto mt-12 max-w-lg rounded-xl border border-coach-border bg-coach-card p-8 text-center text-coach-muted">Loading session reviews…</div>}
                {sessionsError && <div role="alert" className="mx-auto mt-12 max-w-lg rounded-xl border border-red-200 bg-coach-card p-8 text-center"><p className="text-red-700">{sessionsError}</p><button type="button" onClick={() => void loadSessionsModule()} className="mt-4 rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Retry</button></div>}
                {SessionsComponent && <SessionsComponent clientEmail={props.clientEmail} clientName={clientName} initialSessionId={props.initialSessionId} active={mode === 'sessions'} agendaSaves={agendaSaves} onDirtyChange={dirty => { sessionsDirtyRef.current = dirty; }} />}
            </div>}

            {hasOpenedDashboard && <div hidden={mode !== 'dashboard'} aria-hidden={mode !== 'dashboard'}>
                <ClientDashboardPreview clientEmail={props.clientEmail} clientName={clientName} />
            </div>}

            {hasOpenedBuilder && <div hidden={mode !== 'build'} aria-hidden={mode !== 'build'}>
                {workoutFocus?.context !== undefined && <aside className="mx-auto my-3 max-w-6xl rounded-xl border border-coach-border bg-coach-card px-4 py-3 text-sm"><div className="flex items-center justify-between"><strong>{workoutFocus.label} · {workoutFocus.date}</strong><button onClick={() => setWorkoutFocus(null)} className="text-xs font-semibold text-coach-accent underline hover:text-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Dismiss context</button></div><p className="mt-1 whitespace-pre-wrap text-coach-muted">{workoutFocus.context}</p></aside>}
                {(!workspace || !BuilderComponent) && !workspaceError && !builderImportError && <div role="status" className="mx-auto mt-12 max-w-lg rounded-xl border border-coach-border bg-coach-card p-8 text-center text-coach-muted">Loading client workspace…</div>}
                {(workspaceError || builderImportError) && <div role="alert" className="mx-auto mt-12 max-w-lg rounded-xl border border-red-200 bg-coach-card p-8 text-center"><p className="text-red-700">{workspaceError || builderImportError}</p><button type="button" onClick={() => { void loadWorkspace(); void loadBuilderModule(); }} className="mt-4 rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Retry</button></div>}
                {workspace && BuilderComponent && <BuilderComponent {...(workspace as any)} focusWorkoutDate={workoutFocus} onDirtyChange={(dirty: boolean) => { builderDirtyRef.current = dirty; }} />}
            </div>}
        </div>
    );
}
