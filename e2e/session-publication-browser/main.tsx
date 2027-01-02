import React from 'react';
import { createRoot } from 'react-dom/client';
import { RecordingProvider } from '../../tools/coach-os/src/components/RecordingSettings';
import SessionReviewWorkspace from '../../tools/coach-os/src/components/SessionReviewWorkspace';
import SessionRecaps, { LatestSessionRecap } from '../../src/components/dashboard/SessionRecaps';
import LiveSessionBanner from '../../src/components/dashboard/LiveSessionBanner';
import UpcomingSessions from '../../src/components/dashboard/UpcomingSessions';
import { useAppointments } from '../../src/lib/useAppointments';
import type { Appointment } from '../../src/lib/appointmentTime';
import LiveSessionCall from '../../src/components/dashboard/LiveSessionCall';
import AnatomyRigPlayer from '../../src/components/anatomy/AnatomyRigPlayer';
import SessionAgendaCard from '../../tools/coach-os/src/components/SessionAgendaCard';
import LiveSessionPane from '../../tools/coach-os/src/components/LiveSessionPane';
import DayLedgerView, { type ShowOnCall } from '../../tools/coach-os/src/components/DayLedgerView';
import SessionRunScreen from '../../tools/coach-os/src/components/SessionRunScreen';
import type { LedgerDay } from '../../tools/coach-os/src/lib/dayLedger';
import { barePlan, type RunPlan } from '../../tools/coach-os/src/lib/liveRunSheet';
import { localDateStamp } from '../../tools/coach-os/src/lib/liveSessionRecorder';
import { normalizeCoachBranding } from '../../src/lib/coachBranding';
import './harness.css';

document.documentElement.dataset.coachBranding = JSON.stringify(normalizeCoachBranding({
  coachName: 'Coach',
  appName: 'Coach OS',
  displayName: 'Coach OS',
  shortName: 'Coach',
}));

const params = new URLSearchParams(location.search);
const view = params.get('view') || (location.pathname.startsWith('/dashboard/sessions') ? 'client' : 'coach');
const root = createRoot(document.getElementById('root')!);

/** One Day Ledger row with a library demo, so "Show on call" can be driven next to the pane. */
const LEDGER_DAY: LedgerDay = {
  date: '2026-12-07', heading: 'Mon 7 Dec · Lower A', state: 'prescribed', upcoming: false, removed: [], ticks: '', logged: '', planChanged: false, orphans: null,
  nodes: [{ kind: 'exercise', key: 'squat', name: 'Goblet squat', prescribed: '3 sets · 10', cue: '', markers: [], rest: '', sets: [], did: '', recorded: 'none', direction: {}, demo: { id: 'media-asset:goblet', kind: 'image' } }],
};

/** Today's made-up workout, which the pane's agenda line starts from (#611); `?agenda=none` starts with no workout, and `window.setAgendaSeed` stands in for the ledger loading later. */
const AGENDA_NAMES = params.get('agenda') === 'none' ? [] : ['Goblet squat', 'Wall march', 'Box step', 'Band pull'];
const plansOf = (names: string[]) => names.map((name) => barePlan(name));
/** `?sheet`: the same day with sets, rests and a superset, for the expanded run sheet. */
const SHEET_PLANS: RunPlan[] = [
  { ...barePlan('Goblet squat', { id: 'media-asset:goblet', kind: 'image' }), prescribed: '2 sets · 35 × 8', sets: ['35 × 8', '35 × 8'], rest: '90 s', cue: 'Own the bottom' },
  { ...barePlan('Wall march'), prescribed: '2 sets · 10 reps', sets: ['10 reps', '10 reps'], rest: '60s', loop: 'b' },
  { ...barePlan('Box step'), prescribed: '2 sets · 20 × 8', sets: ['20 × 8', '20 × 8'], rest: '60s', loop: 'b' },
  { ...barePlan('Band pull'), prescribed: '12 reps', sets: ['12 reps'] },
];



/** The live pane at the Cockpit rail's width, kept mounted but hidden under another mode the way the client workspace does it, with the day's ledger beside it as the Cockpit wires them. Pass `?cockpit` to render inside the real Cockpit grid and `?dark` for the Coach OS dark theme. */
function LiveCoach() {
  const [active, setActive] = React.useState(true);
  const [agendaSeed, setAgendaSeed] = React.useState<Record<string, RunPlan[]>>({ [localDateStamp()]: params.has('sheet') ? SHEET_PLANS : plansOf(AGENDA_NAMES) });
  const shellRef = React.useRef<HTMLDivElement>(null);
  const stripRef = React.useRef<HTMLDivElement>(null);
  const isCockpit = params.has('cockpit');
  const isDark = params.has('dark');
  React.useEffect(() => {
    if (isDark) document.documentElement.dataset.workspace = '';
    else delete document.documentElement.dataset.workspace;
  }, [isDark]);
  React.useEffect(() => {
    if (!isCockpit || !stripRef.current || !shellRef.current) return;
    const shell = shellRef.current;
    const strip = stripRef.current;
    const sync = () => shell.style.setProperty('--client-strip-height', `${strip.offsetHeight}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [isCockpit]);
  // `day` defaults to today on this machine; pass another to stand in for a Cockpit left open overnight.
  (window as unknown as { setAgendaSeed: (names: string[], day?: string) => void }).setAgendaSeed = (names, day = localDateStamp()) => setAgendaSeed({ [day]: plansOf(names) });
  const [showOnCall, setShowOnCall] = React.useState<ShowOnCall | null>(null);
  const onShowOnCallChange = React.useCallback((show: ShowOnCall | null) => setShowOnCall(() => show), []);
  const schedule = useAppointments<Appointment>(params.has('scheduled') ? '/api/appointments?email=browser.fixture%40example.com' : null);
  const pane = <LiveSessionPane schedule={schedule} email="browser.fixture@example.com" clientName="Browser Fixture" active={active} onShowOnCallChange={onShowOnCallChange} agendaSeed={agendaSeed} />;
  const recent: LedgerDay = {
    ...LEDGER_DAY, date: '2026-12-06', heading: 'Sun 6 Dec', state: 'recorded',
    nodes: LEDGER_DAY.nodes.map(node => ({ ...node, name: 'Curl', demo: { kind: 'anatomy', motionId: 'curl', cameraPreset: 'front' } })),
  };
  if (isCockpit) {
    return (
      <div ref={shellRef} className="workspace-shell min-h-screen bg-coach-surface text-coach-ink">
        <div ref={stripRef} className="workspace-strip">
          <div className="workspace-identity">
            <strong>Browser Fixture</strong>
            <span data-testid="dashboard-visits">Last seen today</span>
          </div>
          <nav className="workspace-modes" aria-label="Client workspace">
            <button type="button" aria-pressed="true">Cockpit</button>
            <button type="button" aria-pressed="false">Progress</button>
            <button type="button" aria-pressed="false">Messages</button>
            <button type="button" aria-pressed="false">Sessions</button>
            <button type="button" aria-pressed="false">Build</button>
          </nav>
        </div>
        <div className="client-cockpit">
          <div className="cockpit-grid">
            <section className="cockpit-card" aria-label="Program">
              <div className="cockpit-dayhead"><h2>{LEDGER_DAY.heading}</h2></div>
              <DayLedgerView day={LEDGER_DAY} onShowOnCall={showOnCall ?? undefined} />
            </section>
            <div className="cockpit-rail">
              <div className="cockpit-agenda-slot">
                <SessionAgendaCard email="browser.fixture@example.com" active={active} workoutDate={LEDGER_DAY.date}
                  workouts={{ [LEDGER_DAY.date]: LEDGER_DAY, [recent.date]: recent }}>{pane}</SessionAgendaCard>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <>
      <button type="button" onClick={() => setActive(!active)}>{active ? 'Open Build' : 'Open Cockpit'}</button>
      <div hidden={!active} style={{ display: active ? 'flex' : undefined, gap: 16 }}>
        <div style={{ width: 330, padding: 8 }}>{params.has('exercises')
          ? <SessionAgendaCard email="browser.fixture@example.com" active={active} workoutDate={LEDGER_DAY.date}
              workouts={{ [LEDGER_DAY.date]: LEDGER_DAY, [recent.date]: recent }}>{pane}</SessionAgendaCard>
          : pane}</div>
        {/* `?run`: the phone Run screen beside the pane, handed the call's Show as the client workspace hands it. */}
        <div style={{ width: 360 }}>{params.has('run')
          ? <SessionRunScreen email="browser.fixture@example.com" clientName="Browser Fixture" active={active} showOnCall={showOnCall} onExit={() => {}} onOpenBuild={() => {}} />
          : <DayLedgerView day={LEDGER_DAY} onShowOnCall={showOnCall ?? undefined} />}</div>
      </div>
    </>
  );
}

if (view === 'workout-demo') {
  root.render(
    <main className="mx-auto max-w-3xl px-8">
      <AnatomyRigPlayer workout title="Squat" assetBaseUrl="https://rig.example"
        anatomyDemo={{ motionId: 'squat', cameraPreset: null, defaultPhase: null, playbackConfig: {}, poster: null }} />
    </main>
  );
} else if (location.pathname === '/dashboard') {
  document.body.className = 'dashboard-shell';
  root.render(<main className="mx-auto max-w-3xl"><LiveSessionBanner /><UpcomingSessions compact /></main>);
} else if (view === 'live-client' || location.pathname === '/dashboard/session') {
  root.render(<LiveSessionCall />);
} else if (view === 'live-coach') {
  root.render(<RecordingProvider email="browser.fixture@example.com"><LiveCoach /></RecordingProvider>);
} else if (view === 'client') {
  root.render(<React.StrictMode><main>{!params.get('session') && <section aria-label="Workout recap entry"><LatestSessionRecap /></section>}<SessionRecaps initialPublicationId={params.get('session') || ''} /></main></React.StrictMode>);
} else {
  root.render(<React.StrictMode><RecordingProvider email="browser.fixture@example.com"><SessionReviewWorkspace clientEmail="browser.fixture@example.com" clientName="Browser Fixture" initialSessionId={params.get('session') || undefined} /></RecordingProvider></React.StrictMode>);
}
