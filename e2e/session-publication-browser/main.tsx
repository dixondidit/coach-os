import React from 'react';
import { createRoot } from 'react-dom/client';
import { RecordingProvider } from '../../tools/coach-os/src/components/RecordingSettings';
import SessionReviewWorkspace from '../../tools/coach-os/src/components/SessionReviewWorkspace';
import SessionRecaps, { LatestSessionRecap } from '../../src/components/dashboard/SessionRecaps';
import LiveSessionCall from '../../src/components/dashboard/LiveSessionCall';
import SessionAgendaCard from '../../tools/coach-os/src/components/SessionAgendaCard';
import LiveSessionPane from '../../tools/coach-os/src/components/LiveSessionPane';
import DayLedgerView, { type ShowOnCall } from '../../tools/coach-os/src/components/DayLedgerView';
import type { LedgerDay } from '../../tools/coach-os/src/lib/dayLedger';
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


/** The live pane at the Cockpit rail's width, kept mounted but hidden under another mode the way the client workspace does it, with the day's ledger beside it as the Cockpit wires them. */
function LiveCoach() {
  const [active, setActive] = React.useState(true);
  const [agendaSeed, setAgendaSeed] = React.useState<Record<string, string[]>>({ [localDateStamp()]: AGENDA_NAMES });
  // `day` defaults to today on this machine; pass another to stand in for a Cockpit left open overnight.
  (window as unknown as { setAgendaSeed: (names: string[], day?: string) => void }).setAgendaSeed = (names, day = localDateStamp()) => setAgendaSeed({ [day]: names });
  const [showOnCall, setShowOnCall] = React.useState<ShowOnCall | null>(null);
  const onShowOnCallChange = React.useCallback((show: ShowOnCall | null) => setShowOnCall(() => show), []);
  const pane = <LiveSessionPane email="browser.fixture@example.com" clientName="Browser Fixture" active={active} onShowOnCallChange={onShowOnCallChange} agendaSeed={agendaSeed} />;
  const recent: LedgerDay = {
    ...LEDGER_DAY, date: '2026-12-06', heading: 'Sun 6 Dec', state: 'recorded',
    nodes: LEDGER_DAY.nodes.map(node => ({ ...node, name: 'Curl', demo: { kind: 'anatomy', motionId: 'curl', cameraPreset: 'front' } })),
  };
  return (
    <>
      <button type="button" onClick={() => setActive(!active)}>{active ? 'Open Build' : 'Open Cockpit'}</button>
      <div hidden={!active} style={{ display: active ? 'flex' : undefined, gap: 16 }}>
        <div style={{ width: 330, padding: 8 }}>{params.has('exercises')
          ? <SessionAgendaCard email="browser.fixture@example.com" active={active} workoutDate={LEDGER_DAY.date}
              workouts={{ [LEDGER_DAY.date]: LEDGER_DAY, [recent.date]: recent }}>{pane}</SessionAgendaCard>
          : pane}</div>
        <div style={{ width: 360 }}><DayLedgerView day={LEDGER_DAY} onShowOnCall={showOnCall ?? undefined} /></div>
      </div>
    </>
  );
}

if (view === 'live-client') {
  root.render(<LiveSessionCall />);
} else if (view === 'live-coach') {
  root.render(<RecordingProvider email="browser.fixture@example.com"><LiveCoach /></RecordingProvider>);
} else if (view === 'client') {
  root.render(<React.StrictMode><main>{!params.get('session') && <section aria-label="Workout recap entry"><LatestSessionRecap /></section>}<SessionRecaps initialPublicationId={params.get('session') || ''} /></main></React.StrictMode>);
} else {
  root.render(<React.StrictMode><RecordingProvider email="browser.fixture@example.com"><SessionReviewWorkspace clientEmail="browser.fixture@example.com" clientName="Browser Fixture" initialSessionId={params.get('session') || undefined} /></RecordingProvider></React.StrictMode>);
}
