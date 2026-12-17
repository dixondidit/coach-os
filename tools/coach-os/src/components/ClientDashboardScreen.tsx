import { useEffect, useState, type ComponentProps, type ComponentType } from 'react';
import WeeklyManager from '../../../../src/components/dashboard/WeeklyManager';
import ClientExerciseLibrary from '../../../../src/components/dashboard/ClientExerciseLibrary';
import ClientSettings from '../../../../src/components/dashboard/ClientSettings';
import ClientResources from '../../../../src/components/dashboard/ClientResources';
import ClientProgressView from '../../../../src/components/dashboard/ClientProgressView';
import type { ClientProgressSummary } from '../../../../src/lib/clientProgressSummary';
import CommunicationPanel from '../../../../src/components/dashboard/CommunicationPanel';
import SessionRecaps from '../../../../src/components/dashboard/SessionRecaps';
import ClientInstallGuide from '../../../../src/components/dashboard/ClientInstallGuide';
import { brandingFromDocument, type CoachBranding } from '../../../../src/lib/coachBranding';
import { anatomyRigAssetBaseUrlFromDocument } from '../../../../src/lib/anatomyDemo';
import { getClientDashboardGuides, type ClientDashboardGuide } from '../../../../src/lib/dashboardGuides';
import { DashboardRuntimeProvider } from '../../../../src/lib/dashboardRuntime';
import { clientDashboardTabs } from '../../../../src/lib/dashboardTabs';
import { DashboardHeader, DashboardTabs } from '../../../../src/components/dashboard/DashboardChrome';

type Snapshot = ComponentProps<typeof WeeklyManager> & ComponentProps<typeof ClientExerciseLibrary>
  & ComponentProps<typeof ClientResources>
  & { clientEmail: string; available: boolean; summary?: ClientProgressSummary | null };

export default function ClientDashboardScreen({
  clientEmail,
  tab,
  guide = '',
  view = '',
  sessionId,
  branding,
  guides,
  anatomyRigAssetBaseUrl,
  guideRenderers,
}: {
  clientEmail: string;
  tab: string;
  guide?: string;
  view?: string;
  sessionId: string;
  branding?: CoachBranding;
  guides?: readonly ClientDashboardGuide[];
  anatomyRigAssetBaseUrl?: string;
  guideRenderers?: Record<string, ComponentType>;
}) {
  const activeBranding = branding ?? brandingFromDocument();
  const activeGuides = guides ?? getClientDashboardGuides();
  const activeAnatomyBaseUrl = anatomyRigAssetBaseUrl ?? anatomyRigAssetBaseUrlFromDocument();
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const base = `/client-dashboard/${encodeURIComponent(clientEmail)}`;
  const apiBase = `/api/client-dashboard/${encodeURIComponent(clientEmail)}`;
  // Guides need no client data and read the URL hash, so they render after hydration only.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    // Messages, Sessions, and guides fetch their own data (Sessions reads published recaps only, #342).
    if (tab === 'messages' || tab === 'sessions' || tab === 'settings' || guide) return;
    const controller = new AbortController();
    let mounted = true;
    setData(null); setError('');
    const timeout = window.setTimeout(() => controller.abort(), 35_000);
    void fetch(`${apiBase}/${tab}`, { signal: controller.signal }).then(async response => {
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'The client dashboard could not be loaded.');
      if (typeof payload.clientEmail !== 'string' || payload.clientEmail.trim().toLowerCase() !== clientEmail) throw new Error('The dashboard returned a different client.');
      if (mounted) setData(payload);
    }).catch(failure => { if (mounted) setError(failure.name === 'AbortError' ? 'Loading the client dashboard timed out.' : failure.message); })
      .finally(() => window.clearTimeout(timeout));
    return () => { mounted = false; controller.abort(); window.clearTimeout(timeout); };
  }, [apiBase, clientEmail, tab, revision]);

  const CustomGuideRenderer = guide ? guideRenderers?.[guide] : undefined;
  const activeGuide = guide ? activeGuides.find((item) => item.slug === guide) ?? null : null;

  return <DashboardRuntimeProvider value={{ apiBase, dashboardBase: base, readOnly: true, branding: activeBranding, guides: activeGuides, anatomyRigAssetBaseUrl: activeAnatomyBaseUrl }}>
    <DashboardHeader homeHref={base} label="Client dashboard header" identity={clientEmail} settingsHref={base + '/settings'} branding={activeBranding} />
    <DashboardTabs tabs={clientDashboardTabs} currentPath={tab === 'workout' ? '/dashboard' : `/dashboard/${tab}`} basePath={base} label="Client dashboard" />
    <main className="dashboard-shell mx-auto min-h-[calc(100vh-112px)] w-full max-w-3xl pb-20 text-dash-ink sm:pb-8">
      {error && <div role="alert" className="m-6 rounded-xl border border-red-200 bg-white p-6 text-red-800"><p>{error}</p><button type="button" onClick={() => setRevision(value => value + 1)} className="mt-4 min-h-11 rounded-lg bg-dash-accent px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-dash-accent-deep">Retry</button></div>}
      {!error && !data && tab !== 'messages' && tab !== 'sessions' && tab !== 'settings' && !guide && <p role="status" className="p-8 text-center text-sm text-dash-muted">Loading client dashboard…</p>}
      {tab === 'messages' && (
        <div className="px-4 py-5 sm:py-8">
          <CommunicationPanel endpoint="/api/communication" clientName="You" />
        </div>
      )}
      {data && tab === 'workout' && (data.available
        ? <WeeklyManager clientName={data.clientName} notesHtml={data.notesHtml} plan={data.plan} checks={data.checks} loggedSets={data.loggedSets} runs={data.runs} roundsWrittenOut={data.roundsWrittenOut} autoRestTimer={data.autoRestTimer} paused={data.paused} coachNote={data.coachNote} />
        : <InactiveAccountNotice displayName={activeBranding.displayName} showWelcome />)}
      {data && tab === 'progress' && (data.summary
        ? <ClientProgressView summary={data.summary} />
        : <InactiveAccountNotice displayName={activeBranding.displayName} />)}
      {tab === 'settings' && <ClientSettings />}
      {data && tab === 'library' && <ClientExerciseLibrary view={view} exercises={data.exercises} assignedIds={data.assignedIds} />}
      {data && tab === 'resources' && <ClientResources view={view} resources={data.resources} />}
      {guide && mounted && CustomGuideRenderer && <CustomGuideRenderer />}
      {guide && mounted && !CustomGuideRenderer && guide === 'install' && <ClientInstallGuide />}
      {guide && mounted && !CustomGuideRenderer && guide !== 'install' && activeGuide && (
        <ExternalGuidePreview guide={activeGuide} resourcesHref={`${base}/resources?view=guides`} />
      )}
      {tab === 'sessions' && <SessionRecaps initialPublicationId={sessionId} />}
    </main>
  </DashboardRuntimeProvider>;
}

function ExternalGuidePreview({ guide, resourcesHref }: { guide: ClientDashboardGuide; resourcesHref: string }) {
  return (
    <div className="mx-auto max-w-2xl px-4 py-10">
      <div className="rounded-xl border border-dash-line bg-white p-6 sm:p-8">
        <p className="inline-flex items-center rounded-full border border-dash-line bg-dash-ground px-3 py-1 text-xs font-semibold text-dash-muted">
          External guide preview
        </p>
        <h1 className="mt-4 text-2xl font-bold tracking-tight text-dash-ink">{guide.title}</h1>
        {guide.description && (
          <p className="mt-2 text-[15px] leading-relaxed text-dash-muted">{guide.description}</p>
        )}
        <p className="mt-4 text-sm text-dash-muted">
          This guide renders on the client portal at <code className="rounded bg-dash-ground px-1.5 py-0.5 text-xs text-dash-ink">{guide.path}</code>.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <a href={resourcesHref} className="inline-flex min-h-11 items-center rounded-lg border border-dash-line px-4 py-2 text-sm font-semibold text-dash-ink hover:bg-dash-ground">
            Back to movement guides
          </a>
        </div>
      </div>
    </div>
  );
}

function InactiveAccountNotice({ displayName, showWelcome = false }: { displayName: string; showWelcome?: boolean }) {
  return (
    <div className="mx-auto max-w-2xl px-4 py-10">
      <div className="rounded-xl border border-dash-line bg-white p-6 text-center sm:p-8">
        <p className="inline-flex items-center gap-2 rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-900">
          Account Not Active
        </p>
        {showWelcome && (
          <>
            <h1 className="mt-4 text-2xl font-bold tracking-tight text-dash-ink">Welcome to {displayName}</h1>
            <p className="mx-auto mt-2 max-w-md text-[15px] leading-relaxed text-dash-muted">
              It looks like your training dashboard hasn't been set up yet.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
