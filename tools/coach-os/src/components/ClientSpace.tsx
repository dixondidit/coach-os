import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type NamedExoticComponent } from 'react';
import ClientSettings, { type BuildPanel } from './ClientSettings';
import DashboardVisits from './DashboardVisits';
import { RecordingProvider } from './RecordingSettings';
import type { Client } from '../lib/clientRecord';
import type { DashboardVisit } from '../lib/dashboardVisits';
import ClientCockpitView from './ClientCockpit';
import ClientMessagesView from './ClientMessages';
import ClientProgressView from './ClientProgress';
import ClientDashboardPreview from './ClientDashboardPreview';
import type { ShowOnCall } from './DayLedgerView';
import SessionRunScreen from './SessionRunScreen';
import { canLeaveClientWorkspace } from '../lib/clientWorkspaceNavigation';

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
 *
 * Run (`?view=run`, issue #126) is the phone screen for the session in
 * progress. It is opened from the Cockpit's Run session, not from the strip,
 * and takes the whole window: the strip is hidden while it is up.
 */

const ClientCockpit = memo(ClientCockpitView);
const ClientMessages = memo(ClientMessagesView);
const ClientProgress = memo(ClientProgressView);
const SessionRun = memo(SessionRunScreen);

type Mode = 'overview' | 'progress' | 'messages' | 'sessions' | 'dashboard' | 'build' | 'run';

type Builder = typeof import('./PlanBuilder').default;
type Sessions = typeof import('./SessionReviewWorkspace').default;
type WorkspaceData = ComponentProps<Builder>;
type Props = {
    clientEmail: string;
    clientName: string;
    client?: Client;
    clientOptions: Array<{ email: string; name: string }>;
    initialMode?: Mode;
    initialDate?: string;
    initialSessionId?: string;
    initialThread?: string;
    initialMessage?: string;
    mirrorVisits: DashboardVisit[];
    lastSession?: { id: string; date: string };
    programmedThrough?: string;
};

const SEGMENTS: { mode: Mode; label: string }[] = [
    { mode: 'overview', label: 'Cockpit' },
    { mode: 'progress', label: 'Progress' },
    { mode: 'messages', label: 'Messages' },
    { mode: 'sessions', label: 'Sessions' },
    { mode: 'dashboard', label: 'Client preview' },
    { mode: 'build', label: 'Build' },
];

export default function ClientSpace(props: Props) {
    return <RecordingProvider key={props.clientEmail} email={props.clientEmail}><Workspace {...props} /></RecordingProvider>;
}

function Workspace(props: Props) {
    const [mode, setMode] = useState<Mode>(props.initialMode || 'overview');
    const [hasOpenedCockpit, setHasOpenedCockpit] = useState(!props.initialMode || props.initialMode === 'overview');
    const [hasOpenedProgress, setHasOpenedProgress] = useState(props.initialMode === 'progress');
    const [hasOpenedMessages, setHasOpenedMessages] = useState(props.initialMode === 'messages');
    const [hasOpenedDashboard, setHasOpenedDashboard] = useState(props.initialMode === 'dashboard');
    const [hasOpenedSessions, setHasOpenedSessions] = useState(props.initialMode === 'sessions');
    const [hasOpenedRun, setHasOpenedRun] = useState(props.initialMode === 'run');
    // The live pane's sender while a call is joined with the client in it, so Run can put a demo on their screen.
    const [showOnCall, setShowOnCall] = useState<ShowOnCall | null>(null);
    const [SessionsComponent, setSessionsComponent] = useState<NamedExoticComponent<ComponentProps<Sessions>> | null>(null);
    const [sessionsError, setSessionsError] = useState<string | null>(null);
    const sessionsImportRef = useRef<Promise<void> | null>(null);
    const [hasOpenedBuilder, setHasOpenedBuilder] = useState(props.initialMode === 'build');
    const [keepBuilderMounted, setKeepBuilderMounted] = useState(false);
    const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
    const [workspaceError, setWorkspaceError] = useState<string | null>(null);
    const workspaceRequestRef = useRef<Promise<void> | null>(null);
    const workspaceAbortRef = useRef<AbortController | null>(null);
    const [BuilderComponent, setBuilderComponent] = useState<NamedExoticComponent<WorkspaceData> | null>(null);
    const [builderImportError, setBuilderImportError] = useState<string | null>(null);
    const builderImportRef = useRef<Promise<void> | null>(null);
    const mountedRef = useRef(true);
    const [workoutFocus, setWorkoutFocus] = useState<{ date: string; revision: number; context?: string; label?: string } | null>(() => (props.initialMode === 'build' && props.initialDate ? { date: props.initialDate, revision: 1 } : null));
    const [messageFocus, setMessageFocus] = useState<{ conversationId: string; messageId?: string; revision: number } | null>(props.initialThread ? { conversationId: props.initialThread, messageId: props.initialMessage, revision: -1 } : null);
    const [client, setClient] = useState(props.client);
    const clientName = client?.name || props.clientName;
    const [unread, setUnread] = useState<number | null>(null);
    const [focusPanel, setFocusPanel] = useState<{ target: BuildPanel }>();
    const [sessionFocus, setSessionFocus] = useState<{ id: string }>();
    const [sessionId, setSessionId] = useState(props.initialSessionId);
    const [cockpitDate, setCockpitDate] = useState(props.initialDate);
    const [buildDate, setBuildDate] = useState(props.initialDate);
    const [lastDate, setLastDate] = useState(props.initialDate);
    const [previewDate, setPreviewDate] = useState(props.initialDate);
    const [cockpitFocus, setCockpitFocus] = useState<{ date: string }>();
    const date = mode === 'overview' ? cockpitDate : mode === 'build' ? buildDate : lastDate;
    useEffect(() => {
        const url = new URL(window.location.href);
        if (mode === 'overview') url.searchParams.delete('view');
        else url.searchParams.set('view', mode);
        if (date) url.searchParams.set('date', date);
        else url.searchParams.delete('date');
        url.searchParams.delete('conversation');
        url.searchParams.delete('message');
        if (mode !== 'sessions') url.searchParams.delete('agenda');
        if (mode !== 'sessions' || sessionId !== props.initialSessionId) url.searchParams.delete('tab');
        if (mode === 'sessions' && sessionId) url.searchParams.set('session', sessionId);
        else url.searchParams.delete('session');
        window.history.replaceState(window.history.state, '', url);
    }, [mode, date, sessionId]);
    const builderDirtyRef = useRef(false);
    const communicationDirtyRef = useRef(false);
    const sessionsDirtyRef = useRef(false);
    // True only while a Cockpit agenda edit is unsaved or its save failed; an autosaved note never holds the page.
    const cockpitDirtyRef = useRef(false);
    const runDirtyRef = useRef(false);
    // Counts Cockpit agenda writes as they are stored, so an open Session Review reads its live capture again.
    const [agendaSaves, setAgendaSaves] = useState(0);
    const isDirty = () => builderDirtyRef.current || communicationDirtyRef.current || sessionsDirtyRef.current || cockpitDirtyRef.current || runDirtyRef.current;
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
        const request = fetch(`/api/client-workspace?email=${encodeURIComponent(props.clientEmail)}&history=dates`, { signal: controller.signal })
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
            .then(module => { if (mountedRef.current) setBuilderComponent(() => memo(module.default)); })
            .catch(error => { if (mountedRef.current) setBuilderImportError(error instanceof Error ? error.message : 'Could not load the program builder.'); })
            .finally(() => { builderImportRef.current = null; });
        builderImportRef.current = request;
        return request;
    };
    const loadSessionsModule = () => {
        if (SessionsComponent || sessionsImportRef.current) return sessionsImportRef.current;
        setSessionsError(null);
        const request = import('./SessionReviewWorkspace')
            .then(module => { if (mountedRef.current) setSessionsComponent(() => memo(module.default)); })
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
        setLastDate(date);
        // Keep an editor the coach could have edited. If they left during loading,
        // hold onto the data and module but defer the first render until they return.
        if (mode === 'build' && workspace && BuilderComponent) setKeepBuilderMounted(true);
        if (nextMode === 'build') { setHasOpenedBuilder(true); void loadWorkspace(); void loadBuilderModule(); }
        if (nextMode === 'dashboard') {
            setHasOpenedDashboard(true);
            setPreviewDate(date);
        }
        if (nextMode === 'sessions') setHasOpenedSessions(true);
        if (nextMode === 'overview') setHasOpenedCockpit(true);
        if (nextMode === 'progress') setHasOpenedProgress(true);
        if (nextMode === 'messages') setHasOpenedMessages(true);
        if (nextMode === 'run') setHasOpenedRun(true);
        setMode(nextMode);
    };

    // A retained panel can skip unrelated workspace renders. Its event handlers
    // still navigate with the latest committed date, mode and loader state.
    const navigate = useRef(openMode);
    useLayoutEffect(() => { navigate.current = openMode; });
    const actions = useMemo(() => ({
        openBuild(date?: string) {
            if (date) setWorkoutFocus({ date, revision: Date.now() });
            navigate.current('build');
        },
        openPlan: () => navigate.current('build'),
        openWorkout(date: string, context: string, label = 'Feedback') {
            setWorkoutFocus({ date, context, label, revision: Date.now() });
            navigate.current('build');
        },
        openVideo(target: { conversationId: string; messageId: string }) {
            setMessageFocus({ ...target, revision: Date.now() });
            navigate.current('messages');
        },
        openDay(date: string) {
            setCockpitFocus({ date });
            setCockpitDate(date);
            navigate.current('overview');
        },
        openSession(id: string) {
            setSessionFocus({ id });
            navigate.current('sessions');
        },
        openProgress: () => navigate.current('progress'),
        openRun: () => navigate.current('run'),
        openCockpit: () => navigate.current('overview'),
        showOnCall: (show: ShowOnCall | null) => setShowOnCall(() => show),
        runDirty: (dirty: boolean) => { runDirtyRef.current = dirty; },
        agendaStored: () => setAgendaSaves(count => count + 1),
        cockpitDirty: (dirty: boolean) => { cockpitDirtyRef.current = dirty; },
        communicationDirty: (dirty: boolean) => { communicationDirtyRef.current = dirty; },
        sessionsDirty: (dirty: boolean) => { sessionsDirtyRef.current = dirty; },
        builderDirty: (dirty: boolean) => { builderDirtyRef.current = dirty; },
    }), []);

    return (
        <div ref={rootRef} className="workspace-shell min-h-screen bg-coach-surface text-coach-ink">
            <div ref={stripRef} className="workspace-strip" hidden={mode === 'run'}>
                <div className="workspace-identity">
                    <select aria-label="Switch client workspace" value={props.clientEmail} onChange={event => switchClient(event.target.value)}>
                        {props.clientOptions.map(option => <option key={option.email} value={option.email}>
                            {option.email === props.clientEmail ? clientName : `${option.name} · ${option.email}`}
                        </option>)}
                    </select>
                    <DashboardVisits clientEmail={props.clientEmail} clientName={clientName} mirrorVisits={props.mirrorVisits}
                        messagesOpen={mode === 'messages'} onUnread={setUnread} />
                    <ClientSettings email={props.clientEmail} clientName={clientName} client={client} onSave={setClient}
                        onBuild={target => { setFocusPanel({ target }); openMode('build'); }}
                        onMessages={() => openMode('messages')} />
                </div>
                <nav className="workspace-modes" aria-label="Client workspace">
                    {SEGMENTS.map(({ mode: next, label }) => (
                        <button key={next} aria-label={label} aria-description={next === 'messages' && unread ? `${unread} unread` : undefined} aria-pressed={mode === next}
                            onClick={() => next === 'build' && !hasOpenedBuilder ? actions.openBuild(cockpitDate) : openMode(next)}>
                            {label}
                            {next === 'messages' && mode !== 'messages' && !!unread && <span aria-hidden="true">{unread}</span>}
                        </button>
                    ))}
                </nav>
            </div>

            {hasOpenedCockpit && <div hidden={mode !== 'overview'} aria-hidden={mode !== 'overview'}>
                <ClientCockpit
                    clientName={clientName}
                    email={props.clientEmail}
                    initialDate={props.initialDate}
                    active={mode === 'overview'}
                    onPickDate={setCockpitDate}
                    focusDay={cockpitFocus}
                    programmedThrough={props.programmedThrough}
                    lastSession={props.lastSession}
                    onSession={actions.openSession}
                    onDirtyChange={actions.cockpitDirty}
                    onAgendaStored={actions.agendaStored}
                    onOpenBuild={actions.openBuild}
                    onOpenProgress={actions.openProgress}
                    onOpenVideo={actions.openVideo}
                    onRun={actions.openRun}
                    onShowOnCallChange={actions.showOnCall}
                />
            </div>}

            {hasOpenedRun && <div hidden={mode !== 'run'} aria-hidden={mode !== 'run'}>
                <SessionRun email={props.clientEmail} clientName={clientName} active={mode === 'run'} showOnCall={showOnCall}
                    onExit={actions.openCockpit} onOpenBuild={actions.openBuild} onDirtyChange={actions.runDirty} onStored={actions.agendaStored} />
            </div>}

            {hasOpenedProgress && <div hidden={mode !== 'progress'} aria-hidden={mode !== 'progress'}>
                <ClientProgress openDay={actions.openDay} email={props.clientEmail} clientName={clientName} active={mode === 'progress'} />
            </div>}

            {hasOpenedMessages && <div hidden={mode !== 'messages'} aria-hidden={mode !== 'messages'}>
                <ClientMessages
                    clientName={clientName}
                    email={props.clientEmail}
                    onOpenBuild={actions.openPlan}
                    onDirtyChange={actions.communicationDirty}
                    onOpenWorkout={actions.openWorkout}
                    focusMessage={messageFocus}
                    active={mode === 'messages'}
                    agendaSaves={agendaSaves}
                />
            </div>}

            {hasOpenedSessions && <div hidden={mode !== 'sessions'} aria-hidden={mode !== 'sessions'}>
                {!SessionsComponent && !sessionsError && <div role="status" className="mx-auto mt-12 max-w-lg rounded-xl border border-coach-border bg-coach-card p-8 text-center text-coach-muted">Loading session reviews…</div>}
                {sessionsError && <div role="alert" className="mx-auto mt-12 max-w-lg rounded-xl border border-red-200 bg-coach-card p-8 text-center"><p className="text-red-700">{sessionsError}</p><button type="button" onClick={() => void loadSessionsModule()} className="mt-4 rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Retry</button></div>}
                {SessionsComponent && <SessionsComponent clientEmail={props.clientEmail} clientName={clientName} initialSessionId={sessionFocus?.id ?? props.initialSessionId} focusSession={sessionFocus} onSessionChange={setSessionId} active={mode === 'sessions'} agendaSaves={agendaSaves} onDirtyChange={actions.sessionsDirty} />}
            </div>}

            {hasOpenedDashboard && <div hidden={mode !== 'dashboard'} aria-hidden={mode !== 'dashboard'}>
                <ClientDashboardPreview date={previewDate} clientEmail={props.clientEmail} clientName={clientName}
                    onReturn={day => {
                        if (day) setCockpitFocus({ date: day });
                        openMode('overview');
                    }} />
            </div>}

            {hasOpenedBuilder && <div hidden={mode !== 'build'} aria-hidden={mode !== 'build'}>
                {workoutFocus?.context !== undefined && <aside className="mx-auto my-3 max-w-6xl rounded-xl border border-coach-border bg-coach-card px-4 py-3 text-sm"><div className="flex items-center justify-between"><strong>{workoutFocus.label} · {workoutFocus.date}</strong><button onClick={() => setWorkoutFocus(null)} className="text-xs font-semibold text-coach-accent underline hover:text-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Dismiss context</button></div><p className="mt-1 whitespace-pre-wrap text-coach-muted">{workoutFocus.context}</p></aside>}
                {(!workspace || !BuilderComponent) && !workspaceError && !builderImportError && <div role="status" className="mx-auto mt-12 max-w-lg rounded-xl border border-coach-border bg-coach-card p-8 text-center text-coach-muted">Loading client workspace…</div>}
                {(workspaceError || builderImportError) && <div role="alert" className="mx-auto mt-12 max-w-lg rounded-xl border border-red-200 bg-coach-card p-8 text-center"><p className="text-red-700">{workspaceError || builderImportError}</p><button type="button" onClick={() => { void loadWorkspace(); void loadBuilderModule(); }} className="mt-4 rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Retry</button></div>}
                {workspace && BuilderComponent && (mode === 'build' || keepBuilderMounted) && <BuilderComponent {...workspace} active={mode === 'build'} focusPanel={focusPanel} onPickDate={setBuildDate} focusWorkoutDate={workoutFocus} onDirtyChange={actions.builderDirty} />}
            </div>}
        </div>
    );
}
